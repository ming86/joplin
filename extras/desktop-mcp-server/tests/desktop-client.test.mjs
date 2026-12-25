import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
	ServiceError,
	requireValue,
	pagination,
	isHexId,
	assertNoNullBytes,
	assertValidTitle,
	assertValidOptionalTitle,
	assertValidNotebookTitle,
} from '../src/errors.mjs';
import { requestDiagnostics, logOperationError, logStartup } from '../src/diagnostics.mjs';
import { serializeAsciiJson, endpoint, tokenDigest, createDesktopClient } from '../src/desktop/client.mjs';
import { createMockDesktop } from './helpers/mock-desktop.mjs';

const TEST_TOKEN = 'test-desktop-token';
const TEST_AUTH = { token: TEST_TOKEN, tokenDigest: tokenDigest(TEST_TOKEN) };

/** Capture stderr lines emitted synchronously during fn(). */
function captureStderr(fn) {
	const lines = [];
	const original = console.error;
	console.error = (...args) => lines.push(args.join(' '));
	try {
		const result = fn();
		return { result, lines };
	} finally {
		console.error = original;
	}
}

/** Pick a contiguous range of unused loopback ports by binding ephemeral servers temporarily. */
async function reservePorts(count) {
	const servers = [];
	try {
		for (let i = 0; i < count; i++) {
			const s = http.createServer();
			await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
			servers.push(s);
		}
		return servers.map(s => s.address().port);
	} finally {
		await Promise.all(servers.map(s => new Promise(resolve => s.close(resolve))));
	}
}

test('errors helpers validate IDs, pagination, null bytes, titles, and reserved Conflicts name', () => {
	assert.equal(isHexId('0123456789abcdef0123456789abcdef'), true);
	assert.equal(isHexId('0123456789ABCDEF0123456789abcdef'), false);
	assert.equal(isHexId('short'), false);

	assert.deepEqual(pagination(), { page: 1, limit: 50 });
	assert.deepEqual(pagination({ page: 2, limit: 100 }), { page: 2, limit: 100 });
	assert.throws(() => pagination({ page: 0, limit: 10 }), err => err instanceof ServiceError && err.code === 'invalid_pagination');
	assert.throws(() => pagination({ page: 1, limit: 101 }), err => err instanceof ServiceError && err.code === 'invalid_pagination');

	assert.throws(() => requireValue(false, 'custom_code'), err => err instanceof ServiceError && err.code === 'custom_code' && err.outcomeUnknown === false);

	assert.equal(assertNoNullBytes('hello'), 'hello');
	assert.throws(() => assertNoNullBytes('a\0b', 'bad_input'), err => err.code === 'bad_input' && err.outcomeUnknown === false);

	assert.equal(assertValidTitle('Normal title'), 'Normal title');
	assert.equal(assertValidTitle('x'.repeat(4096)).length, 4096);
	assert.throws(() => assertValidTitle('   '), err => err.code === 'validation_error');
	assert.throws(() => assertValidTitle('x'.repeat(4097)), err => err.code === 'validation_error');
	assert.throws(() => assertValidTitle('bad\0title'), err => err.code === 'validation_error');

	assert.equal(assertValidOptionalTitle(''), '');
	assert.equal(assertValidOptionalTitle('   '), '   ');
	assert.equal(assertValidOptionalTitle('x'.repeat(4096)).length, 4096);
	assert.throws(() => assertValidOptionalTitle('x'.repeat(4097)), err => err.code === 'validation_error');
	assert.throws(() => assertValidOptionalTitle('bad\0title'), err => err.code === 'validation_error');

	assert.equal(assertValidNotebookTitle('My Conflicts Archive'), 'My Conflicts Archive');
	assert.throws(() => assertValidNotebookTitle('Conflicts'), err => err.code === 'validation_error');
	assert.throws(() => assertValidNotebookTitle('  cOnFlIcTs  '), err => err.code === 'validation_error');

	const cause = new Error('private upstream text');
	const svc = new ServiceError('write_outcome_unknown', { outcomeUnknown: true, details: { step: 2 }, cause });
	assert.equal(svc.code, 'write_outcome_unknown');
	assert.equal(svc.outcomeUnknown, true);
	assert.deepEqual(svc.details, { step: 2 });
	assert.equal(svc.cause, cause);
});

test('diagnostics redacts tokens, query strings, note text, regex patterns, and raw upstream messages', () => {
	const diag = requestDiagnostics({
		method: 'GET',
		path: '/notes?token=secret-value',
		operation: 'read_note',
		stage: 'fetch',
		status: 500,
		elapsedMs: 12.6,
		noteTitle: 'Sensitive Title',
		token: 'secret-token',
		pattern: '(a+)+',
	});
	assert.deepEqual(diag, { method: 'GET', operation: 'read_note', stage: 'fetch', status: 500, elapsedMs: 13 });

	const startup = captureStderr(() => {
		logStartup({
			host: '127.0.0.1',
			port: 41191,
			allowWrites: false,
			allowAttachmentWrites: false,
			authMode: 'passthrough',
			desktopBaseUrlConfigured: false,
			token: 'must-not-appear',
			query: 'secret=1',
		});
	});
	assert.equal(startup.lines.length, 1);
	assert.equal(startup.lines[0].includes('must-not-appear'), false);
	assert.equal(startup.lines[0].includes('secret=1'), false);
	const startupJson = JSON.parse(startup.lines[0]);
	assert.equal(startupJson.event, 'mcp_startup');
	assert.equal(startupJson.port, 41191);

	const rawCause = new Error('SQLITE note body=TOP_SECRET token=tok123 pattern=(foo|bar)');
	const err = new ServiceError('backend_request_failed', {
		cause: rawCause,
		diagnostics: requestDiagnostics({ method: 'GET', path: '/notes', status: 500, stage: 'http_response' }),
	});
	const logged = captureStderr(() => logOperationError(err, { tool: 'read_note', operation: 'get_note' }));
	assert.equal(logged.result, true);
	assert.equal(logged.lines.length, 1);
	assert.equal(logged.lines[0].includes('TOP_SECRET'), false);
	assert.equal(logged.lines[0].includes('tok123'), false);
	assert.equal(logged.lines[0].includes('(foo|bar)'), false);

	// Expected validation/not_found errors stay quiet.
	const quiet = captureStderr(() => logOperationError(new ServiceError('not_found'), { tool: 'read_note' }));
	assert.equal(quiet.result, false);
	assert.equal(quiet.lines.length, 0);
});

test('serializeAsciiJson produces pure 7-bit ASCII and endpoint validates URLs strictly', () => {
	const sample = { title: 'Café 日本語 😀', body: 'line\u2028break' };
	const serialized = serializeAsciiJson(sample);
	assert.match(serialized, /^[\x20-\x7e]+$/);
	assert.deepEqual(JSON.parse(serialized), sample);

	assert.equal(endpoint('http://127.0.0.1:41184///'), 'http://127.0.0.1:41184');
	assert.equal(endpoint('http://localhost:41184/api/'), 'http://localhost:41184/api');
	assert.equal(endpoint('http://[::1]:41184/'), 'http://[::1]:41184');
	assert.equal(endpoint('https://joplin.example.com/clipper/'), 'https://joplin.example.com/clipper');
	assert.throws(() => endpoint('http://joplin.example.com'), err => err.code === 'invalid_configuration');
	assert.equal(endpoint('http://joplin.example.com/', true), 'http://joplin.example.com');
	assert.throws(() => endpoint('https://user:pass@example.com'), err => err.code === 'invalid_configuration');
	assert.throws(() => endpoint('https://example.com/?token=abc'), err => err.code === 'invalid_configuration');
	assert.throws(() => endpoint('https://example.com/#frag'), err => err.code === 'invalid_configuration');

	assert.equal(tokenDigest('abc').length, 64);
	assert.equal(tokenDigest('abc'), tokenDigest('abc'));
	assert.notEqual(tokenDigest('abc'), tokenDigest('abd'));
});

test('legacy 3.x chunk-split UTF-8 is preserved by ASCII JSON writes and corrupted by raw UTF-8', async () => {
	const desktop = await createMockDesktop({ legacy3x: true, forceChunkSize: 1 });
	try {
		const folder = desktop.seedFolder({ title: 'Test' });
		const title = '筆記 🚀 café';
		const body = '中文內容與表情符號 🎉';

		// Confirm mock genuinely reproduces <= 3c7fdfea7 corruption on raw UTF-8 JSON.
		const rawRes = await fetch(`${desktop.url}/notes?token=${TEST_TOKEN}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ parent_id: folder.id, title, body }),
		});
		const rawCreated = await rawRes.json();
		assert.notEqual(rawCreated.title, title);
		assert.match(rawCreated.title, /\ufffd/);

		// Confirm desktop client preserves multibyte UTF-8 cleanly via \uXXXX ASCII JSON.
		const client = createDesktopClient({ baseUrl: desktop.url });
		const created = await client.requestJson('POST', '/notes', {
			body: { parent_id: folder.id, title, body },
			writing: true,
			auth: TEST_AUTH,
		});
		assert.equal(created.title, title);
		assert.equal(created.body, body);
	} finally {
		await desktop.close();
	}
});

test('port auto-discovery skips skipPort and reconnects on ECONNREFUSED only for reads', async () => {
	const [p1, p2] = await reservePorts(2);
	const startPort = Math.min(p1, p2);
	const endPort = Math.max(p1, p2);

	const desktop1 = await createMockDesktop({ port: startPort, token: TEST_TOKEN });
	let desktop2;
	// Scope loopback probes to this test's two ports so parallel test files on intermediate ephemeral ports cannot interfere.
	const scopedFetch = (input, init) => {
		const targetPort = Number(new URL(String(input)).port);
		if (targetPort !== startPort && targetPort !== endPort) {
			const err = new Error('connect ECONNREFUSED');
			err.code = 'ECONNREFUSED';
			return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: err }));
		}
		return globalThis.fetch(input, init);
	};
	try {
		// Skipping startPort should fail discovery even though desktop1 is alive there.
		const skipClient = createDesktopClient({
			portRange: [startPort, endPort],
			skipPort: startPort,
			pingTimeoutMs: 200,
			fetchImpl: scopedFetch,
		});
		const skipPing = await skipClient.ping();
		assert.deepEqual(skipPing, { reachable: false, baseUrl: null, port: null });

		// Normal discovery finds desktop1 on startPort.
		const client = createDesktopClient({
			portRange: [startPort, endPort],
			skipPort: endPort + 100,
			pingTimeoutMs: 200,
			fetchImpl: scopedFetch,
		});
		const ping1 = await client.ping();
		assert.deepEqual(ping1, { reachable: true, baseUrl: desktop1.url, port: startPort });

		// Populate token and semantic caches against desktop1.
		await client.verifyToken(TEST_AUTH);
		await client.probeSemanticSearch(TEST_AUTH);

		// Stop desktop1 and start desktop2 on endPort with a different token.
		await desktop1.close();
		desktop2 = await createMockDesktop({ port: endPort, token: 'new-desktop-token' });
		const seededNote = desktop2.seedNote({ title: 'After Restart' });

		// Write MUST NOT retry or auto-reconnect; it fails with write_outcome_unknown.
		await assert.rejects(
			() => client.requestJson('POST', '/notes', { body: { title: 'Lost' }, writing: true, auth: TEST_AUTH }),
			err => err instanceof ServiceError && err.code === 'write_outcome_unknown' && err.outcomeUnknown === true,
		);

		// Read hits ECONNREFUSED, invalidates discovered baseUrl + token cache, re-probes endPort,
		// and rejects the old token with unauthorized instead of trusting stale cache!
		await assert.rejects(
			() => client.requestJson('GET', `/notes/${seededNote.id}`, { auth: TEST_AUTH }),
			err => err instanceof ServiceError && err.code === 'unauthorized',
		);

		// New token succeeds against rediscovered desktop2.
		const newAuth = { token: 'new-desktop-token', tokenDigest: tokenDigest('new-desktop-token') };
		const fetched = await client.requestJson('GET', `/notes/${seededNote.id}`, { auth: newAuth });
		assert.equal(fetched.title, 'After Restart');
	} finally {
		await desktop1.close().catch(() => {});
		await desktop2?.close().catch(() => {});
	}
});

test('verifyToken caches positive entries per (baseUrl, tokenDigest), evicts oldest, and never caches 403 or outage', async () => {
	const desktop = await createMockDesktop({ token: TEST_TOKEN });
	try {
		const client = createDesktopClient({
			baseUrl: desktop.url,
			tokenCacheTtlMs: 60000,
			tokenCacheMaxEntries: 1,
		});

		// Bad token -> unauthorized, never cached.
		const badAuth = { token: 'wrong-token', tokenDigest: tokenDigest('wrong-token') };
		await assert.rejects(() => client.verifyToken(badAuth), err => err.code === 'unauthorized');
		await assert.rejects(() => client.verifyToken(badAuth), err => err.code === 'unauthorized');
		assert.equal(desktop.getRequests().filter(r => r.path === '/notes').length, 2);

		// Valid token -> cached after first call.
		desktop.clearRequests();
		const res1 = await client.verifyToken(TEST_AUTH);
		const res2 = await client.verifyToken(TEST_AUTH);
		assert.equal(res1.baseUrl, desktop.url);
		assert.equal(res2.baseUrl, desktop.url);
		assert.equal(desktop.getRequests().filter(r => r.path === '/notes').length, 1);

		// Rotate token on Desktop: next Desktop 403 invalidates cache entry.
		desktop.setToken('rotated-token');
		await assert.rejects(
			() => client.requestJson('GET', '/folders', { auth: TEST_AUTH }),
			err => err.code === 'unauthorized',
		);
		await assert.rejects(() => client.verifyToken(TEST_AUTH), err => err.code === 'unauthorized');

		// Confirm maxEntries = 1 evicts oldest cached entry.
		desktop.setEmptyToken(true);
		const authA = { token: 'tok-a', tokenDigest: tokenDigest('tok-a') };
		const authB = { token: 'tok-b', tokenDigest: tokenDigest('tok-b') };
		desktop.clearRequests();
		await client.verifyToken(authA);
		await client.verifyToken(authB);
		await client.verifyToken(authA); // Evicted by authB, so re-verified.
		assert.equal(desktop.getRequests().filter(r => r.path === '/notes').length, 3);
	} finally {
		await desktop.close();
	}

	// Unreachable Desktop -> desktop_unavailable (never unauthorized).
	const [closedPort] = await reservePorts(1);
	const offlineClient = createDesktopClient({ baseUrl: `http://127.0.0.1:${closedPort}`, requestTimeoutMs: 500 });
	await assert.rejects(
		() => offlineClient.verifyToken(TEST_AUTH),
		err => err instanceof ServiceError && err.code === 'desktop_unavailable',
	);
});

test('error classification distinguishes token 403 vs locked 403, pre-commit vs post-commit 500s, and binary ENOENT/404', async () => {
	const desktop = await createMockDesktop({ legacy3x: true, token: TEST_TOKEN });
	try {
		const client = createDesktopClient({ baseUrl: desktop.url });
		await client.verifyToken(TEST_AUTH);

		// Locked note body edit returns non-token 403 -> forbidden, keeping token cache warm.
		const locked = desktop.seedNote({ title: 'Locked', body: 'secret', is_locked: 1 });
		desktop.clearRequests();
		await assert.rejects(
			() => client.requestJson('PUT', `/notes/${locked.id}`, { body: { body: 'edit' }, writing: true, auth: TEST_AUTH }),
			err => err.code === 'forbidden' && err.outcomeUnknown === false,
		);
		await client.verifyToken(TEST_AUTH);
		assert.equal(desktop.getRequests().some(r => r.method === 'GET' && r.path === '/notes'), false);

		// Pre-commit validation & read-only HTTP 500 prefix mapping.
		await assert.rejects(
			() => client.requestJson('POST', '/folders', { body: { title: 'Conflicts' }, writing: true, auth: TEST_AUTH }),
			err => err.code === 'validation_error' && err.outcomeUnknown === false,
		);
		const tag = desktop.seedTag({ title: 'Existing' });
		await assert.rejects(
			() => client.requestJson('POST', '/tags', { body: { title: tag.title }, writing: true, auth: TEST_AUTH }),
			err => err.code === 'validation_error' && err.outcomeUnknown === false,
		);
		const roFolder = desktop.seedFolder({ title: 'Shared RO', share_id: 'share1', readOnly: true });
		await assert.rejects(
			() => client.requestJson('PUT', `/folders/${roFolder.id}`, { body: { title: 'Rename' }, writing: true, auth: TEST_AUTH }),
			err => err.code === 'read_only_item' && err.outcomeUnknown === false,
		);

		// Post-commit 500 or allowPreCommitErrorMapping: false -> ALWAYS write_outcome_unknown.
		await assert.rejects(
			() => client.requestJson('POST', '/folders', { body: { title: 'Conflicts' }, writing: true, postCommit: true, auth: TEST_AUTH }),
			err => err.code === 'write_outcome_unknown' && err.outcomeUnknown === true,
		);
		await assert.rejects(
			() => client.requestJson('PUT', `/folders/${roFolder.id}`, {
				body: { title: 'Rename' },
				writing: true,
				allowPreCommitErrorMapping: false,
				auth: TEST_AUTH,
			}),
			err => err.code === 'write_outcome_unknown' && err.outcomeUnknown === true,
		);

		// Encrypted note 500 is NOT in narrow pre-commit allowlist -> write_outcome_unknown.
		const encNote = desktop.seedNote({ title: 'Enc', encryption_applied: 1 });
		await assert.rejects(
			() => client.requestJson('PUT', `/notes/${encNote.id}`, { body: { title: 'X' }, writing: true, auth: TEST_AUTH }),
			err => err.code === 'write_outcome_unknown' && err.outcomeUnknown === true,
		);

		// Multipart upload always sends ASCII JSON props, and Resource is not ready stays write_outcome_unknown.
		const createdRes = await client.requestMultipart('POST', '/resources', {
			filename: 'note.txt',
			contentType: 'text/plain',
			bytes: Buffer.from('hello world'),
			props: { title: '附件 📄' },
			auth: TEST_AUTH,
		});
		assert.equal(createdRes.title, '附件 📄');
		assert.equal(createdRes.file_extension, 'txt');

		const idleRes = desktop.seedResource({ title: 'Stale', fetchStatus: 'idle', hasBlob: true, bytes: Buffer.from('stale') });
		const headCheck = await client.requestBinary(`/resources/${idleRes.id}/file`, { headersOnly: true, auth: TEST_AUTH });
		assert.equal(headCheck.ok, true);
		assert.equal(headCheck.bytes, undefined);

		await assert.rejects(
			() => client.requestMultipart('PUT', `/resources/${idleRes.id}`, {
				filename: 'new.txt',
				contentType: 'text/plain',
				bytes: Buffer.from('replacement'),
				props: { title: 'Updated Before Fail' },
				auth: TEST_AUTH,
			}),
			err => err.code === 'write_outcome_unknown' && err.outcomeUnknown === true,
		);
		assert.equal(idleRes.title, 'Updated Before Fail');

		// Missing blob returns 500 ENOENT in legacy3x -> attachment_not_downloaded.
		const missingBlob = desktop.seedResource({ title: 'Missing', hasBlob: false });
		await assert.rejects(
			() => client.requestBinary(`/resources/${missingBlob.id}/file`, { auth: TEST_AUTH }),
			err => err.code === 'attachment_not_downloaded',
		);

		// Empty DELETE response returns null.
		const deletable = desktop.seedNote({ title: 'Del' });
		assert.equal(await client.requestJson('DELETE', `/notes/${deletable.id}`, { writing: true, auth: TEST_AUTH }), null);
	} finally {
		await desktop.close();
	}

	// Missing blob returns 404 in devLatest -> attachment_not_downloaded.
	const devDesktop = await createMockDesktop({ legacy3x: false, token: TEST_TOKEN });
	try {
		const client = createDesktopClient({ baseUrl: devDesktop.url });
		const missingBlob = devDesktop.seedResource({ title: 'Missing', hasBlob: false });
		await assert.rejects(
			() => client.requestBinary(`/resources/${missingBlob.id}/file`, { auth: TEST_AUTH }),
			err => err.code === 'attachment_not_downloaded',
		);
	} finally {
		await devDesktop.close();
	}
});

test('collectAllPages handles upstream has_more off-by-one and enforces maxPages', async () => {
	const desktop = await createMockDesktop({ token: TEST_TOKEN });
	try {
		const client = createDesktopClient({ baseUrl: desktop.url });
		desktop.seedNote({ title: 'N1' });
		desktop.seedNote({ title: 'N2' });

		// Exact multiple of limit=2 causes mock Desktop to return has_more: true on page 1, then [] on page 2.
		const items = await client.collectAllPages(
			page => client.requestJson('GET', '/notes', { query: { page, limit: 2, fields: 'id,title' }, auth: TEST_AUTH }),
		);
		assert.equal(items.length, 2);

		await assert.rejects(
			() => client.collectAllPages(async () => ({ items: [{ id: '1' }], has_more: true }), { maxPages: 3 }),
			err => err.code === 'scan_limit_exceeded',
		);
	} finally {
		await desktop.close();
	}
});

test('probeSemanticSearch and callSemanticSearch handle caching, disabled tools, errors, and JSON parsing', async () => {
	const desktop = await createMockDesktop({
		token: TEST_TOKEN,
		mcpEnabled: true,
		semanticToolEnabled: true,
		semanticResults: [{ note_id: 'a'.repeat(32), title: 'Hit', notebook_id: '', chunk_index: 0, chunk_text: 'hello', score: 0.91 }],
	});
	try {
		const client = createDesktopClient({ baseUrl: desktop.url, semanticCacheTtlMs: 30000 });

		// Cached probe.
		assert.deepEqual(await client.probeSemanticSearch(TEST_AUTH), { desktopMcpEnabled: true, semanticSearchAvailable: true });
		assert.deepEqual(await client.probeSemanticSearch(TEST_AUTH), { desktopMcpEnabled: true, semanticSearchAvailable: true });
		assert.equal(desktop.getRequests().filter(r => r.path === '/mcp').length, 1);

		// Successful call with multibyte query.
		const searchRes = await client.callSemanticSearch({ query: '搜尋 🔍' }, TEST_AUTH);
		assert.equal(searchRes.total, 1);
		assert.equal(searchRes.results[0].title, 'Hit');

		// Mutual-exclusion error in result.isError (plain text, NOT JSON).
		await assert.rejects(
			() => client.callSemanticSearch({ query: 'x', notebook_id: 'a'.repeat(32), tag_id: 'b'.repeat(32) }, TEST_AUTH),
			err => err.code === 'invalid_tool_arguments',
		);

		// Generic result.isError maps to semantic_search_unavailable.
		desktop.setMcpState({ semanticIsError: true, semanticErrorMessage: 'Index failed' });
		await assert.rejects(
			() => client.callSemanticSearch({ query: 'x' }, TEST_AUTH),
			err => err.code === 'semantic_search_unavailable',
		);

		// Disabled tool invalidates semantic cache and returns semantic_search_unavailable.
		desktop.setMcpState({ semanticIsError: false, semanticToolEnabled: false });
		await assert.rejects(
			() => client.callSemanticSearch({ query: 'x' }, TEST_AUTH),
			err => err.code === 'semantic_search_unavailable',
		);
		assert.deepEqual(await client.probeSemanticSearch(TEST_AUTH), { desktopMcpEnabled: true, semanticSearchAvailable: false });

		// HTTP 403 MCP disabled invalidates semantic cache without failing token cache.
		desktop.setMcpState({ mcpEnabled: false });
		await client.verifyToken(TEST_AUTH);
		await assert.rejects(
			() => client.callSemanticSearch({ query: 'x' }, TEST_AUTH),
			err => err.code === 'semantic_search_unavailable',
		);
		assert.deepEqual(await client.probeSemanticSearch(TEST_AUTH), { desktopMcpEnabled: false, semanticSearchAvailable: false });
	} finally {
		await desktop.close();
	}
});

test('probeSemanticSearch rediscovers Desktop after restart on a new port instead of caching disabled', async () => {
	const [p1, p2] = await reservePorts(2);
	const startPort = Math.min(p1, p2);
	const endPort = Math.max(p1, p2);
	const desktop1 = await createMockDesktop({ port: startPort, token: TEST_TOKEN, mcpEnabled: true, semanticToolEnabled: true });
	let desktop2;
	const scopedFetch = (input, init) => {
		const targetPort = Number(new URL(String(input)).port);
		if (targetPort !== startPort && targetPort !== endPort) {
			const err = new Error('connect ECONNREFUSED');
			err.code = 'ECONNREFUSED';
			return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: err }));
		}
		return globalThis.fetch(input, init);
	};
	try {
		const client = createDesktopClient({
			portRange: [startPort, endPort],
			skipPort: endPort + 100,
			pingTimeoutMs: 200,
			semanticCacheTtlMs: 30000,
			fetchImpl: scopedFetch,
		});
		assert.deepEqual(await client.ping(), { reachable: true, baseUrl: desktop1.url, port: startPort });

		// Restart Desktop on endPort with semantic search enabled before calling probeSemanticSearch.
		await desktop1.close();
		desktop2 = await createMockDesktop({ port: endPort, token: TEST_TOKEN, mcpEnabled: true, semanticToolEnabled: true });

		const probe = await client.probeSemanticSearch(TEST_AUTH);
		assert.deepEqual(probe, { desktopMcpEnabled: true, semanticSearchAvailable: true });
	} finally {
		await desktop1.close().catch(() => {});
		await desktop2?.close().catch(() => {});
	}
});

test('mock desktop faithfully reproduces remaining upstream quirks for Stage 2/3 tests', async () => {
	const desktop = await createMockDesktop({ legacy3x: true, token: TEST_TOKEN });
	try {
		const roFolder = desktop.seedFolder({ title: 'RO Folder', share_id: 's1', readOnly: true });
		const childNote = desktop.seedNote({ parent_id: roFolder.id, title: 'Child', share_id: 's1' });
		const conflictNote = desktop.seedNote({ parent_id: roFolder.id, title: 'Conflict', is_conflict: 1 });
		const lockedNote = desktop.seedNote({ title: 'Locked Match', body: 'needle', is_locked: 1 });
		const danglingRes = desktop.seedResource({ title: 'Dangling', danglingNotes: true });
		desktop.attachResource(danglingRes.id, lockedNote.id);

		// GET /folders/:id/notes includes conflicts.
		const fnRes = await fetch(`${desktop.url}/folders/${roFolder.id}/notes?fields=id,is_conflict&token=${TEST_TOKEN}`);
		const fnData = await fnRes.json();
		assert.equal(fnData.items.some(n => n.id === conflictNote.id && n.is_conflict === 1), true);

		// GET /search returns locked notes in legacy3x.
		const searchRes = await fetch(`${desktop.url}/search?query=needle&fields=id,is_locked&token=${TEST_TOKEN}`);
		const searchData = await searchRes.json();
		assert.equal(searchData.items.some(n => n.id === lockedNote.id), true);

		// DELETE /notes/:id bypasses read-only share check.
		const delNoteRes = await fetch(`${desktop.url}/notes/${childNote.id}?token=${TEST_TOKEN}`, { method: 'DELETE' });
		assert.equal(delNoteRes.status, 200);
		assert.ok(childNote.deleted_time > 0);

		// Reset childNote and confirm DELETE /folders/:id trashes child BEFORE rejecting read-only folder.
		childNote.deleted_time = 0;
		const delFolderRes = await fetch(`${desktop.url}/folders/${roFolder.id}?token=${TEST_TOKEN}`, { method: 'DELETE' });
		assert.equal(delFolderRes.status, 500);
		assert.ok(childNote.deleted_time > 0);
		assert.equal(roFolder.deleted_time, 0);

		// GET /resources/:id/notes throws 500 on dangling resource.
		const rnRes = await fetch(`${desktop.url}/resources/${danglingRes.id}/notes?token=${TEST_TOKEN}`);
		assert.equal(rnRes.status, 500);

		// POST /notes tracks external image URL detection.
		await fetch(`${desktop.url}/notes?token=${TEST_TOKEN}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'Img', body: '![pic](https://example.com/a.png)' }),
		});
		const lastPost = desktop.getRequests().findLast(r => r.method === 'POST' && r.path === '/notes');
		assert.equal(lastPost.hasExternalImageUrl, true);
	} finally {
		await desktop.close();
	}
});
