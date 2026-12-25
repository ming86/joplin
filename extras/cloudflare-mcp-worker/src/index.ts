import OAuthProvider, { insufficientScope, OAuthError, type OAuthResourceContext } from '@cloudflare/workers-oauth-provider';
import { authHandler, MCP_SCOPE, type AuthorizedProps } from './auth-handler';
import type { Bindings, Env } from './env';
import { isAllowedGoogleIdentity } from './google-oidc';
import { log } from './logger';
import { mcpForwarder } from './mcp-forwarder';
import { reserveOAuthWrite } from './oauth-write-budget';

export { OAuthWriteBudget } from './oauth-write-budget';

/** Maximum JSON client registration body; client metadata is small. */
const MAX_REGISTRATION_BYTES = 16_384;

/** Access tokens remain valid for one hour. */
const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

/** New refresh grants start with a 365-day lifetime. */
const REFRESH_TOKEN_TTL_SECONDS = 365 * 24 * 60 * 60;

/** Successful refreshes slide the grant's inactivity expiry by the same 365 days. */
const REFRESH_TOKEN_IDLE_TTL_SECONDS = REFRESH_TOKEN_TTL_SECONDS;

/**
 * Dynamic client registrations renew on token refresh only after half their TTL has elapsed.
 * Doubling the 365-day idle refresh window (730 days) guarantees a live sliding grant never
 * outlives its registration record; inactive registrations expire after up to 730 days.
 */
const CLIENT_REGISTRATION_TTL_SECONDS = 2 * REFRESH_TOKEN_IDLE_TTL_SECONDS;

/** Redirect URI schemes that target system services or network protocols. */
const BLOCKED_REDIRECT_URI_SCHEMES = new Set([
	'ftp', 'ftps', 'smb', 'tel', 'sms', 'ssh', 'ws', 'wss', 'about',
	'chrome', 'edge', 'safari', 'view-source', 'itms-services',
]);

/** Maximum number of legacy OAuth client names cached per Worker isolate. */
const CLIENT_NAME_CACHE_LIMIT = 64;

/** Bounded FIFO cache mapping legacy client IDs to looked-up names (or null for negative hits). */
const legacyClientNameCache = new Map<string, string | null>();

/**
 * Resolve the OAuth client name from grant props when recorded at authorization time,
 * or fall back to a best-effort, bounded in-isolate cached lookup for legacy grants.
 */
async function resolveClientName(props: AuthorizedProps, clientId: string | undefined, bindings: Env): Promise<string | null> {
	if (Object.hasOwn(props, 'clientName')) return props.clientName ?? null;
	if (!clientId) return null;
	if (legacyClientNameCache.has(clientId)) return legacyClientNameCache.get(clientId) ?? null;
	try {
		const client = await bindings.OAUTH_PROVIDER.lookupClient(clientId);
		const resolved = typeof client?.clientName === 'string' ? client.clientName : null;
		if (!legacyClientNameCache.has(clientId) && legacyClientNameCache.size >= CLIENT_NAME_CACHE_LIMIT) {
			const oldestKey = legacyClientNameCache.keys().next().value;
			if (oldestKey !== undefined) legacyClientNameCache.delete(oldestKey);
		}
		legacyClientNameCache.set(clientId, resolved);
		return resolved;
	} catch {
		log.warn('oauth_client_lookup_failed');
		return null;
	}
}

/** Return a plain-text error response with consistent non-cacheable security headers. */
function plainError(status: number, message: string, extraHeaders?: HeadersInit): Response {
	const headers = new Headers(extraHeaders);
	headers.set('Cache-Control', 'no-store');
	headers.set('Content-Type', 'text/plain; charset=utf-8');
	headers.set('X-Content-Type-Options', 'nosniff');
	return new Response(message, { status, headers });
}

/** Return a guarded `/register` rejection with CORS headers matching browser clients. */
function registrationError(request: Request, status: number, message: string, extraHeaders?: HeadersInit): Response {
	const headers = new Headers(extraHeaders);
	const requestOrigin = request.headers.get('Origin');
	if (requestOrigin) {
		headers.set('Access-Control-Allow-Origin', requestOrigin);
		headers.set('Vary', 'Origin');
		if (status === 429) headers.set('Access-Control-Expose-Headers', 'Retry-After');
	}
	return plainError(status, message, headers);
}

/** Add a budget reset hint without dropping provider-generated CORS headers. */
function withRetryAfter(response: Response, request: Request, seconds: number): Response {
	const headers = new Headers(response.headers);
	headers.set('Retry-After', String(seconds));
	if (request.headers.has('Origin')) {
		const exposed = headers.get('Access-Control-Expose-Headers')?.split(',').map(value => value.trim()).filter(Boolean) ?? [];
		if (!exposed.some(value => value.toLowerCase() === 'retry-after')) exposed.push('Retry-After');
		headers.set('Access-Control-Expose-Headers', exposed.join(', '));
	}
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Validate required Worker origin and secret bindings so misconfigurations fail closed. */
function validateConfig(env: Bindings): URL {
	const origin = new URL(env.PUBLIC_URL);
	if (origin.protocol !== 'https:' || origin.origin !== env.PUBLIC_URL) {
		throw new Error('PUBLIC_URL must be a canonical HTTPS origin');
	}
	for (const key of ['ALLOWED_GOOGLE_EMAIL', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'JOPLIN_MCP_BEARER_TOKEN'] as const) {
		if (typeof env[key] !== 'string' || env[key].trim().length === 0) {
			throw new Error(`Missing required binding: ${key}`);
		}
	}
	if (/\s/.test(env.JOPLIN_MCP_BEARER_TOKEN)) {
		throw new Error('JOPLIN_MCP_BEARER_TOKEN must not contain whitespace');
	}
	return origin;
}

/** Read a registration body with a fixed bound before handing it to the provider. */
async function guardedRegistration(request: Request, env: Bindings): Promise<Request | Response> {
	if (request.method !== 'POST') return request;
	const limited = await env.MCP_RATE_LIMITER.limit({ key: `register:${request.headers.get('CF-Connecting-IP') ?? 'unknown'}` });
	if (!limited.success) return registrationError(request, 429, 'Too many registrations.', { 'Retry-After': '60' });
	if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
		return registrationError(request, 415, 'JSON registration required.');
	}
	const reader = request.body?.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	if (reader) {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			length += value.byteLength;
			if (length > MAX_REGISTRATION_BYTES) {
				await reader.cancel();
				return registrationError(request, 413, 'Registration too large.');
			}
			chunks.push(value);
		}
	}
	const body = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
	return new Request(request.url, { method: request.method, headers: request.headers, body });
}

/** Build provider routes and metadata from the configured canonical public origin. */
function createProvider(env: Bindings, onRegistrationBudgetDenied: (retryAfterSeconds: number) => void): OAuthProvider<Env> {
	return new OAuthProvider<Env>({
		apiRoute: `${env.PUBLIC_URL}/mcp`,
		apiHandler: {
			async fetch(request, bindings, ctx) {
				const identity = ctx.props as AuthorizedProps | undefined;
				if (!identity || typeof identity.email !== 'string' || !isAllowedGoogleIdentity(identity, bindings.ALLOWED_GOOGLE_EMAIL)) {
					return plainError(403, 'Access denied.');
				}
				const auth = (ctx as OAuthResourceContext<AuthorizedProps>).auth;
				if (!auth) return plainError(403, 'Access denied.');
				if (!auth.scope.includes(MCP_SCOPE)) return insufficientScope(auth, [MCP_SCOPE]);
				const clientId = auth.clientId;
				const clientName = await resolveClientName(identity, clientId, bindings);
				return mcpForwarder(request, bindings, { clientId, clientName });
			},
		},
		defaultHandler: { fetch: authHandler },
		authorizeEndpoint: `${env.PUBLIC_URL}/authorize`,
		tokenEndpoint: `${env.PUBLIC_URL}/token`,
		clientRegistrationEndpoint: `${env.PUBLIC_URL}/register`,
		resourceMetadata: { resource: `${env.PUBLIC_URL}/mcp`, authorization_servers: [env.PUBLIC_URL], resource_name: 'Joplin MCP' },
		scopesSupported: [MCP_SCOPE],
		requiredScopes: [MCP_SCOPE],
		allowPrivateUseRedirectUris: true,
		async clientRegistrationCallback({ clientMetadata }) {
			const redirectUris = clientMetadata.redirect_uris;
			if (!Array.isArray(redirectUris)) return;
			for (const redirectUri of redirectUris) {
				if (typeof redirectUri !== 'string') continue;
				let scheme: string;
				try {
					scheme = new URL(redirectUri).protocol.slice(0, -1);
				} catch {
					continue;
				}
				if (scheme === 'http' || scheme === 'https') continue;
				if (BLOCKED_REDIRECT_URI_SCHEMES.has(scheme) || scheme.startsWith('ms-') || scheme.startsWith('search-ms')) {
					return { code: 'invalid_redirect_uri', description: 'Unsupported redirect URI scheme' };
				}
			}
			const retryAfterSeconds = await reserveOAuthWrite(env.OAUTH_WRITE_BUDGET);
			if (retryAfterSeconds > 0) {
				onRegistrationBudgetDenied(retryAfterSeconds);
				log.warn('oauth_write_budget_exhausted', { route: 'register', retryAfterSeconds });
				return { code: 'temporarily_unavailable', description: 'Daily OAuth write budget exhausted.', status: 429 };
			}
		},
		tokenExchangeCallback({ props }) {
			if (!isAllowedGoogleIdentity(props as AuthorizedProps, env.ALLOWED_GOOGLE_EMAIL)) {
				throw new OAuthError('invalid_grant', { description: 'Account is not authorized' });
			}
		},
		accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
		refreshTokenTTL: REFRESH_TOKEN_TTL_SECONDS,
		refreshTokenIdleTTL: REFRESH_TOKEN_IDLE_TTL_SECONDS,
		clientRegistrationTTL: CLIENT_REGISTRATION_TTL_SECONDS,
		// Avoid the library's default diagnostic messages, which may contain client data.
		onError: ({ status, code, internal }) => {
			log.warn('oauth_request_rejected', {
				status,
				code,
				category: internal.category,
				reason: internal.reason,
			});
		},
	});
}

/** Serve a single-account OAuth proxy without retaining request-bound helpers globally. */
export default {
	async fetch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
		try {
			const origin = validateConfig(env);
			const requestUrl = new URL(request.url);
			if (requestUrl.origin !== origin.origin) return plainError(404, 'Not found.');
			if (requestUrl.pathname === '/register') {
				const guarded = await guardedRegistration(request, env);
				if (guarded instanceof Response) return guarded;
				request = guarded;
			}
			if (requestUrl.pathname === '/authorize' || requestUrl.pathname === '/token') {
				const route = requestUrl.pathname.slice(1);
				const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
				const limited = await env.MCP_RATE_LIMITER.limit({ key: `${route}:${ip}` });
				if (!limited.success) return plainError(429, 'Too many requests.', { 'Retry-After': '60' });
			}
			// The provider injects OAUTH_PROVIDER; isolate that mutation to this request.
			let registrationRetryAfterSeconds = 0;
			const response = await createProvider(env, seconds => { registrationRetryAfterSeconds = seconds; })
				.fetch(request, { ...env } as Env, ctx);
			return registrationRetryAfterSeconds > 0 && response.status === 429
				? withRetryAfter(response, request, registrationRetryAfterSeconds)
				: response;
		} catch {
			log.error('worker_request_failed');
			return plainError(503, 'Service unavailable.');
		}
	},
};
