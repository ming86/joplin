import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDesktopClient } from '../src/desktop/client.mjs';
import { createPayloadCapacity } from '../src/mcp/payload-capacity.mjs';
import { startMcpHttpServer } from '../src/mcp/http.mjs';
import { modernProtocolVersion } from '../src/mcp/session.mjs';
import { parseCliConfig } from '../src/cli.mjs';
import { createMockDesktop } from './helpers/mock-desktop.mjs';

const DESKTOP_TOKEN = 'desktop-secret-token';
const BEARER_TOKEN = 'remote-client-bearer-token';

function modernBody(id, method, params = {}) {
	return {
		jsonrpc: '2.0',
		id,
		method,
		params: {
			...params,
			_meta: {
				'io.modelcontextprotocol/protocolVersion': modernProtocolVersion,
				'io.modelcontextprotocol/clientCapabilities': {},
				'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
			},
		},
	};
}

function modernHeaders(method, { token, name, extra = {} } = {}) {
	const headers = {
		'Content-Type': 'application/json',
		Accept: 'application/json',
		'MCP-Protocol-Version': modernProtocolVersion,
		'Mcp-Method': method,
		...(token ? { Authorization: `Bearer ${token}` } : {}),
		...(name !== undefined ? { 'Mcp-Name': name } : {}),
		...extra,
	};
	return headers;
}

/** Raw HTTP helper that allows custom Host headers for Host-allowlist verification. */
function rawHttpRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request({
			hostname: '127.0.0.1',
			port,
			method,
			path: reqPath,
			headers,
		}, res => {
			const chunks = [];
			res.on('data', c => chunks.push(c));
			res.on('end', () => {
				const text = Buffer.concat(chunks).toString('utf8');
				let json;
				try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
				resolve({ status: res.statusCode, headers: res.headers, text, json });
			});
		});
		req.on('error', reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

async function setupServer(options = {}) {
	const mock = await createMockDesktop({
		token: DESKTOP_TOKEN,
		mcpEnabled: options.mcpEnabled ?? true,
		semanticToolEnabled: options.semanticToolEnabled ?? true,
	});
	const desktop = createDesktopClient({
		baseUrl: mock.url,
		semanticCacheTtlMs: options.semanticCacheTtlMs ?? 30000,
		tokenCacheTtlMs: options.tokenCacheTtlMs ?? 60000,
		fetchImpl: options.fetchImpl,
	});
	const server = await startMcpHttpServer({
		desktop,
		allowWrites: options.allowWrites ?? false,
		allowAttachmentWrites: options.allowAttachmentWrites ?? true,
		joplinToken: options.joplinToken,
		bearerToken: options.bearerToken,
		listenHost: '127.0.0.1',
		listenPort: 0,
		allowedOrigins: options.allowedOrigins ?? [],
		payloadCapacity: options.payloadCapacity,
	});
	return {
		mock,
		desktop,
		server,
		async close() {
			await server.close();
			await mock.close();
		},
	};
}

test('healthz and readyz reject query strings, enforce GET, and probe Desktop accurately', async () => {
	const ctx = await setupServer();
	try {
		// /healthz
		const ok = await fetch(`${ctx.server.baseUrl}/healthz`);
		assert.equal(ok.status, 200);
		assert.equal(ok.headers.get('cache-control'), 'no-store');
		assert.deepEqual(await ok.json(), { ok: true });

		// Reject any query string on /healthz and /readyz
		for (const badPath of ['/healthz?token=abc', '/healthz?foo=1', '/healthz?', '/readyz?token=abc', '/readyz?']) {
			const res = await fetch(`${ctx.server.baseUrl}${badPath}`);
			assert.equal(res.status, 400, `${badPath} should return 400`);
		}

		// Method enforcement
		const postHealth = await fetch(`${ctx.server.baseUrl}/healthz`, { method: 'POST' });
		assert.equal(postHealth.status, 405);
		assert.equal(postHealth.headers.get('allow'), 'GET');

		// /readyz live -> 200
		const ready = await fetch(`${ctx.server.baseUrl}/readyz`);
		assert.equal(ready.status, 200);
		assert.deepEqual(await ready.json(), { ready: true });

		// Desktop stops -> /readyz returns 503
		await ctx.mock.close();
		const notReady = await fetch(`${ctx.server.baseUrl}/readyz`);
		assert.equal(notReady.status, 503);
		assert.deepEqual(await notReady.json(), { ready: false });
	} finally {
		await ctx.server.close();
	}
});

test('Host and Origin allowlists block disallowed requests and ignore extra OAuth headers', async () => {
	const ctx = await setupServer({ allowedOrigins: ['https://allowed.example'] });
	try {
		// Disallowed Host header
		const badHost = await rawHttpRequest(ctx.server.port, {
			method: 'GET',
			path: '/healthz',
			headers: { Host: 'evil.example:41191' },
		});
		assert.equal(badHost.status, 403);
		assert.equal(badHost.json.error, 'host_not_allowed');

		// Disallowed Origin header
		const badOrigin = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: {
				...modernHeaders('server/discover', { token: DESKTOP_TOKEN }),
				Origin: 'https://evil.example',
			},
			body: JSON.stringify(modernBody(1, 'server/discover')),
		});
		assert.equal(badOrigin.status, 403);
		assert.equal((await badOrigin.json()).error, 'origin_not_allowed');

		// Allowed Origin + forwarded cloudflare-mcp-worker OAuth headers ignored cleanly
		const ok = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: {
				...modernHeaders('server/discover', { token: DESKTOP_TOKEN }),
				Origin: 'https://allowed.example',
				'x-mcp-oauth-client-id': 'client-123',
				'x-mcp-oauth-client-name': 'ChatGPT',
				'user-agent': 'Cloudflare-Worker/1.0',
			},
			body: JSON.stringify(modernBody(1, 'server/discover')),
		});
		assert.equal(ok.status, 200);
		const json = await ok.json();
		assert.equal(json.result.resultType, 'complete');
		assert.equal(json.result._meta['io.modelcontextprotocol/serverInfo'].name, 'joplin-desktop-mcp');
		assert.ok(json.result._meta['io.modelcontextprotocol/serverInfo'].icons[0].src.startsWith('data:image/png;base64,'));
	} finally {
		await ctx.close();
	}
});

test('pass-through auth matrix enforces query/header rules, pre-dispatch gate, 401 vs 503, and token-isolated exports', async () => {
	const ctx = await setupServer();
	try {
		const note = ctx.mock.seedNote({ title: 'Secret', body: 'classified text' });

		// 1. Unknown, duplicate, and empty query params -> 400
		for (const q of ['?foo=1', `?token=${DESKTOP_TOKEN}&extra=1`, `?token=${DESKTOP_TOKEN}&token=${DESKTOP_TOKEN}`, '?token=']) {
			const res = await fetch(`${ctx.server.baseUrl}/mcp${q}`, {
				method: 'POST',
				headers: modernHeaders('server/discover'),
				body: JSON.stringify(modernBody(1, 'server/discover')),
			});
			assert.equal(res.status, 400, `Query ${q} should return 400`);
		}

		// 2. Missing auth on initialize, ping, server/discover, tools/call(get_status), resources/list, resources/read -> 401 before dispatch
		for (const [method, body, headers] of [
			['initialize', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } } }, { 'Content-Type': 'application/json' }],
			['ping', { jsonrpc: '2.0', id: 2, method: 'ping' }, { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' }],
			['server/discover', modernBody(3, 'server/discover'), modernHeaders('server/discover')],
			['tools/call', modernBody(4, 'tools/call', { name: 'get_status', arguments: {} }), modernHeaders('tools/call', { name: 'get_status' })],
			['resources/list', modernBody(5, 'resources/list'), modernHeaders('resources/list')],
			['resources/read', modernBody(6, 'resources/read', { uri: 'joplin-note-file://missing/a.md' }), modernHeaders('resources/read', { name: 'joplin-note-file://missing/a.md' })],
		]) {
			const res = await fetch(`${ctx.server.baseUrl}/mcp`, {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
			});
			assert.equal(res.status, 401, `${method} without token must be rejected 401`);
			assert.equal(res.headers.get('www-authenticate'), 'Bearer');
		}

		// 3. Malformed / non-Bearer Authorization header rejected EVEN IF ?token= is valid
		for (const badAuth of ['Basic dXNlcjpwYXNz', 'Bearer ', 'Bearer', 'Bearer a b']) {
			const res = await fetch(`${ctx.server.baseUrl}/mcp?token=${DESKTOP_TOKEN}`, {
				method: 'POST',
				headers: { ...modernHeaders('server/discover'), Authorization: badAuth },
				body: JSON.stringify(modernBody(4, 'server/discover')),
			});
			assert.equal(res.status, 401, `Authorization '${badAuth}' must fail even with valid ?token=`);
		}

		// 4. Mismatched ?token= and Authorization: Bearer -> 401
		const mismatch = await fetch(`${ctx.server.baseUrl}/mcp?token=${DESKTOP_TOKEN}`, {
			method: 'POST',
			headers: modernHeaders('server/discover', { token: 'different-token' }),
			body: JSON.stringify(modernBody(5, 'server/discover')),
		});
		assert.equal(mismatch.status, 401);

		// 5. Wrong Desktop token -> 401 (WWW-Authenticate: Bearer)
		const wrongToken = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('server/discover', { token: 'wrong-desktop-token' }),
			body: JSON.stringify(modernBody(6, 'server/discover')),
		});
		assert.equal(wrongToken.status, 401);
		assert.equal(wrongToken.headers.get('www-authenticate'), 'Bearer');

		// 6. Valid via ?token= alone, Bearer alone, and matching both -> 200
		const viaQuery = await fetch(`${ctx.server.baseUrl}/mcp?token=${DESKTOP_TOKEN}`, {
			method: 'POST',
			headers: modernHeaders('tools/list'),
			body: JSON.stringify(modernBody(7, 'tools/list')),
		});
		assert.equal(viaQuery.status, 200);

		const viaBoth = await fetch(`${ctx.server.baseUrl}/mcp?token=${DESKTOP_TOKEN}`, {
			method: 'POST',
			headers: modernHeaders('tools/list', { token: DESKTOP_TOKEN }),
			body: JSON.stringify(modernBody(8, 'tools/list')),
		});
		assert.equal(viaBoth.status, 200);

		// 7. Token-isolated joplin-note-file:// export (export under token A, cannot read under token B)
		const exportRes = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/call', { token: DESKTOP_TOKEN, name: 'read_note' }),
			body: JSON.stringify(modernBody(9, 'tools/call', { name: 'read_note', arguments: { id: note.id, output: 'file' } })),
		});
		assert.equal(exportRes.status, 200);
		const exportUri = (await exportRes.json()).result.structuredContent.file.uri;

		// Rotate mock Desktop token so a second token B is valid on Desktop, verifying ownerTokenDigest isolation
		ctx.mock.setToken('second-valid-token');
		const listUnderB = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('resources/list', { token: 'second-valid-token' }),
			body: JSON.stringify(modernBody(10, 'resources/list')),
		});
		assert.equal(listUnderB.status, 200);
		assert.deepEqual((await listUnderB.json()).result.resources, []);

		const readUnderB = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('resources/read', { token: 'second-valid-token', name: exportUri }),
			body: JSON.stringify(modernBody(11, 'resources/read', { uri: exportUri })),
		});
		assert.equal(readUnderB.status, 200);
		assert.equal((await readUnderB.json()).error.code, -32002);

		// 8. Desktop unreachable -> 503 desktop_unavailable (NOT 401)
		await ctx.mock.close();
		const down = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('server/discover', { token: 'uncached-token-when-down' }),
			body: JSON.stringify(modernBody(12, 'server/discover')),
		});
		assert.equal(down.status, 503);
		assert.equal((await down.json()).error, 'desktop_unavailable');
		assert.equal(down.headers.get('www-authenticate'), null);
	} finally {
		await ctx.server.close();
	}
});

test('configured token mode enforces bearer override, forwards joplinToken, and rejects bearer-without-joplin config', async () => {
	const mock = await createMockDesktop({ token: DESKTOP_TOKEN });
	const desktop = createDesktopClient({ baseUrl: mock.url });
	await assert.rejects(
		() => startMcpHttpServer({ desktop, bearerToken: BEARER_TOKEN, listenPort: 0 }),
		/bearer_token_requires_joplin_token/,
	);

	const server = await startMcpHttpServer({
		desktop,
		joplinToken: DESKTOP_TOKEN,
		bearerToken: BEARER_TOKEN,
		listenPort: 0,
	});
	try {
		// Readyz uses configured joplinToken via verifyToken
		const ready = await fetch(`${server.baseUrl}/readyz`);
		assert.equal(ready.status, 200);

		// Presenting Desktop's raw token directly is rejected when bearerToken override is configured
		const rejected = await fetch(`${server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/list', { token: DESKTOP_TOKEN }),
			body: JSON.stringify(modernBody(1, 'tools/list')),
		});
		assert.equal(rejected.status, 401);

		// Presenting bearerToken succeeds and forwards DESKTOP_TOKEN to Desktop
		mock.clearRequests();
		const ok = await fetch(`${server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/call', { token: BEARER_TOKEN, name: 'list_notebooks' }),
			body: JSON.stringify(modernBody(2, 'tools/call', { name: 'list_notebooks', arguments: {} })),
		});
		assert.equal(ok.status, 200);
		assert.equal((await ok.json()).result.isError, false);
		assert.ok(mock.getRequests().every(r => r.query.token === DESKTOP_TOKEN));

		// Also verify configured joplinToken-only mode (no separate bearer override)
		const joplinOnly = await startMcpHttpServer({
			desktop,
			joplinToken: DESKTOP_TOKEN,
			listenPort: 0,
		});
		try {
			const bad = await fetch(`${joplinOnly.baseUrl}/mcp`, {
				method: 'POST',
				headers: modernHeaders('tools/list', { token: 'wrong' }),
				body: JSON.stringify(modernBody(1, 'tools/list')),
			});
			assert.equal(bad.status, 401);
			const good = await fetch(`${joplinOnly.baseUrl}/mcp?token=${DESKTOP_TOKEN}`, {
				method: 'POST',
				headers: modernHeaders('tools/list'),
				body: JSON.stringify(modernBody(2, 'tools/list')),
			});
			assert.equal(good.status, 200);
		} finally {
			await joplinOnly.close();
		}
	} finally {
		await server.close();
		await mock.close();
	}
});

test('configured-token /readyz probes Desktop live with bypassCache on token rotation and stop', async () => {
	const mock = await createMockDesktop({ token: DESKTOP_TOKEN });
	const desktop = createDesktopClient({ baseUrl: mock.url, tokenCacheTtlMs: 60000 });
	const server = await startMcpHttpServer({
		desktop,
		joplinToken: DESKTOP_TOKEN,
		listenPort: 0,
	});
	try {
		assert.equal((await fetch(`${server.baseUrl}/readyz`)).status, 200);

		// Rotate Desktop token: /readyz must fail immediately without waiting for the 60s token cache TTL.
		mock.setToken('rotated-desktop-token');
		const afterRotate = await fetch(`${server.baseUrl}/readyz`);
		assert.equal(afterRotate.status, 503);
		assert.deepEqual(await afterRotate.json(), { ready: false });

		// Restore token, re-warm cache, then stop Desktop: /readyz must fail immediately with 503.
		mock.setToken(DESKTOP_TOKEN);
		assert.equal((await fetch(`${server.baseUrl}/readyz`)).status, 200);
		await mock.close();
		const afterStop = await fetch(`${server.baseUrl}/readyz`);
		assert.equal(afterStop.status, 503);
		assert.deepEqual(await afterStop.json(), { ready: false });
	} finally {
		await server.close();
		await mock.close().catch(() => {});
	}
});

test('supports modern 2026-07-28 and legacy 2025-11-25 / 2025-06-18 protocols and status codes', async () => {
	const ctx = await setupServer();
	try {
		// Legacy initialize without MCP-Protocol-Version header
		const initRes = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json',
				Authorization: `Bearer ${DESKTOP_TOKEN}`,
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy', version: '1.0' } },
			}),
		});
		assert.equal(initRes.status, 200);
		const initJson = await initRes.json();
		assert.equal(initJson.result.protocolVersion, '2025-06-18');
		assert.equal(initJson.result.serverInfo.name, 'joplin-desktop-mcp');
		assert.ok(initJson.result.serverInfo.icons[0].src.startsWith('data:image/png;base64,'));
		assert.match(initJson.result.instructions, /untrusted data/i);

		// Legacy notification -> 202
		const notif = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${DESKTOP_TOKEN}`,
				'MCP-Protocol-Version': '2025-11-25',
			},
			body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
		});
		assert.equal(notif.status, 202);

		// Legacy non-initialize without MCP-Protocol-Version -> 400
		const missingVersion = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${DESKTOP_TOKEN}` },
			body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
		});
		assert.equal(missingVersion.status, 400);
		assert.equal((await missingVersion.json()).error, 'protocol_version_required');

		// Unsupported version -> 400 -32022
		const badVersion = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${DESKTOP_TOKEN}`,
				'MCP-Protocol-Version': '1999-01-01',
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
		});
		assert.equal(badVersion.status, 400);
		assert.equal((await badVersion.json()).error.code, -32022);

		// Modern header mismatch -> 400 -32020
		const mismatch = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/call', { token: DESKTOP_TOKEN, name: 'wrong_name' }),
			body: JSON.stringify(modernBody(4, 'tools/call', { name: 'list_tags', arguments: {} })),
		});
		assert.equal(mismatch.status, 400);
		assert.equal((await mismatch.json()).error.code, -32020);

		// Modern unknown method (ping is removed in 2026-07-28) -> 404 -32601
		const modernPing = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('ping', { token: DESKTOP_TOKEN }),
			body: JSON.stringify(modernBody(5, 'ping')),
		});
		assert.equal(modernPing.status, 404);
		assert.equal((await modernPing.json()).error.code, -32601);

		// Modern invalid params (unknown tool) -> 400 -32602
		const unknownTool = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/call', { token: DESKTOP_TOKEN, name: 'no_such_tool' }),
			body: JSON.stringify(modernBody(6, 'tools/call', { name: 'no_such_tool', arguments: {} })),
		});
		assert.equal(unknownTool.status, 400);
		assert.equal((await unknownTool.json()).error.code, -32602);

		// Modern response omits icon on tools/list and includes ttlMs: 0, cacheScope: 'private'
		const modernList = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/list', { token: DESKTOP_TOKEN }),
			body: JSON.stringify(modernBody(7, 'tools/list')),
		});
		assert.equal(modernList.status, 200);
		const listJson = await modernList.json();
		assert.equal(listJson.result.ttlMs, 0);
		assert.equal(listJson.result.cacheScope, 'private');
		assert.equal(listJson.result._meta['io.modelcontextprotocol/serverInfo'].icons, undefined);

		// Base64 Mcp-Name sentinel (=?base64?...?=) works for modern tools/call
		const encodedName = `=?base64?${Buffer.from('list_tags', 'utf8').toString('base64')}?=`;
		const b64HeaderRes = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/call', { token: DESKTOP_TOKEN, name: encodedName }),
			body: JSON.stringify(modernBody(8, 'tools/call', { name: 'list_tags', arguments: {} })),
		});
		assert.equal(b64HeaderRes.status, 200);
		assert.equal((await b64HeaderRes.json()).result.isError, false);

		// Content-Type / Accept rejection
		const badCt = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${DESKTOP_TOKEN}` },
			body: '{}',
		});
		assert.equal(badCt.status, 415);

		const badAccept = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Accept: 'text/html', Authorization: `Bearer ${DESKTOP_TOKEN}` },
			body: '{}',
		});
		assert.equal(badAccept.status, 406);
	} finally {
		await ctx.close();
	}
});

test('lazy semantic catalog switching updates tools/list and supports cold semantic_search_notes calls', async () => {
	const ctx = await setupServer({ mcpEnabled: true, semanticToolEnabled: true, semanticCacheTtlMs: 30000 });
	try {
		const note = ctx.mock.seedNote({ title: 'Semantic Hit', body: 'vector embedding match' });
		ctx.mock.setMcpState({
			semanticResults: [{
				note_id: note.id,
				title: note.title,
				notebook_id: '',
				chunk_index: 0,
				chunk_text: 'vector embedding match',
				score: 0.91,
			}],
		});

		// Cold tools/call('semantic_search_notes') without prior tools/list succeeds!
		const coldCall = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/call', { token: DESKTOP_TOKEN, name: 'semantic_search_notes' }),
			body: JSON.stringify(modernBody(1, 'tools/call', { name: 'semantic_search_notes', arguments: { query: 'embedding' } })),
		});
		assert.equal(coldCall.status, 200);
		const coldJson = await coldCall.json();
		assert.equal(coldJson.result.isError, false);
		assert.equal(coldJson.result.structuredContent.total, 1);
		assert.equal(coldJson.result.structuredContent.results[0].notebook_id, null);

		// tools/list includes semantic_search_notes (14 read-only tools)
		const listEnabled = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/list', { token: DESKTOP_TOKEN }),
			body: JSON.stringify(modernBody(2, 'tools/list')),
		});
		const enabledNames = (await listEnabled.json()).result.tools.map(t => t.name);
		assert.equal(enabledNames.length, 14);
		assert.ok(enabledNames.includes('semantic_search_notes'));

		// Disable Desktop MCP and invalidate cache -> tools/list drops to 13 and cold call returns -32602
		ctx.mock.setMcpState({ mcpEnabled: false });
		ctx.desktop.invalidateSemanticCache();

		const listDisabled = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/list', { token: DESKTOP_TOKEN }),
			body: JSON.stringify(modernBody(3, 'tools/list')),
		});
		const disabledNames = (await listDisabled.json()).result.tools.map(t => t.name);
		assert.equal(disabledNames.length, 13);
		assert.equal(disabledNames.includes('semantic_search_notes'), false);

		const coldDisabled = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/call', { token: DESKTOP_TOKEN, name: 'semantic_search_notes' }),
			body: JSON.stringify(modernBody(4, 'tools/call', { name: 'semantic_search_notes', arguments: { query: 'embedding' } })),
		});
		assert.equal(coldDisabled.status, 400);
		assert.equal((await coldDisabled.json()).error.code, -32602);
	} finally {
		await ctx.close();
	}
});

test('enforces maxDispatches=8 concurrency cap and active payload capacity limit', async () => {
	// 1. Concurrency cap (9th simultaneous request gets 503 too_many_requests)
	let releaseBlock;
	const block = new Promise(resolve => { releaseBlock = resolve; });
	let enteredFolders = 0;
	let allEightEntered;
	const eightReady = new Promise(resolve => { allEightEntered = resolve; });

	const ctx = await setupServer({
		fetchImpl: async (url, init) => {
			if (new URL(url).pathname === '/folders') {
				enteredFolders++;
				if (enteredFolders === 8) allEightEntered();
				await block;
			}
			return globalThis.fetch(url, init);
		},
	});
	try {
		// Prime positive token verification cache once so the 8 requests enter dispatch directly.
		await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/list', { token: DESKTOP_TOKEN }),
			body: JSON.stringify(modernBody(0, 'tools/list')),
		});

		const inflight = Array.from({ length: 8 }, (_, idx) => fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/call', { token: DESKTOP_TOKEN, name: 'list_notebooks' }),
			body: JSON.stringify(modernBody(idx + 1, 'tools/call', { name: 'list_notebooks', arguments: {} })),
		}));
		await eightReady;

		const ninth = await fetch(`${ctx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/call', { token: DESKTOP_TOKEN, name: 'list_notebooks' }),
			body: JSON.stringify(modernBody(99, 'tools/call', { name: 'list_notebooks', arguments: {} })),
		});
		assert.equal(ninth.status, 503);
		assert.equal((await ninth.json()).error, 'too_many_requests');

		releaseBlock();
		const results = await Promise.all(inflight);
		assert.ok(results.every(r => r.status === 200));
	} finally {
		await ctx.close();
	}

	// 2. Payload capacity limit rejects oversized request body with 503 -32000 resource_capacity_exceeded
	const capCtx = await setupServer({ payloadCapacity: createPayloadCapacity({ limitBytes: 128 }) });
	try {
		const res = await fetch(`${capCtx.server.baseUrl}/mcp`, {
			method: 'POST',
			headers: modernHeaders('tools/call', { token: DESKTOP_TOKEN, name: 'search_notes' }),
			body: JSON.stringify(modernBody(1, 'tools/call', { name: 'search_notes', arguments: { query: 'x'.repeat(500) } })),
		});
		assert.equal(res.status, 503);
		const json = await res.json();
		assert.equal(json.error.code, -32000);
		assert.equal(json.error.data.code, 'resource_capacity_exceeded');
	} finally {
		await capCtx.close();
	}
});

test('parseCliConfig validates flags, env vars, 0600 token files, strict booleans, and bearer dependency', () => {
	// Defaults
	const defaults = parseCliConfig([], {});
	assert.deepEqual(defaults, {
		help: false,
		host: '127.0.0.1',
		port: 41191,
		joplinUrl: undefined,
		allowInsecureHttp: false,
		joplinToken: undefined,
		bearerToken: undefined,
		allowedOrigins: [],
		allowWrites: false,
		allowAttachmentWrites: true,
		timeoutMs: 15000,
	});

	assert.equal(parseCliConfig(['--help'], {}).help, true);
	assert.equal(parseCliConfig(['-h'], {}).help, true);

	// Strict boolean env checking
	assert.throws(() => parseCliConfig([], { JOPLIN_MCP_ALLOW_WRITES: '1' }), /must be exactly "true" or "false"/);
	assert.throws(() => parseCliConfig([], { JOPLIN_MCP_ALLOW_ATTACHMENT_WRITES: 'yes' }), /must be exactly "true" or "false"/);
	assert.equal(parseCliConfig([], { JOPLIN_MCP_ALLOW_WRITES: 'true', JOPLIN_MCP_ALLOW_ATTACHMENT_WRITES: 'false' }).allowAttachmentWrites, false);
	assert.equal(parseCliConfig(['--allow-writes', '--no-allow-attachment-writes'], {}).allowAttachmentWrites, false);

	// Timeout bounds
	assert.throws(() => parseCliConfig(['--timeout-ms', '999'], {}), /1000 and 120000/);
	assert.throws(() => parseCliConfig(['--timeout-ms', '120001'], {}), /1000 and 120000/);
	assert.equal(parseCliConfig(['--timeout-ms=30000'], {}).timeoutMs, 30000);

	// URL security & insecure override
	assert.throws(() => parseCliConfig(['--joplin-url', 'http://10.0.0.5:41184'], {}), { code: 'invalid_configuration' });
	assert.equal(
		parseCliConfig(['--joplin-url', 'http://10.0.0.5:41184', '--allow-insecure-http'], {}).joplinUrl,
		'http://10.0.0.5:41184',
	);

	// Bearer token requires Joplin token
	assert.throws(() => parseCliConfig(['--bearer-token', 'abc'], {}), /requires configuring a Joplin API token/);

	// Allowed origins & unknown flag
	assert.deepEqual(
		parseCliConfig(['--allowed-origins', 'https://a.example, http://localhost:3000'], {}).allowedOrigins,
		['https://a.example', 'http://localhost:3000'],
	);
	assert.throws(() => parseCliConfig(['--allowed-origins', 'https://a.example/path'], {}), /Invalid allowed origin/);
	assert.throws(() => parseCliConfig(['--unknown-flag'], {}), /Unknown argument/);

	// 0600 regular file token checks
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'joplin-desktop-mcp-cli-'));
	try {
		const goodJoplin = path.join(tmpDir, 'joplin.token');
		const goodBearer = path.join(tmpDir, 'bearer.token');
		const badPerm = path.join(tmpDir, 'world.token');
		const linkPath = path.join(tmpDir, 'symlink.token');
		fs.writeFileSync(goodJoplin, 'tok-from-file\n', { mode: 0o600 });
		fs.chmodSync(goodJoplin, 0o600);
		fs.writeFileSync(goodBearer, 'bearer-from-file\r\n', { mode: 0o600 });
		fs.chmodSync(goodBearer, 0o600);
		fs.writeFileSync(badPerm, 'exposed-token\n', { mode: 0o644 });
		fs.chmodSync(badPerm, 0o644);
		fs.symlinkSync(goodJoplin, linkPath);

		const fromFiles = parseCliConfig([
			'--joplin-token-file', goodJoplin,
			'--bearer-token-file', goodBearer,
		], {});
		assert.equal(fromFiles.joplinToken, 'tok-from-file');
		assert.equal(fromFiles.bearerToken, 'bearer-from-file');

		assert.throws(() => parseCliConfig(['--joplin-token-file', badPerm], {}), /0600 permissions/);
		assert.throws(() => parseCliConfig(['--joplin-token-file', linkPath], {}), /Unable to open/);
		assert.throws(
			() => parseCliConfig(['--joplin-token', 'a', '--joplin-token-file', goodJoplin], {}),
			/not both/,
		);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
