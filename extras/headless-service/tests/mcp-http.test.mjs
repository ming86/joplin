import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { createAccountRegistry, ServiceError } from '../index.mjs';
import { startMcpHttpServer } from '../src/mcp/http.mjs';
import { createPayloadCapacity } from '../src/payload-capacity.mjs';
import { account, backend, initialRevisionId, note, noteId, folderId } from './fixtures.mjs';

const token = 'test-http-token';
const version = '2025-11-25';
/** Build a JSON-RPC request without coupling tests to the session implementation. */
const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
/** Build a tools/call request using the public tool argument shape. */
const call = (id, name, args = {}) => request(id, 'tools/call', { name, arguments: args });
/** Expose explicit backend progress so concurrency checks need no timing guesses. */
function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
	return { promise, resolve, reject };
}
/** Start the real account adapter and HTTP transport with a controllable backend. */
async function start(t, customBackend = backend(), options = {}) {
	const config = account();
	const service = createAccountRegistry([config], { makeBackend: () => customBackend }).forPrincipal(config.id, config.id);
	const server = await startMcpHttpServer({ service, bearerToken: token, ...options });
	t.after(() => server.close());
	return server;
}
/** Make one real HTTP request, collecting its status, headers and complete body. */
function exchange(server, message, { method = 'POST', path = '/mcp', headers = {}, raw } = {}) {
	const body = raw ?? (message === undefined ? undefined : JSON.stringify(message));
	return new Promise((resolve, reject) => {
		const req = http.request(`${server.baseUrl}${path}`, {
			method,
			agent: false,
			headers: Object.fromEntries(Object.entries({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'MCP-Protocol-Version': version, ...headers }).filter(([, value]) => value !== undefined)),
		}, res => {
			const parts = [];
			res.on('data', part => parts.push(part));
			res.on('error', reject);
			res.on('end', () => {
				const text = Buffer.concat(parts).toString();
				resolve({ status: res.statusCode, headers: res.headers, text, json: text ? JSON.parse(text) : undefined });
			});
		});
		req.on('error', reject);
		req.end(body);
	});
}

test('HTTP MCP initializes without a version header and serves account-bound read-only tools independently', async t => {
	const server = await start(t);
	const init = await exchange(server, request(1, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '1' } }), { headers: { 'MCP-Protocol-Version': undefined } });
	assert.equal(init.status, 200);
	assert.equal(init.json.result.protocolVersion, version);
	assert.equal(init.headers['mcp-session-id'], undefined);
	const list = await exchange(server, request(2, 'tools/list'));
	assert.equal(list.status, 200);
	assert.ok(list.json.result.tools.length > 0);
	assert.ok(list.json.result.tools.every(tool => tool.annotations.readOnlyHint));
	const read = await exchange(server, call(3, 'read_note', { id: noteId }));
	assert.equal(read.status, 200);
	assert.equal(Object.hasOwn(read.json.result.structuredContent, 'accountEmail'), false);
	assert.equal(read.json.result.structuredContent.body, 'alice');
	const denied = await exchange(server, call(4, 'create_note', { notebook_id: folderId, title: 'x' }));
	assert.equal(denied.json.error.code, -32602);
});

test('HTTP MCP enforces bearer credentials, exact origins and POST-only access', async t => {
	const origin = 'https://client.example';
	const server = await start(t, backend(), { allowedOrigins: [origin] });
	for (const authorization of [undefined, 'Bearer wrong-token']) {
		const response = await exchange(server, request(1, 'ping'), { headers: { Authorization: authorization } });
		assert.equal(response.status, 401);
		assert.equal(response.headers['www-authenticate'], 'Bearer');
	}
	assert.equal((await exchange(server, request(1, 'ping'), { headers: { Origin: 'https://other.example' } })).status, 403);
	assert.equal((await exchange(server, request(1, 'ping'), { headers: { Origin: origin } })).status, 200);
	for (const method of ['GET', 'DELETE']) {
		const response = await exchange(server, undefined, { method });
		assert.equal(response.status, 405);
		assert.equal(response.headers.allow, 'POST');
	}
});

test('HTTP MCP validates listener hosts and closes rejected oversized bodies', async t => {
	const server = await start(t, backend(), { payloadCapacity: createPayloadCapacity({ limitBytes: 128 }) });
	const rejected = await exchange(server, request(1, 'ping'), { headers: { Host: 'other.example' } });
	assert.equal(rejected.status, 403);
	assert.deepEqual(rejected.json, { error: 'host_not_allowed' });
	for (const host of ['localhost', '127.0.0.1', '[::1]']) {
		const response = await exchange(server, request(1, 'ping'), { headers: { Host: `${host}:${server.port}` } });
		assert.equal(response.status, 200);
	}
	const oversized = await exchange(server, undefined, { raw: 'x'.repeat(256), headers: { Connection: 'keep-alive' } });
	assert.equal(oversized.status, 503);
	assert.equal(oversized.json.error.data.code, 'resource_capacity_exceeded');
	assert.equal(oversized.headers.connection, 'close');
});

test('HTTP MCP rejects nonboolean write permissions before opening a listener', async () => {
	for (const options of [{ allowWrites: 'false' }, { allowAttachmentWrites: 1 }]) {
		await assert.rejects(startMcpHttpServer({ service: {}, bearerToken: token, ...options }), /invalid_mcp_write_flags/);
	}
});

test('HTTP MCP accepts notifications and client responses with empty 202 replies', async t => {
	let writes = 0;
	const b = backend();
	b.createNoteWithRevision = async () => { writes++; throw Error('notification executed a tool'); };
	const server = await start(t, b, { allowWrites: true });
	for (const message of [
		{ jsonrpc: '2.0', method: 'tools/call', params: { name: 'create_note', arguments: { title: 'x' } } },
		{ jsonrpc: '2.0', id: 1, result: {} },
	]) {
		const response = await exchange(server, message);
		assert.equal(response.status, 202);
		assert.equal(response.text, '');
	}
	assert.equal(writes, 0);
});

test('HTTP MCP rejects malformed bodies, unsupported media and versions, and accepts large requests', async t => {
	const server = await start(t);
	for (const raw of ['{broken', JSON.stringify([request(1, 'ping')])]) assert.equal((await exchange(server, undefined, { raw })).status, 400);
	assert.equal((await exchange(server, request(1, 'ping'), { headers: { 'Content-Type': 'text/plain' } })).status, 415);
	for (const protocol of [undefined, '2099-01-01']) assert.equal((await exchange(server, request(1, 'tools/list'), { headers: { 'MCP-Protocol-Version': protocol } })).status, 400);
	const largeRequest = request(2, 'ping', { padding: 'x'.repeat(256 * 1024) });
	assert.ok(Buffer.byteLength(JSON.stringify(largeRequest)) > 256 * 1024);
	const largeResponse = await exchange(server, largeRequest);
	assert.equal(largeResponse.status, 200);
	assert.deepEqual(largeResponse.json.result, {});
});

test('HTTP MCP scopes identical ids to each POST and bounds total active dispatches at eight', { timeout: 10000 }, async t => {
	const b = backend();
	const entered = deferred();
	const release = deferred();
	let calls = 0;
	b.getNote = async () => {
		calls++;
		if (calls === 8) entered.resolve();
		await release.promise;
		return { ...note, body: 'independent' };
	};
	const server = await start(t, b);
	t.after(() => release.resolve());
	const active = Array.from({ length: 8 }, () => exchange(server, call('same-id', 'read_note', { id: noteId })));
	await entered.promise;
	const excess = await exchange(server, call('ninth', 'read_note', { id: noteId }));
	assert.equal(excess.status, 503);
	assert.equal(calls, 8);
	release.resolve();
	for (const response of await Promise.all(active)) {
		assert.equal(response.status, 200);
		assert.equal(response.json.id, 'same-id');
		assert.equal(response.json.result.structuredContent.body, 'independent');
	}
	assert.equal((await exchange(server, call('next', 'read_note', { id: noteId }))).status, 200);
});

test('HTTP MCP returns consistent discovery responses and isolates concurrent attachment responses', { timeout: 10000 }, async t => {
	const resourceId = 'c'.repeat(32);
	const contentBase64 = 'AAECAw==';
	const payloadCapacity = createPayloadCapacity();
	const entered = deferred();
	const calls = [];
	const releases = [deferred(), deferred()];
	const service = {
		async readAttachment(id, signal, owner) {
			const release = releases[calls.length];
			calls.push({ signal, owner });
			owner.reserve(contentBase64.length);
			if (calls.length === releases.length) entered.resolve();
			await release.promise;
			return { id, filename: 'image.png', mime: 'image/png', contentBase64 };
		},
	};
	const server = await startMcpHttpServer({ service, payloadCapacity, bearerToken: token, semanticEnabled: false });
	t.after(() => server.close());
	t.after(() => releases.forEach(release => release.resolve()));
	const list = async () => (await exchange(server, request(1, 'tools/list'))).json.result.tools;
	const startupTools = await list();
	assert.equal(startupTools.length, 17);
	assert.ok(!startupTools.some(tool => tool.name === 'semantic_search_notes'));
	const initialization = request(2, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '1' } });
	const { instructions } = (await exchange(server, initialization)).json.result;
	assert.match(instructions, /search_notes \(note-level keyword\)/);
	assert.doesNotMatch(instructions, /semantic_search_notes|hybrid/);

	const pending = releases.map(() => exchange(server, call('same-id', 'read_attachment', { id: resourceId })));
	await entered.promise;
	const notification = await exchange(server, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'same-id' } });
	assert.equal(notification.status, 202);
	assert.deepEqual(await list(), startupTools);
	assert.equal((await exchange(server, initialization)).json.result.instructions, instructions);
	assert.notEqual(calls[0].signal, calls[1].signal);
	assert.notEqual(calls[0].owner, calls[1].owner);
	for (const { signal, owner } of calls) {
		assert.equal(signal.aborted, false);
		assert.equal(owner.capacity, payloadCapacity);
		assert.equal(owner.usedBytes, contentBase64.length);
	}

	releases[0].resolve();
	const first = await Promise.race(pending);
	assert.deepEqual(first.json.result.content[1], { type: 'image', data: contentBase64, mimeType: 'image/png' });
	assert.equal(calls[0].owner.usedBytes, 0);
	assert.equal(calls[1].signal.aborted, false);
	assert.equal(calls[1].owner.usedBytes, contentBase64.length);
	releases[1].resolve();
	for (const response of await Promise.all(pending)) assert.deepEqual(response.json, first.json);
	assert.equal(payloadCapacity.usedBytes, 0);
});

test('HTTP readiness checks backend availability while liveness remains healthy', async t => {
	const b = backend();
	b.listNoteSummaries = async () => { throw Error('private backend failure'); };
	const server = await start(t, b);
	const live = await exchange(server, undefined, { method: 'GET', path: '/healthz' });
	assert.equal(live.status, 200);
	const ready = await exchange(server, undefined, { method: 'GET', path: '/readyz' });
	assert.equal(ready.status, 503);
	assert.deepEqual(ready.json, { ready: false });
});

test('HTTP readiness shares one backend probe across concurrent requests and probes again afterward', { timeout: 10000 }, async t => {
	const b = backend();
	const entered = deferred();
	const release = deferred();
	let calls = 0;
	b.listNoteSummaries = async () => {
		calls++;
		entered.resolve();
		await release.promise;
		return { items: [], hasMore: false };
	};
	const server = await start(t, b);
	t.after(() => release.resolve());
	const active = Array.from({ length: 3 }, () => exchange(server, undefined, { method: 'GET', path: '/readyz' }));
	await entered.promise;
	// A separate liveness round trip lets the listener admit the queued readiness requests.
	assert.equal((await exchange(server, undefined, { method: 'GET', path: '/healthz' })).status, 200);
	assert.equal(calls, 1);
	release.resolve();
	for (const response of await Promise.all(active)) {
		assert.equal(response.status, 200);
		assert.deepEqual(response.json, { ready: true });
	}
	assert.equal((await exchange(server, undefined, { method: 'GET', path: '/readyz' })).status, 200);
	assert.equal(calls, 2);
});

test('HTTP shutdown aborts the dispatched account operation', { timeout: 10000 }, async t => {
	const b = backend();
	const entered = deferred();
	let signal;
	b.getNote = async (_id, operationSignal) => {
		signal = operationSignal;
		entered.resolve();
		await new Promise(resolve => operationSignal.addEventListener('abort', resolve, { once: true }));
		throw new ServiceError('request_cancelled');
	};
	const server = await start(t, b);
	const pending = exchange(server, call(1, 'read_note', { id: noteId }));
	await entered.promise;
	await server.close();
	assert.equal(signal.aborted, true);
	assert.equal(JSON.parse((await pending).json.result.content[0].text).error.code, 'request_cancelled');
});

test('HTTP client disconnection leaves dispatched write work running', { timeout: 10000 }, async t => {
	const b = backend();
	const entered = deferred();
	const release = deferred();
	const completed = deferred();
	let signal;
	let writes = 0;
	b.createNoteWithRevision = async (input, operationSignal) => {
		signal = operationSignal;
		writes++;
		entered.resolve();
		await release.promise;
		completed.resolve();
		return { ...note, title: input.title, notebook_id: input.notebook_id, body: input.body ?? '', updated_time: 101, revision_id: '2'.repeat(32) };
	};
	const server = await start(t, b, { allowWrites: true });
	t.after(() => release.resolve());
	const req = http.request(`${server.baseUrl}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'MCP-Protocol-Version': version } });
	const requestError = deferred();
	let expectedDisconnect = false;
	req.once('error', error => { if (!expectedDisconnect) requestError.reject(error); });
	req.end(JSON.stringify(call(1, 'create_note', { notebook_id: folderId, title: 'saved after disconnect' })));
	await Promise.race([entered.promise, requestError.promise]);
	const disconnected = new Promise(resolve => req.once('close', resolve));
	expectedDisconnect = true;
	req.destroy();
	await disconnected;
	assert.equal(signal.aborted, false);
	release.resolve();
	await completed.promise;
	assert.equal(writes, 1);
	assert.equal(signal.aborted, false);
});

test('HTTP keeps a small edit to a large note response compact', async t => {
	const b = backend();
	const body = `${'x'.repeat(2 * 1024 * 1024)}needle`;
	const savedBody = `${'x'.repeat(2 * 1024 * 1024)}updated`;
	const largeNote = { ...note, body };
	let writes = 0;
	b.getNote = async () => ({ ...largeNote });
	b.updateNote = async (_id, patch) => { writes++; return { ...largeNote, ...patch, body: savedBody }; };
	const server = await start(t, b, { allowWrites: true });
	const response = await exchange(server, call(1, 'update_note', { id: noteId, base_revision_id: initialRevisionId, replace_text: { find: 'needle', replace: 'updated' } }));
	assert.equal(response.status, 200);
	assert.equal(response.json.result.isError, false);
	const result = response.json.result.structuredContent;
	assert.deepEqual(Object.keys(result).sort(), ['body_length', 'body_sha256', 'body_size_bytes', 'body_total_line_count', 'changed', 'id', 'previous_revision_id', 'revision_id', 'updated_time']);
	assert.equal(result.body_length, savedBody.length);
	assert.equal(result.body_size_bytes, Buffer.byteLength(savedBody));
	assert.equal(result.body_sha256, createHash('sha256').update(savedBody, 'utf8').digest('hex'));
	assert.equal(result.body_total_line_count, 1);
	assert.ok(Buffer.byteLength(response.text) < 10_000, 'the reply does not echo the large updated note body');
	assert.equal(writes, 1);
});
