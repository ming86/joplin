import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAccountRegistry } from '../index.mjs';
import { account, backend, folderId, noteId, note } from './fixtures.mjs';

const code = expected => error => error.code === expected;

test('one account works; two stub accounts with identical note IDs stay separate', async () => {
	const calls = [];
	const registry = createAccountRegistry([account(), account('bob')], { makeBackend(config) { calls.push(config); return backend(config.id); } });
	const a = registry.forPrincipal('alice', 'alice'); const b = registry.forPrincipal('bob', 'bob');
	const [an, bn] = await Promise.all([a.getNote(noteId), b.getNote(noteId)]);
	assert.equal(an.body, 'alice'); assert.equal(bn.body, 'bob');
	assert.equal(an.accountId, 'alice'); assert.equal(bn.accountId, 'bob');
	assert.notEqual(calls[0].semantic.databasePath, calls[1].semantic.databasePath);
	assert.notEqual(calls[0].semantic.keyRef, calls[1].semantic.keyRef);
	assert.notEqual(calls[0].joplin.token, calls[1].joplin.token);
	assert.equal((await a.listNotebooks()).items[0].accountId, 'alice');
	assert.equal((await a.changes()).accountId, 'alice');
	assert.equal(JSON.stringify(registry), '{}');
	assert(!JSON.stringify(a).includes('token'));
});

test('unknown and unauthorized accounts fail before backend/provider factories execute', () => {
	let calls = 0;
	const registry = createAccountRegistry([account()], { makeBackend() { calls++; throw new Error('should not run'); } });
	for (const [subject, id] of [['alice', 'bob'], ['mallory', 'alice'], [null, 'alice'], ['alice', '__proto__']]) {
		assert.throws(() => registry.forPrincipal(subject, id), code('account_not_available'));
	}
	assert.equal(calls, 0);
});

test('read-only permission is enforced for both create and update without calling a backend', async () => {
	const config = account(); config.permissions = ['read']; let calls = 0;
	const service = createAccountRegistry([config], { makeBackend() { calls++; return backend(); } }).forPrincipal('alice', 'alice');
	await assert.rejects(service.createNote({ title: 'x', body: 'x', parentId: noteId }), code('operation_not_permitted'));
	await assert.rejects(service.createNoteWithRevision({ title: 'x', parentId: noteId }), code('operation_not_permitted'));
	await assert.rejects(service.updateNote(noteId, { body: 'x' }), code('operation_not_permitted'));
	assert.equal(calls, 0);
});

test('notebook creation preserves supplied title whitespace and rejects blank titles', async () => {
	let createdInput;
	const fake = backend();
	fake.createNotebook = async input => { createdInput = input; return { id: 'c'.repeat(32), title: input.title, parent_id: null }; };
	const service = createAccountRegistry([account()], { makeBackend: () => fake }).forPrincipal('alice', 'alice');
	const title = '  New notebook  ';
	assert.equal((await service.createNotebook({ title })).title, title);
	assert.deepEqual(createdInput, { title });
	await assert.rejects(service.createNotebook({ title: ' \t\n ' }), code('invalid_notebook_input'));
});

test('implicit note creation pages notebooks at 100 items and stops at its page cap', async () => {
	const fake = backend();
	const pageCalls = [];
	fake.listNotebooks = async ({ page, limit }) => {
		pageCalls.push({ page, limit });
		return page === 1
			? { items: [], hasMore: true }
			: { items: [{ id: folderId, title: 'Only notebook' }], hasMore: false };
	};
	const service = createAccountRegistry([account()], { makeBackend: () => fake }).forPrincipal('alice', 'alice');
	assert.equal((await service.createNote({ title: 'Implicit destination' })).parent_id, folderId);
	assert.deepEqual(pageCalls, [{ page: 1, limit: 100 }, { page: 2, limit: 100 }]);

	const cappedBackend = backend();
	let cappedPages = 0;
	cappedBackend.listNotebooks = async () => {
		cappedPages++;
		return { items: [], hasMore: true };
	};
	const cappedService = createAccountRegistry([account()], { makeBackend: () => cappedBackend }).forPrincipal('alice', 'alice');
	await assert.rejects(cappedService.createNote({ title: 'No destination' }), code('invalid_backend_pagination'));
	assert.equal(cappedPages, 10_000);
});

test('startup configuration is copied, not shared mutable account state', async () => {
	const config = account();
	const registry = createAccountRegistry([config], { makeBackend: c => backend(c.id) });
	config.id = 'mallory'; config.subjects.push('mallory'); config.joplin.token = 'changed';
	assert.throws(() => registry.forPrincipal('mallory', 'alice'), code('account_not_available'));
	assert.equal((await registry.forPrincipal('alice', 'alice').getNote(noteId)).body, 'alice');
});

test('duplicate account, endpoint, key reference, and normalized/symlink store aliases are rejected', t => {
	for (const field of ['id', 'endpoint', 'key', 'path']) {
		const a = account(), b = account('bob');
		if (field === 'id') b.id = a.id;
		if (field === 'endpoint') b.joplin.baseUrl = `${a.joplin.baseUrl}/`;
		if (field === 'key') b.semantic.keyRef = a.semantic.keyRef;
		if (field === 'path') b.semantic.databasePath = `${path.dirname(a.semantic.databasePath)}/ignored/../semantic.db`;
		assert.throws(() => createAccountRegistry([a, b]), code('duplicate_account_binding'));
	}
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'account-bindings-')); t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
	fs.mkdirSync(`${temp}/real`); fs.symlinkSync(`${temp}/real`, `${temp}/alias`, 'dir');
	const a = account(), b = account('bob'); a.semantic.databasePath = `${temp}/real/new/db`; b.semantic.databasePath = `${temp}/alias/new/db`;
	assert.throws(() => createAccountRegistry([a, b]), code('duplicate_account_binding'));
});

test('encrypted, trashed and locked notes are unavailable and filtered from search', async () => {
	for (const fields of [{ encryption_applied: 1 }, { deleted_time: 100 }, { is_locked: 1 }]) {
		const fake = backend(); fake.getNote = async () => ({ ...note, ...fields });
		fake.search = async () => ({ items: [{ ...note, ...fields }, note], hasMore: false });
		fake.listNotes = fake.search;
		const service = createAccountRegistry([account()], { makeBackend: () => fake }).forPrincipal('alice', 'alice');
		await assert.rejects(service.getNote(noteId), code('note_unavailable'));
		await assert.rejects(service.updateNote(noteId, { body: 'overwrite' }), code('note_unavailable'));
		assert.equal((await service.search({ query: 'test' })).items.length, 1);
		assert.equal((await service.listNotes()).items.length, 1);
	}
});

test('semantic unavailability is explicit; hybrid falls back with truthful provenance', async () => {
	let calls = 0;
	const service = createAccountRegistry([account()], { makeBackend() { calls++; return backend(); } }).forPrincipal('alice', 'alice');
	const semantic = await service.search({ query: 'test', mode: 'semantic' });
	assert.equal(semantic.executedMode, null); assert.equal(semantic.semantic.state, 'unavailable'); assert.equal(calls, 0);
	const hybrid = await service.search({ query: 'test', mode: 'hybrid' });
	assert.equal(hybrid.requestedMode, 'hybrid'); assert.equal(hybrid.executedMode, 'keyword'); assert.equal(hybrid.items[0].provenance, 'keyword');
	await assert.rejects(service.search({ query: 'test', mode: 'made-up' }), code('invalid_search_mode'));
});

test('account search allowlists plain inputs and reports the current semantic status', async () => {
	const fake = backend();
	let keywordSearchCalls = 0;
	fake.search = async () => {
		keywordSearchCalls++;
		return { items: [note], hasMore: false, total: 1 };
	};
	let semanticState = { state: 'degraded', reason: 'embedding_provider_unavailable' };
	const semanticSearchInputs = [];
	const service = createAccountRegistry([account()], {
		makeBackend: () => fake,
		makeSemanticBackend: () => ({
			accountId: 'alice',
			status: () => ({ ...semanticState }),
			async search(input) { semanticSearchInputs.push(input); return { requestedMode: input.mode }; },
		}),
	}).forPrincipal('alice', 'alice');

	const first = await service.search({ query: 'test', page: 1, limit: 5 });
	assert.deepEqual(first.semantic, semanticState);
	semanticState = { state: 'ready', indexedNotes: 8 };
	const second = await service.search({ query: 'test', mode: 'keyword' });
	assert.deepEqual(second.semantic, semanticState);
	assert.equal(keywordSearchCalls, 2);

	assert.deepEqual(await service.search({
		query: 'test', mode: 'semantic', page: 1, limit: 7, notebookId: folderId,
	}), { requestedMode: 'semantic' });
	assert.deepEqual(semanticSearchInputs, [{
		query: 'test', mode: 'semantic', page: 1, limit: 7, notebookId: folderId,
	}]);

	class SearchInput { constructor() { this.query = 'test'; } }
	await assert.rejects(service.search(new SearchInput()), code('invalid_search_input'));
	await assert.rejects(service.search({ query: 'test', baseUrl: 'https://other.invalid' }), code('invalid_search_input'));
	assert.equal(keywordSearchCalls, 2);
});

test('tag management reports partial mutations as an unknown write outcome', async () => {
	const tagId = 'd'.repeat(32);
	const failure = new Error('later backend call failed');
	failure.diagnostics = { operation: 'tag update' };
	const scenarios = [
		{
			input: { note_id: noteId, add: ['New'] },
			configure(fake) {
				fake.findTagByTitle = async () => null;
				fake.createTag = async title => ({ id: tagId, title });
				fake.addTagToNote = async () => { throw failure; };
			},
		},
		{
			input: { note_id: noteId, add: ['Existing'], remove: ['Later'] },
			configure(fake) {
				fake.findTagByTitle = async title => {
					if (title === 'Existing') return { id: tagId, title };
					throw failure;
				};
				fake.addTagToNote = async () => {};
			},
		},
		{
			input: { note_id: noteId, remove: ['Existing'] },
			configure(fake) {
				fake.findTagByTitle = async title => ({ id: tagId, title });
				fake.removeTagFromNote = async () => {};
				fake.getNoteTags = async () => { throw failure; };
			},
		},
	];

	for (const scenario of scenarios) {
		const fake = backend();
		scenario.configure(fake);
		const service = createAccountRegistry([account()], { makeBackend: () => fake }).forPrincipal('alice', 'alice');
		await assert.rejects(service.manageTags(scenario.input), error => {
			assert.equal(error.code, 'write_outcome_unknown');
			assert.equal(error.outcomeUnknown, true);
			assert.equal(error.cause, failure);
			assert.deepEqual(error.diagnostics, failure.diagnostics);
			return true;
		});
	}

	const beforeWriteFailure = new Error('tag lookup failed before a write');
	const fake = backend();
	fake.findTagByTitle = async () => { throw beforeWriteFailure; };
	const service = createAccountRegistry([account()], { makeBackend: () => fake }).forPrincipal('alice', 'alice');
	await assert.rejects(service.manageTags({ note_id: noteId, add: ['New'] }), error => error === beforeWriteFailure);
});

test('fake embedding transport receives only its bound account and purpose', async () => {
	const calls = [];
	const a = account(), b = account('bob'); b.embedding.space.id = 'bob-space'; b.embedding.space.queryPrefix = 'Q: ';
	const registry = createAccountRegistry([a, b], { makeEmbeddingTransport: config => async (texts, purpose) => {
		calls.push([config.id, config.semantic.keyRef, texts, purpose]); return { data: texts.map((_, index) => ({ index, embedding: [1, 0] })) };
	} });
	const ar = await registry.forPrincipal('alice', 'alice').embed(['first'], 'document');
	const br = await registry.forPrincipal('bob', 'bob').embed(['second'], 'query');
	assert.equal(ar.accountId, 'alice'); assert.equal(br.embeddingSpaceId, 'bob-space');
	assert.deepEqual(calls[1], ['bob', 'bob/semantic-key', ['Q: second'], 'query']);
});

test('unconfigured embeddings never look like an empty successful embedding batch', async () => {
	const service = createAccountRegistry([account()]).forPrincipal('alice', 'alice');
	await assert.rejects(service.embed(['x'], 'document'), code('embedding_provider_unavailable'));
});

test('remote embedding processing must be permitted explicitly', () => {
	const c = account(); c.embedding.baseUrl = 'https://example.invalid/v1';
	assert.throws(() => createAccountRegistry([c]), code('remote_processing_not_allowed'));
	c.embedding.remoteProcessing = true; assert.doesNotThrow(() => createAccountRegistry([c]));
});

test('non-Markdown notes remain readable and accept updates without changing their format', async () => {
	const fake = backend();
	const htmlNote = { ...note, markup_language: 2 };
	let update;
	fake.getNote = async () => htmlNote;
	fake.updateNote = async (_id, patch) => { update = patch; return { ...htmlNote, ...patch }; };
	const service = createAccountRegistry([account()], { makeBackend: () => fake }).forPrincipal('alice', 'alice');
	assert.equal((await service.getNote(noteId)).markup_language, 2);
	const updated = await service.updateNote(noteId, { title: 'Renamed' });
	assert.deepEqual(update, { title: 'Renamed' });
	assert.equal(updated.title, 'Renamed');
	assert.equal(updated.markup_language, 2);
});

test('account note create, read and update preserve due dates and origin URLs', async () => {
	const fake = backend();
	const createdInputs = [];
	const updatePatches = [];
	const original = {
		...note,
		is_todo: 1,
		todo_due: -987654321,
		todo_completed: 654321,
		source: 'mobile-import',
		source_application: 'net.example.mobile',
		source_url: 'https://example.test/original',
	};
	fake.getNote = async () => ({ ...original });
	fake.createNote = async input => {
		createdInputs.push(structuredClone(input));
		return {
			...original,
			parent_id: input.parentId,
			title: input.title,
			body: input.body,
			is_todo: input.is_todo,
			todo_due: input.todo_due,
			source_url: input.source_url,
		};
	};
	fake.updateNote = async (_id, patch) => {
		updatePatches.push(structuredClone(patch));
		return { ...original, ...patch, parent_id: patch.parentId ?? original.parent_id };
	};
	const service = createAccountRegistry([account()], { makeBackend: () => fake }).forPrincipal('alice', 'alice');

	const created = await service.createNote({ title: 'Due reminder', is_todo: true, todo_due: -1, source_url: '' });
	assert.deepEqual(createdInputs, [{ title: 'Due reminder', body: '', parentId: folderId, is_todo: 1, todo_due: -1, source_url: '' }]);
	assert.equal(created.todo_due, -1);
	assert.equal(created.source, 'mobile-import');
	assert.equal(created.source_application, 'net.example.mobile');
	assert.equal(created.source_url, '');

	const read = await service.getNote(noteId);
	assert.equal(read.todo_due, -987654321);
	assert.equal(read.source, 'mobile-import');
	assert.equal(read.source_application, 'net.example.mobile');
	assert.equal(read.source_url, 'https://example.test/original');

	const updated = await service.updateNote(noteId, { is_todo: false, source_url: '' });
	assert.deepEqual(updatePatches[0], { is_todo: 0, todo_due: 0, todo_completed: 0, source_url: '' });
	assert.equal(updated.is_todo, 0);
	assert.equal(updated.todo_due, 0);
	assert.equal(updated.todo_completed, 0);
	assert.equal(updated.source_url, '');

	const completionStart = Date.now();
	const explicitValues = await service.updateNote(noteId, { is_todo: false, todo_due: -5, todo_completed: true });
	assert.deepEqual(Object.keys(updatePatches[1]), ['is_todo', 'todo_due', 'todo_completed']);
	assert.equal(updatePatches[1].is_todo, 0);
	assert.equal(updatePatches[1].todo_due, -5);
	assert.ok(updatePatches[1].todo_completed >= completionStart && updatePatches[1].todo_completed <= Date.now());
	assert.equal(explicitValues.todo_due, -5);

	for (const invalid of [1.5]) {
		await assert.rejects(service.updateNote(noteId, { todo_due: invalid }), code('invalid_note_input'));
	}
});

test('revision-aware account creation keeps permission and notebook selection rules', async () => {
	const fake = backend();
	const nativeInputs = [];
	fake.createNoteWithRevision = async input => {
		nativeInputs.push(structuredClone(input));
		return {
			id: noteId,
			parent_id: input.notebook_id,
			title: input.title,
			body: input.body ?? '',
			updated_time: 123,
			revision_id: 'd'.repeat(32),
		};
	};
	const config = account();
	config.defaultNotebookId = 'c'.repeat(32);
	const service = createAccountRegistry([config], { makeBackend: () => fake }).forPrincipal('alice', 'alice');

	const explicit = await service.createNoteWithRevision({
		title: 'Explicit', body: 'Markdown', notebook_id: folderId, parentId: 'c'.repeat(32),
		is_todo: true, todo_due: 0, source_url: '',
	});
	assert.deepEqual(nativeInputs[0], {
		title: 'Explicit', body: 'Markdown', notebook_id: folderId,
		is_todo: true, todo_due: 0, source_url: '',
	});
	assert.equal(explicit.parent_id, folderId);
	assert.equal(explicit.notebook_id, folderId);
	assert.equal(explicit.accountId, 'alice');
	assert.equal(explicit.revision_id, 'd'.repeat(32));

	await service.createNoteWithRevision({ title: 'Legacy', parentId: folderId });
	assert.equal(nativeInputs[1].notebook_id, folderId);
	assert.equal(nativeInputs[1].body, '');
	assert.equal(nativeInputs[1].is_todo, false);

	await service.createNoteWithRevision({ title: 'Configured default' });
	assert.equal(nativeInputs[2].notebook_id, config.defaultNotebookId);
});

test('missing account ID is rejected rather than coerced to a valid string', () => {
	const c = account(); delete c.id;
	assert.throws(() => createAccountRegistry([c]), code('invalid_configuration'));
});
