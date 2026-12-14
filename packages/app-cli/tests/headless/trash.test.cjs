const { test } = require('node:test');
const assert = require('node:assert/strict');
const load = require('./loadSource.cjs');

/** Minimal typed Trash preflight error matching HeadlessTrashRequestError. */
class HeadlessTrashRequestError extends Error {
	/** Preserve the public Trash error code and optional count details. */
	constructor(message, code, details) {
		super(message);
		this.code = code;
		if (details !== undefined) this.details = details;
	}
}

/** Load the fixed Trash action boundary with observable HeadlessTrash operations. */
function actionsFor(overrides = {}) {
	const service = {
		listTrash: async () => ({ items: [], hasMore: false }),
		trashNote: async () => ({ id: 'd'.repeat(32), trashed: true }),
		trashNotebook: async () => ({ id: 'a'.repeat(32), trashed: true, trashed_notes: 0, trashed_notebooks: 1 }),
		restoreNote: async () => ({ id: 'b'.repeat(32), parent_id: '', restored: true }),
		restoreNotebook: async () => ({ id: 'c'.repeat(32), parent_id: '', restored: true }),
		...overrides,
	};
	return load('packages/app-cli/app/headless/trash.ts', {
		'@joplin/lib/services/HeadlessTrash': {
			__esModule: true,
			default: service,
			HeadlessTrashRequestError,
		},
	}).default();
}

test('fixed trash action catalog exposes the exact five actions and forwards trashNote and trashNotebook', async () => {
	const noteInput = { id: 'd'.repeat(32) };
	const committedNote = { id: noteInput.id, trashed: true };
	const notebookInput = { id: 'a'.repeat(32), recursive: true };
	const committedNotebook = { id: notebookInput.id, trashed: true, trashed_notes: 3, trashed_notebooks: 2 };
	const actions = actionsFor({
		trashNote: async value => {
			assert.equal(value, noteInput);
			return committedNote;
		},
		trashNotebook: async value => {
			assert.equal(value, notebookInput);
			return committedNotebook;
		},
	});
	assert.equal(Object.getPrototypeOf(actions), null);
	assert.deepEqual(Object.keys(actions), ['listTrash', 'trashNote', 'trashNotebook', 'restoreNote', 'restoreNotebook']);
	assert.equal(await actions.trashNote(noteInput), committedNote);
	assert.equal(await actions.trashNotebook(notebookInput), committedNotebook);
});

test('trash preflight wrapper forwards validated details on notebook_not_empty and omits them elsewhere', async () => {
	const details = { active_notes: 4, active_sub_notebooks: 2 };
	const notEmpty = actionsFor({
		trashNotebook: async () => {
			throw new HeadlessTrashRequestError('Not empty', 'notebook_not_empty', details);
		},
	});
	assert.deepEqual(await notEmpty.trashNotebook({ id: 'a'.repeat(32) }), {
		error: {
			code: 'notebook_not_empty',
			message: 'Not empty',
			applied: false,
			details,
		},
	});

	// Invalid details on notebook_not_empty are dropped rather than forwarded verbatim.
	for (const badDetails of [undefined, { active_notes: -1, active_sub_notebooks: 0 }, { active_notes: 1.5, active_sub_notebooks: 0 }]) {
		const malformed = actionsFor({
			trashNotebook: async () => {
				throw new HeadlessTrashRequestError('Not empty', 'notebook_not_empty', badDetails);
			},
		});
		const response = await malformed.trashNotebook({ id: 'a'.repeat(32) });
		assert.deepEqual(response, { error: { code: 'notebook_not_empty', message: 'Not empty', applied: false } });
		assert.equal('details' in response.error, false);
	}

	for (const code of [
		'invalid_trash_input',
		'notebook_unavailable',
		'notebook_contains_protected_items',
		'notebook_trashed_branch_active',
		'notebook_read_only',
	]) {
		const actions = actionsFor({
			trashNotebook: async () => {
				throw new HeadlessTrashRequestError(`Expected ${code}`, code, details);
			},
		});
		const response = await actions.trashNotebook({ id: 'a'.repeat(32) });
		assert.deepEqual(response, { error: { code, message: `Expected ${code}`, applied: false } });
		assert.equal('details' in response.error, false);
	}

	for (const code of ['invalid_trash_input', 'note_unavailable', 'note_read_only']) {
		const actions = actionsFor({
			trashNote: async () => {
				throw new HeadlessTrashRequestError(`Expected ${code}`, code, details);
			},
		});
		const response = await actions.trashNote({ id: 'd'.repeat(32) });
		assert.deepEqual(response, { error: { code, message: `Expected ${code}`, applied: false } });
		assert.equal('details' in response.error, false);
	}
});

test('trash preflight wrapper rethrows non-preflight and post-commit errors rather than claiming applied false', async () => {
	const postCommit = new Error('Dispatch failed after commit');
	const actions = actionsFor({
		trashNote: async () => { throw postCommit; },
		trashNotebook: async () => { throw postCommit; },
		restoreNotebook: async () => { throw postCommit; },
	});
	await assert.rejects(actions.trashNote({ id: 'd'.repeat(32) }), thrown => thrown === postCommit);
	await assert.rejects(actions.trashNotebook({ id: 'a'.repeat(32) }), thrown => thrown === postCommit);
	await assert.rejects(actions.restoreNotebook({ id: 'a'.repeat(32) }), thrown => thrown === postCommit);
});
