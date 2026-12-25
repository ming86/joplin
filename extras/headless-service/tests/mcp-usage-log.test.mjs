import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createAccountRegistry, ServiceError } from '../index.mjs';
import { startMcpHttpServer } from '../src/mcp/http.mjs';
import { createMcpSession, modernProtocolVersion } from '../src/mcp/session.mjs';
import { serveStdio } from '../src/mcp/stdio.mjs';
import {
	DEFAULT_USAGE_LOG_MAX_BYTES,
	MAX_USAGE_LOG_LINE_BYTES,
	buildClientAttribution,
	buildUsageRecord,
	openUsageLog,
	parseUsageLogConfig,
	serializeUsageRecord,
} from '../src/mcp/usage-log.mjs';
import { createPayloadCapacity } from '../src/payload-capacity.mjs';
import { account, backend, initialRevisionId, note, noteId, folderId } from './fixtures.mjs';

const httpExecutable = fileURLToPath(new URL('../mcp-http.mjs', import.meta.url));
const stdioExecutable = fileURLToPath(new URL('../mcp.mjs', import.meta.url));
const token = 'usage-log-test-token';
const legacyVersion = '2025-11-25';
const modernVersionKey = 'io.modelcontextprotocol/protocolVersion';
const modernCapsKey = 'io.modelcontextprotocol/clientCapabilities';
const modernClientInfoKey = 'io.modelcontextprotocol/clientInfo';

function makeTempDir(t, prefix = 'mcp-usage-log-') {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function readJsonl(filePath) {
	if (!fs.existsSync(filePath)) return [];
	return fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function request(id, method, params) {
	return { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
}

function call(id, name, args = {}) {
	return request(id, 'tools/call', { name, arguments: args });
}

function exchange(server, message, { method = 'POST', path: reqPath = '/mcp', headers = {}, raw } = {}) {
	const body = raw ?? (message === undefined ? undefined : JSON.stringify(message));
	return new Promise((resolve, reject) => {
		const req = http.request(`${server.baseUrl}${reqPath}`, {
			method,
			agent: false,
			headers: Object.fromEntries(Object.entries({
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json',
				'MCP-Protocol-Version': legacyVersion,
				...headers,
			}).filter(([, value]) => value !== undefined)),
		}, res => {
			const parts = [];
			res.on('data', part => parts.push(part));
			res.on('error', reject);
			res.on('end', () => {
				const text = Buffer.concat(parts).toString('utf8');
				resolve({ status: res.statusCode, headers: res.headers, text, json: text ? JSON.parse(text) : undefined });
			});
		});
		req.on('error', reject);
		req.end(body);
	});
}

function deferred() {
	let resolve;
	const promise = new Promise(done => { resolve = done; });
	return { promise, resolve };
}

function captureConsoleError(t) {
	const lines = [];
	const original = console.error;
	console.error = (...args) => { lines.push(args.join(' ')); };
	t.after(() => { console.error = original; });
	return lines;
}

async function availablePort() {
	const reservation = net.createServer();
	reservation.listen(0, '127.0.0.1');
	await once(reservation, 'listening');
	const { port } = reservation.address();
	await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
	return port;
}

test('parseUsageLogConfig validates optional path and strict maxBytes bounds', () => {
	assert.equal(parseUsageLogConfig({}), null);
	assert.deepEqual(parseUsageLogConfig({ JOPLIN_MCP_USAGE_LOG: '/tmp/usage.jsonl' }), {
		path: '/tmp/usage.jsonl',
		maxBytes: DEFAULT_USAGE_LOG_MAX_BYTES,
		fileMaxBytes: Math.floor(DEFAULT_USAGE_LOG_MAX_BYTES / 4),
	});
	assert.deepEqual(parseUsageLogConfig({
		JOPLIN_MCP_USAGE_LOG: '/tmp/usage.jsonl',
		JOPLIN_MCP_USAGE_LOG_MAX_BYTES: '8192',
	}), {
		path: '/tmp/usage.jsonl',
		maxBytes: 8192,
		fileMaxBytes: 2048,
	});

	for (const badEnv of [
		{ JOPLIN_MCP_USAGE_LOG: '' },
		{ JOPLIN_MCP_USAGE_LOG: 'relative/usage.jsonl' },
		{ JOPLIN_MCP_USAGE_LOG: '/tmp/bad\0name.jsonl' },
		{ JOPLIN_MCP_USAGE_LOG: '/tmp/usage.jsonl', JOPLIN_MCP_USAGE_LOG_MAX_BYTES: '' },
		{ JOPLIN_MCP_USAGE_LOG: '/tmp/usage.jsonl', JOPLIN_MCP_USAGE_LOG_MAX_BYTES: '4095' },
		{ JOPLIN_MCP_USAGE_LOG: '/tmp/usage.jsonl', JOPLIN_MCP_USAGE_LOG_MAX_BYTES: '4096.5' },
		{ JOPLIN_MCP_USAGE_LOG: '/tmp/usage.jsonl', JOPLIN_MCP_USAGE_LOG_MAX_BYTES: ' 4096 ' },
		{ JOPLIN_MCP_USAGE_LOG: '/tmp/usage.jsonl', JOPLIN_MCP_USAGE_LOG_MAX_BYTES: '0x2000' },
		{ JOPLIN_MCP_USAGE_LOG: '/tmp/usage.jsonl', JOPLIN_MCP_USAGE_LOG_MAX_BYTES: '1e6' },
		{ JOPLIN_MCP_USAGE_LOG: '/tmp/usage.jsonl', JOPLIN_MCP_USAGE_LOG_MAX_BYTES: String(Number.MAX_SAFE_INTEGER + 1) },
	]) {
		assert.throws(
			() => parseUsageLogConfig(badEnv),
			error => error instanceof ServiceError && error.code === 'invalid_mcp_configuration',
		);
	}
});

test('openUsageLog rejects symlink targets and archives and emits startup event once', async t => {
	const dir = makeTempDir(t);
	const realFile = path.join(dir, 'real.jsonl');
	const symlinkFile = path.join(dir, 'link.jsonl');
	const symlinkArchive = path.join(dir, 'active.jsonl.1');
	fs.writeFileSync(realFile, '', { mode: 0o600 });
	fs.symlinkSync(realFile, symlinkFile);
	fs.symlinkSync(realFile, symlinkArchive);

	await assert.rejects(
		openUsageLog(parseUsageLogConfig({ JOPLIN_MCP_USAGE_LOG: symlinkFile })),
		error => error instanceof ServiceError && error.code === 'invalid_mcp_configuration',
	);
	await assert.rejects(
		openUsageLog(parseUsageLogConfig({ JOPLIN_MCP_USAGE_LOG: path.join(dir, 'active.jsonl') })),
		error => error instanceof ServiceError && error.code === 'invalid_mcp_configuration',
	);

	const stderrLines = captureConsoleError(t);
	const logPath = path.join(dir, 'clean.jsonl');
	const logger = await openUsageLog(parseUsageLogConfig({
		JOPLIN_MCP_USAGE_LOG: logPath,
		JOPLIN_MCP_USAGE_LOG_MAX_BYTES: '16384',
	}));
	await logger.close();
	assert.equal(stderrLines.length, 1);
	assert.deepEqual(JSON.parse(stderrLines[0]), {
		event: 'mcp_usage_log_configured',
		enabled: true,
		maxBytes: 16384,
	});
	assert.equal(fs.statSync(logPath).mode & 0o777, 0o600);
});

test('buildClientAttribution decodes percent-encoded UTF-8 names and combines headers with protocol clientInfo', () => {
	const decoded = buildClientAttribution({
		headers: {
			'x-mcp-oauth-client-id': 'client-42',
			'x-mcp-oauth-client-name': encodeURIComponent('筆記 Assistant'),
			'user-agent': 'Claude-User/1.0\r\nBad',
		},
		message: {
			method: 'tools/call',
			params: { _meta: { [modernClientInfoKey]: { name: 'claude-code', version: '2.1' } } },
		},
		transport: 'http',
	});
	assert.deepEqual(decoded, {
		key: '筆記 Assistant',
		oauthClientId: 'client-42',
		oauthClientName: '筆記 Assistant',
		protocolName: 'claude-code',
		protocolVersion: '2.1',
		userAgent: 'Claude-User/1.0Bad',
	});

	const malformed = buildClientAttribution({
		headers: { 'x-mcp-oauth-client-name': '%E0%A4%A' },
		message: { method: 'tools/call', params: {} },
		transport: 'http',
	});
	assert.equal(malformed.oauthClientName, '%E0%A4%A');
	assert.equal(malformed.key, '%E0%A4%A');

	const fallback = buildClientAttribution({
		headers: {},
		message: { method: 'tools/call', params: {} },
		transport: 'stdio',
	});
	assert.equal(fallback.key, 'stdio');
	assert.equal(fallback.oauthClientId, null);
});

test('buildUsageRecord redacts download URLs, omits binary blocks and icons, and extracts tool errors', () => {
	const downloadRecord = buildUsageRecord({
		transport: 'http',
		httpStatus: 200,
		protocolVersion: legacyVersion,
		message: call(1, 'update_note', {
			id: noteId,
			base_revision_id: initialRevisionId,
			body_file: { download_url: 'https://user:pass@files.example.com/path/note.md?sig=secret#frag', file_id: 'f1' },
			content_file: { download_url: 'not a valid url', file_id: 'f2' },
			body_patch: '@@\n-old\n+new\n',
		}),
		response: {
			jsonrpc: '2.0',
			id: 1,
			result: {
				isError: true,
				content: [{
					type: 'text',
					text: JSON.stringify({ error: { code: 'note_conflict', message: 'Reread', outcomeUnknown: false } }),
				}],
			},
		},
		responseBytes: 120,
		elapsedMs: 12.4,
	});
	assert.equal(downloadRecord.outcome, 'tool_error');
	assert.deepEqual(downloadRecord.error, { layer: 'tool', code: 'note_conflict', message: 'Reread', outcomeUnknown: false });
	assert.equal(downloadRecord.arguments.body_file.download_url, 'https://files.example.com/path/note.md');
	assert.equal(downloadRecord.arguments.content_file.download_url, '[unparseable_url]');
	assert.equal(downloadRecord.arguments.body_patch, '@@\n-old\n+new\n');
	assert.equal(downloadRecord.result, null);

	const nonStringUrl = buildUsageRecord({
		transport: 'http',
		httpStatus: 200,
		message: call(2, 'create_note', { title: 'x', notebook_id: folderId, body_file: { download_url: 123, file_id: 'f3' } }),
		response: { jsonrpc: '2.0', id: 2, result: { isError: false, structuredContent: { id: noteId } } },
	});
	assert.equal(nonStringUrl.arguments.body_file.download_url, '[unparseable_url]');

	const uploadRecord = buildUsageRecord({
		transport: 'http',
		httpStatus: 200,
		message: call(3, 'create_attachment', { filename: 'a.bin', mime: 'application/octet-stream', content_base64: 'AAECAw==' }),
		response: { jsonrpc: '2.0', id: 3, result: { isError: false, structuredContent: { id: 'b'.repeat(32) } } },
	});
	assert.equal(uploadRecord.arguments.content_base64, '[omitted]');
	assert.deepEqual(uploadRecord.binaryBlocks, [
		{ source: 'argument.content_base64', type: 'base64', mimeType: 'application/octet-stream', bytes: 4 },
	]);

	const conflictFileRecord = buildUsageRecord({
		transport: 'http',
		httpStatus: 200,
		message: call(4, 'read_conflict', { id: noteId, output: 'file' }),
		response: {
			jsonrpc: '2.0',
			id: 4,
			result: {
				isError: false,
				content: [
					{ type: 'text', text: '{"conflict":{}}' },
					{ type: 'resource', resource: { uri: 'u1', mimeType: 'text/markdown', blob: 'AQID' } },
					{ type: 'resource', resource: { uri: 'u2', mimeType: 'text/markdown', blob: 'AQIDBA==' } },
				],
				structuredContent: { conflict: { id: noteId, status: 'available' }, original: { id: folderId, status: 'available' } },
			},
		},
	});
	assert.deepEqual(conflictFileRecord.binaryBlocks, [
		{ source: 'result.content', type: 'resource', mimeType: 'text/markdown', bytes: 3 },
		{ source: 'result.content', type: 'resource', mimeType: 'text/markdown', bytes: 4 },
	]);
	assert.equal(JSON.stringify(conflictFileRecord).includes('AQID'), false);

	const resourceReadRecord = buildUsageRecord({
		transport: 'http',
		httpStatus: 200,
		message: request(5, 'resources/read', { uri: 'joplin-resource://abc/test.png' }),
		response: {
			jsonrpc: '2.0',
			id: 5,
			result: { contents: [{ uri: 'joplin-resource://abc/test.png', mimeType: 'image/png', blob: 'AAECAw==' }] },
		},
	});
	assert.equal(resourceReadRecord.result.contents[0].blob, '[omitted]');
	assert.deepEqual(resourceReadRecord.binaryBlocks, [
		{ source: 'result.contents', type: 'blob', mimeType: 'image/png', bytes: 4 },
	]);

	const toolsListRecord = buildUsageRecord({
		transport: 'http',
		httpStatus: 200,
		message: request(6, 'tools/list'),
		response: { jsonrpc: '2.0', id: 6, result: { tools: [{ name: 'read_note', inputSchema: { huge: true } }, { name: 'list_notes' }] } },
	});
	assert.deepEqual(toolsListRecord.result, { toolCount: 2, toolNames: ['read_note', 'list_notes'] });

	const initRecord = buildUsageRecord({
		transport: 'http',
		httpStatus: 200,
		message: request(7, 'initialize', { protocolVersion: legacyVersion, capabilities: {}, clientInfo: { name: 'cli', version: '1.0' } }),
		response: {
			jsonrpc: '2.0',
			id: 7,
			result: {
				protocolVersion: legacyVersion,
				serverInfo: { name: 'joplin-headless', icons: [{ src: 'data:image/png;base64,HUGEICON' }] },
			},
		},
	});
	assert.equal(Object.hasOwn(initRecord.result.serverInfo, 'icons'), false);

	const discoverRecord = buildUsageRecord({
		transport: 'http',
		httpStatus: 200,
		message: request(8, 'server/discover', { _meta: { [modernVersionKey]: modernProtocolVersion, [modernCapsKey]: {} } }),
		response: {
			jsonrpc: '2.0',
			id: 8,
			result: {
				resultType: 'complete',
				_meta: { 'io.modelcontextprotocol/serverInfo': { name: 'joplin-headless', icons: [{ src: 'data:image/png;base64,HUGEICON' }] } },
			},
		},
	});
	assert.equal(Object.hasOwn(discoverRecord.result._meta['io.modelcontextprotocol/serverInfo'], 'icons'), false);
});

test('serializeUsageRecord truncates result before arguments and enforces the 2 MiB line cap', () => {
	const oversized = buildUsageRecord({
		transport: 'http',
		httpStatus: 200,
		message: call(1, 'update_note', { id: noteId, body: 'A'.repeat(1_200_000) }),
		response: {
			jsonrpc: '2.0',
			id: 1,
			result: { isError: false, structuredContent: { body: 'R'.repeat(1_800_000) } },
		},
	});
	const serialized = serializeUsageRecord(oversized);
	assert.ok(serialized.bytes <= MAX_USAGE_LOG_LINE_BYTES);
	assert.equal(serialized.bytes, Buffer.byteLength(serialized.line, 'utf8'));
	const parsed = JSON.parse(serialized.line);
	assert.equal(parsed.logTruncated, true);
	assert.equal(parsed.arguments.body.length, 1_200_000, 'result is truncated first so arguments stay intact');
	assert.ok(parsed.result.body.endsWith('[...truncated]'));

	const hugeArgs = buildUsageRecord({
		transport: 'http',
		httpStatus: 200,
		message: call(2, 'create_note', { title: 'big', body: 'B'.repeat(2_500_000) }),
		response: { jsonrpc: '2.0', id: 2, result: { isError: false, structuredContent: { id: noteId } } },
	});
	const serializedArgs = serializeUsageRecord(hugeArgs);
	assert.ok(serializedArgs.bytes <= MAX_USAGE_LOG_LINE_BYTES);
	const parsedArgs = JSON.parse(serializedArgs.line);
	assert.equal(parsedArgs.logTruncated, true);
	assert.equal(parsedArgs.result.id, noteId, 'small result survives when arguments exceed the 2 MiB line cap');
	assert.equal(parsedArgs.arguments.title, 'big', 'short argument strings stay intact');
	assert.ok(parsedArgs.arguments.body.endsWith('[...truncated]'));

	// Many small strings exceed the cap even when each leaf is short, hitting object fallback cleanly.
	const wide = buildUsageRecord({
		transport: 'http',
		httpStatus: 200,
		message: call(3, 'list_notes', {}),
		response: {
			jsonrpc: '2.0',
			id: 3,
			result: { isError: false, structuredContent: { items: Array.from({ length: 120_000 }, (_, i) => ({ i })) } },
		},
	});
	const serializedWide = serializeUsageRecord(wide, 4096);
	assert.ok(serializedWide.bytes <= 4096);
	const parsedWide = JSON.parse(serializedWide.line);
	assert.equal(parsedWide.logTruncated, true);
	assert.deepEqual(parsedWide.result, { _truncated: true, reason: 'line_size_limit' });

	// Oversized envelope identifiers are capped and numeric RPC error codes survive error collapse.
	const cappedEnvelope = buildUsageRecord({
		transport: 'http',
		httpStatus: 200,
		protocolVersion: 'v'.repeat(500),
		message: {
			jsonrpc: '2.0',
			id: 'i'.repeat(1000),
			method: 'tools/call',
			params: { name: 't'.repeat(1000), arguments: {} },
		},
		response: { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'E'.repeat(10_000) } },
	});
	assert.equal(cappedEnvelope.rpcId.length, 256);
	assert.equal(cappedEnvelope.tool.length, 256);
	assert.equal(cappedEnvelope.protocolVersion.length, 128);
	const collapsed = serializeUsageRecord(cappedEnvelope, 1200);
	assert.ok(collapsed.bytes <= 1200);
	const parsedCollapsed = JSON.parse(collapsed.line);
	assert.equal(parsedCollapsed.logTruncated, true);
	assert.equal(parsedCollapsed.error.layer, 'rpc');
	assert.equal(parsedCollapsed.error.code, -32602);
});

test('usageLog rotates across four 0600 files and isolates queue overflow and write errors', async t => {
	const dir = makeTempDir(t);
	const stderrLines = captureConsoleError(t);
	const logPath = path.join(dir, 'rotate.jsonl');
	const logger = await openUsageLog(parseUsageLogConfig({
		JOPLIN_MCP_USAGE_LOG: logPath,
		JOPLIN_MCP_USAGE_LOG_MAX_BYTES: '4096',
	}), { maxQueueEntries: 256, maxLineBytes: 4096 });

	for (let i = 0; i < 30; i++) {
		logger.record({
			transport: 'http',
			httpStatus: 200,
			message: call(i, 'read_note', { id: noteId, pad: `${i}-${'x'.repeat(220)}` }),
			response: { jsonrpc: '2.0', id: i, result: { isError: false, structuredContent: { body: 'ok' } } },
			responseBytes: 50,
			elapsedMs: 1,
		});
	}
	await logger.close();

	for (const candidate of [logPath, `${logPath}.1`, `${logPath}.2`, `${logPath}.3`]) {
		assert.ok(fs.existsSync(candidate), `${path.basename(candidate)} should exist after rotation`);
		assert.equal(fs.statSync(candidate).mode & 0o777, 0o600);
		assert.ok(fs.statSync(candidate).size <= 1024);
	}
	assert.equal(fs.existsSync(`${logPath}.4`), false);

	// Queue overflow drops new lines without throwing and rate-limits stderr warnings.
	const overflowPath = path.join(dir, 'overflow.jsonl');
	const tightLogger = await openUsageLog(parseUsageLogConfig({
		JOPLIN_MCP_USAGE_LOG: overflowPath,
		JOPLIN_MCP_USAGE_LOG_MAX_BYTES: '65536',
	}), { maxQueueEntries: 2, warnIntervalMs: 60_000 });
	for (let i = 0; i < 20; i++) {
		tightLogger.record({
			transport: 'http',
			httpStatus: 200,
			message: call(i, 'get_status', {}),
			response: { jsonrpc: '2.0', id: i, result: { isError: false, structuredContent: { ok: true } } },
		});
	}
	await tightLogger.close();
	const overflowWarnings = stderrLines
		.map(line => JSON.parse(line))
		.filter(event => event.event === 'mcp_usage_log_error' && event.reason === 'queue_overflow');
	assert.equal(overflowWarnings.length, 1);
	assert.ok(overflowWarnings[0].dropped >= 1);

	// Write failure (file replaced by directory) drops records without throwing or leaking paths.
	const failPath = path.join(dir, 'fail.jsonl');
	const failLogger = await openUsageLog(parseUsageLogConfig({
		JOPLIN_MCP_USAGE_LOG: failPath,
		JOPLIN_MCP_USAGE_LOG_MAX_BYTES: '65536',
	}));
	fs.rmSync(failPath);
	fs.mkdirSync(failPath);
	failLogger.record({
		transport: 'http',
		httpStatus: 200,
		message: call(1, 'get_status', {}),
		response: { jsonrpc: '2.0', id: 1, result: { isError: false, structuredContent: { ok: true } } },
	});
	await failLogger.close();
	const writeWarnings = stderrLines
		.map(line => JSON.parse(line))
		.filter(event => event.event === 'mcp_usage_log_error' && event.reason === 'write_failed');
	assert.equal(writeWarnings.length, 1);
	assert.equal(writeWarnings[0].code, 'EISDIR');
	assert.equal(JSON.stringify(writeWarnings[0]).includes(failPath), false);

	// Immediate close() waits until queued records drain across microtask/IO boundaries.
	const flushPath = path.join(dir, 'flush.jsonl');
	const flushLogger = await openUsageLog(parseUsageLogConfig({
		JOPLIN_MCP_USAGE_LOG: flushPath,
		JOPLIN_MCP_USAGE_LOG_MAX_BYTES: '65536',
	}));
	for (let i = 0; i < 12; i++) {
		flushLogger.record({
			transport: 'http',
			httpStatus: 200,
			message: call(i, 'get_status', {}),
			response: { jsonrpc: '2.0', id: i, result: { isError: false, structuredContent: { ok: true } } },
		});
		if (i === 5) await new Promise(resolve => setImmediate(resolve));
	}
	await flushLogger.close();
	assert.equal(readJsonl(flushPath).length, 12);
});

test('HTTP transport logs once per authenticated request, skips health/ping/notifications, records rejections and cancellations, and flushes on close', async t => {
	const dir = makeTempDir(t);
	captureConsoleError(t);
	const logPath = path.join(dir, 'http.jsonl');
	const usageLog = await openUsageLog(parseUsageLogConfig({ JOPLIN_MCP_USAGE_LOG: logPath }));

	const b = backend();
	const entered = deferred();
	let readCount = 0;
	b.getNote = async (_id, signal) => {
		readCount++;
		if (readCount === 2) {
			entered.resolve();
			await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
			throw new ServiceError('request_cancelled');
		}
		return { ...note };
	};
	const config = account();
	const service = createAccountRegistry([config], { makeBackend: () => b }).forPrincipal(config.id, config.id);
	const server = await startMcpHttpServer({ service, bearerToken: token, usageLog });

	// Unauthenticated / non-MCP / health / ping / notification must not be logged.
	await exchange(server, request(1, 'ping'), { headers: { Authorization: 'Bearer wrong' } });
	await exchange(server, undefined, { method: 'GET', path: '/healthz' });
	await exchange(server, undefined, { method: 'GET', path: '/readyz' });
	await exchange(server, request(2, 'ping'));
	await exchange(server, { jsonrpc: '2.0', method: 'notifications/initialized' });
	await exchange(server, { jsonrpc: '2.0', id: 99, result: {} });

	// Pre-session authenticated rejections.
	await exchange(server, request(3, 'ping'), { headers: { 'Content-Type': 'text/plain' } });
	await exchange(server, request(4, 'ping'), { headers: { Accept: 'text/plain' } });
	await exchange(server, undefined, { raw: '{broken' });
	await exchange(server, request(5, 'tools/list'), { headers: { 'MCP-Protocol-Version': undefined } });
	await exchange(server, request(6, 'tools/list'), { headers: { 'MCP-Protocol-Version': '2099-01-01' } });
	await exchange(server, request(7, 'tools/call', { name: 'missing_tool', arguments: {} }));

	// Attributed normal read + tools/list + modern discovery.
	const readRes = await exchange(server, call(8, 'read_note', { id: noteId }), {
		headers: {
			'x-mcp-oauth-client-id': 'oauth-1',
			'x-mcp-oauth-client-name': encodeURIComponent('Claude 筆記'),
			'user-agent': 'Claude-User/2.0',
		},
	});
	assert.equal(readRes.status, 200);
	assert.equal((await exchange(server, request(9, 'tools/list'))).status, 200);

	// Shutdown cancels the in-flight request; close() must flush its record before resolving.
	const pending = exchange(server, call(10, 'read_note', { id: noteId }));
	await entered.promise;
	await server.close();
	await pending;

	const records = readJsonl(logPath);
	assert.equal(records.some(r => r.method === 'ping'), false);
	assert.equal(records.some(r => r.method === 'notifications/initialized'), false);
	assert.equal(records.some(r => r.httpStatus === 401), false);

	assert.ok(records.some(r => r.outcome === 'http_error' && r.error.code === 'json_required' && r.httpStatus === 415));
	assert.ok(records.some(r => r.outcome === 'http_error' && r.error.code === 'json_response_required' && r.httpStatus === 406));
	assert.ok(records.some(r => r.outcome === 'rpc_error' && r.error.code === -32700));
	assert.ok(records.some(r => r.outcome === 'http_error' && r.error.code === 'protocol_version_required'));
	assert.ok(records.some(r => r.outcome === 'rpc_error' && r.error.code === -32022));
	assert.ok(records.some(r => r.outcome === 'rpc_error' && r.tool === 'missing_tool' && r.error.code === -32602));

	const readRecord = records.find(r => r.rpcId === 8);
	assert.equal(readRecord.outcome, 'ok');
	assert.equal(readRecord.protocolVersion, legacyVersion);
	assert.equal(readRecord.client.key, 'Claude 筆記');
	assert.equal(readRecord.client.oauthClientId, 'oauth-1');
	assert.equal(readRecord.client.userAgent, 'Claude-User/2.0');
	assert.equal(readRecord.responseBytes, Buffer.byteLength(readRes.text, 'utf8'));
	assert.equal(readRecord.result.body, note.body);

	const listRecord = records.find(r => r.rpcId === 9);
	assert.ok(listRecord.result.toolCount > 0);
	assert.ok(listRecord.result.toolNames.includes('read_note'));

	const cancelledRecord = records.find(r => r.rpcId === 10);
	assert.equal(cancelledRecord.outcome, 'tool_error');
	assert.equal(cancelledRecord.error.code, 'request_cancelled');
	assert.equal(records.length, 9);
});

test('stdio transport preserves initialize clientInfo, logs modern cancellation without stdout pollution, and flushes on close', async t => {
	const dir = makeTempDir(t);
	captureConsoleError(t);
	const logPath = path.join(dir, 'stdio.jsonl');
	const usageLog = await openUsageLog(parseUsageLogConfig({ JOPLIN_MCP_USAGE_LOG: logPath }));

	const started = deferred();
	const customBackend = backend();
	customBackend.getNote = async (_id, signal) => {
		started.resolve();
		await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
		throw new ServiceError('request_cancelled');
	};
	const config = account();
	const service = createAccountRegistry([config], { makeBackend: () => customBackend }).forPrincipal(config.id, config.id);
	const session = createMcpSession(service, { payloadCapacity: createPayloadCapacity() });
	const input = new PassThrough();
	const output = new PassThrough();
	const replies = [];
	let buf = '';
	output.on('data', chunk => {
		buf += chunk.toString('utf8');
		let idx;
		while ((idx = buf.indexOf('\n')) !== -1) {
			replies.push(JSON.parse(buf.slice(0, idx)));
			buf = buf.slice(idx + 1);
		}
	});
	const transport = serveStdio(session, { input, output, usageLog });

	input.write(`${JSON.stringify(request(1, 'initialize', {
		protocolVersion: legacyVersion,
		capabilities: {},
		clientInfo: { name: 'Desktop Client', version: '9.0' },
	}))}\n`);
	input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
	input.write(`${JSON.stringify(request(2, 'ping'))}\n`);
	input.write(`${JSON.stringify(request(3, 'tools/list'))}\n`);
	input.write(`${JSON.stringify(request(4, 'tools/call', {
		name: 'read_note',
		arguments: { id: noteId },
		_meta: { [modernVersionKey]: modernProtocolVersion, [modernCapsKey]: {} },
	}))}\n`);
	await started.promise;
	input.write(`${JSON.stringify({
		jsonrpc: '2.0',
		method: 'notifications/cancelled',
		params: { requestId: 4, _meta: { [modernVersionKey]: modernProtocolVersion, [modernCapsKey]: {} } },
	})}\n`);
	await new Promise(resolve => setTimeout(resolve, 20));
	input.write('{bad-json\n');
	input.end();
	const result = await transport.done;
	assert.equal(result.failed, false);

	// Stdout carried only valid JSON-RPC responses (no modern cancelled reply, no logger text).
	assert.deepEqual(replies.map(r => r.id), [1, 2, 3, null]);

	const records = readJsonl(logPath);
	assert.equal(records.some(r => r.method === 'ping'), false);
	assert.equal(records.some(r => r.method === 'notifications/initialized'), false);

	const initRecord = records.find(r => r.rpcId === 1);
	assert.equal(initRecord.client.key, 'Desktop Client');
	assert.equal(Object.hasOwn(initRecord.result.serverInfo, 'icons'), false);

	const listRecord = records.find(r => r.rpcId === 3);
	assert.equal(listRecord.client.key, 'Desktop Client');
	assert.equal(listRecord.client.protocolVersion, '9.0');
	assert.equal(listRecord.protocolVersion, legacyVersion);
	assert.equal(listRecord.transport, 'stdio');
	assert.equal(listRecord.httpStatus, null);

	const cancelRecord = records.find(r => r.rpcId === 4);
	assert.equal(cancelRecord.outcome, 'cancelled');
	assert.equal(cancelRecord.protocolVersion, modernProtocolVersion);
	assert.equal(cancelRecord.client.key, 'Desktop Client');

	assert.ok(records.some(r => r.outcome === 'rpc_error' && r.error.code === -32700));
});

test('mcp-http.mjs and mcp.mjs fail closed on invalid usage-log env and emit startup event when enabled', async t => {
	const dir = makeTempDir(t);
	const apiToken = 'synthetic-api-token';
	const bearerToken = 'synthetic-bearer-token';
	const api = http.createServer((req, res) => {
		const target = new URL(req.url, 'http://127.0.0.1');
		res.setHeader('Content-Type', 'application/json');
		if (req.method === 'GET' && target.pathname === '/notes') {
			res.end(JSON.stringify({ items: [], has_more: false }));
		} else {
			res.writeHead(404).end();
		}
	});
	api.listen(0, '127.0.0.1');
	await once(api, 'listening');
	t.after(() => { api.closeAllConnections(); return new Promise(resolve => api.close(resolve)); });

	const apiTokenFile = path.join(dir, 'api-token');
	const bearerTokenFile = path.join(dir, 'bearer-token');
	const configFile = path.join(dir, 'mcp.json');
	const port = await availablePort();
	fs.writeFileSync(apiTokenFile, apiToken, { mode: 0o600 });
	fs.writeFileSync(bearerTokenFile, bearerToken, { mode: 0o600 });
	fs.writeFileSync(configFile, JSON.stringify({
		accountId: 'usage-test',
		baseUrl: `http://127.0.0.1:${api.address().port}`,
		apiTokenFile,
		bearerTokenFile,
		listenHost: '127.0.0.1',
		listenPort: port,
	}));

	// Invalid path fails closed immediately with invalid_mcp_configuration.
	for (const executable of [httpExecutable, stdioExecutable]) {
		const child = spawn(process.execPath, [executable, configFile], {
			env: { ...process.env, JOPLIN_MCP_USAGE_LOG: 'relative.jsonl' },
			stdio: ['ignore', 'ignore', 'pipe'],
		});
		let stderr = '';
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', chunk => { stderr += chunk; });
		const [code] = await once(child, 'exit');
		assert.equal(code, 1);
		assert.match(stderr, /invalid_mcp_configuration/);
	}

	// Enabled HTTP process emits separate mcp_usage_log_configured event and preserves mcp_startup_settings.
	const logPath = path.join(dir, 'proc-http.jsonl');
	const child = spawn(process.execPath, [httpExecutable, configFile], {
		env: { ...process.env, JOPLIN_MCP_USAGE_LOG: logPath, JOPLIN_MCP_USAGE_LOG_MAX_BYTES: '16384' },
		stdio: ['ignore', 'ignore', 'pipe'],
	});
	let stderr = '';
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', chunk => { stderr += chunk; });
	t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });

	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(500) });
			if (res.ok) break;
		} catch { /* wait for listener */ }
		await new Promise(resolve => setTimeout(resolve, 50));
	}
	const listRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${bearerToken}`,
			'Content-Type': 'application/json',
			'MCP-Protocol-Version': legacyVersion,
		},
		body: JSON.stringify(request(1, 'tools/list')),
	});
	assert.equal(listRes.status, 200);
	const exited = once(child, 'exit');
	child.kill('SIGTERM');
	const [exitCode] = await exited;
	assert.equal(exitCode, 0);

	const events = stderr.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
	assert.deepEqual(events.find(e => e.event === 'mcp_startup_settings'), {
		event: 'mcp_startup_settings', allowWrites: false, allowAttachmentWrites: false,
	});
	assert.deepEqual(events.find(e => e.event === 'mcp_usage_log_configured'), {
		event: 'mcp_usage_log_configured', enabled: true, maxBytes: 16384,
	});
	const logged = readJsonl(logPath);
	assert.equal(logged.length, 1);
	assert.equal(logged[0].method, 'tools/list');
});
