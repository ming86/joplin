import { AuthorizationError, authorizationErrorRedirect, type ConsentDescription, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { resolveAuthorizedAccount, type AccountRegistry } from './accounts';
import type { Bindings } from './env';
import { GoogleJwksError, verifyGoogleIdToken, type GoogleIdentity } from './google-oidc';
import { log } from './logger';
import { reserveOAuthWrite } from './oauth-write-budget';

/** Single OAuth scope supported and granted by this proxy. */
export const MCP_SCOPE = 'mcp';

/** Verified Google identity persisted in grant props alongside optional client attribution. */
export interface AuthorizedProps extends GoogleIdentity {
	/** DCR client name captured at authorization time, or null when absent or lookup failed. */
	clientName?: string | null;
}

/** Per-request routing and OAuth helper dependencies passed explicitly from the router. */
export interface AuthHandlerContext {
	/** Validated account routing tables for `/mcp` and `/mcp/<id>`. */
	accounts: AccountRegistry;
	/** Canonical HTTPS origin configured for this Worker (`PUBLIC_URL`). */
	publicUrl: string;
	/** Authorization-server helpers bound to this request's environment. */
	oauthHelpers: OAuthHelpers;
}

/** Maximum wait for Google's authorization-code token exchange. */
const GOOGLE_TOKEN_TIMEOUT_MS = 10_000;

/** Private upstream data encrypted by the provider and bound to this browser. */
interface GoogleTransaction {
	/** Google PKCE verifier; never supplied by the MCP client. */
	verifier: string;
	/** Nonce that must match the signed Google ID token. */
	nonce: string;
}

/** Escape all client-controlled strings before putting them into HTML. */
function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

/** Show the client, destination, and optional account slug before starting Google sign-in. */
function consentPage(details: ConsentDescription, handle: string, accountId?: string): string {
	let isWebRedirect = false;
	try {
		const protocol = new URL(details.redirectUri).protocol;
		isWebRedirect = protocol === 'https:' || protocol === 'http:';
	} catch {
		isWebRedirect = false;
	}
	// Authority-style custom schemes (e.g. evilapp://claude.ai/cb) have redirectHost stripped to hostname; show full URI.
	const destination = isWebRedirect ? details.redirectHost : details.redirectUri;
	const destinationNote = isWebRedirect
		? (details.redirectIsLoopback ? ' (a local app on this device; any process on this device could receive the callback)' : '')
		: ' (a custom app URI on this device; any app registered for this scheme could receive the callback)';
	const heading = accountId ? `Connect to Joplin (${accountId})` : 'Connect to Joplin';
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(heading)}</title><body><main>
<h1>${escapeHtml(heading)}</h1><p><strong>${escapeHtml(details.clientName)}</strong> is requesting access to your Joplin MCP tools.</p>
${details.clientDomain ? `<p>Client domain: ${escapeHtml(details.clientDomain)}</p>` : ''}
<p>Permissions: ${MCP_SCOPE}</p><p>Return destination: <strong>${escapeHtml(destination)}</strong>${destinationNote}</p>
<p>Continue only if you started this connection and trust this client. You will sign in with Google next.</p>
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${escapeHtml(handle)}"><button name="decision" value="approve">Continue with Google</button> <button name="decision" value="deny">Cancel</button></form>
</main></body></html>`;
}

/** Return a fixed local error without exposing OAuth payloads or secrets. */
function failure(status: number, message: string, headers: Headers = new Headers()): Response {
	headers.set('Cache-Control', 'no-store');
	headers.set('Content-Type', 'text/plain; charset=utf-8');
	headers.set('X-Content-Type-Options', 'nosniff');
	return new Response(message, { status, headers });
}

/** Redirect while preserving provider-set browser binding and cleanup cookies. */
function redirect(location: string, headers: Headers): Response {
	headers.set('Location', location);
	headers.set('Cache-Control', 'no-store');
	return new Response(null, { status: 302, headers });
}

/** Reserve one pre-sign-in KV write, preserving cleanup cookies when consent was consumed. */
async function writeBudgetDenial(env: Bindings, route: 'authorize' | 'upstream', headers = new Headers()): Promise<Response | undefined> {
	const retryAfterSeconds = await reserveOAuthWrite(env.OAUTH_WRITE_BUDGET);
	if (retryAfterSeconds === 0) return undefined;
	log.warn('oauth_write_budget_exhausted', { route, retryAfterSeconds });
	headers.set('Retry-After', String(retryAfterSeconds));
	return failure(429, 'Daily OAuth write budget exhausted.', headers);
}

/** Encode random bytes or a SHA-256 digest in OAuth's unpadded base64url form. */
function base64url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Render consent for a library-validated authorization request. */
async function authorize(request: Request, env: Bindings, context: AuthHandlerContext): Promise<Response> {
	let authRequest;
	try {
		authRequest = await context.oauthHelpers.parseAuthRequest(request);
	} catch (error) {
		if (error instanceof AuthorizationError && error.redirectTo) return redirect(error.redirectTo, new Headers());
		throw error;
	}
	if (authRequest.scope.some(scope => scope !== MCP_SCOPE)) {
		return redirect(authorizationErrorRedirect(authRequest, 'invalid_scope', 'Only the mcp scope is supported.'), new Headers());
	}
	const details = await context.oauthHelpers.describeConsent(authRequest);
	const budgetDenial = await writeBudgetDenial(env, 'authorize');
	if (budgetDenial) return budgetDenial;
	const consent = await context.oauthHelpers.beginConsent(authRequest);
	const accountId = authRequest.resource ? context.accounts.byResource.get(authRequest.resource)?.id : undefined;
	consent.headers.set('Content-Type', 'text/html; charset=utf-8');
	// Omit form-action: Chromium enforces it across 302 form redirects to Google and client redirect_uris.
	consent.headers.set('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
	consent.headers.set('Referrer-Policy', 'no-referrer');
	consent.headers.set('X-Content-Type-Options', 'nosniff');
	return new Response(consentPage(details, consent.handle, accountId), { headers: consent.headers });
}

/** Consume the browser-bound consent before starting a Google authorization. */
async function submitConsent(request: Request, env: Bindings, context: AuthHandlerContext): Promise<Response> {
	const contentType = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
	if (contentType !== 'application/x-www-form-urlencoded' && contentType !== 'multipart/form-data') {
		return failure(415, 'Form submission required.');
	}
	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return failure(400, 'Invalid consent request.');
	}
	const handle = form.get('handle');
	if (typeof handle !== 'string') return failure(400, 'Invalid consent request.');
	if (form.get('decision') === 'deny') {
		const denied = await context.oauthHelpers.denyConsent(request, handle);
		return new Response(null, { status: 302, headers: denied.headers });
	}
	if (form.get('decision') !== 'approve') return failure(400, 'Invalid consent decision.');
	const approved = await context.oauthHelpers.approveConsent(request, handle, { scope: [MCP_SCOPE] });
	const budgetDenial = await writeBudgetDenial(env, 'upstream', approved.headers);
	if (budgetDenial) return budgetDenial;
	const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
	const nonce = base64url(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
	const upstream = await context.oauthHelpers.beginUpstream(approved.request, { data: { verifier, nonce }, headers: approved.headers });
	const google = new URL('https://accounts.google.com/o/oauth2/v2/auth');
	// Always force account selection and omit login_hint to avoid disclosing configured emails pre-auth.
	google.search = new URLSearchParams({
		client_id: env.GOOGLE_OAUTH_CLIENT_ID,
		redirect_uri: `${context.publicUrl}/oauth/google/callback`,
		response_type: 'code',
		scope: 'openid email profile',
		prompt: 'select_account',
		state: upstream.state,
		nonce,
		code_challenge: challenge,
		code_challenge_method: 'S256',
	}).toString();
	return redirect(google.href, upstream.headers);
}

/** Verify Google's response before issuing any Joplin OAuth grant. */
async function googleCallback(request: Request, env: Bindings, context: AuthHandlerContext): Promise<Response> {
	const resumed = await context.oauthHelpers.finishUpstream<GoogleTransaction>(request);
	const url = new URL(request.url);
	if (url.searchParams.has('error')) return redirect(authorizationErrorRedirect(resumed.request, 'access_denied'), resumed.headers);
	const code = url.searchParams.get('code');
	if (!code) return failure(400, 'Google authorization code is missing.', resumed.headers);
	let tokenResponse;
	try {
		tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				client_id: env.GOOGLE_OAUTH_CLIENT_ID,
				client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET,
				code,
				code_verifier: resumed.data.verifier,
				grant_type: 'authorization_code',
				redirect_uri: `${context.publicUrl}/oauth/google/callback`,
			}),
			redirect: 'manual',
			signal: AbortSignal.timeout(GOOGLE_TOKEN_TIMEOUT_MS),
		});
	} catch {
		log.error('google_token_exchange_failed');
		return failure(502, 'Google sign-in is unavailable. Start the connection again.', resumed.headers);
	}
	if (!tokenResponse.ok) {
		await tokenResponse.body?.cancel().catch(() => {});
		log.warn('google_token_exchange_rejected', { status: tokenResponse.status });
		return failure(tokenResponse.status >= 500 ? 502 : 400, 'Google sign-in failed. Start the connection again.', resumed.headers);
	}
	let idToken: string;
	try {
		const tokens = await tokenResponse.json() as { id_token?: unknown };
		if (typeof tokens.id_token !== 'string') throw new Error('Missing ID token');
		idToken = tokens.id_token;
	} catch {
		log.warn('google_identity_rejected');
		return redirect(authorizationErrorRedirect(resumed.request, 'access_denied'), resumed.headers);
	}
	let identity;
	try {
		identity = await verifyGoogleIdToken({ idToken, clientId: env.GOOGLE_OAUTH_CLIENT_ID, expectedNonce: resumed.data.nonce });
	} catch (error) {
		if (error instanceof GoogleJwksError) {
			log.error('google_jwks_unavailable');
			return failure(502, 'Google sign-in verification is temporarily unavailable. Start the connection again.', resumed.headers);
		}
		log.warn('google_identity_rejected');
		return redirect(authorizationErrorRedirect(resumed.request, 'access_denied'), resumed.headers);
	}
	const authorized = resumed.request.resource
		? resolveAuthorizedAccount(context.accounts, resumed.request.resource, identity.email)
		: null;
	if (!authorized) {
		log.warn('google_account_rejected');
		return redirect(authorizationErrorRedirect(resumed.request, 'access_denied'), resumed.headers);
	}
	// Capture clientName once at login so /mcp routes can skip KV reads for newly authorized grants.
	let clientName: string | null = null;
	try {
		const client = await context.oauthHelpers.lookupClient(resumed.request.clientId);
		clientName = typeof client?.clientName === 'string' ? client.clientName : null;
	} catch {
		log.warn('oauth_client_lookup_failed');
		clientName = null;
	}
	const props: AuthorizedProps = { ...identity, clientName };
	const completed = await context.oauthHelpers.completeAuthorization({
		request: resumed.request,
		userId: identity.sub,
		metadata: { name: identity.name },
		scope: resumed.request.scope,
		props,
	});
	return redirect(completed.redirectTo, resumed.headers);
}

/** Handle consent and Google callbacks; the authorization server handles registration and tokens. */
export async function authHandler(request: Request, env: Bindings, context: AuthHandlerContext): Promise<Response> {
	try {
		const path = new URL(request.url).pathname;
		if (path === '/authorize' && request.method === 'GET') return await authorize(request, env, context);
		if (path === '/authorize' && request.method === 'POST') return await submitConsent(request, env, context);
		if (path === '/oauth/google/callback' && request.method === 'GET') return await googleCallback(request, env, context);
		return failure(404, 'Not found.');
	} catch (error) {
		if (error instanceof AuthorizationError) return failure(400, 'Invalid or expired authorization request. Start the connection again.');
		log.error('authorization_failed');
		return failure(500, 'Authorization failed. Start the connection again.');
	}
}
