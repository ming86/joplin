import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAccountRegistry, ServiceError } from '../index.mjs';
import { createJoplinClient } from '../src/joplin.mjs';
import { createMcpSession } from '../src/mcp/session.mjs';
import { account, backend, folderId, readJson, server } from './fixtures.mjs';

const code = expected => error => error instanceof ServiceError && error.code === expected;

function coreSummary(overrides = {}) {
	return {
		notes: { count: 4, bytes: 1200 },
		revisions: { count: 7, bytes: 950 },
		attachments: { count: 2, bytes: 2048 },
		trash: { notes_count: 1, notebooks_count: 1, bytes: 300 },
		conflicts: { count: 1, bytes: 420 },
		disk: {
			database_bytes: 8192,
			resources_bytes: 2048,
			other_profile_bytes: 1024,
		},
		notebooks: [
			{
				id: folderId,
				title: 'Inbox',
				parent_id: null,
				notes_count: 3,
				notes_bytes: 900,
				revisions_bytes: 700,
			},
		],
		...overrides,
	};
}

function mcpRequest(id, method, params = {}) {
	return { jsonrpc: '2.0', id, method, params };
}

function mcpCall(id, name, args) {
	return mcpRequest(id, 'tools/call', args === undefined ? { name } : { name, arguments: args });
}

test('createJoplinClient.storageSummary allowlists payloads, validates types, maps 404 skew, and honors AbortSignal', async t => {
	let responseMode = 'ok';
	let calls = 0;
	let invalidPayload = null;
	const url = await server(t, async (req, res) => {
		calls++;
		const target = new URL(req.url, 'http://local');
		assert.equal(target.pathname, '/services/headless');
		assert.equal(target.searchParams.get('token'), 'alice-private-token');
		assert.equal(req.method, 'POST');
		assert.deepEqual(await readJson(req), { action: 'storageSummary' });
		if (responseMode === '404') {
			res.writeHead(404);
			return res.end('Not found');
		}
		if (responseMode === '500') {
			res.writeHead(500);
			return res.end('/secret/profile/path failure');
		}
		if (responseMode === 'invalid') {
			res.setHeader('Content-Type', 'application/json');
			return res.end(JSON.stringify(invalidPayload));
		}
		res.setHeader('Content-Type', 'application/json');
		return res.end(JSON.stringify({
			...coreSummary(),
			unexpectedTop: 'should-not-leak',
			notes: { count: 4, bytes: 1200, extra: 'leak' },
			revisions: { count: 7, bytes: 950, extra: 'leak' },
			attachments: { count: 2, bytes: 2048, extra: 'leak' },
			trash: { notes_count: 1, notebooks_count: 1, bytes: 300, extra: 'leak' },
			conflicts: { count: 1, bytes: 420, extra: 'leak' },
			disk: {
				database_bytes: 8192,
				resources_bytes: 2048,
				other_profile_bytes: 1024,
				profileDir: '/private/profile',
			},
			notebooks: [{
				id: folderId,
				title: 'Inbox',
				parent_id: null,
				notes_count: 3,
				notes_bytes: 900,
				revisions_bytes: 700,
				encryption_applied: 0,
			}],
		}));
	});

	const client = createJoplinClient({ baseUrl: url, token: 'alice-private-token' });
	const clean = await client.storageSummary();
	assert.deepEqual(clean, coreSummary());
	assert.equal(Object.hasOwn(clean, 'unexpectedTop'), false);
	assert.equal(Object.hasOwn(clean.disk, 'profileDir'), false);
	assert.equal(Object.hasOwn(clean.notebooks[0], 'encryption_applied'), false);

	responseMode = '404';
	await assert.rejects(client.storageSummary(), error => {
		assert.equal(error.code, 'backend_request_failed');
		assert.equal(error.outcomeUnknown, false);
		assert.equal(error.cause?.code, 'not_found');
		assert.equal(error.diagnostics?.status, 404);
		assert.equal(error.diagnostics?.operation, 'storageSummary');
		return true;
	});

	responseMode = '500';
	await assert.rejects(client.storageSummary(), error => {
		assert.equal(error.code, 'backend_request_failed');
		assert.equal(error.outcomeUnknown, false);
		assert.equal(error.message.includes('/secret/profile/path'), false);
		return true;
	});

	responseMode = 'invalid';
	const badPayloads = [
		null,
		[],
		{ ...coreSummary(), notes: { count: -1, bytes: 0 } },
		{ ...coreSummary(), revisions: { count: 1.5, bytes: 0 } },
		{ ...coreSummary(), attachments: null },
		{ ...coreSummary(), trash: { notes_count: 0, notebooks_count: '0', bytes: 0 } },
		{ ...coreSummary(), disk: { database_bytes: 0, resources_bytes: 0 } },
		{ ...coreSummary(), notebooks: [{ id: 'bad-id', title: 'X', parent_id: null, notes_count: 0, notes_bytes: 0, revisions_bytes: 0 }] },
		{ ...coreSummary(), notebooks: [{ id: folderId, title: 'X', parent_id: '', notes_count: 0, notes_bytes: 0, revisions_bytes: 0 }] },
		{ ...coreSummary(), notebooks: [{ id: folderId, title: 123, parent_id: null, notes_count: 0, notes_bytes: 0, revisions_bytes: 0 }] },
	];
	for (const payload of badPayloads) {
		invalidPayload = payload;
		await assert.rejects(client.storageSummary(), error => error.code === 'invalid_backend_response' && error.outcomeUnknown === false);
	}

	const callsBeforeAbort = calls;
	await assert.rejects(client.storageSummary(AbortSignal.abort()), code('request_cancelled'));
	assert.equal(calls, callsBeforeAbort);
});

test('AccountService.storageSummary sizes regular semantic DB files, skips symlinks, checks permissions and abort, and hides paths on stat failures', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'joplin-storage-summary-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const slotDir = path.join(dir, 'slot');
	const dbPath = path.join(slotDir, 'semantic.db');
	const config = account();
	config.semantic.databasePath = dbPath;

	const fake = backend();
	let backendCalls = 0;
	fake.storageSummary = async () => {
		backendCalls++;
		return coreSummary();
	};

	const readDeniedConfig = { ...account('denied'), permissions: [] };
	const deniedService = createAccountRegistry([readDeniedConfig], { makeBackend: () => fake }).forPrincipal('denied', 'denied');
	await assert.rejects(deniedService.storageSummary(), code('operation_not_permitted'));
	assert.equal(backendCalls, 0);

	const service = createAccountRegistry([config], { makeBackend: () => fake }).forPrincipal('alice', 'alice');

	// Pre-aborted signal fails before invoking backend or stat.
	await assert.rejects(service.storageSummary(AbortSignal.abort()), code('request_cancelled'));
	assert.equal(backendCalls, 0);

	// Signal aborted while backend request is running stops before disk stats.
	const abortDuringBackend = new AbortController();
	const abortingBackend = backend();
	abortingBackend.storageSummary = async () => {
		abortDuringBackend.abort();
		return coreSummary();
	};
	const abortingService = createAccountRegistry([config], { makeBackend: () => abortingBackend }).forPrincipal('alice', 'alice');
	await assert.rejects(abortingService.storageSummary(abortDuringBackend.signal), code('request_cancelled'));

	// Absent semantic DB returns null and leaves total_bytes equal to core disk bytes.
	const absent = await service.storageSummary();
	assert.equal(absent.disk.semantic_index_bytes, null);
	assert.equal(absent.disk.total_bytes, 8192 + 2048 + 1024);
	assert.equal(Object.hasOwn(absent, 'accountId'), false);

	// Regular empty semantic DB reports 0 bytes rather than null.
	fs.mkdirSync(slotDir);
	fs.writeFileSync(dbPath, Buffer.alloc(0));
	const emptyDb = await service.storageSummary();
	assert.equal(emptyDb.disk.semantic_index_bytes, 0);
	assert.equal(emptyDb.disk.total_bytes, 8192 + 2048 + 1024);

	// Regular main DB plus -journal, -wal, and -shm files are summed.
	fs.writeFileSync(dbPath, Buffer.alloc(100));
	fs.writeFileSync(`${dbPath}-journal`, Buffer.alloc(25));
	fs.writeFileSync(`${dbPath}-wal`, Buffer.alloc(35));
	fs.writeFileSync(`${dbPath}-shm`, Buffer.alloc(15));
	const withSidecars = await service.storageSummary();
	assert.equal(withSidecars.disk.semantic_index_bytes, 175);
	assert.equal(withSidecars.disk.total_bytes, 8192 + 2048 + 1024 + 175);

	// Symlinks (including dangling sidecar symlinks) and directories are ignored.
	const targetFile = path.join(dir, 'outside-target.bin');
	fs.writeFileSync(targetFile, Buffer.alloc(500));
	fs.unlinkSync(`${dbPath}-wal`);
	fs.symlinkSync(targetFile, `${dbPath}-wal`);
	fs.unlinkSync(`${dbPath}-shm`);
	fs.symlinkSync(path.join(dir, 'dangling-target.bin'), `${dbPath}-shm`);
	fs.unlinkSync(`${dbPath}-journal`);
	fs.mkdirSync(`${dbPath}-journal`);
	const withSkippedWalAndShm = await service.storageSummary();
	assert.equal(withSkippedWalAndShm.disk.semantic_index_bytes, 100);

	// If only symlinks exist, semantic_index_bytes is null.
	fs.unlinkSync(dbPath);
	fs.symlinkSync(targetFile, dbPath);
	const symlinkOnly = await service.storageSummary();
	assert.equal(symlinkOnly.disk.semantic_index_bytes, null);

	// Non-ENOENT lstat failure (ENOTDIR via file at slotDir) sets outcomeUnknown=false and leaks zero host paths.
	fs.rmSync(slotDir, { recursive: true, force: true });
	fs.writeFileSync(slotDir, 'not-a-directory');
	await assert.rejects(service.storageSummary(), error => {
		assert.equal(error.code, 'backend_request_failed');
		assert.equal(error.outcomeUnknown, false);
		assert.deepEqual(error.diagnostics, { operation: 'storageSummary', stage: 'semantic_disk_stat' });
		assert.equal(error.message.includes(dir), false);
		assert.equal(JSON.stringify(error.diagnostics).includes(dir), false);
		return true;
	});
});

test('get_storage_summary works end-to-end over MCP, strips identity fields, rejects args, and maps errors safely', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'joplin-mcp-storage-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const slotDir = path.join(dir, 'slot');
	const dbPath = path.join(slotDir, 'semantic.db');
	fs.mkdirSync(slotDir);
	fs.writeFileSync(dbPath, Buffer.alloc(300));
	fs.writeFileSync(`${dbPath}-wal`, Buffer.alloc(44));

	let mode = 'ok';
	let backendRequests = 0;
	const url = await server(t, async (req, res) => {
		backendRequests++;
		const body = await readJson(req);
		assert.equal(body.action, 'storageSummary');
		if (mode === '404') {
			res.writeHead(404);
			return res.end('missing endpoint');
		}
		res.setHeader('Content-Type', 'application/json');
		return res.end(JSON.stringify(coreSummary()));
	});

	const config = account();
	config.permissions = ['read'];
	config.joplin.baseUrl = url;
	config.semantic.databasePath = dbPath;
	const service = createAccountRegistry([config]).forPrincipal('alice', 'alice');
	const session = createMcpSession(service, { allowWrites: false, stateless: true });
	t.after(() => session.close());

	const ok = (await session.handle(mcpCall(1, 'get_storage_summary', {}))).result;
	assert.equal(ok.isError, false, ok.content[0].text);
	assert.deepEqual(ok.structuredContent, {
		...coreSummary(),
		disk: {
			total_bytes: 8192 + 2048 + 1024 + 344,
			database_bytes: 8192,
			resources_bytes: 2048,
			semantic_index_bytes: 344,
			other_profile_bytes: 1024,
		},
	});
	assert.deepEqual(JSON.parse(ok.content[0].text), ok.structuredContent);

	const requestsBeforeInvalidArgs = backendRequests;
	const rejected = (await session.handle(mcpCall(2, 'get_storage_summary', { notebook_id: folderId }))).result;
	assert.equal(rejected.isError, true);
	assert.equal(rejected.structuredContent, undefined);
	assert.equal(JSON.parse(rejected.content[0].text).error.code, 'invalid_tool_arguments');
	assert.equal(backendRequests, requestsBeforeInvalidArgs);

	const loggedRecords = [];
	const originalConsoleError = console.error;
	console.error = (...parts) => loggedRecords.push(parts.join(' '));
	try {
		mode = '404';
		const skewErr = (await session.handle(mcpCall(3, 'get_storage_summary', {}))).result;
		assert.equal(skewErr.isError, true);
		assert.equal(skewErr.structuredContent, undefined);
		assert.deepEqual(JSON.parse(skewErr.content[0].text).error, {
			code: 'backend_request_failed',
			outcomeUnknown: false,
		});

		mode = 'ok';
		fs.rmSync(slotDir, { recursive: true, force: true });
		fs.writeFileSync(slotDir, 'not-a-directory');
		const statErr = (await session.handle(mcpCall(4, 'get_storage_summary', {}))).result;
		assert.equal(statErr.isError, true);
		assert.equal(statErr.structuredContent, undefined);
		assert.deepEqual(JSON.parse(statErr.content[0].text).error, {
			code: 'backend_request_failed',
			outcomeUnknown: false,
		});
		assert.equal(statErr.content[0].text.includes(dir), false);
		assert.equal(loggedRecords.some(line => line.includes(dir)), false);
	} finally {
		console.error = originalConsoleError;
	}

	// Presenter strips injected identity fields from the root while keeping object-valued attachments intact.
	const identitySession = createMcpSession({
		async storageSummary() {
			return {
				accountId: 'alice',
				accountEmail: 'alice@example.test',
				...coreSummary(),
				disk: {
					total_bytes: 8192 + 2048 + 1024,
					database_bytes: 8192,
					resources_bytes: 2048,
					semantic_index_bytes: null,
					other_profile_bytes: 1024,
				},
			};
		},
	}, { allowWrites: false, stateless: true });
	t.after(() => identitySession.close());

	const stripped = (await identitySession.handle(mcpCall(5, 'get_storage_summary', {}))).result;
	assert.equal(stripped.isError, false);
	assert.equal(Object.hasOwn(stripped.structuredContent, 'accountId'), false);
	assert.equal(Object.hasOwn(stripped.structuredContent, 'accountEmail'), false);
	assert.deepEqual(stripped.structuredContent.attachments, { count: 2, bytes: 2048 });
});
