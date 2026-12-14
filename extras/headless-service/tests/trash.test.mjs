import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ServiceError } from '../src/errors.mjs';
import { createTrashService } from '../src/trash.mjs';
import { registerTrashTools } from '../src/mcp/trash-tools.mjs';
import { trashOutputSchemas } from '../src/mcp/trash-output-schemas.mjs';
import { createTools } from '../src/mcp/tools.mjs';

const noteId = 'a'.repeat(32);
const notebookId = 'b'.repeat(32);
const parentId = 'c'.repeat(32);
const listing = { items: [], hasMore: false };

test('Trash service checks account permissions and returns account-bound compact results', async () => {
	const calls = [];
	const permissions = [];
	const backend = {
		async listTrash(input, signal) { calls.push(['list', input, signal]); return listing; },
		async trashNote(input, signal) { calls.push(['trashNote', input, signal]); return { id: input.id, trashed: true }; },
		async trashNotebook(input, signal) { calls.push(['trashNotebook', input, signal]); return { id: input.id, trashed: true, trashed_notes: input.recursive ? 2 : 0, trashed_notebooks: input.recursive ? 2 : 1 }; },
		async restoreNote(input, signal) { calls.push(['note', input, signal]); return { id: noteId, parent_id: parentId, restored: true }; },
		async restoreNotebook(input, signal) { calls.push(['notebook', input, signal]); return { id: notebookId, parent_id: '', restored: true }; },
	};
	const service = createTrashService({
		backend: () => backend,
		permit(permission) { permissions.push(permission); },
		accountId: 'alice',
	});
	const signal = new AbortController().signal;

	assert.deepEqual(await service.listTrash({}, signal), { accountId: 'alice', ...listing });
	assert.deepEqual(await service.listTrash({ page: 3, limit: 7 }, signal), { accountId: 'alice', ...listing });
	assert.deepEqual(await service.trashNote({ id: noteId }, signal), {
		accountId: 'alice', id: noteId, trashed: true,
	});
	assert.deepEqual(await service.trashNotebook({ id: notebookId }, signal), {
		accountId: 'alice', id: notebookId, trashed: true, trashed_notes: 0, trashed_notebooks: 1,
	});
	assert.deepEqual(await service.trashNotebook({ id: notebookId, recursive: true }, signal), {
		accountId: 'alice', id: notebookId, trashed: true, trashed_notes: 2, trashed_notebooks: 2,
	});
	assert.deepEqual(await service.restoreNote({ id: noteId }, signal), { accountId: 'alice', id: noteId, parent_id: parentId, restored: true });
	assert.deepEqual(await service.restoreNotebook({ id: notebookId }, signal), { accountId: 'alice', id: notebookId, parent_id: '', restored: true });
	assert.deepEqual(permissions, ['read', 'read', 'write', 'write', 'write', 'write', 'write']);
	assert.deepEqual(calls, [
		['list', { page: 1, limit: 20 }, signal],
		['list', { page: 3, limit: 7 }, signal],
		['trashNote', { id: noteId }, signal],
		['trashNotebook', { id: notebookId }, signal],
		['trashNotebook', { id: notebookId, recursive: true }, signal],
		['note', { id: noteId }, signal],
		['notebook', { id: notebookId }, signal],
	]);

	await assert.rejects(service.listTrash({ selector: 'all' }), { code: 'invalid_trash_input' });
	await assert.rejects(service.trashNote({ id: 'bad' }), { code: 'invalid_trash_input' });
	await assert.rejects(service.trashNote({ id: noteId, extra: 1 }), { code: 'invalid_trash_input' });
	await assert.rejects(service.trashNotebook({ id: 'bad' }), { code: 'invalid_trash_input' });
	await assert.rejects(service.trashNotebook({ id: notebookId, recursive: 'yes' }), { code: 'invalid_trash_input' });
	await assert.rejects(service.trashNotebook({ id: notebookId, extra: 1 }), { code: 'invalid_trash_input' });
	await assert.rejects(service.restoreNote({ id: 'bad' }), { code: 'invalid_trash_input' });
	for (const code of ['note_unavailable', 'note_read_only']) {
		const failing = createTrashService({
			backend: () => ({ async trashNote() { throw new ServiceError(code); } }),
			permit() {},
			accountId: 'alice',
		});
		await assert.rejects(failing.trashNote({ id: noteId }), { code });
	}
	const denied = createTrashService({
		backend: () => backend,
		permit() { throw new ServiceError('operation_not_permitted'); },
		accountId: 'alice',
	});
	await assert.rejects(denied.listTrash(), { code: 'operation_not_permitted' });
	await assert.rejects(denied.trashNote({ id: noteId }), { code: 'operation_not_permitted' });
	await assert.rejects(denied.trashNotebook({ id: notebookId }), { code: 'operation_not_permitted' });
	await assert.rejects(denied.restoreNote({ id: noteId }), { code: 'operation_not_permitted' });
});

test('Trash MCP tools use compact inputs, document Trash lifecycle behavior, and honor write availability', async () => {
	const calls = [];
	const service = {
		async listTrash(input, signal) { calls.push(['list', input, signal]); return { accountId: 'alice', items: [], hasMore: false }; },
		async trashNote(input, signal) { calls.push(['trashNote', input, signal]); return { accountId: 'alice', id: input.id, trashed: true }; },
		async trashNotebook(input, signal) { calls.push(['trashNotebook', input, signal]); return { accountId: 'alice', id: input.id, trashed: true, trashed_notes: 0, trashed_notebooks: 1 }; },
		async restoreNote(input, signal) { calls.push(['note', input, signal]); return { accountId: 'alice', id: noteId, parent_id: '', restored: true }; },
		async restoreNotebook(input, signal) { calls.push(['notebook', input, signal]); return { accountId: 'alice', id: notebookId, parent_id: '', restored: true }; },
	};
	const defaultTools = new Map();
	registerTrashTools((name, ...args) => defaultTools.set(name, args), service);
	assert.deepEqual([...defaultTools.keys()], ['list_trash']);

	const tools = new Map();
	registerTrashTools((name, description, inputSchema, run, annotations) => tools.set(name, { description, inputSchema, run, annotations }), service, { allowWrites: true });
	assert.deepEqual([...tools.keys()], ['list_trash', 'move_note_to_trash', 'move_notebook_to_trash', 'restore_note', 'restore_notebook']);
	assert.equal(tools.get('list_trash').annotations.readOnlyHint, true);
	assert.deepEqual(tools.get('move_note_to_trash').annotations, {
		readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
	});
	assert.deepEqual(tools.get('move_notebook_to_trash').annotations, {
		readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
	});
	assert.deepEqual(tools.get('move_note_to_trash').inputSchema.required, ['id']);
	assert.deepEqual(Object.keys(tools.get('move_note_to_trash').inputSchema.properties), ['id']);
	assert.deepEqual(tools.get('move_notebook_to_trash').inputSchema.required, ['id']);
	assert.equal(tools.get('move_notebook_to_trash').inputSchema.properties.recursive.type, 'boolean');
	assert.equal(tools.get('move_notebook_to_trash').inputSchema.properties.recursive.default, false);
	assert.match(tools.get('move_note_to_trash').description, /not permanent deletion.*rejects locked, encrypted, conflict, or read-only notes/);
	assert.match(tools.get('move_notebook_to_trash').description, /recursive: true.*not permanent deletion/);
	assert.equal(tools.get('restore_note').annotations.readOnlyHint, false);
	assert.equal(tools.get('restore_note').annotations.destructiveHint, false);
	assert.match(tools.get('restore_note').description, /root/i);
	assert.match(tools.get('restore_notebook').description, /deleted descendants/i);

	const signal = new AbortController().signal;
	assert.deepEqual(await tools.get('list_trash').run({}, signal), { accountId: 'alice', items: [], hasMore: false });
	await tools.get('move_note_to_trash').run({ id: noteId }, signal);
	await tools.get('move_notebook_to_trash').run({ id: notebookId }, signal);
	await tools.get('move_notebook_to_trash').run({ id: notebookId, recursive: true }, signal);
	await tools.get('restore_note').run({ id: noteId }, signal);
	await tools.get('restore_notebook').run({ id: notebookId }, signal);
	assert.deepEqual(calls, [
		['list', { page: undefined, limit: 20 }, signal],
		['trashNote', { id: noteId }, signal],
		['trashNotebook', { id: notebookId }, signal],
		['trashNotebook', { id: notebookId, recursive: true }, signal],
		['note', { id: noteId }, signal],
		['notebook', { id: notebookId }, signal],
	]);

	const readOnlyTools = new Map();
	registerTrashTools((name, ...args) => readOnlyTools.set(name, args), service, { allowWrites: false });
	assert.deepEqual([...readOnlyTools.keys()], ['list_trash']);

	for (const name of ['list_trash', 'move_note_to_trash', 'move_notebook_to_trash', 'restore_note', 'restore_notebook']) {
		assert.ok(trashOutputSchemas[name], name);
		assert.ok(!Object.hasOwn(trashOutputSchemas[name].properties, 'accountEmail'));
		assert.ok(!Object.hasOwn(trashOutputSchemas[name].properties, 'accountId'));
	}
});

test('MCP catalog exposes move_note_to_trash and move_notebook_to_trash, formats safe notebook_not_empty counts, and retires delete_* names', async () => {
	let nextNotebookError = null;
	let nextNoteError = null;
	const service = {
		async trashNote({ id }) {
			if (nextNoteError) throw nextNoteError;
			return { accountId: 'alice', id, trashed: true };
		},
		async trashNotebook({ id, recursive }) {
			if (nextNotebookError) throw nextNotebookError;
			return { accountId: 'alice', id, trashed: true, trashed_notes: recursive ? 3 : 0, trashed_notebooks: recursive ? 2 : 1 };
		},
	};
	const tools = createTools(service, { allowWrites: true });
	assert.equal(tools.has('move_note_to_trash'), true);
	assert.equal(tools.has('move_notebook_to_trash'), true);
	assert.equal(tools.has('delete_note'), false);
	assert.equal(tools.has('delete_notebook'), false);
	await assert.rejects(tools.call('delete_note', { id: noteId }), { code: 'unknown_tool' });
	await assert.rejects(tools.call('delete_notebook', { id: notebookId }), { code: 'unknown_tool' });

	const trashedNote = await tools.call('move_note_to_trash', { id: noteId });
	assert.equal(trashedNote.isError, false);
	assert.deepEqual(trashedNote.structuredContent, { id: noteId, trashed: true });

	const trashedNotebook = await tools.call('move_notebook_to_trash', { id: notebookId, recursive: true });
	assert.equal(trashedNotebook.isError, false);
	assert.deepEqual(trashedNotebook.structuredContent, {
		id: notebookId, trashed: true, trashed_notes: 3, trashed_notebooks: 2,
	});

	for (const [code, pattern] of [
		['note_unavailable', /not available/],
		['note_read_only', /read-only/],
	]) {
		nextNoteError = new ServiceError(code, false, 'private note text');
		const noteFailure = await tools.call('move_note_to_trash', { id: noteId });
		assert.equal(noteFailure.isError, true);
		const parsed = JSON.parse(noteFailure.content[0].text).error;
		assert.equal(parsed.code, code);
		assert.equal(parsed.outcomeUnknown, false);
		assert.match(parsed.message, pattern);
		assert.ok(!parsed.message.includes('private note text'));
	}
	nextNoteError = null;

	nextNotebookError = new ServiceError('notebook_not_empty', false, 'private raw message', {
		details: { active_notes: 1, active_sub_notebooks: 1 },
	});
	const singular = JSON.parse((await tools.call('move_notebook_to_trash', { id: notebookId })).content[0].text).error;
	assert.equal(singular.code, 'notebook_not_empty');
	assert.equal(singular.outcomeUnknown, false);
	assert.equal(
		singular.message,
		'This notebook contains 1 active note and 1 active sub-notebook. Confirm that the entire subtree should move to Trash before calling again with recursive: true.',
	);

	nextNotebookError = new ServiceError('notebook_not_empty', false, 'private raw message', {
		details: { active_notes: 4, active_sub_notebooks: 0 },
	});
	const plural = JSON.parse((await tools.call('move_notebook_to_trash', { id: notebookId })).content[0].text).error;
	assert.equal(
		plural.message,
		'This notebook contains 4 active notes and 0 active sub-notebooks. Confirm that the entire subtree should move to Trash before calling again with recursive: true.',
	);

	for (const badDetails of [undefined, { active_notes: -1, active_sub_notebooks: 2 }, { active_notes: '2', active_sub_notebooks: 1 }]) {
		nextNotebookError = new ServiceError('notebook_not_empty', false, 'private raw message', badDetails ? { details: badDetails } : undefined);
		const fallback = JSON.parse((await tools.call('move_notebook_to_trash', { id: notebookId })).content[0].text).error;
		assert.equal(fallback.code, 'notebook_not_empty');
		assert.match(fallback.message, /recursive: true/);
		assert.ok(!fallback.message.includes('private raw message'));
	}

	for (const code of [
		'notebook_contains_protected_items',
		'notebook_trashed_branch_active',
		'notebook_read_only',
		'notebook_unavailable',
	]) {
		nextNotebookError = new ServiceError(code, false, 'private raw message');
		const result = JSON.parse((await tools.call('move_notebook_to_trash', { id: notebookId })).content[0].text).error;
		assert.equal(result.code, code);
		assert.equal(result.outcomeUnknown, false);
		assert.equal(typeof result.message, 'string');
		assert.ok(result.message.length > 0);
		assert.ok(!result.message.includes('private raw message'));
	}
});
