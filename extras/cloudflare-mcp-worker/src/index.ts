import {
	insufficientScope,
	OAuthAuthorizationServer,
	OAuthError,
	OAuthResourceServer,
	type OAuthHelpers,
	type OAuthResourceContext,
} from '@cloudflare/workers-oauth-provider';
import { AccountConfigError, parseAccountRegistry, resolveAuthorizedAccount, type AccountRegistry, type AccountRoute } from './accounts';
import { authHandler, MCP_SCOPE, type AuthorizedProps } from './auth-handler';
import type { Bindings } from './env';
import { log } from './logger';
import { mcpForwarder } from './mcp-forwarder';
import { reserveOAuthWrite } from './oauth-write-budget';

export { OAuthWriteBudget } from './oauth-write-budget';

/** Maximum JSON client registration body; client metadata is small. */
const MAX_REGISTRATION_BYTES = 16_384;

/** Access tokens remain valid for 24 hours. */
const ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60;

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

/** Prefix for RFC 9728 protected-resource metadata endpoints. */
const PRM_PREFIX = '/.well-known/oauth-protected-resource';

/** Generic PRM endpoint for the auto-routed `/mcp` resource. */
const GENERIC_PRM_PATH = `${PRM_PREFIX}/mcp`;

/** Non-secret configuration validation failure emitted before serving requests. */
class ConfigError extends Error {
	/** Fixed non-secret reason slug suitable for server-side structured logs. */
	readonly reason: string;

	constructor(reason: string) {
		super(reason);
		this.name = 'ConfigError';
		this.reason = reason;
	}
}

/**
 * Resolve the OAuth client name from grant props when recorded at authorization time,
 * or fall back to a best-effort, bounded in-isolate cached lookup for legacy grants.
 */
async function resolveClientName(props: AuthorizedProps, clientId: string | undefined, oauthHelpers: OAuthHelpers): Promise<string | null> {
	if (Object.hasOwn(props, 'clientName')) return props.clientName ?? null;
	if (!clientId) return null;
	if (legacyClientNameCache.has(clientId)) return legacyClientNameCache.get(clientId) ?? null;
	try {
		const client = await oauthHelpers.lookupClient(clientId);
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

/** Return a JSON error response matching MCP forwarding error headers. */
function jsonError(status: number, error: string): Response {
	return new Response(JSON.stringify({ error }), {
		status,
		headers: {
			'Cache-Control': 'no-store',
			'Content-Type': 'application/json; charset=utf-8',
			'X-Content-Type-Options': 'nosniff',
		},
	});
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

/** Validate required Worker origin, Google OAuth secrets, and account registry so misconfigurations fail closed. */
function validateConfig(env: Bindings): { origin: URL; accounts: AccountRegistry } {
	let origin: URL;
	try {
		origin = new URL(env.PUBLIC_URL);
	} catch {
		throw new ConfigError('invalid_public_url');
	}
	if (origin.protocol !== 'https:' || origin.origin !== env.PUBLIC_URL) {
		throw new ConfigError('invalid_public_url');
	}
	if (typeof env.GOOGLE_OAUTH_CLIENT_ID !== 'string' || env.GOOGLE_OAUTH_CLIENT_ID.trim().length === 0) {
		throw new ConfigError('missing_google_oauth_client_id');
	}
	if (typeof env.GOOGLE_OAUTH_CLIENT_SECRET !== 'string' || env.GOOGLE_OAUTH_CLIENT_SECRET.trim().length === 0) {
		throw new ConfigError('missing_google_oauth_client_secret');
	}
	const accounts = parseAccountRegistry(env, origin.origin);
	return { origin, accounts };
}

/** Read a registration body with a fixed bound before handing it to the authorization server. */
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

/** Construct the split authorization server declaring `/mcp` and every `/mcp/<id>` resource. */
function createAuthorizationServer(
	env: Bindings,
	origin: URL,
	accounts: AccountRegistry,
	onRegistrationBudgetDenied: (retryAfterSeconds: number) => void,
): OAuthAuthorizationServer<Bindings> {
	return new OAuthAuthorizationServer<Bindings>({
		issuer: origin.origin,
		authorizeEndpoint: `${origin.origin}/authorize`,
		tokenEndpoint: `${origin.origin}/token`,
		clientRegistrationEndpoint: `${origin.origin}/register`,
		resources: accounts.resources,
		defaultResource: accounts.genericResource,
		legacyGrantResource: accounts.genericResource,
		scopesSupported: [MCP_SCOPE],
		allowPrivateUseRedirectUris: true,
		async clientRegistrationCallback({ clientMetadata }) {
			const redirectUris = clientMetadata.redirect_uris;
			if (Array.isArray(redirectUris)) {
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
			}
			const retryAfterSeconds = await reserveOAuthWrite(env.OAUTH_WRITE_BUDGET);
			if (retryAfterSeconds > 0) {
				onRegistrationBudgetDenied(retryAfterSeconds);
				log.warn('oauth_write_budget_exhausted', { route: 'register', retryAfterSeconds });
				return { code: 'temporarily_unavailable', description: 'Daily OAuth write budget exhausted.', status: 429 };
			}
		},
		tokenExchangeCallback({ props, resource }) {
			if (!resolveAuthorizedAccount(accounts, resource, (props as AuthorizedProps | undefined)?.email)) {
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

/** Instantiate only the single matched resource server for `/mcp` or `/mcp/<id>`. */
function createResourceServer(
	authorizationServer: OAuthAuthorizationServer<Bindings>,
	origin: URL,
	registry: AccountRegistry,
	account: AccountRoute | null,
	oauthHelpers: OAuthHelpers,
): OAuthResourceServer<Bindings, AuthorizedProps> {
	const resource = account ? account.resource : registry.genericResource;
	const expectedPathname = account ? account.pathname : '/mcp';
	const resourceName = account ? `Joplin MCP (${account.id})` : 'Joplin MCP';
	return new OAuthResourceServer<Bindings, AuthorizedProps>({
		resourceMetadata: {
			resource,
			authorization_servers: [origin.origin],
			resource_name: resourceName,
		},
		requiredScopes: [MCP_SCOPE],
		validateToken: (bindings) => (targetResource, token) =>
			authorizationServer.validateToken<AuthorizedProps>(targetResource, token, bindings),
		handler: {
			async fetch(request, _bindings, ctx) {
				const identity = ctx.props as AuthorizedProps | undefined;
				// Check authorization before scope so revoked accounts are rejected immediately.
				const authorized = resolveAuthorizedAccount(registry, resource, identity?.email);
				if (!authorized) return plainError(403, 'Access denied.');
				const auth = (ctx as OAuthResourceContext<AuthorizedProps>).auth;
				if (!auth) return plainError(403, 'Access denied.');
				if (!auth.scope.includes(MCP_SCOPE)) return insufficientScope(auth, [MCP_SCOPE]);
				const clientName = await resolveClientName(identity!, auth.clientId, oauthHelpers);
				return mcpForwarder(
					request,
					{
						expectedPathname,
						upstream: {
							accountId: authorized.id,
							binding: authorized.binding,
							endpoint: `http://localhost:${authorized.port}/mcp`,
							bearerToken: authorized.bearerToken,
						},
					},
					{ clientId: auth.clientId, clientName },
				);
			},
		},
	});
}

/** Serve the multi-account OAuth authorization server and per-resource MCP proxies. */
export default {
	async fetch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
		try {
			const { origin, accounts } = validateConfig(env);
			const requestUrl = new URL(request.url);
			if (requestUrl.origin !== origin.origin) return plainError(404, 'Not found.');
			const { pathname } = requestUrl;

			// 1. Protected Resource Metadata (exact match only; unknown suffixes return 404).
			if (pathname === PRM_PREFIX || pathname.startsWith(`${PRM_PREFIX}/`)) {
				const matchedAccount = accounts.byMetadataPathname.get(pathname);
				if (!matchedAccount && pathname !== GENERIC_PRM_PATH) return plainError(404, 'Not found.');
				const authorizationServer = createAuthorizationServer(env, origin, accounts, () => {});
				const resourceServer = createResourceServer(
					authorizationServer,
					origin,
					accounts,
					matchedAccount ?? null,
					authorizationServer.getOAuthApi(env),
				);
				return await resourceServer.fetch(request, env, ctx);
			}

			// 2. MCP endpoints (exact per-account match before generic /mcp; block unknown /mcp/*).
			const matchedMcpAccount = accounts.byPathname.get(pathname);
			if (matchedMcpAccount || pathname === '/mcp') {
				const authorizationServer = createAuthorizationServer(env, origin, accounts, () => {});
				const resourceServer = createResourceServer(
					authorizationServer,
					origin,
					accounts,
					matchedMcpAccount ?? null,
					authorizationServer.getOAuthApi(env),
				);
				return await resourceServer.fetch(request, env, ctx);
			}
			if (pathname.startsWith('/mcp/')) return jsonError(404, 'not_found');

			// 3. Authorization UI and Google callback.
			if (pathname === '/authorize' || pathname === '/oauth/google/callback') {
				if (pathname === '/authorize') {
					const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
					const limited = await env.MCP_RATE_LIMITER.limit({ key: `authorize:${ip}` });
					if (!limited.success) return plainError(429, 'Too many requests.', { 'Retry-After': '60' });
				}
				const authorizationServer = createAuthorizationServer(env, origin, accounts, () => {});
				return await authHandler(request, env, {
					accounts,
					publicUrl: origin.origin,
					oauthHelpers: authorizationServer.getOAuthApi(env),
				});
			}

			// 4. Authorization Server protocol endpoints.
			if (pathname === '/.well-known/oauth-authorization-server' || pathname === '/token' || pathname === '/register') {
				if (pathname === '/register') {
					const guarded = await guardedRegistration(request, env);
					if (guarded instanceof Response) return guarded;
					request = guarded;
				}
				if (pathname === '/token') {
					const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
					const limited = await env.MCP_RATE_LIMITER.limit({ key: `token:${ip}` });
					if (!limited.success) return plainError(429, 'Too many requests.', { 'Retry-After': '60' });
				}
				let registrationRetryAfterSeconds = 0;
				const authorizationServer = createAuthorizationServer(env, origin, accounts, seconds => {
					registrationRetryAfterSeconds = seconds;
				});
				const response = await authorizationServer.fetch(request, env, ctx);
				return registrationRetryAfterSeconds > 0 && response.status === 429
					? withRetryAfter(response, request, registrationRetryAfterSeconds)
					: response;
			}

			return plainError(404, 'Not found.');
		} catch (error) {
			if (error instanceof AccountConfigError || error instanceof ConfigError) {
				log.error('worker_config_invalid', { reason: error.reason });
			} else {
				log.error('worker_request_failed');
			}
			return plainError(503, 'Service unavailable.');
		}
	},
};
