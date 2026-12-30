import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

// Use Wrangler's own local runtime, so this check needs no second runtime dependency.
const { Miniflare } = createRequire(import.meta.resolve('wrangler'))('miniflare');
const PUBLIC_URL = 'https://joplin-mcp.example.com';
const CLIENT_ID = 'test-google-client';
const DAY_SECONDS = 24 * 60 * 60;
const REFRESH_TOKEN_TTL_SECONDS = 365 * DAY_SECONDS;
const WORKER_BUNDLE = readFileSync('dist/index.js', 'utf8');

/** Hash a verifier exactly as public MCP and Google OAuth clients do for PKCE. */
async function challenge(verifier) {
	return Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
}

/** Extract the provider binding cookie without relying on a browser cookie jar. */
function cookie(response, prefix) {
	const header = response.headers.getSetCookie().find(value => value.startsWith(prefix));
	assert.ok(header, `Missing ${prefix} binding cookie`);
	return header.split(';')[0];
}

/** Create a Miniflare runtime hosting the built Worker bundle with synthetic bindings. */
function createRuntime({
	accounts = [{ id: 'personal', email: 'allowed@example.com', binding: 'JOPLIN_MCP', port: 41191 }],
	bearerTokens = { personal: 'test-sidecar-secret' },
	variables = {},
	rawEnv = {},
	rateLimit = { limit: 20, period: 60 },
	sidecarHandler = async () => Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [] } }),
	sidecarBinding,
	sidecarBindings = {},
	extraWorkers = [],
	outboundHandler = async request => { throw new Error(`Unexpected public HTTP request: ${request.url}`); },
	onStructuredLog,
} = {}) {
	const textVars = {
		PUBLIC_URL,
		GOOGLE_OAUTH_CLIENT_ID: CLIENT_ID,
		GOOGLE_OAUTH_CLIENT_SECRET: 'test-google-secret',
		JOPLIN_MCP_BEARER_TOKENS: JSON.stringify(bearerTokens),
		...variables,
	};
	// VPC Services require remote connectivity; only tests substitute local fetchers.
	const fetchBindings = {
		JOPLIN_MCP: sidecarBinding ?? { type: 'fetcher', handler: sidecarHandler },
		...sidecarBindings,
	};
	return new Miniflare({
		...(onStructuredLog ? { handleStructuredLogs: onStructuredLog } : {}),
		workers: [{
			config: {
				name: 'joplin-mcp',
				compatibilityDate: '2026-10-21',
				compatibilityFlags: ['nodejs_compat'],
				manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: WORKER_BUNDLE } } },
				exports: { OAuthWriteBudget: { type: 'durable-object', storage: 'sqlite' } },
				env: {
					...Object.fromEntries(Object.entries(textVars).map(([key, value]) => [key, { type: 'text', value }])),
					// Match Wrangler's native JSON var binding type in production.
					MCP_ACCOUNTS: { type: 'json', value: accounts },
					...fetchBindings,
					...rawEnv,
					OAUTH_KV: { type: 'kv', id: 'OAUTH_KV' },
					OAUTH_WRITE_BUDGET: { type: 'durable-object', worker: 'joplin-mcp', exportName: 'OAuthWriteBudget' },
					MCP_RATE_LIMITER: { type: 'rate-limit', namespace: '1001', simple: rateLimit },
				},
			},
			dev: { outboundService: { type: 'fetcher', handler: outboundHandler } },
		}, ...extraWorkers],
	});
}

/** Parse JSON events emitted by the Worker's structured logger from Miniflare structured logs. */
function parseStructuredEvents(logs) {
	const events = [];
	for (const entry of logs) {
		const text = typeof entry === 'string' ? entry : typeof entry?.message === 'string' ? entry.message : '';
		try {
			const parsed = JSON.parse(text);
			if (parsed && typeof parsed.event === 'string') events.push(parsed);
		} catch {
			// Ignore non-JSON runtime log lines.
		}
	}
	return events;
}

/** Wait briefly for workerd's stdout/stderr structured-log pipe to flush a matching event. */
async function waitForEvent(logs, predicate, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const match = parseStructuredEvents(logs).find(predicate);
		if (match) return match;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	return parseStructuredEvents(logs).find(predicate);
}

test('runs consent, Google OIDC, OAuth PKCE, scopes, TTL, private-use redirects, and authenticated forwarding in workerd', async t => {
	const { privateKey, publicKey } = await generateKeyPair('RS256');
	const jwk = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256' };
	let googleNonce;
	let googleChallenge;
	let email = 'allowed@example.com';
	let tokenMode = 'ok';
	let sidecarCalls = 0;
	const logs = [];

	const runtime = createRuntime({
		// This synthetic browser flow exercises each OAuth route several times for one IP.
		rateLimit: { limit: 100, period: 60 },
		onStructuredLog: entry => logs.push(entry),
		sidecarHandler: async request => {
			const url = new URL(request.url);
			assert.equal(url.href, 'http://localhost:41191/mcp');
			assert.equal(request.headers.get('Authorization'), 'Bearer test-sidecar-secret');
			assert.equal(request.headers.get('Mcp-Method'), 'tools/list');
			assert.equal(request.headers.get('MCP-Protocol-Version'), '2026-07-28');
			assert.equal(request.headers.has('Cookie'), false);
			sidecarCalls += 1;
			return Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
		},
		outboundHandler: async request => {
			const url = new URL(request.url);
			if (url.href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
			if (url.href === 'https://oauth2.googleapis.com/token') {
				if (tokenMode === 'throw') throw new TypeError('simulated Google token network outage');
				if (tokenMode === 'http_400') return Response.json({ error: 'invalid_grant' }, { status: 400 });
				if (tokenMode === 'http_503') return new Response('unavailable', { status: 503 });
				if (tokenMode === 'missing_id_token') return Response.json({ access_token: 'unused' });
				if (tokenMode === 'invalid_id_token') return Response.json({ id_token: 'not-a-jwt' });
				const form = new URLSearchParams(await request.text());
				assert.equal(form.get('client_secret'), 'test-google-secret');
				assert.equal(form.get('redirect_uri'), `${PUBLIC_URL}/oauth/google/callback`);
				assert.equal(await challenge(form.get('code_verifier')), googleChallenge);
				const idToken = await new SignJWT({ email, email_verified: true, nonce: googleNonce })
					.setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer('https://accounts.google.com')
					.setAudience(CLIENT_ID).setSubject('test-google-subject').setIssuedAt().setExpirationTime('5m').sign(privateKey);
				return Response.json({ id_token: idToken });
			}
			throw new Error(`Unexpected public HTTP request: ${url.href}`);
		},
	});
	t.after(() => runtime.dispose());

	const oauthKv = await runtime.getKVNamespace('OAUTH_KV');
	const send = (path, init) => runtime.dispatchFetch(`${PUBLIC_URL}${path}`, { redirect: 'manual', ...init });

	// Discovery metadata and 401 challenge advertise the required `mcp` scope.
	const asMetadata = await (await send('/.well-known/oauth-authorization-server')).json();
	assert.equal(asMetadata.issuer, PUBLIC_URL);
	assert.deepEqual(asMetadata.scopes_supported, ['mcp']);
	assert.deepEqual(asMetadata.protected_resources, [`${PUBLIC_URL}/mcp`, `${PUBLIC_URL}/mcp/personal`]);
	const prMetadata = await (await send('/.well-known/oauth-protected-resource/mcp')).json();
	assert.equal(prMetadata.resource, `${PUBLIC_URL}/mcp`);
	assert.equal(prMetadata.resource_name, 'Joplin MCP');
	assert.deepEqual(prMetadata.scopes_supported, ['mcp']);
	const unauthenticated = await send('/mcp', { method: 'POST', body: '{}' });
	assert.equal(unauthenticated.status, 401);
	assert.match(unauthenticated.headers.get('WWW-Authenticate'), /resource_metadata=/);
	assert.match(unauthenticated.headers.get('WWW-Authenticate'), /scope="mcp"/);
	assert.equal(sidecarCalls, 0);

	// DCR client registration TTL aligns with 365-day refresh grants.
	const registered = await send('/register', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			client_name: '<Example MCP client>',
			redirect_uris: ['https://client.example.test/callback'],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
		}),
	});
	assert.equal(registered.status, 201, await registered.clone().text());
	const client = await registered.json();
	const storedClient = await oauthKv.get(`client:${client.client_id}`, { type: 'json' });
	const regNow = Math.floor(Date.now() / 1000);
	const expectedClientTtlSeconds = 2 * REFRESH_TOKEN_TTL_SECONDS;
	assert.ok(storedClient.registrationExpiresAt >= regNow + expectedClientTtlSeconds - 5);
	assert.ok(storedClient.registrationExpiresAt <= regNow + expectedClientTtlSeconds + 5);

	// Reject system and network URI handlers while retaining common app callbacks.
	for (const redirectUri of ['ftp://example/cb', 'ms-msdt:/x']) {
		const rejected = await send('/register', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: 'none',
				grant_types: ['authorization_code'],
				response_types: ['code'],
			}),
		});
		assert.equal(rejected.status, 400);
		assert.equal((await rejected.json()).error, 'invalid_redirect_uri');
	}

	// Private-use OS URI scheme redirect (RFC 8252) and loopback warning copy on consent.
	const nativeReg = await send('/register', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			client_name: 'Native MCP App',
			redirect_uris: ['com.example.mcp:/oauth/callback', 'cursor://callback', 'evilapp://claude.ai/callback', 'http://127.0.0.1:8787/callback'],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
		}),
	});
	assert.equal(nativeReg.status, 201, await nativeReg.clone().text());
	const nativeClient = await nativeReg.json();
	assert.ok(nativeClient.redirect_uris.includes('cursor://callback'));
	const verifier = 'a'.repeat(43);
	const codeChallenge = await challenge(verifier);
	const nativePage = await send(`/authorize?${new URLSearchParams({
		client_id: nativeClient.client_id,
		redirect_uri: 'com.example.mcp:/oauth/callback',
		response_type: 'code',
		state: 'native-state',
		scope: 'mcp',
		resource: `${PUBLIC_URL}/mcp`,
		code_challenge: codeChallenge,
		code_challenge_method: 'S256',
	})}`);
	assert.equal(nativePage.status, 200, await nativePage.clone().text());
	const nativeHtml = await nativePage.text();
	assert.match(nativeHtml, /<strong>com\.example\.mcp:\/oauth\/callback<\/strong>/);
	assert.match(nativeHtml, /custom app URI on this device/);
	assert.equal(nativePage.headers.get('X-Content-Type-Options'), 'nosniff');
	assert.equal(nativePage.headers.get('Referrer-Policy'), 'no-referrer');
	assert.equal(nativePage.headers.get('Content-Security-Policy'), "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");

	// Authority-style custom schemes must display their full URI so they cannot spoof HTTPS domains.
	const authoritySchemePage = await send(`/authorize?${new URLSearchParams({
		client_id: nativeClient.client_id,
		redirect_uri: 'evilapp://claude.ai/callback',
		response_type: 'code',
		state: 'authority-scheme-state',
		scope: 'mcp',
		resource: `${PUBLIC_URL}/mcp`,
		code_challenge: codeChallenge,
		code_challenge_method: 'S256',
	})}`);
	assert.equal(authoritySchemePage.status, 200, await authoritySchemePage.clone().text());
	const authoritySchemeHtml = await authoritySchemePage.text();
	assert.match(authoritySchemeHtml, /<strong>evilapp:\/\/claude\.ai\/callback<\/strong>/);
	assert.match(authoritySchemeHtml, /custom app URI on this device/);

	const loopbackPage = await send(`/authorize?${new URLSearchParams({
		client_id: nativeClient.client_id,
		redirect_uri: 'http://127.0.0.1:8787/callback',
		response_type: 'code',
		state: 'loopback-state',
		resource: `${PUBLIC_URL}/mcp`,
		code_challenge: codeChallenge,
		code_challenge_method: 'S256',
	})}`);
	assert.equal(loopbackPage.status, 200, await loopbackPage.clone().text());
	const loopbackHtml = await loopbackPage.text();
	assert.match(loopbackHtml, /any process on this device could receive the callback/);
	assert.match(loopbackHtml, /<p>Permissions: mcp<\/p>/);

	// Spoofed/arbitrary scope is rejected with invalid_scope redirect.
	const spoofedScope = await send(`/authorize?${new URLSearchParams({
		client_id: client.client_id,
		redirect_uri: 'https://client.example.test/callback',
		response_type: 'code',
		state: 'spoofed-scope-state',
		scope: 'read_only',
		resource: `${PUBLIC_URL}/mcp`,
		code_challenge: codeChallenge,
		code_challenge_method: 'S256',
	})}`);
	assert.equal(spoofedScope.status, 302);
	const spoofedDest = new URL(spoofedScope.headers.get('Location'));
	assert.equal(spoofedDest.origin, 'https://client.example.test');
	assert.equal(spoofedDest.searchParams.get('error'), 'invalid_scope');
	assert.equal(spoofedDest.searchParams.get('state'), 'spoofed-scope-state');
	assert.equal(spoofedDest.searchParams.get('iss'), PUBLIC_URL);

	// Authorize without scope param: consent still displays `mcp` and grants `['mcp']`.
	const authParams = new URLSearchParams({
		client_id: client.client_id,
		redirect_uri: 'https://client.example.test/callback',
		response_type: 'code',
		state: 'original-mcp-state',
		resource: `${PUBLIC_URL}/mcp`,
		code_challenge: codeChallenge,
		code_challenge_method: 'S256',
	});

	/** Begin a fresh browser-bound consent transaction. */
	async function beginConsent() {
		const page = await send(`/authorize?${authParams}`);
		assert.equal(page.status, 200, await page.clone().text());
		const html = await page.text();
		assert.match(html, /&lt;Example MCP client&gt;/);
		assert.match(html, /<p>Permissions: mcp<\/p>/);
		const handle = html.match(/name="handle" value="([^"]+)"/)[1];
		return { handle, consentCookie: cookie(page, '__Host-oauth-consent-') };
	}

	/** Approve a fresh browser-bound consent transaction and return Google callback state + cookie. */
	async function approve() {
		const { handle, consentCookie } = await beginConsent();
		const body = new URLSearchParams({ handle, decision: 'approve' });
		const stolen = await send('/authorize', { method: 'POST', body });
		assert.equal(stolen.status, 400);
		const approved = await send('/authorize', { method: 'POST', body, headers: { Cookie: consentCookie } });
		assert.equal(approved.status, 302, await approved.clone().text());
		const google = new URL(approved.headers.get('Location'));
		assert.equal(google.origin, 'https://accounts.google.com');
		assert.equal(google.searchParams.get('code_challenge_method'), 'S256');
		assert.equal(google.searchParams.get('prompt'), 'select_account');
		assert.equal(google.searchParams.has('login_hint'), false);
		googleNonce = google.searchParams.get('nonce');
		googleChallenge = google.searchParams.get('code_challenge');
		return { state: google.searchParams.get('state'), cookie: cookie(approved, '__Host-oauth-upstream-') };
	}

	// Consent POST guards: non-form, missing handle, invalid decision, and explicit denial.
	const nonFormConsent = await send('/authorize', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ handle: 'abc', decision: 'approve' }),
	});
	assert.equal(nonFormConsent.status, 415);

	const missingHandle = await send('/authorize', {
		method: 'POST',
		body: new URLSearchParams({ decision: 'approve' }),
	});
	assert.equal(missingHandle.status, 400);

	const denySession = await beginConsent();
	const invalidDecision = await send('/authorize', {
		method: 'POST',
		body: new URLSearchParams({ handle: denySession.handle, decision: 'maybe' }),
		headers: { Cookie: denySession.consentCookie },
	});
	assert.equal(invalidDecision.status, 400);

	const deniedConsent = await send('/authorize', {
		method: 'POST',
		body: new URLSearchParams({ handle: denySession.handle, decision: 'deny' }),
		headers: { Cookie: denySession.consentCookie },
	});
	assert.equal(deniedConsent.status, 302);
	const deniedConsentDest = new URL(deniedConsent.headers.get('Location'));
	assert.equal(deniedConsentDest.searchParams.get('error'), 'access_denied');
	assert.equal(deniedConsentDest.searchParams.get('state'), 'original-mcp-state');
	assert.equal(deniedConsentDest.searchParams.get('iss'), PUBLIC_URL);

	// Full authorization, token exchange, 365-day sliding refresh, and MCP forwarding.
	const upstream = await approve();
	const callback = `/oauth/google/callback?${new URLSearchParams({ code: 'google-code', state: upstream.state })}`;
	assert.equal((await send(callback)).status, 400);
	const signedIn = await send(callback, { headers: { Cookie: upstream.cookie } });
	assert.equal(signedIn.status, 302, await signedIn.clone().text());
	const destination = new URL(signedIn.headers.get('Location'));
	assert.equal(destination.origin, 'https://client.example.test');
	assert.equal(destination.searchParams.get('state'), 'original-mcp-state');
	assert.equal(destination.searchParams.get('iss'), PUBLIC_URL);
	assert.ok(destination.searchParams.get('code'));
	assert.equal((await send(callback, { headers: { Cookie: upstream.cookie } })).status, 400);

	const token = await send('/token', {
		method: 'POST',
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			client_id: client.client_id,
			code: destination.searchParams.get('code'),
			code_verifier: verifier,
			redirect_uri: 'https://client.example.test/callback',
			resource: `${PUBLIC_URL}/mcp`,
		}),
	});
	assert.equal(token.status, 200, await token.clone().text());
	const credentials = await token.json();
	assert.ok(credentials.access_token);
	assert.equal(credentials.expires_in, 24 * 60 * 60);
	assert.equal(credentials.scope, 'mcp');
	assert.ok(credentials.refresh_token);
	const [userId, grantId] = credentials.refresh_token.split(':');
	const grantKey = `grant:${userId}:${grantId}`;
	const initialGrant = await oauthKv.get(grantKey, { type: 'json' });
	assert.deepEqual(initialGrant.scope, ['mcp']);
	const initialNow = Math.floor(Date.now() / 1000);
	assert.ok(initialGrant.expiresAt >= initialNow + REFRESH_TOKEN_TTL_SECONDS - 2);
	assert.ok(initialGrant.expiresAt <= initialNow + REFRESH_TOKEN_TTL_SECONDS);

	// Model an existing unexpired grant from before the policy change; its next refresh slides it forward.
	const oldGrantExpiry = Math.floor(Date.now() / 1000) + 30 * DAY_SECONDS;
	await oauthKv.put(grantKey, JSON.stringify({ ...initialGrant, expiresAt: oldGrantExpiry }), { expirationTtl: 30 * DAY_SECONDS });
	const refreshed = await send('/token', {
		method: 'POST',
		body: new URLSearchParams({
			grant_type: 'refresh_token',
			client_id: client.client_id,
			refresh_token: credentials.refresh_token,
			resource: `${PUBLIC_URL}/mcp`,
		}),
	});
	assert.equal(refreshed.status, 200, await refreshed.clone().text());
	const refreshedCredentials = await refreshed.json();
	assert.ok(refreshedCredentials.access_token);
	assert.equal(refreshedCredentials.expires_in, 24 * 60 * 60);
	assert.equal(refreshedCredentials.scope, 'mcp');
	assert.ok(refreshedCredentials.refresh_token);
	assert.notEqual(refreshedCredentials.refresh_token, credentials.refresh_token);
	const refreshedGrant = await oauthKv.get(grantKey, { type: 'json' });
	const refreshedNow = Math.floor(Date.now() / 1000);
	assert.ok(refreshedGrant.expiresAt >= refreshedNow + REFRESH_TOKEN_TTL_SECONDS - 2);
	assert.ok(refreshedGrant.expiresAt <= refreshedNow + REFRESH_TOKEN_TTL_SECONDS);
	assert.ok(refreshedGrant.expiresAt > oldGrantExpiry);

	const result = await send('/mcp', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${refreshedCredentials.access_token}`,
			'Content-Type': 'application/json',
			'MCP-Protocol-Version': '2026-07-28',
			'Mcp-Method': 'tools/list',
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
	});
	assert.equal(result.status, 200);
	assert.deepEqual(await result.json(), { jsonrpc: '2.0', id: 1, result: { tools: [] } });
	assert.equal(sidecarCalls, 1);

	// Token lacking `mcp` scope receives 403 insufficient_scope with WWW-Authenticate challenge.
	const tokenKeys = (await oauthKv.list({ prefix: `token:${userId}:${grantId}:` })).keys;
	assert.ok(tokenKeys.length >= 1);
	for (const key of tokenKeys) {
		const record = await oauthKv.get(key.name, { type: 'json' });
		await oauthKv.put(key.name, JSON.stringify({ ...record, scope: [], grant: { ...record.grant, scope: [] } }));
	}
	const insufficient = await send('/mcp', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${refreshedCredentials.access_token}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
	});
	assert.equal(insufficient.status, 403);
	assert.match(insufficient.headers.get('WWW-Authenticate'), /error="insufficient_scope"/);
	assert.match(insufficient.headers.get('WWW-Authenticate'), /scope="mcp"/);
	assert.equal(sidecarCalls, 1);

	// Disallowed Google account during callback.
	email = 'someone-else@example.com';
	const deniedUpstream = await approve();
	const denied = await send(`/oauth/google/callback?${new URLSearchParams({ code: 'another-google-code', state: deniedUpstream.state })}`,
		{ headers: { Cookie: deniedUpstream.cookie } });
	const deniedDestination = new URL(denied.headers.get('Location'));
	assert.equal(deniedDestination.searchParams.get('error'), 'access_denied');
	assert.equal(deniedDestination.searchParams.has('code'), false);

	// Google callback failure paths.
	email = 'allowed@example.com';
	const errParamFlow = await approve();
	const errParamResp = await send(`/oauth/google/callback?${new URLSearchParams({ error: 'access_denied', state: errParamFlow.state })}`,
		{ headers: { Cookie: errParamFlow.cookie } });
	assert.equal(errParamResp.status, 302);
	assert.equal(new URL(errParamResp.headers.get('Location')).searchParams.get('error'), 'access_denied');

	const missingCodeFlow = await approve();
	const missingCodeResp = await send(`/oauth/google/callback?${new URLSearchParams({ state: missingCodeFlow.state })}`,
		{ headers: { Cookie: missingCodeFlow.cookie } });
	assert.equal(missingCodeResp.status, 400);

	tokenMode = 'throw';
	const throwFlow = await approve();
	const throwResp = await send(`/oauth/google/callback?${new URLSearchParams({ code: 'c1', state: throwFlow.state })}`,
		{ headers: { Cookie: throwFlow.cookie } });
	assert.equal(throwResp.status, 502);

	tokenMode = 'http_400';
	const http400Flow = await approve();
	const http400Resp = await send(`/oauth/google/callback?${new URLSearchParams({ code: 'c2', state: http400Flow.state })}`,
		{ headers: { Cookie: http400Flow.cookie } });
	assert.equal(http400Resp.status, 400);

	tokenMode = 'http_503';
	const http503Flow = await approve();
	const http503Resp = await send(`/oauth/google/callback?${new URLSearchParams({ code: 'c3', state: http503Flow.state })}`,
		{ headers: { Cookie: http503Flow.cookie } });
	assert.equal(http503Resp.status, 502);

	tokenMode = 'missing_id_token';
	const missingIdFlow = await approve();
	const missingIdResp = await send(`/oauth/google/callback?${new URLSearchParams({ code: 'c4', state: missingIdFlow.state })}`,
		{ headers: { Cookie: missingIdFlow.cookie } });
	assert.equal(missingIdResp.status, 302);
	assert.equal(new URL(missingIdResp.headers.get('Location')).searchParams.get('error'), 'access_denied');

	tokenMode = 'invalid_id_token';
	const invalidIdFlow = await approve();
	const invalidIdResp = await send(`/oauth/google/callback?${new URLSearchParams({ code: 'c5', state: invalidIdFlow.state })}`,
		{ headers: { Cookie: invalidIdFlow.cookie } });
	assert.equal(invalidIdResp.status, 302);
	assert.equal(new URL(invalidIdResp.headers.get('Location')).searchParams.get('error'), 'access_denied');

	assert.ok(await waitForEvent(logs, event => event.event === 'google_token_exchange_rejected' && event.status === 400));
	assert.ok(await waitForEvent(logs, event => event.event === 'google_token_exchange_rejected' && event.status === 503));
	assert.equal(sidecarCalls, 1);
});

test('enforces registration guards, canonical origin isolation, rate limits, and fail-closed config', async t => {
	const runtime = createRuntime({ rateLimit: { limit: 2, period: 60 } });
	t.after(() => runtime.dispose());
	const nonCanonicalPublicOrigin = PUBLIC_URL.replace('https:', 'http:');
	for (const url of [
		`${nonCanonicalPublicOrigin}/token`,
		`${nonCanonicalPublicOrigin}/authorize`,
		'https://other-host.example.com/authorize',
	]) {
		const rejected = await runtime.dispatchFetch(url);
		assert.equal(rejected.status, 404);
	}

	// Non-canonical origin requests to /register return 404 without consuming rate-limit quota.
	for (let i = 0; i < 4; i += 1) {
		const offOrigin = await runtime.dispatchFetch('https://other-host.example.com/register', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.10' },
			body: JSON.stringify({ redirect_uris: ['https://client.example.test/callback'] }),
		});
		assert.equal(offOrigin.status, 404);
	}

	const browserOrigin = 'https://inspector.example.test';
	const nonJson = await runtime.dispatchFetch(`${PUBLIC_URL}/register`, {
		method: 'POST',
		headers: {
			'Content-Type': 'text/plain',
			Origin: browserOrigin,
			'CF-Connecting-IP': '198.51.100.10',
		},
		body: 'not json',
	});
	assert.equal(nonJson.status, 415);
	assert.equal(nonJson.headers.get('Cache-Control'), 'no-store');
	assert.equal(nonJson.headers.get('X-Content-Type-Options'), 'nosniff');
	assert.equal(nonJson.headers.get('Access-Control-Allow-Origin'), browserOrigin);
	assert.equal(nonJson.headers.get('Vary'), 'Origin');

	const tooLarge = await runtime.dispatchFetch(`${PUBLIC_URL}/register`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Origin: browserOrigin,
			'CF-Connecting-IP': '198.51.100.10',
		},
		body: JSON.stringify({ client_name: 'x'.repeat(17_000), redirect_uris: ['https://client.example.test/callback'] }),
	});
	assert.equal(tooLarge.status, 413);
	assert.equal(tooLarge.headers.get('Cache-Control'), 'no-store');
	assert.equal(tooLarge.headers.get('X-Content-Type-Options'), 'nosniff');
	assert.equal(tooLarge.headers.get('Access-Control-Allow-Origin'), browserOrigin);
	assert.equal(tooLarge.headers.get('Vary'), 'Origin');

	// Third canonical POST from the same IP hits the 2-per-period rate limit.
	const rateLimited = await runtime.dispatchFetch(`${PUBLIC_URL}/register`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Origin: browserOrigin,
			'CF-Connecting-IP': '198.51.100.10',
		},
		body: JSON.stringify({ redirect_uris: ['https://client.example.test/callback'] }),
	});
	assert.equal(rateLimited.status, 429);
	assert.equal(rateLimited.headers.get('Retry-After'), '60');
	assert.equal(rateLimited.headers.get('Cache-Control'), 'no-store');
	assert.equal(rateLimited.headers.get('X-Content-Type-Options'), 'nosniff');
	assert.equal(rateLimited.headers.get('Access-Control-Allow-Origin'), browserOrigin);
	assert.equal(rateLimited.headers.get('Vary'), 'Origin');
	assert.equal(rateLimited.headers.get('Access-Control-Expose-Headers'), 'Retry-After');

	// Missing required secrets and invalid multi-account config fail closed with 503 and secret-free logs.
	const configLogs = [];
	const misconfigured = createRuntime({
		onStructuredLog: entry => configLogs.push(entry),
		variables: { JOPLIN_MCP_BEARER_TOKENS: '   ' },
	});
	t.after(() => misconfigured.dispose());
	const unavailable = await misconfigured.dispatchFetch(`${PUBLIC_URL}/.well-known/oauth-authorization-server`);
	assert.equal(unavailable.status, 503);
	assert.equal(await unavailable.text(), 'Service unavailable.');
	assert.equal(unavailable.headers.get('Cache-Control'), 'no-store');
	assert.equal(unavailable.headers.get('X-Content-Type-Options'), 'nosniff');
	assert.ok(await waitForEvent(configLogs, event => event.event === 'worker_config_invalid' && event.reason === 'missing_bearer_tokens'));

	const whitespaceLogs = [];
	const whitespaceToken = createRuntime({
		onStructuredLog: entry => whitespaceLogs.push(entry),
		bearerTokens: { personal: 'token with whitespace' },
	});
	t.after(() => whitespaceToken.dispose());
	const whitespaceUnavailable = await whitespaceToken.dispatchFetch(`${PUBLIC_URL}/.well-known/oauth-authorization-server`);
	assert.equal(whitespaceUnavailable.status, 503);
	const wsEvent = await waitForEvent(whitespaceLogs, event => event.event === 'worker_config_invalid' && event.reason === 'invalid_bearer_token');
	assert.ok(wsEvent);
	assert.doesNotMatch(JSON.stringify(wsEvent), /token with whitespace|allowed@example\.com/);

	const missingBindingLogs = [];
	const missingBinding = createRuntime({
		onStructuredLog: entry => missingBindingLogs.push(entry),
		accounts: [{ id: 'personal', email: 'allowed@example.com', binding: 'JOPLIN_MCP_MISSING', port: 41191 }],
	});
	t.after(() => missingBinding.dispose());
	assert.equal((await missingBinding.dispatchFetch(`${PUBLIC_URL}/.well-known/oauth-authorization-server`)).status, 503);
	assert.ok(await waitForEvent(missingBindingLogs, event => event.event === 'worker_config_invalid' && event.reason === 'missing_account_binding'));
});

test('rate limits authorization and token routes by client IP', async t => {
	const runtime = createRuntime({ rateLimit: { limit: 1, period: 60 } });
	t.after(() => runtime.dispose());
	const requests = [
		['/authorize', { headers: { 'CF-Connecting-IP': '198.51.100.20' } }],
		['/token', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/x-www-form-urlencoded',
				'CF-Connecting-IP': '198.51.100.20',
			},
			body: new URLSearchParams(),
		}],
	];
	for (const [path, init] of requests) {
		const first = await runtime.dispatchFetch(`${PUBLIC_URL}${path}`, init);
		assert.notEqual(first.status, 429);
		const limited = await runtime.dispatchFetch(`${PUBLIC_URL}${path}`, init);
		assert.equal(limited.status, 429);
		assert.equal(limited.headers.get('Retry-After'), '60');
	}
});

test('handles JWKS outages, per-request email revocation, upstream 401->502, and real workerd stack frames', async t => {
	const { privateKey, publicKey } = await generateKeyPair('RS256');
	const jwk = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256' };

	// 1. Google JWKS outage returns 502 (not access_denied) and logs google_jwks_unavailable.
	let jwksOutageNonce;
	const jwksLogs = [];
	const jwksOutageRuntime = createRuntime({
		onStructuredLog: entry => jwksLogs.push(entry),
		outboundHandler: async request => {
			const url = new URL(request.url);
			if (url.href === 'https://www.googleapis.com/oauth2/v3/certs') {
				return new Response('jwks unavailable', { status: 503 });
			}
			if (url.href === 'https://oauth2.googleapis.com/token') {
				const idToken = await new SignJWT({ email: 'allowed@example.com', email_verified: true, nonce: jwksOutageNonce })
					.setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer('https://accounts.google.com')
					.setAudience(CLIENT_ID).setSubject('test-google-subject').setIssuedAt().setExpirationTime('5m').sign(privateKey);
				return Response.json({ id_token: idToken });
			}
			throw new Error(`Unexpected public HTTP request: ${url.href}`);
		},
	});
	t.after(() => jwksOutageRuntime.dispose());
	const sendJwks = (path, init) => jwksOutageRuntime.dispatchFetch(`${PUBLIC_URL}${path}`, { redirect: 'manual', ...init });
	const jwksClient = await (await sendJwks('/register', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			redirect_uris: ['https://client.example.test/callback'],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code'],
			response_types: ['code'],
		}),
	})).json();
	const verifier = 'b'.repeat(43);
	const consentPage = await sendJwks(`/authorize?${new URLSearchParams({
		client_id: jwksClient.client_id,
		redirect_uri: 'https://client.example.test/callback',
		response_type: 'code',
		state: 'jwks-state',
		scope: 'mcp',
		resource: `${PUBLIC_URL}/mcp`,
		code_challenge: await challenge(verifier),
		code_challenge_method: 'S256',
	})}`);
	const jwksHandle = (await consentPage.text()).match(/name="handle" value="([^"]+)"/)[1];
	const approvedJwks = await sendJwks('/authorize', {
		method: 'POST',
		body: new URLSearchParams({ handle: jwksHandle, decision: 'approve' }),
		headers: { Cookie: cookie(consentPage, '__Host-oauth-consent-') },
	});
	const googleJwksUrl = new URL(approvedJwks.headers.get('Location'));
	jwksOutageNonce = googleJwksUrl.searchParams.get('nonce');
	const jwksCallback = await sendJwks(`/oauth/google/callback?${new URLSearchParams({ code: 'jwks-code', state: googleJwksUrl.searchParams.get('state') })}`, {
		headers: { Cookie: cookie(approvedJwks, '__Host-oauth-upstream-') },
	});
	assert.equal(jwksCallback.status, 502);
	assert.ok(await waitForEvent(jwksLogs, event => event.event === 'google_jwks_unavailable'));

	// 2. Real workerd JOPLIN_MCP transport failure logs non-empty sanitized stack frames; upstream 401 -> 502; per-request email revocation -> 403.
	let nonce;
	const forwardLogs = [];
	const runtime = createRuntime({
		onStructuredLog: entry => forwardLogs.push(entry),
		// Bind a real workerd auxiliary worker so throwing rejects JOPLIN_MCP.fetch() in workerd instead of Miniflare's Node HTTP 500 bridge.
		sidecarBinding: { type: 'worker', worker: 'joplin-sidecar' },
		extraWorkers: [{
			config: {
				name: 'joplin-sidecar',
				compatibilityDate: '2026-10-21',
				manifest: {
					mainModule: 'sidecar.js',
					modules: {
						'sidecar.js': {
							type: 'esm',
							contents: `export default {
								async fetch(request) {
									const body = await request.json();
									if (body.mode === '401') return new Response('unauthorized sidecar', { status: 401 });
									throw new Error('simulated vpc transport failure');
								},
							};`,
						},
					},
				},
			},
		}],
		outboundHandler: async request => {
			const url = new URL(request.url);
			if (url.href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
			if (url.href === 'https://oauth2.googleapis.com/token') {
				const idToken = await new SignJWT({ email: 'allowed@example.com', email_verified: true, nonce })
					.setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer('https://accounts.google.com')
					.setAudience(CLIENT_ID).setSubject('test-google-subject').setIssuedAt().setExpirationTime('5m').sign(privateKey);
				return Response.json({ id_token: idToken });
			}
			throw new Error(`Unexpected public HTTP request: ${url.href}`);
		},
	});
	t.after(() => runtime.dispose());
	const send = (path, init) => runtime.dispatchFetch(`${PUBLIC_URL}${path}`, { redirect: 'manual', ...init });
	const client = await (await send('/register', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			redirect_uris: ['https://client.example.test/callback'],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
		}),
	})).json();
	const page = await send(`/authorize?${new URLSearchParams({
		client_id: client.client_id,
		redirect_uri: 'https://client.example.test/callback',
		response_type: 'code',
		state: 'fwd-state',
		scope: 'mcp',
		resource: `${PUBLIC_URL}/mcp`,
		code_challenge: await challenge(verifier),
		code_challenge_method: 'S256',
	})}`);
	const handle = (await page.text()).match(/name="handle" value="([^"]+)"/)[1];
	const approved = await send('/authorize', {
		method: 'POST',
		body: new URLSearchParams({ handle, decision: 'approve' }),
		headers: { Cookie: cookie(page, '__Host-oauth-consent-') },
	});
	const googleUrl = new URL(approved.headers.get('Location'));
	nonce = googleUrl.searchParams.get('nonce');
	const signedIn = await send(`/oauth/google/callback?${new URLSearchParams({ code: 'fwd-code', state: googleUrl.searchParams.get('state') })}`, {
		headers: { Cookie: cookie(approved, '__Host-oauth-upstream-') },
	});
	const authCode = new URL(signedIn.headers.get('Location')).searchParams.get('code');
	const credentials = await (await send('/token', {
		method: 'POST',
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			client_id: client.client_id,
			code: authCode,
			code_verifier: verifier,
			redirect_uri: 'https://client.example.test/callback',
			resource: `${PUBLIC_URL}/mcp`,
		}),
	})).json();
	assert.ok(credentials.refresh_token);

	const upstream401 = await send('/mcp', {
		method: 'POST',
		headers: { Authorization: `Bearer ${credentials.access_token}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ mode: '401' }),
	});
	assert.equal(upstream401.status, 502);
	assert.deepEqual(await upstream401.json(), { error: 'upstream_unavailable' });

	const transportFailure = await send('/mcp', {
		method: 'POST',
		headers: { Authorization: `Bearer ${credentials.access_token}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({ mode: 'throw' }),
	});
	assert.equal(transportFailure.status, 502);
	assert.deepEqual(await transportFailure.json(), { error: 'upstream_unavailable' });

	assert.ok(await waitForEvent(forwardLogs, event => event.event === 'mcp_forwarding_failure' && event.layer === 'upstream_http' && event.status === 401 && event.account_id === 'personal'));
	const transportEvent = await waitForEvent(forwardLogs, event => event.event === 'mcp_forwarding_failure' && event.layer === 'vpc_service_binding' && event.account_id === 'personal');
	assert.ok(transportEvent, 'Expected vpc_service_binding failure log');
	assert.ok(Array.isArray(transportEvent.error?.stack) && transportEvent.error.stack.length > 0, `Expected non-empty workerd stack frames, got: ${JSON.stringify(transportEvent)}`);
	assert.equal(transportEvent.error?.message, undefined);

	// Per-request account email revocation rejects an already-issued token with 403 (even before scope check).
	const revokedRuntime = createRuntime({
		accounts: [{ id: 'personal', email: 'someone-else@example.com', binding: 'JOPLIN_MCP', port: 41191 }],
	});
	t.after(() => revokedRuntime.dispose());
	const sourceKv = await runtime.getKVNamespace('OAUTH_KV');
	const targetKv = await revokedRuntime.getKVNamespace('OAUTH_KV');
	for (const { name } of (await sourceKv.list()).keys) {
		const value = await sourceKv.get(name);
		if (value !== null) await targetKv.put(name, value);
	}
	const revoked = await revokedRuntime.dispatchFetch(`${PUBLIC_URL}/mcp`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${credentials.access_token}`, 'Content-Type': 'application/json' },
		body: '{}',
	});
	assert.equal(revoked.status, 403);
	assert.equal(revoked.headers.get('Cache-Control'), 'no-store');
	assert.equal(revoked.headers.get('X-Content-Type-Options'), 'nosniff');

	// Strip scope on the token record: authorization denial (403 plain) must still win over insufficient_scope.
	const [userId, grantId] = credentials.refresh_token.split(':');
	for (const { name } of (await targetKv.list({ prefix: `token:${userId}:${grantId}:` })).keys) {
		const record = await targetKv.get(name, { type: 'json' });
		await targetKv.put(name, JSON.stringify({ ...record, scope: [], grant: { ...record.grant, scope: [] } }));
	}
	const revokedNoScope = await revokedRuntime.dispatchFetch(`${PUBLIC_URL}/mcp`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${credentials.access_token}`, 'Content-Type': 'application/json' },
		body: '{}',
	});
	assert.equal(revokedNoScope.status, 403);
	assert.equal(await revokedNoScope.text(), 'Access denied.');
	assert.equal(revokedNoScope.headers.get('WWW-Authenticate'), null);

	const revokedRefresh = await revokedRuntime.dispatchFetch(`${PUBLIC_URL}/token`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'refresh_token',
			client_id: client.client_id,
			refresh_token: credentials.refresh_token,
		}),
	});
	assert.equal(revokedRefresh.status, 400);
	const revokedRefreshError = await revokedRefresh.json();
	assert.equal(revokedRefreshError.error, 'invalid_grant');
	assert.equal(revokedRefreshError.error_description, 'Account is not authorized');

	const revokedAccess = await revokedRuntime.dispatchFetch(`${PUBLIC_URL}/mcp`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${credentials.access_token}`, 'Content-Type': 'application/json' },
		body: '{}',
	});
	assert.equal(revokedAccess.status, 401);
});

test('rejects dynamic registration when the daily pre-sign-in write budget is exhausted and skips budget on invalid input', async t => {
	const runtime = createRuntime({ rateLimit: { limit: 100, period: 60 } });
	t.after(() => runtime.dispose());
	const origin = 'https://client.example.test';

	// Malformed JSON and blocked redirect URI schemes must not burn daily write budget.
	const malformed = await runtime.dispatchFetch(`${PUBLIC_URL}/register`, {
		method: 'POST',
		headers: { Origin: origin, 'Content-Type': 'application/json' },
		body: '{not-json',
	});
	assert.equal(malformed.status, 400);
	const blockedScheme = await runtime.dispatchFetch(`${PUBLIC_URL}/register`, {
		method: 'POST',
		headers: { Origin: origin, 'Content-Type': 'application/json' },
		body: JSON.stringify({
			redirect_uris: ['ftp://example.test/cb'],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code'],
			response_types: ['code'],
		}),
	});
	assert.equal(blockedScheme.status, 400);
	assert.equal((await blockedScheme.json()).error, 'invalid_redirect_uri');

	const budget = await runtime.getDurableObjectNamespace('OAUTH_WRITE_BUDGET');
	const stub = budget.getByName('oauth-writes');
	// All 100 reservations remain available because malformed JSON and blocked schemes consumed 0.
	for (let reservation = 0; reservation < 100; reservation += 1) {
		assert.equal(await stub.reserve(), 0);
	}

	const response = await runtime.dispatchFetch(`${PUBLIC_URL}/register`, {
		method: 'POST',
		headers: { Origin: origin, 'Content-Type': 'application/json' },
		body: JSON.stringify({
			redirect_uris: [`${origin}/callback`],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code'],
			response_types: ['code'],
		}),
	});
	assert.equal(response.status, 429);
	assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
	assert.match(response.headers.get('Access-Control-Expose-Headers') ?? '', /Retry-After/i);
	assert.ok(Number(response.headers.get('Retry-After')) > 0);
	assert.equal((await response.json()).error, 'temporarily_unavailable');
});

// Mirrors @cloudflare/workers-oauth-provider@1.2.3 prop wrapping so tests can simulate legacy grants lacking clientName.
const OAUTH_WRAPPING_KEY_HMAC_KEY = new Uint8Array([
	34, 126, 38, 134, 141, 241, 225, 109, 128, 112, 234, 23, 151, 91, 71, 166,
	130, 24, 250, 135, 40, 174, 222, 133, 181, 29, 74, 217, 150, 202, 202, 67,
]);

/** Decrypt a stored token's props, optionally rewrite them, and return the original props. */
async function rewriteTokenProps(oauthKv, accessToken, userId, grantId, transform) {
	const [tokenKey] = (await oauthKv.list({ prefix: `token:${userId}:${grantId}:` })).keys;
	assert.ok(tokenKey, 'Expected stored access token record');
	const record = await oauthKv.get(tokenKey.name, { type: 'json' });
	const hmacKey = await crypto.subtle.importKey('raw', OAUTH_WRAPPING_KEY_HMAC_KEY, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const rawWrapping = await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(accessToken));
	const wrappingKey = await crypto.subtle.importKey('raw', rawWrapping, { name: 'AES-KW' }, false, ['unwrapKey']);
	const propsKey = await crypto.subtle.unwrapKey(
		'raw',
		Buffer.from(record.wrappedEncryptionKey, 'base64'),
		wrappingKey,
		{ name: 'AES-KW' },
		{ name: 'AES-GCM' },
		true,
		['encrypt', 'decrypt'],
	);
	const iv = new Uint8Array(12);
	const decrypted = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv },
		propsKey,
		Buffer.from(record.grant.encryptedProps, 'base64'),
	)));
	if (transform) {
		const updated = transform({ ...decrypted });
		const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, propsKey, new TextEncoder().encode(JSON.stringify(updated)));
		await oauthKv.put(tokenKey.name, JSON.stringify({
			...record,
			grant: { ...record.grant, encryptedProps: Buffer.from(encrypted).toString('base64') },
		}));
	}
	return decrypted;
}

test('forwards per-client attribution for new grants and cached fallback lookups for legacy grants', async t => {
	const { privateKey, publicKey } = await generateKeyPair('RS256');
	const jwk = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256' };
	let googleNonce;
	const seenHeaders = [];
	const logs = [];

	const runtime = createRuntime({
		rateLimit: { limit: 100, period: 60 },
		onStructuredLog: entry => logs.push(entry),
		sidecarHandler: async request => {
			seenHeaders.push(new Headers(request.headers));
			return Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
		},
		outboundHandler: async request => {
			const url = new URL(request.url);
			if (url.href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
			if (url.href === 'https://oauth2.googleapis.com/token') {
				const idToken = await new SignJWT({ email: 'allowed@example.com', email_verified: true, nonce: googleNonce })
					.setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer('https://accounts.google.com')
					.setAudience(CLIENT_ID).setSubject('test-google-subject').setIssuedAt().setExpirationTime('5m').sign(privateKey);
				return Response.json({ id_token: idToken });
			}
			throw new Error(`Unexpected public HTTP request: ${url.href}`);
		},
	});
	t.after(() => runtime.dispose());

	const oauthKv = await runtime.getKVNamespace('OAUTH_KV');
	const send = (path, init) => runtime.dispatchFetch(`${PUBLIC_URL}${path}`, { redirect: 'manual', ...init });

	/** Register, authorize, and exchange a code for one synthetic client. */
	async function issueToken(clientName) {
		const metadata = {
			...(clientName !== undefined ? { client_name: clientName } : {}),
			redirect_uris: ['https://client.example.test/callback'],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
		};
		const client = await (await send('/register', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(metadata),
		})).json();
		const verifier = 'c'.repeat(43);
		const page = await send(`/authorize?${new URLSearchParams({
			client_id: client.client_id,
			redirect_uri: 'https://client.example.test/callback',
			response_type: 'code',
			state: 'attr-state',
			scope: 'mcp',
			resource: `${PUBLIC_URL}/mcp`,
			code_challenge: await challenge(verifier),
			code_challenge_method: 'S256',
		})}`);
		const handle = (await page.text()).match(/name="handle" value="([^"]+)"/)[1];
		const approved = await send('/authorize', {
			method: 'POST',
			body: new URLSearchParams({ handle, decision: 'approve' }),
			headers: { Cookie: cookie(page, '__Host-oauth-consent-') },
		});
		const googleUrl = new URL(approved.headers.get('Location'));
		googleNonce = googleUrl.searchParams.get('nonce');
		const signedIn = await send(`/oauth/google/callback?${new URLSearchParams({ code: 'attr-code', state: googleUrl.searchParams.get('state') })}`, {
			headers: { Cookie: cookie(approved, '__Host-oauth-upstream-') },
		});
		const code = new URL(signedIn.headers.get('Location')).searchParams.get('code');
		const credentials = await (await send('/token', {
			method: 'POST',
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				client_id: client.client_id,
				code,
				code_verifier: verifier,
				redirect_uri: 'https://client.example.test/callback',
				resource: `${PUBLIC_URL}/mcp`,
			}),
		})).json();
		const [userId, grantId] = credentials.refresh_token.split(':');
		return { clientId: client.client_id, accessToken: credentials.access_token, userId, grantId };
	}

	/** Post one authenticated MCP call with optional extra headers. */
	async function callMcp(accessToken, extraHeaders = {}) {
		const response = await send('/mcp', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
				...extraHeaders,
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
		});
		assert.equal(response.status, 200);
		return seenHeaders.at(-1);
	}

	// 1. New named non-ASCII client persists clientName in props and skips KV lookup on /mcp.
	const nonAsciiName = 'Claude — 筆記 🤖™';
	const named = await issueToken(nonAsciiName);
	const namedProps = await rewriteTokenProps(oauthKv, named.accessToken, named.userId, named.grantId);
	assert.equal(namedProps.clientName, nonAsciiName);
	const storedNamed = await oauthKv.get(`client:${named.clientId}`, { type: 'json' });
	await oauthKv.put(`client:${named.clientId}`, JSON.stringify({ ...storedNamed, clientName: 'Changed In KV' }));
	const namedHeaders = await callMcp(named.accessToken, {
		'User-Agent': '  Claude-User/1.0\u00e9  ',
		'X-MCP-OAuth-Client-Id': 'spoofed-id',
		'X-MCP-OAuth-Client-Name': 'spoofed-name',
	});
	assert.equal(namedHeaders.get('x-mcp-oauth-client-id'), named.clientId);
	assert.equal(namedHeaders.get('x-mcp-oauth-client-name'), encodeURIComponent(nonAsciiName));
	assert.equal(namedHeaders.get('user-agent'), 'Claude-User/1.0');

	// 2. New nameless client persists explicit null in props and skips KV lookup on /mcp.
	const nameless = await issueToken(undefined);
	const namelessProps = await rewriteTokenProps(oauthKv, nameless.accessToken, nameless.userId, nameless.grantId);
	assert.equal(Object.hasOwn(namelessProps, 'clientName'), true);
	assert.equal(namelessProps.clientName, null);
	const storedNameless = await oauthKv.get(`client:${nameless.clientId}`, { type: 'json' });
	await oauthKv.put(`client:${nameless.clientId}`, JSON.stringify({ ...storedNameless, clientName: 'Added After Auth' }));
	const namelessHeaders = await callMcp(nameless.accessToken, { 'X-MCP-OAuth-Client-Name': 'spoofed-name' });
	assert.equal(namelessHeaders.get('x-mcp-oauth-client-id'), nameless.clientId);
	assert.equal(namelessHeaders.has('x-mcp-oauth-client-name'), false);

	// 3. Legacy grant without clientName falls back to lookupClient and caches positive hits.
	const legacyNamed = await issueToken('Legacy Client');
	await rewriteTokenProps(oauthKv, legacyNamed.accessToken, legacyNamed.userId, legacyNamed.grantId, props => {
		delete props.clientName;
		return props;
	});
	const legacyNamedFirst = await callMcp(legacyNamed.accessToken);
	assert.equal(legacyNamedFirst.get('x-mcp-oauth-client-name'), encodeURIComponent('Legacy Client'));
	const storedLegacyNamed = await oauthKv.get(`client:${legacyNamed.clientId}`, { type: 'json' });
	await oauthKv.put(`client:${legacyNamed.clientId}`, JSON.stringify({ ...storedLegacyNamed, clientName: 'Mutated After Cache' }));
	const legacyNamedSecond = await callMcp(legacyNamed.accessToken);
	assert.equal(legacyNamedSecond.get('x-mcp-oauth-client-name'), encodeURIComponent('Legacy Client'));

	// 4. Legacy nameless grant caches null negative hits via Map.has().
	const legacyNameless = await issueToken(undefined);
	await rewriteTokenProps(oauthKv, legacyNameless.accessToken, legacyNameless.userId, legacyNameless.grantId, props => {
		delete props.clientName;
		return props;
	});
	const legacyNamelessFirst = await callMcp(legacyNameless.accessToken);
	assert.equal(legacyNamelessFirst.has('x-mcp-oauth-client-name'), false);
	const storedLegacyNameless = await oauthKv.get(`client:${legacyNameless.clientId}`, { type: 'json' });
	await oauthKv.put(`client:${legacyNameless.clientId}`, JSON.stringify({ ...storedLegacyNameless, clientName: 'Added After Negative Cache' }));
	const legacyNamelessSecond = await callMcp(legacyNameless.accessToken);
	assert.equal(legacyNamelessSecond.has('x-mcp-oauth-client-name'), false);

	// 5. Legacy grant lookup failure never returns 503 and is not cached.
	const legacyError = await issueToken('Recovered Client');
	await rewriteTokenProps(oauthKv, legacyError.accessToken, legacyError.userId, legacyError.grantId, props => {
		delete props.clientName;
		return props;
	});
	const validLegacyClientRaw = await oauthKv.get(`client:${legacyError.clientId}`);
	await oauthKv.put(`client:${legacyError.clientId}`, '{invalid-json');
	const legacyErrorFirst = await callMcp(legacyError.accessToken);
	assert.equal(legacyErrorFirst.get('x-mcp-oauth-client-id'), legacyError.clientId);
	assert.equal(legacyErrorFirst.has('x-mcp-oauth-client-name'), false);
	assert.ok(await waitForEvent(logs, event => event.event === 'oauth_client_lookup_failed'));
	await oauthKv.put(`client:${legacyError.clientId}`, validLegacyClientRaw);
	const legacyErrorSecond = await callMcp(legacyError.accessToken);
	assert.equal(legacyErrorSecond.get('x-mcp-oauth-client-name'), encodeURIComponent('Recovered Client'));
});

test('routes multiple accounts via /mcp and /mcp/<id> with strict audience isolation and legacy grant compatibility', async t => {
	const { privateKey, publicKey } = await generateKeyPair('RS256');
	const jwk = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256' };
	const accounts = [
		{ id: 'personal', email: 'alice@example.com', binding: 'JOPLIN_MCP', port: 41191 },
		{ id: 'work', email: 'bob@example.com', binding: 'JOPLIN_MCP_WORK', port: 41192 },
	];
	const bearerTokens = {
		personal: 'personal-bearer-secret',
		work: 'work-bearer-secret',
	};
	const hits = [];
	let currentGoogleEmail = 'alice@example.com';
	let currentGoogleSub = 'google-sub-alice';
	let googleNonce;

	const runtime = createRuntime({
		accounts,
		bearerTokens,
		rateLimit: { limit: 100, period: 60 },
		sidecarBindings: {
			JOPLIN_MCP: {
				type: 'fetcher',
				handler: async request => {
					hits.push({
						binding: 'JOPLIN_MCP',
						url: request.url,
						auth: request.headers.get('Authorization'),
					});
					return Response.json({ jsonrpc: '2.0', id: 1, result: { account: 'personal' } });
				},
			},
			JOPLIN_MCP_WORK: {
				type: 'fetcher',
				handler: async request => {
					hits.push({
						binding: 'JOPLIN_MCP_WORK',
						url: request.url,
						auth: request.headers.get('Authorization'),
					});
					return Response.json({ jsonrpc: '2.0', id: 1, result: { account: 'work' } });
				},
			},
		},
		outboundHandler: async request => {
			const url = new URL(request.url);
			if (url.href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
			if (url.href === 'https://oauth2.googleapis.com/token') {
				const idToken = await new SignJWT({ email: currentGoogleEmail, email_verified: true, nonce: googleNonce })
					.setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer('https://accounts.google.com')
					.setAudience(CLIENT_ID).setSubject(currentGoogleSub).setIssuedAt().setExpirationTime('5m').sign(privateKey);
				return Response.json({ id_token: idToken });
			}
			throw new Error(`Unexpected public HTTP request: ${url.href}`);
		},
	});
	t.after(() => runtime.dispose());

	const oauthKv = await runtime.getKVNamespace('OAUTH_KV');
	const send = (path, init) => runtime.dispatchFetch(`${PUBLIC_URL}${path}`, { redirect: 'manual', ...init });

	// 1. AS metadata lists generic and per-account protected resources; PRM discovery matches exact routes only.
	const asMetadata = await (await send('/.well-known/oauth-authorization-server')).json();
	assert.deepEqual(asMetadata.protected_resources, [
		`${PUBLIC_URL}/mcp`,
		`${PUBLIC_URL}/mcp/personal`,
		`${PUBLIC_URL}/mcp/work`,
	]);
	for (const [path, expectedResource, expectedName] of [
		['/mcp', `${PUBLIC_URL}/mcp`, 'Joplin MCP'],
		['/mcp/personal', `${PUBLIC_URL}/mcp/personal`, 'Joplin MCP (personal)'],
		['/mcp/work', `${PUBLIC_URL}/mcp/work`, 'Joplin MCP (work)'],
	]) {
		const meta = await send(`/.well-known/oauth-protected-resource${path}`);
		assert.equal(meta.status, 200);
		const json = await meta.json();
		assert.equal(json.resource, expectedResource);
		assert.equal(json.resource_name, expectedName);
		assert.deepEqual(json.scopes_supported, ['mcp']);

		const challengeRes = await send(path, { method: 'POST', body: '{}' });
		assert.equal(challengeRes.status, 401);
		assert.match(challengeRes.headers.get('WWW-Authenticate'), /resource_metadata=/);
		assert.match(challengeRes.headers.get('WWW-Authenticate'), /scope="mcp"/);
	}
	assert.equal((await send('/.well-known/oauth-protected-resource')).status, 404);
	assert.equal((await send('/.well-known/oauth-protected-resource/mcp/unknown')).status, 404);
	const unknownMcp = await send('/mcp/unknown', { method: 'POST', body: '{}' });
	assert.equal(unknownMcp.status, 404);
	assert.deepEqual(await unknownMcp.json(), { error: 'not_found' });

	// Register one client shared across generic and per-account connectors.
	const client = await (await send('/register', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			client_name: 'Multi-Account Client',
			redirect_uris: ['https://client.example.test/callback'],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
		}),
	})).json();

	/** Drive consent + Google sign-in for a target resource URI and return callback response + consent HTML. */
	async function runAuthorize(resource, googleEmail, googleSub) {
		currentGoogleEmail = googleEmail;
		currentGoogleSub = googleSub;
		const verifier = 'd'.repeat(43);
		const params = new URLSearchParams({
			client_id: client.client_id,
			redirect_uri: 'https://client.example.test/callback',
			response_type: 'code',
			state: 'multi-state',
			scope: 'mcp',
			code_challenge: await challenge(verifier),
			code_challenge_method: 'S256',
			...(resource ? { resource } : {}),
		});
		const page = await send(`/authorize?${params}`);
		assert.equal(page.status, 200, await page.clone().text());
		const html = await page.text();
		const handle = html.match(/name="handle" value="([^"]+)"/)[1];
		const approved = await send('/authorize', {
			method: 'POST',
			body: new URLSearchParams({ handle, decision: 'approve' }),
			headers: { Cookie: cookie(page, '__Host-oauth-consent-') },
		});
		assert.equal(approved.status, 302);
		const googleUrl = new URL(approved.headers.get('Location'));
		assert.equal(googleUrl.searchParams.get('prompt'), 'select_account');
		assert.equal(googleUrl.searchParams.has('login_hint'), false);
		googleNonce = googleUrl.searchParams.get('nonce');
		const callbackRes = await send(`/oauth/google/callback?${new URLSearchParams({ code: 'g-code', state: googleUrl.searchParams.get('state') })}`, {
			headers: { Cookie: cookie(approved, '__Host-oauth-upstream-') },
		});
		assert.equal(callbackRes.status, 302);
		return { html, callbackRes, verifier };
	}

	/** Exchange an authorization code for access and refresh tokens. */
	async function exchangeCode(callbackRes, verifier, resource) {
		const code = new URL(callbackRes.headers.get('Location')).searchParams.get('code');
		assert.ok(code, `Expected authorization code, got ${callbackRes.headers.get('Location')}`);
		const tokenRes = await send('/token', {
			method: 'POST',
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				client_id: client.client_id,
				code,
				code_verifier: verifier,
				redirect_uri: 'https://client.example.test/callback',
				...(resource ? { resource } : {}),
			}),
		});
		assert.equal(tokenRes.status, 200, await tokenRes.clone().text());
		return tokenRes.json();
	}

	// 2. Consent displays slug (never email) for /mcp/work, generic title for /mcp.
	const workAuth = await runAuthorize(`${PUBLIC_URL}/mcp/work`, 'bob@example.com', 'google-sub-bob');
	assert.match(workAuth.html, /<title>Connect to Joplin \(work\)<\/title>/);
	assert.match(workAuth.html, /<h1>Connect to Joplin \(work\)<\/h1>/);
	assert.equal(workAuth.html.includes('bob@example.com'), false);
	assert.equal(workAuth.html.includes('alice@example.com'), false);
	const workTokens = await exchangeCode(workAuth.callbackRes, workAuth.verifier, `${PUBLIC_URL}/mcp/work`);

	// 3. Simultaneous token for same clientId on /mcp/personal coexists with /mcp/work.
	const personalAuth = await runAuthorize(`${PUBLIC_URL}/mcp/personal`, 'alice@example.com', 'google-sub-alice');
	assert.match(personalAuth.html, /<title>Connect to Joplin \(personal\)<\/title>/);
	assert.equal(personalAuth.html.includes('alice@example.com'), false);
	const personalTokens = await exchangeCode(personalAuth.callbackRes, personalAuth.verifier, `${PUBLIC_URL}/mcp/personal`);

	const workCall = await send('/mcp/work', {
		method: 'POST',
		headers: { Authorization: `Bearer ${workTokens.access_token}`, 'Content-Type': 'application/json' },
		body: '{}',
	});
	assert.equal(workCall.status, 200);
	assert.deepEqual(await workCall.json(), { jsonrpc: '2.0', id: 1, result: { account: 'work' } });
	assert.deepEqual(hits.at(-1), { binding: 'JOPLIN_MCP_WORK', url: 'http://localhost:41192/mcp', auth: 'Bearer work-bearer-secret' });

	const personalCall = await send('/mcp/personal', {
		method: 'POST',
		headers: { Authorization: `Bearer ${personalTokens.access_token}`, 'Content-Type': 'application/json' },
		body: '{}',
	});
	assert.equal(personalCall.status, 200);
	assert.deepEqual(await personalCall.json(), { jsonrpc: '2.0', id: 1, result: { account: 'personal' } });
	assert.deepEqual(hits.at(-1), { binding: 'JOPLIN_MCP', url: 'http://localhost:41191/mcp', auth: 'Bearer personal-bearer-secret' });

	// 4. Generic /mcp routes Email A -> JOPLIN_MCP and Email B -> JOPLIN_MCP_WORK.
	const genericAliceAuth = await runAuthorize(`${PUBLIC_URL}/mcp`, 'alice@example.com', 'google-sub-alice');
	assert.match(genericAliceAuth.html, /<title>Connect to Joplin<\/title>/);
	const genericAliceTokens = await exchangeCode(genericAliceAuth.callbackRes, genericAliceAuth.verifier, `${PUBLIC_URL}/mcp`);

	const genericBobAuth = await runAuthorize(`${PUBLIC_URL}/mcp`, 'bob@example.com', 'google-sub-bob');
	const genericBobTokens = await exchangeCode(genericBobAuth.callbackRes, genericBobAuth.verifier, `${PUBLIC_URL}/mcp`);

	assert.equal((await send('/mcp', {
		method: 'POST',
		headers: { Authorization: `Bearer ${genericAliceTokens.access_token}`, 'Content-Type': 'application/json' },
		body: '{}',
	})).status, 200);
	assert.deepEqual(hits.at(-1), { binding: 'JOPLIN_MCP', url: 'http://localhost:41191/mcp', auth: 'Bearer personal-bearer-secret' });

	assert.equal((await send('/mcp', {
		method: 'POST',
		headers: { Authorization: `Bearer ${genericBobTokens.access_token}`, 'Content-Type': 'application/json' },
		body: '{}',
	})).status, 200);
	assert.deepEqual(hits.at(-1), { binding: 'JOPLIN_MCP_WORK', url: 'http://localhost:41192/mcp', auth: 'Bearer work-bearer-secret' });

	// 5. Cross-resource audience isolation: /mcp and /mcp/personal tokens rejected (401) at /mcp/work.
	for (const badToken of [genericBobTokens.access_token, personalTokens.access_token]) {
		const crossRes = await send('/mcp/work', {
			method: 'POST',
			headers: { Authorization: `Bearer ${badToken}`, 'Content-Type': 'application/json' },
			body: '{}',
		});
		assert.equal(crossRes.status, 401);
	}

	// 6. Mismatched email on /mcp/work returns RFC 6749 error=access_denied redirect with cookie cleanup and no grant.
	const grantsBefore = (await oauthKv.list({ prefix: 'grant:google-sub-alice:' })).keys.length;
	const mismatch = await runAuthorize(`${PUBLIC_URL}/mcp/work`, 'alice@example.com', 'google-sub-alice');
	const mismatchDest = new URL(mismatch.callbackRes.headers.get('Location'));
	assert.equal(mismatchDest.origin, 'https://client.example.test');
	assert.equal(mismatchDest.searchParams.get('error'), 'access_denied');
	assert.equal(mismatchDest.searchParams.get('state'), 'multi-state');
	assert.equal(mismatchDest.searchParams.get('iss'), PUBLIC_URL);
	assert.equal(mismatchDest.searchParams.has('code'), false);
	const cleanupCookie = mismatch.callbackRes.headers.getSetCookie().find(value => value.startsWith('__Host-oauth-upstream-'));
	assert.ok(cleanupCookie && /Max-Age=0/i.test(cleanupCookie), `Expected upstream cookie cleanup, got ${JSON.stringify(mismatch.callbackRes.headers.getSetCookie())}`);
	const grantsAfter = (await oauthKv.list({ prefix: 'grant:google-sub-alice:' })).keys.length;
	assert.equal(grantsAfter, grantsBefore);

	// 7. Backward-compatibility regression: legacy KV grant/token with resource="/mcp" AND with resource=undefined.
	// 7a. Bound legacy grant (`resource: "${PUBLIC_URL}/mcp"` without `clientName`).
	const [aliceUserId, aliceGrantId] = genericAliceTokens.refresh_token.split(':');
	await rewriteTokenProps(oauthKv, genericAliceTokens.access_token, aliceUserId, aliceGrantId, props => {
		delete props.clientName;
		return props;
	});
	const legacyBoundCall = await send('/mcp', {
		method: 'POST',
		headers: { Authorization: `Bearer ${genericAliceTokens.access_token}`, 'Content-Type': 'application/json' },
		body: '{}',
	});
	assert.equal(legacyBoundCall.status, 200);
	const legacyBoundRefresh = await send('/token', {
		method: 'POST',
		body: new URLSearchParams({
			grant_type: 'refresh_token',
			client_id: client.client_id,
			refresh_token: genericAliceTokens.refresh_token,
		}),
	});
	assert.equal(legacyBoundRefresh.status, 200, await legacyBoundRefresh.clone().text());

	// 7b. Pre-resource legacy grant (`resource: undefined`, token `audience: undefined`) works on /mcp and refresh.
	const refreshedBound = await legacyBoundRefresh.json();
	const [, refreshedGrantId] = refreshedBound.refresh_token.split(':');
	assert.equal(refreshedGrantId, aliceGrantId);
	const aliceGrantKey = `grant:${aliceUserId}:${aliceGrantId}`;
	const aliceGrantRecord = await oauthKv.get(aliceGrantKey, { type: 'json' });
	delete aliceGrantRecord.resource;
	await oauthKv.put(aliceGrantKey, JSON.stringify(aliceGrantRecord));
	const aliceTokenKeys = (await oauthKv.list({ prefix: `token:${aliceUserId}:${aliceGrantId}:` })).keys;
	assert.ok(aliceTokenKeys.length >= 1);
	for (const { name } of aliceTokenKeys) {
		const tokenRecord = await oauthKv.get(name, { type: 'json' });
		delete tokenRecord.audience;
		await oauthKv.put(name, JSON.stringify(tokenRecord));
	}
	const legacyUnboundCall = await send('/mcp', {
		method: 'POST',
		headers: { Authorization: `Bearer ${refreshedBound.access_token}`, 'Content-Type': 'application/json' },
		body: '{}',
	});
	assert.equal(legacyUnboundCall.status, 200);
	assert.deepEqual(hits.at(-1), { binding: 'JOPLIN_MCP', url: 'http://localhost:41191/mcp', auth: 'Bearer personal-bearer-secret' });
	const legacyUnboundAtWork = await send('/mcp/work', {
		method: 'POST',
		headers: { Authorization: `Bearer ${refreshedBound.access_token}`, 'Content-Type': 'application/json' },
		body: '{}',
	});
	assert.equal(legacyUnboundAtWork.status, 401);
	const legacyUnboundRefresh = await send('/token', {
		method: 'POST',
		body: new URLSearchParams({
			grant_type: 'refresh_token',
			client_id: client.client_id,
			refresh_token: refreshedBound.refresh_token,
		}),
	});
	assert.equal(legacyUnboundRefresh.status, 200, await legacyUnboundRefresh.clone().text());
	const backfilledGrant = await oauthKv.get(aliceGrantKey, { type: 'json' });
	assert.equal(backfilledGrant.resource, `${PUBLIC_URL}/mcp`);

	// 8. Removing an account immediately blocks active access tokens (403) and refresh tokens (invalid_grant).
	const removedWorkRuntime = createRuntime({
		accounts: [{ id: 'personal', email: 'alice@example.com', binding: 'JOPLIN_MCP', port: 41191 }],
		bearerTokens: { personal: 'personal-bearer-secret' },
	});
	t.after(() => removedWorkRuntime.dispose());
	const removedKv = await removedWorkRuntime.getKVNamespace('OAUTH_KV');
	for (const { name } of (await oauthKv.list()).keys) {
		const value = await oauthKv.get(name);
		if (value !== null) await removedKv.put(name, value);
	}
	const removedGenericCall = await removedWorkRuntime.dispatchFetch(`${PUBLIC_URL}/mcp`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${genericBobTokens.access_token}`, 'Content-Type': 'application/json' },
		body: '{}',
	});
	assert.equal(removedGenericCall.status, 403);
	const removedGenericRefresh = await removedWorkRuntime.dispatchFetch(`${PUBLIC_URL}/token`, {
		method: 'POST',
		body: new URLSearchParams({
			grant_type: 'refresh_token',
			client_id: client.client_id,
			refresh_token: genericBobTokens.refresh_token,
		}),
	});
	assert.equal(removedGenericRefresh.status, 400);
	assert.equal((await removedGenericRefresh.json()).error, 'invalid_grant');
});
