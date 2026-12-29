import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mcpForwarder, type McpForwarderTarget } from '../src/mcp-forwarder.js';

/** Substitute the private service binding without changing global OAuth HTTP fetches. */
let sidecarFetch: Fetcher['fetch'] = async () => {
	throw new Error('Unexpected sidecar request');
};

function makeTarget(overrides: {
	expectedPathname?: string;
	accountId?: string;
	endpoint?: string;
	bearerToken?: string;
} = {}): McpForwarderTarget {
	return {
		expectedPathname: overrides.expectedPathname ?? '/mcp',
		upstream: {
			accountId: overrides.accountId ?? 'personal',
			binding: {
				fetch: (input, init) => sidecarFetch(input, init),
				connect: () => { throw new Error('Unexpected TCP connection'); },
			},
			endpoint: overrides.endpoint ?? 'http://localhost:41191/mcp',
			bearerToken: overrides.bearerToken ?? 'sidecar-secret',
		},
	};
}

function makeRequest(path = '/mcp', init: RequestInit = {}): Request {
	return new Request(`https://oauth.example.test${path}`, {
		method: 'POST',
		headers: {
			Authorization: 'Bearer oauth-client-token',
			Cookie: 'session=client-cookie',
			'Content-Type': 'application/json',
			'Content-Encoding': 'identity',
			Accept: 'application/json, text/event-stream',
			'MCP-Protocol-Version': '2026-07-28',
			'Mcp-Method': 'tools/call',
			'Mcp-Name': 'create_note',
			Origin: 'https://client.example.test',
			'X-Forwarded-For': '198.51.100.7',
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call' }),
		...init,
	});
}

/** Capture the forwarder's structured error events without changing their runtime behavior. */
async function captureErrorLogs<T>(run: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
	const logs: string[] = [];
	const originalError = console.error;
	console.error = ((message: unknown) => {
		if (typeof message === 'string') logs.push(message);
	}) as typeof console.error;
	try {
		return { result: await run(), logs };
	} finally {
		console.error = originalError;
	}
}

afterEach(() => {
	sidecarFetch = async () => { throw new Error('Unexpected sidecar request'); };
});

test('forwards authenticated MCP requests to the parameterized account target without inert session headers', async () => {
	let fetchTarget: URL | undefined;
	let fetchInit: RequestInit | undefined;
	const request = makeRequest('/mcp/work?route=/admin', {
		headers: {
			Authorization: 'Bearer another-oauth-token',
			Cookie: 'session=another-client-cookie',
			'Content-Type': 'application/json',
			'Content-Encoding': 'identity',
			Accept: 'application/json, text/event-stream',
			'MCP-Protocol-Version': '2026-07-28',
			'Mcp-Method': 'tools/call',
			'Mcp-Name': 'create_note',
			Origin: 'https://client.example.test',
			'X-Forwarded-For': '198.51.100.7',
		},
	});
	const body = request.clone().text();
	sidecarFetch = async (input, init) => {
		fetchTarget = new URL(String(input));
		fetchInit = init;
		return new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
			status: 200,
			headers: {
				'Content-Type': 'application/json',
				'MCP-Protocol-Version': '2026-07-28',
				'Mcp-Session-Id': 'sidecar-session',
				'Mcp-Session-Terminated': 'true',
				'Content-Encoding': 'gzip',
				'Content-Length': '1234',
				Allow: 'POST',
				'Retry-After': '15',
				'WWW-Authenticate': 'Bearer realm="private-sidecar"',
				'Cache-Control': 'public, max-age=3600',
			},
		});
	};

	const target = makeTarget({
		expectedPathname: '/mcp/work',
		accountId: 'work',
		endpoint: 'http://localhost:41192/mcp',
		bearerToken: 'work-sidecar-secret',
	});
	const response = await mcpForwarder(request, target);

	assert.equal(fetchTarget?.href, 'http://localhost:41192/mcp');
	assert.equal(fetchInit?.method, 'POST');
	assert.equal(fetchInit?.redirect, 'manual');
	assert.equal(await new Response(fetchInit?.body as BodyInit).text(), await body);
	const forwardedHeaders = new Headers(fetchInit?.headers);
	assert.equal(forwardedHeaders.get('authorization'), 'Bearer work-sidecar-secret');
	assert.equal(forwardedHeaders.get('content-type'), 'application/json');
	assert.equal(forwardedHeaders.get('content-encoding'), 'identity');
	assert.equal(forwardedHeaders.get('accept'), 'application/json, text/event-stream');
	assert.equal(forwardedHeaders.get('mcp-protocol-version'), '2026-07-28');
	assert.equal(forwardedHeaders.get('mcp-method'), 'tools/call');
	assert.equal(forwardedHeaders.get('mcp-name'), 'create_note');
	assert.equal(forwardedHeaders.get('origin'), 'https://client.example.test');
	assert.equal(forwardedHeaders.has('cookie'), false);
	assert.equal(forwardedHeaders.has('x-forwarded-for'), false);
	assert.equal(response.status, 200);
	assert.equal(await response.text(), '{"jsonrpc":"2.0","id":1,"result":{}}');
	assert.equal(response.headers.get('content-type'), 'application/json');
	assert.equal(response.headers.get('content-encoding'), null);
	assert.equal(response.headers.get('content-length'), null);
	assert.equal(response.headers.get('mcp-protocol-version'), '2026-07-28');
	assert.equal(response.headers.get('mcp-session-id'), null);
	assert.equal(response.headers.get('mcp-session-terminated'), null);
	assert.equal(response.headers.get('allow'), 'POST');
	assert.equal(response.headers.get('retry-after'), '15');
	assert.equal(response.headers.get('www-authenticate'), null);
	assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('rejects mismatched paths and non-POST methods without contacting the sidecar', async () => {
	let calls = 0;
	sidecarFetch = async () => {
		calls += 1;
		return new Response('unexpected');
	};

	const pathResponse = await mcpForwarder(makeRequest('/mcp'), makeTarget({ expectedPathname: '/mcp/work' }));
	const methodResponse = await mcpForwarder(makeRequest('/mcp/work', { method: 'GET', body: undefined }), makeTarget({ expectedPathname: '/mcp/work' }));

	assert.equal(pathResponse.status, 404);
	assert.equal(methodResponse.status, 405);
	assert.equal(methodResponse.headers.get('allow'), 'POST');
	assert.equal(calls, 0);
});

test('logs account_id and safe Node/workerd stack frames without error headlines, tokens, or retries', async () => {
	let calls = 0;
	sidecarFetch = async () => {
		calls += 1;
		const cause = Object.assign(new Error('PRIVATE_NOTE_TEXT https://sidecar.example.test/mcp?access_token=private-query'), {
			code: 'ECONNREFUSED',
			errno: -111,
			syscall: 'connect',
		});
		const wrapper = new Error('upstream rejected PRIVATE_ERROR_HEADLINE');
		Object.defineProperty(wrapper, 'cause', { value: cause });
		const error = new TypeError('Network connection lost.');
		Object.defineProperty(error, 'cause', { value: wrapper });
		error.stack = [
			'TypeError: Network connection lost. PRIVATE_STACK_HEADLINE',
			'    at mcpForwarder (file:///safe/forwarder.js?token=private-query:10:2)',
			'    at call (file:///safe/forwarder.js:11:3)',
			'    at async mcpForwarder (index.js:142:20)',
			'    at index.js:210:5',
			'    at Fetcher.fetch (cloudflare-internal:fetcher:10:5)',
			'    at leak (user@secret.js:1:1)',
			'    at leakHash (index.js#secret:1:1)',
			'    at leakUrl (https://evil.example/bundle.js:1:1)',
		].join('\n');
		throw error;
	};

	const request = makeRequest('/mcp/work?route=private-route', {
		body: '{"text":"private-request-note-body"}',
	});
	const { result: response, logs } = await captureErrorLogs(() => mcpForwarder(request, makeTarget({
		expectedPathname: '/mcp/work',
		accountId: 'work',
		endpoint: 'http://localhost:41192/mcp',
		bearerToken: 'secret-work-token-value',
	})));

	assert.equal(calls, 1);
	assert.equal(response.status, 502);
	assert.equal(await response.text(), '{"error":"upstream_unavailable"}');
	assert.equal(response.headers.get('cache-control'), 'no-store');
	assert.equal(logs.length, 1);
	const log = JSON.parse(logs[0]!) as {
		event: string;
		operation: string;
		layer: string;
		account_id: string;
		elapsed_ms: number;
		error: {
			name: string;
			message?: string;
			stack?: string[];
			cause: {
				name: string;
				message?: string;
				cause: { code: string; errno: number; syscall: string; message?: string };
			};
		};
	};
	assert.equal(log.event, 'mcp_forwarding_failure');
	assert.equal(log.operation, 'forward_mcp');
	assert.equal(log.layer, 'vpc_service_binding');
	assert.equal(log.account_id, 'work');
	assert.equal(typeof log.elapsed_ms, 'number');
	assert.equal(log.error.name, 'TypeError');
	assert.equal(log.error.message, 'Network connection lost.');
	assert.deepEqual(log.error.stack, [
		'file:///safe/forwarder.js:11:3',
		'index.js:142:20',
		'index.js:210:5',
		'cloudflare-internal:fetcher:10:5',
	]);
	assert.equal(log.error.cause.message, undefined);
	assert.equal(log.error.cause.cause.code, 'ECONNREFUSED');
	assert.equal(log.error.cause.cause.errno, -111);
	assert.equal(log.error.cause.cause.syscall, 'connect');
	assert.equal(log.error.cause.cause.message, undefined);
	assert.doesNotMatch(JSON.stringify(log), /PRIVATE_NOTE_TEXT|PRIVATE_ERROR_HEADLINE|PRIVATE_STACK_HEADLINE|private-query|private-request-note-body|private-route|user@secret|leakHash|evil\.example|secret-work-token-value/);
});

test('translates upstream 401 to 502 while forwarding 403/5xx/4xx and logging account_id without secrets', async () => {
	const upstreamResponses = [
		new Response('private authentication response', { status: 401 }),
		new Response('{"error":"origin_not_allowed"}', { status: 403, headers: { 'Content-Type': 'application/json' } }),
		new Response('private server response', { status: 503 }),
		new Response('private client response', { status: 400 }),
	];
	sidecarFetch = async () => upstreamResponses.shift()!;
	const target = makeTarget({ accountId: 'work', bearerToken: 'secret-work-token' });

	const { result: responses, logs } = await captureErrorLogs(async () => Promise.all([
		mcpForwarder(makeRequest(), target),
		mcpForwarder(makeRequest(), target),
		mcpForwarder(makeRequest(), target),
		mcpForwarder(makeRequest(), target),
	]));

	assert.deepEqual(responses.map(response => response.status), [502, 403, 503, 400]);
	assert.deepEqual(await Promise.all(responses.map(response => response.text())), [
		'{"error":"upstream_unavailable"}',
		'{"error":"origin_not_allowed"}',
		'private server response',
		'private client response',
	]);
	assert.equal(responses[0]!.headers.get('cache-control'), 'no-store');
	assert.equal(responses[0]!.headers.get('x-content-type-options'), 'nosniff');
	assert.equal(logs.length, 3);
	const entries = logs.map(log => JSON.parse(log) as { operation: string; layer: string; account_id: string; elapsed_ms: number; status: number });
	assert.deepEqual(entries.map(entry => entry.status), [401, 403, 503]);
	for (const entry of entries) {
		assert.equal(entry.operation, 'forward_mcp');
		assert.equal(entry.layer, 'upstream_http');
		assert.equal(entry.account_id, 'work');
		assert.equal(typeof entry.elapsed_ms, 'number');
		assert.doesNotMatch(JSON.stringify(entry), /secret-work-token|@/);
	}
});

test('returns the sidecar write outcome without cancelling or retrying it', async () => {
	let calls = 0;
	let fetchSignal: AbortSignal | undefined;
	sidecarFetch = async (_input, init) => {
		calls += 1;
		fetchSignal = init?.signal ?? undefined;
		return new Response('{"result":{"written":true}}', { status: 201 });
	};

	const response = await mcpForwarder(makeRequest(), makeTarget());

	assert.equal(calls, 1);
	assert.equal(fetchSignal, undefined);
	assert.equal(response.status, 201);
	assert.equal(await response.text(), '{"result":{"written":true}}');
});

test('forwards sanitized authoritative client attribution and strips spoofed x-mcp-oauth headers', async () => {
	const seenHeaders: Headers[] = [];
	sidecarFetch = async (_input, init) => {
		seenHeaders.push(new Headers(init?.headers));
		return new Response('{"jsonrpc":"2.0","id":1,"result":{}}', { status: 200 });
	};

	const unicodeName = 'Claude — 筆記 🤖™';
	await mcpForwarder(
		makeRequest('/mcp', {
			headers: {
				'Content-Type': 'application/json',
				'User-Agent': '  Claude-User/1.0\u00e9  ',
				'X-MCP-OAuth-Client-Id': 'spoofed-client-id',
				'X-MCP-OAuth-Client-Name': 'spoofed-client-name',
			},
		}),
		makeTarget(),
		{
			clientId: '  client-123\u007f\u00e9  ',
			clientName: `\u0000 ${unicodeName}\u001f\u007f `,
		},
	);
	assert.equal(seenHeaders[0]?.get('x-mcp-oauth-client-id'), 'client-123');
	assert.equal(seenHeaders[0]?.get('x-mcp-oauth-client-name'), encodeURIComponent(unicodeName));
	assert.equal(seenHeaders[0]?.get('user-agent'), 'Claude-User/1.0');

	// Omitted attribution (2-arg caller) still drops spoofed headers and non-ASCII-only user-agent.
	await mcpForwarder(
		makeRequest('/mcp', {
			headers: {
				'Content-Type': 'application/json',
				'User-Agent': '\u00e9\t',
				'X-MCP-OAuth-Client-Id': 'spoofed-client-id',
				'X-MCP-OAuth-Client-Name': 'spoofed-client-name',
			},
		}),
		makeTarget(),
	);
	assert.equal(seenHeaders[1]?.has('x-mcp-oauth-client-id'), false);
	assert.equal(seenHeaders[1]?.has('x-mcp-oauth-client-name'), false);
	assert.equal(seenHeaders[1]?.has('user-agent'), false);

	// Caps ASCII headers at 256 chars and clientName at 128 Unicode code points without splitting surrogate pairs.
	const longAgent = `Agent/${'a'.repeat(300)}`;
	const longClientId = `cid_${'b'.repeat(300)}`;
	const longUnicodeName = `${'a'.repeat(127)}🤖筆記`;
	await mcpForwarder(
		makeRequest('/mcp', {
			headers: {
				'Content-Type': 'application/json',
				'User-Agent': longAgent,
			},
		}),
		makeTarget(),
		{ clientId: longClientId, clientName: longUnicodeName },
	);
	assert.equal(seenHeaders[2]?.get('user-agent'), longAgent.slice(0, 256));
	assert.equal(seenHeaders[2]?.get('x-mcp-oauth-client-id'), longClientId.slice(0, 256));
	assert.equal(seenHeaders[2]?.get('x-mcp-oauth-client-name'), encodeURIComponent(`${'a'.repeat(127)}🤖`));

	// Empty/control-only attribution values omit their respective headers.
	await mcpForwarder(
		makeRequest('/mcp', { headers: { 'Content-Type': 'application/json' } }),
		makeTarget(),
		{ clientId: ' \u007f\u00e9 ', clientName: '\u0000\u001f   \u007f' },
	);
	assert.equal(seenHeaders[3]?.has('x-mcp-oauth-client-id'), false);
	assert.equal(seenHeaders[3]?.has('x-mcp-oauth-client-name'), false);
});
