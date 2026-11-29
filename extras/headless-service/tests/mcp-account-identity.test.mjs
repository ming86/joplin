import assert from 'node:assert/strict';
import test from 'node:test';
import { ServiceError } from '../src/errors.mjs';
import { createAccountResultPresenter } from '../src/mcp/account-identity.mjs';
import { getToolOutputSchema } from '../src/mcp/output-schemas.mjs';

const accountEmail = 'profile@example.com';
const accountId = 'local-binding';

// Public identity locations follow tool contracts; arbitrary note/history values are opaque.
test('presents account email at every attributed root without modifying the service result', async () => {
	let calls = 0;
	const present = createAccountResultPresenter({ status: async () => { calls++; return { accountEmail }; } });
	for (const name of ['list_notes', 'search_notes', 'read_note', 'get_note', 'list_revisions', 'list_note_revisions', 'read_note_revision',
		'compare_note_revisions', 'list_conflicts', 'read_conflict', 'update_notebook', 'delete_notebook',
		'create_tag', 'rename_tag', 'read_attachment', 'create_attachment', 'update_attachment',
		'list_trash', 'restore_note', 'restore_notebook', 'list_attachment_notes']) {
		const opaque = { accountId: 'user-value', nested: { accountId: 'also-user-data' } };
		const source = { accountId, id: 'item', metadata: opaque, metadata_changes: [{ from: { value: opaque } }] };
		const result = await present(name, source);
		assert.equal(result.accountEmail, accountEmail, name);
		assert.equal(Object.hasOwn(result, 'accountId'), false, name);
		assert.equal(source.accountId, accountId);
		assert.equal(result.metadata, opaque);
		assert.equal(result.metadata_changes[0].from.value, opaque);
	}
	assert.equal(calls, 1);
});

test('projects nested attributed list rows with one lookup, preserving other dictionaries', async () => {
	let calls = 0;
	const present = createAccountResultPresenter({ status: async () => { calls++; return { accountEmail }; } });
	for (const [name, key] of [['list_notes', 'items'], ['list_note_revisions', 'items'], ['list_note_attachments', 'attachments']]) {
		const source = { ...(name === 'list_note_revisions' ? { accountId } : {}), [key]: [
			{ id: 'first', accountId, metadata: { accountId: 'content' } }, { id: 'second', accountId },
		] };
		const result = await present(name, source);
		assert.deepEqual(result[key].map(row => row.accountEmail), [accountEmail, accountEmail]);
		assert.ok(result[key].every(row => !Object.hasOwn(row, 'accountId')));
		assert.equal(result[key][0].metadata.accountId, 'content');
		assert.equal(source[key][0].accountId, accountId);
		assert.equal(Object.hasOwn(result, 'accountEmail'), name === 'list_note_revisions');
	}
	assert.equal(calls, 1);
});

test('leaves compact acknowledgements, unattributed tools and errors untouched', async () => {
	const present = createAccountResultPresenter({ status: () => { throw new Error('unexpected lookup'); } });
	for (const name of ['update_note', 'create_note', 'delete_note', 'create_notebook', 'manage_tags', 'list_notebooks', 'list_tags', 'semantic_search_notes']) {
		const source = { id: 'item', metadata: { accountId: 'content' } };
		assert.equal(await present(name, source), source);
	}
	const error = { error: { code: 'operation_failed', accountId: 'error-content' } };
	assert.equal(await present('read_note', error), error);
	const unattributed = { id: 'item' };
	assert.equal(await present('read_note', unattributed), unattributed);
});

test('uses status result directly, retaining diagnostic accountId and seeding shared cache', async () => {
	let calls = 0;
	const service = { status: async () => { calls++; return { accountEmail: 'wrong@example.com' }; } };
	const present = createAccountResultPresenter(service);
	assert.deepEqual(await present('get_status', { accountId, accountEmail }), { accountId, accountEmail });
	const anotherSession = createAccountResultPresenter(service);
	assert.deepEqual(await anotherSession('read_note', { accountId }), { accountEmail });
	assert.equal(calls, 0);
	assert.deepEqual(await present('get_status', { accountId }), { accountId, accountEmail: null });
	assert.equal(calls, 0);
});

test('coalesces concurrent lookup across presenters bound to the same service', async () => {
	let calls = 0;
	let finish;
	const service = { status: () => { calls++; return new Promise(resolve => { finish = resolve; }); } };
	const first = createAccountResultPresenter(service)('read_note', { accountId });
	const second = createAccountResultPresenter(service)('read_attachment', { accountId });
	await Promise.resolve();
	assert.equal(calls, 1);
	finish({ accountEmail });
	assert.deepEqual(await Promise.all([first, second]), [{ accountEmail }, { accountEmail }]);
	assert.deepEqual(await createAccountResultPresenter(service)('create_attachment', { accountId }), { accountEmail });
	assert.equal(calls, 1);
});

test('coalesced auxiliary lookup failure preserves committed write results', async () => {
	let calls = 0;
	let fail;
	const service = { status: () => { calls++; return new Promise((_resolve, reject) => { fail = reject; }); } };
	const present = createAccountResultPresenter(service);
	const first = present('create_attachment', { accountId, id: 'created' });
	const second = present('update_attachment', { accountId, id: 'updated' });
	await Promise.resolve();
	assert.equal(calls, 1);
	fail(new Error('offline'));
	assert.deepEqual(await Promise.all([first, second]), [
		{ id: 'created', accountEmail: null },
		{ id: 'updated', accountEmail: null },
	]);
});

test('returns nullable identity for missing status, missing email, and lookup failure; retries unavailable identity', async () => {
	for (const service of [{}, { status: async () => ({}) }, { status: () => { throw new Error('offline'); } },
		{ status: async () => { throw new Error('offline'); } }, { status: async () => ({ accountEmail: '  ' }) }]) {
		assert.deepEqual(await createAccountResultPresenter(service)('create_attachment', { accountId, id: 'created' }), { accountEmail: null, id: 'created' });
	}
	let calls = 0;
	const present = createAccountResultPresenter({ status: async () => (++calls === 1 ? {} : { accountEmail }) });
	assert.deepEqual(await present('read_note', { accountId }), { accountEmail: null });
	assert.deepEqual(await present('read_note', { accountId }), { accountEmail });
	assert.deepEqual(await present('read_note', { accountId }), { accountEmail });
	assert.equal(calls, 2);
});

test('logs failed auxiliary status lookup while preserving the successful result', async () => {
	const cause = new Error('private backend response');
	const service = {
		async status() {
			throw new ServiceError('backend_unavailable', false, 'backend_unavailable', {
				cause,
				diagnostics: { method: 'GET', path: '/status', status: 503 },
			});
		},
	};
	const original = console.error;
	const entries = [];
	console.error = (...args) => entries.push(args);
	try {
		const result = await createAccountResultPresenter(service)('read_note', { accountId, id: 'note' });
		assert.deepEqual(result, { accountEmail: null, id: 'note' });
		assert.equal(entries.length, 1);
		const log = JSON.parse(entries[0][0]);
		assert.equal(log.operation, 'account_identity');
		assert.equal(log.method, 'GET');
		assert.equal(log.path, '/status');
		assert.equal(log.status, 503);
		assert.ok(!JSON.stringify(log).includes('private backend response'));
	} finally { console.error = original; }
});

test('detaches shared status lookup from single-caller aborts and caches explicit null emails briefly', async () => {
	let calls = 0;
	let finish;
	let time = 1_000;
	const service = {
		status() {
			calls++;
			if (calls === 1) return new Promise(resolve => { finish = resolve; });
			return Promise.resolve({ accountEmail: calls === 2 ? null : accountEmail });
		},
	};
	const firstController = new AbortController();
	const secondController = new AbortController();
	const present = createAccountResultPresenter(service, { nullCacheTtlMs: 5_000, now: () => time });
	const first = present('read_note', { accountId }, firstController.signal);
	const second = present('read_attachment', { accountId }, secondController.signal);
	await Promise.resolve();
	assert.equal(calls, 1);
	// Aborting the first caller returns null for it without cancelling the shared lookup for concurrent callers.
	firstController.abort();
	assert.deepEqual(await first, { accountEmail: null });
	finish({ accountEmail });
	assert.deepEqual(await second, { accountEmail });
	assert.equal(calls, 1);

	// Explicit null stays cached until the TTL expires.
	let nullCalls = 0;
	const nullService = {
		async status() {
			nullCalls++;
			return { accountEmail: nullCalls === 1 ? null : accountEmail };
		},
	};
	const nullPresent = createAccountResultPresenter(nullService, { nullCacheTtlMs: 5_000, now: () => time });
	assert.deepEqual(await nullPresent('read_note', { accountId }), { accountEmail: null });
	assert.equal(nullCalls, 1);
	time += 4_999;
	assert.deepEqual(await nullPresent('read_note', { accountId }), { accountEmail: null });
	assert.equal(nullCalls, 1);
	time += 1;
	assert.deepEqual(await nullPresent('read_note', { accountId }), { accountEmail });
	assert.equal(nullCalls, 2);
});

test('output schemas describe nullable emails only where results carry account identity', () => {
	const success = name => getToolOutputSchema(name);
	for (const name of ['read_note', 'get_note', 'search_notes', 'list_revisions', 'list_note_revisions', 'read_note_revision',
		'compare_note_revisions', 'list_conflicts', 'read_conflict', 'update_notebook', 'delete_notebook',
		'create_tag', 'rename_tag', 'read_attachment', 'create_attachment', 'update_attachment',
		'list_trash', 'restore_note', 'restore_notebook', 'list_attachment_notes']) {
		const schema = success(name);
		assert.deepEqual(schema.properties.accountEmail.type, ['string', 'null'], name);
		assert.ok(schema.required.includes('accountEmail'), name);
		assert.equal(Object.hasOwn(schema.properties, 'accountId'), false, name);
	}
	for (const [name, key] of [['list_notes', 'items'], ['list_note_revisions', 'items'], ['list_note_attachments', 'attachments']]) {
		const schema = success(name).properties[key].items;
		assert.ok(schema.required.includes('accountEmail'), name);
		assert.equal(Object.hasOwn(schema.properties, 'accountId'), false, name);
	}
	for (const name of ['update_note', 'create_note', 'delete_note', 'create_notebook', 'manage_tags', 'list_notebooks', 'list_tags']) {
		assert.equal(Object.hasOwn(success(name).properties, 'accountEmail'), false, name);
	}
	assert.match(success('get_status').properties.accountId.description, /Local account binding ID/);
	assert.deepEqual(success('get_status').properties.accountEmail.type, ['string', 'null']);
});
