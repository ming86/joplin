import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ServiceError } from '../src/errors.mjs';
import { createTrashClient } from '../src/trash-client.mjs';

const noteId = 'a'.repeat(32);
const notebookId = 'b'.repeat(32);
const parentId = 'c'.repeat(32);
const noteItem = {
	id: noteId,
	type: 'note',
	title: 'Conflict copy',
	parent_id: parentId,
	deleted_time: 30,
	updated_time: 20,
	is_conflict: 1,
	local_path: '/private/path',
};
const notebookItem = {
	id: notebookId,
	type: 'notebook',
	title: 'Archive',
	parent_id: '',
	deleted_time: 10,
	updated_time: 5,
};

test('Trash client sends fixed actions, marks only restores as writes, and allowlists results', async () => {
	const calls = [];
	const responses = [
		{ items: [noteItem, notebookItem], hasMore: true },
		{ id: noteId, parent_id: parentId, restored: true, private_value: 'remove' },
		{ id: notebookId, parent_id: '', restored: true, private_value: 'remove' },
	];
	const client = createTrashClient(async (...args) => { calls.push(args); return responses.shift(); });
	const signal = new AbortController().signal;

	assert.deepEqual(await client.listTrash({ page: 2, limit: 3 }, signal), {
		items: [
			{ id: noteId, type: 'note', title: 'Conflict copy', parent_id: parentId, deleted_time: 30, updated_time: 20, is_conflict: 1 },
			{ id: notebookId, type: 'notebook', title: 'Archive', parent_id: '', deleted_time: 10, updated_time: 5 },
		],
		hasMore: true,
	});
	assert.deepEqual(await client.restoreNote({ id: noteId }, signal), { id: noteId, parent_id: parentId, restored: true });
	assert.deepEqual(await client.restoreNotebook({ id: notebookId }, signal), { id: notebookId, parent_id: '', restored: true });
	assert.deepEqual(calls.map(call => call[3]), [
		{ action: 'listTrash', page: 2, limit: 3 },
		{ action: 'restoreNote', id: noteId },
		{ action: 'restoreNotebook', id: notebookId },
	]);
	assert.ok(calls.every(call => call[0] === 'services/headless' && call[1] && call[2] === 'POST' && call[4] === signal));
	assert.deepEqual(calls.map(call => call[5]), [
		{ writeOperation: false }, { writeOperation: true }, { writeOperation: true },
	]);
});

test('Trash client validates list inputs and translates only documented unapplied native failures', async () => {
	const unused = createTrashClient(async () => ({ items: [], hasMore: false }));
	await assert.rejects(unused.listTrash({ extra: true }), { code: 'invalid_trash_input' });
	await assert.rejects(unused.listTrash({ page: 0 }), { code: 'invalid_trash_input' });
	await assert.rejects(unused.listTrash({ limit: 101 }), { code: 'invalid_trash_input' });
	await assert.rejects(unused.restoreNote({ id: 'invalid' }), { code: 'invalid_trash_input' });
	await assert.rejects(unused.restoreNotebook({ id: notebookId, extra: true }), { code: 'invalid_trash_input' });

	const knownFailure = createTrashClient(async () => ({ error: {
		code: 'trash_item_not_deleted', message: 'private native detail', applied: false,
	} }));
	await assert.rejects(knownFailure.restoreNote({ id: noteId }), error => {
		assert.equal(error.code, 'trash_item_not_deleted');
		assert.equal(error.outcomeUnknown, false);
		assert.equal(error.message, 'The requested item is no longer in the Trash.');
		assert.ok(!error.message.includes('private native detail'));
		assert.equal(error.diagnostics.method, 'POST');
		assert.equal(error.diagnostics.path, 'services/headless');
		assert.equal(error.diagnostics.operation, 'restoreNote');
		assert.equal(error.diagnostics.stage, 'validation');
		return true;
	});

	const unknownFailure = createTrashClient(async () => ({ error: {
		code: 'unexpected_native_error', message: 'private native detail', applied: false,
	} }));
	await assert.rejects(unknownFailure.restoreNote({ id: noteId }), error => {
		assert.equal(error.code, 'write_outcome_unknown');
		assert.equal(error.outcomeUnknown, true);
		assert.ok(!error.message.includes('private native detail'));
		return true;
	});
});

test('Trash client rejects malformed reads and treats unusable restore replies as uncertain writes', async () => {
	const malformedPage = createTrashClient(async () => ({
		items: [{ ...noteItem, is_conflict: true }], hasMore: false,
	}));
	await assert.rejects(malformedPage.listTrash(), error => {
		assert.equal(error.code, 'invalid_backend_response');
		assert.equal(error.diagnostics.path, 'services/headless');
		assert.equal(error.diagnostics.operation, 'listTrash');
		assert.equal(error.diagnostics.stage, 'validation');
		return true;
	});

	let restoreCalls = 0;
	const malformedRestore = createTrashClient(async () => {
		restoreCalls++;
		return { id: noteId, parent_id: parentId, restored: false };
	});
	await assert.rejects(malformedRestore.restoreNote({ id: noteId }), error => {
		assert.equal(error.code, 'write_outcome_unknown');
		assert.equal(error.outcomeUnknown, true);
		assert.equal(error.cause.code, 'invalid_backend_response');
		assert.equal(error.diagnostics.path, 'services/headless');
		assert.equal(error.diagnostics.operation, 'restoreNote');
		assert.equal(error.diagnostics.stage, 'validation');
		return true;
	});
	assert.equal(restoreCalls, 1);

	let unknownCalls = 0;
	const unknownErrorEnvelope = createTrashClient(async () => {
		unknownCalls++;
		return { error: { code: 'unexpected', applied: true } };
	});
	await assert.rejects(unknownErrorEnvelope.restoreNotebook({ id: notebookId }), error => {
		assert.equal(error.code, 'write_outcome_unknown');
		assert.equal(error.diagnostics.operation, 'restoreNotebook');
		assert.equal(error.diagnostics.stage, 'validation');
		return true;
	});
	assert.equal(unknownCalls, 1);
});

test('Trash client moves eligible notes to Trash and handles preflight, malformed, and 404 errors', async () => {
	const calls = [];
	const client = createTrashClient(async (...args) => {
		calls.push(args);
		return { id: noteId, trashed: true, private_field: 'drop' };
	});
	const signal = new AbortController().signal;

	assert.deepEqual(await client.trashNote({ id: noteId }, signal), { id: noteId, trashed: true });
	assert.deepEqual(calls, [
		['services/headless', {}, 'POST', { action: 'trashNote', id: noteId }, signal, { writeOperation: true }],
	]);

	let dispatches = 0;
	const unused = createTrashClient(async () => { dispatches++; return {}; });
	for (const input of [
		null,
		[],
		{},
		{ id: 'invalid' },
		{ id: noteId, base_revision_id: parentId },
		{ id: noteId, extra: true },
	]) {
		await assert.rejects(unused.trashNote(input), { code: 'invalid_trash_input' });
	}
	assert.equal(dispatches, 0);

	for (const code of ['invalid_trash_input', 'note_unavailable', 'note_read_only']) {
		const failure = createTrashClient(async () => ({ error: {
			code, message: 'private native detail', applied: false,
		} }));
		await assert.rejects(failure.trashNote({ id: noteId }), error => {
			assert.equal(error.code, code);
			assert.equal(error.outcomeUnknown, false);
			assert.ok(!error.message.includes('private native detail'));
			assert.equal(error.diagnostics.operation, 'trashNote');
			assert.equal(error.diagnostics.stage, 'validation');
			return true;
		});
	}

	for (const unexpectedCode of ['notebook_not_empty', 'note_conflict', 'unexpected_error']) {
		const unexpected = createTrashClient(async () => ({ error: {
			code: unexpectedCode, message: 'private detail', applied: false,
		} }));
		await assert.rejects(unexpected.trashNote({ id: noteId }), error => {
			assert.equal(error.code, 'write_outcome_unknown');
			assert.equal(error.outcomeUnknown, true);
			assert.equal(error.diagnostics.operation, 'trashNote');
			assert.equal(error.diagnostics.stage, 'validation');
			return true;
		});
	}

	for (const malformed of [
		{ id: 'f'.repeat(32), trashed: true },
		{ id: noteId, trashed: false },
		{ id: noteId },
		null,
	]) {
		let attempts = 0;
		const badReply = createTrashClient(async () => { attempts++; return malformed; });
		await assert.rejects(badReply.trashNote({ id: noteId }), error => {
			assert.equal(error.code, 'write_outcome_unknown');
			assert.equal(error.outcomeUnknown, true);
			assert.equal(error.cause.code, 'invalid_backend_response');
			assert.equal(error.diagnostics.operation, 'trashNote');
			assert.equal(error.diagnostics.stage, 'validation');
			return true;
		});
		assert.equal(attempts, 1);
	}

	const skew = createTrashClient(async () => { throw new ServiceError('not_found'); });
	await assert.rejects(skew.trashNote({ id: noteId }), error => {
		assert.equal(error.code, 'backend_request_failed');
		assert.equal(error.outcomeUnknown, false);
		assert.equal(error.cause.code, 'not_found');
		assert.equal(error.diagnostics.operation, 'trashNote');
		assert.equal(error.diagnostics.status, 404);
		assert.equal(error.diagnostics.stage, 'http_response');
		return true;
	});
});

test('Trash client moves empty and recursive notebooks to Trash and allowlists counts', async () => {
	const calls = [];
	const responses = [
		{ id: notebookId, trashed: true, trashed_notes: 0, trashed_notebooks: 1, private_field: 'drop' },
		{ id: notebookId, trashed: true, trashed_notes: 4, trashed_notebooks: 3, private_field: 'drop' },
		{ id: notebookId, trashed: true, trashed_notes: 0, trashed_notebooks: 1 },
	];
	const client = createTrashClient(async (...args) => { calls.push(args); return responses.shift(); });
	const signal = new AbortController().signal;

	assert.deepEqual(await client.trashNotebook({ id: notebookId }, signal), {
		id: notebookId, trashed: true, trashed_notes: 0, trashed_notebooks: 1,
	});
	assert.deepEqual(await client.trashNotebook({ id: notebookId, recursive: true }, signal), {
		id: notebookId, trashed: true, trashed_notes: 4, trashed_notebooks: 3,
	});
	assert.deepEqual(await client.trashNotebook({ id: notebookId, recursive: false }, signal), {
		id: notebookId, trashed: true, trashed_notes: 0, trashed_notebooks: 1,
	});
	assert.deepEqual(calls.map(call => call[3]), [
		{ action: 'trashNotebook', id: notebookId },
		{ action: 'trashNotebook', id: notebookId, recursive: true },
		{ action: 'trashNotebook', id: notebookId, recursive: false },
	]);
	assert.ok(calls.every(call => call[0] === 'services/headless' && call[2] === 'POST' && call[4] === signal));
	assert.deepEqual(calls.map(call => call[5]), [
		{ writeOperation: true }, { writeOperation: true }, { writeOperation: true },
	]);
});

test('Trash client validates trashNotebook inputs, translates pre-mutation errors, and preserves validated details', async () => {
	let dispatches = 0;
	const unused = createTrashClient(async () => { dispatches++; return {}; });
	for (const input of [
		null,
		[],
		{},
		{ id: 'invalid' },
		{ id: notebookId, recursive: 'true' },
		{ id: notebookId, recursive: null },
		{ id: notebookId, extra: true },
	]) {
		await assert.rejects(unused.trashNotebook(input), { code: 'invalid_trash_input' });
	}
	assert.equal(dispatches, 0);

	const notEmpty = createTrashClient(async () => ({ error: {
		code: 'notebook_not_empty',
		message: 'private native detail',
		applied: false,
		details: { active_notes: 3, active_sub_notebooks: 2, private_extra: 'ignore' },
	} }));
	await assert.rejects(notEmpty.trashNotebook({ id: notebookId }), error => {
		assert.equal(error.code, 'notebook_not_empty');
		assert.equal(error.outcomeUnknown, false);
		assert.deepEqual(error.details, { active_notes: 3, active_sub_notebooks: 2 });
		assert.ok(!error.message.includes('private native detail'));
		assert.equal(error.diagnostics.operation, 'trashNotebook');
		assert.equal(error.diagnostics.stage, 'validation');
		return true;
	});

	for (const badDetails of [
		undefined,
		null,
		{ active_notes: -1, active_sub_notebooks: 0 },
		{ active_notes: 1.5, active_sub_notebooks: 0 },
		{ active_notes: '1', active_sub_notebooks: 0 },
	]) {
		const missingDetails = createTrashClient(async () => ({ error: {
			code: 'notebook_not_empty', message: 'private detail', applied: false, details: badDetails,
		} }));
		await assert.rejects(missingDetails.trashNotebook({ id: notebookId }), error => {
			assert.equal(error.code, 'notebook_not_empty');
			assert.equal(error.outcomeUnknown, false);
			assert.equal(error.details, undefined);
			return true;
		});
	}

	for (const code of [
		'notebook_unavailable',
		'notebook_contains_protected_items',
		'notebook_trashed_branch_active',
		'notebook_read_only',
	]) {
		const failure = createTrashClient(async () => ({ error: {
			code, message: 'private native detail', applied: false,
		} }));
		await assert.rejects(failure.trashNotebook({ id: notebookId }), error => {
			assert.equal(error.code, code);
			assert.equal(error.outcomeUnknown, false);
			assert.equal(error.details, undefined);
			assert.ok(!error.message.includes('private native detail'));
			assert.equal(error.diagnostics.operation, 'trashNotebook');
			assert.equal(error.diagnostics.stage, 'validation');
			return true;
		});
	}
});

test('Trash client treats malformed trashNotebook replies as uncertain writes and maps HTTP 404 skew', async () => {
	for (const malformed of [
		{ id: 'f'.repeat(32), trashed: true, trashed_notes: 0, trashed_notebooks: 1 },
		{ id: notebookId, trashed: false, trashed_notes: 0, trashed_notebooks: 1 },
		{ id: notebookId, trashed: true, trashed_notes: -1, trashed_notebooks: 1 },
		{ id: notebookId, trashed: true, trashed_notes: 0, trashed_notebooks: 0 },
		{ id: notebookId, trashed: true, trashed_notes: 1.5, trashed_notebooks: 1 },
	]) {
		let calls = 0;
		const client = createTrashClient(async () => { calls++; return malformed; });
		await assert.rejects(client.trashNotebook({ id: notebookId }), error => {
			assert.equal(error.code, 'write_outcome_unknown');
			assert.equal(error.outcomeUnknown, true);
			assert.equal(error.cause.code, 'invalid_backend_response');
			assert.equal(error.diagnostics.operation, 'trashNotebook');
			assert.equal(error.diagnostics.stage, 'validation');
			return true;
		});
		assert.equal(calls, 1);
	}

	const skewWithDiagnostics = createTrashClient(async () => {
		throw new ServiceError('not_found', false, 'not_found', {
			diagnostics: { method: 'POST', path: 'services/headless', operation: 'trashNotebook', status: 404, stage: 'http_response' },
		});
	});
	await assert.rejects(skewWithDiagnostics.trashNotebook({ id: notebookId }), error => {
		assert.equal(error.code, 'backend_request_failed');
		assert.equal(error.outcomeUnknown, false);
		assert.equal(error.cause.code, 'not_found');
		assert.equal(error.diagnostics.status, 404);
		assert.equal(error.diagnostics.operation, 'trashNotebook');
		return true;
	});

	const skewWithoutDiagnostics = createTrashClient(async () => {
		throw new ServiceError('not_found');
	});
	await assert.rejects(skewWithoutDiagnostics.trashNotebook({ id: notebookId }), error => {
		assert.equal(error.code, 'backend_request_failed');
		assert.equal(error.outcomeUnknown, false);
		assert.equal(error.cause.code, 'not_found');
		assert.equal(error.diagnostics.method, 'POST');
		assert.equal(error.diagnostics.path, 'services/headless');
		assert.equal(error.diagnostics.operation, 'trashNotebook');
		assert.equal(error.diagnostics.status, 404);
		assert.equal(error.diagnostics.stage, 'http_response');
		return true;
	});
});
