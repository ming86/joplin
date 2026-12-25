import test from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopClient, tokenDigest } from '../src/desktop/client.mjs';
import { createOrganizationDomain } from '../src/domain/organization.mjs';
import { createMockDesktop } from './helpers/mock-desktop.mjs';

const TEST_TOKEN = 'test-desktop-token';
const TEST_AUTH = { token: TEST_TOKEN, tokenDigest: tokenDigest(TEST_TOKEN) };

/** Build a fresh mock Desktop, client, and organization domain for one test. */
async function setup(options = {}) {
	const mock = await createMockDesktop(options.mock);
	const desktop = createDesktopClient({
		baseUrl: mock.url,
		fetchImpl: options.fetchImpl,
	});
	const org = createOrganizationDomain(desktop);
	return {
		mock,
		desktop,
		org,
		close: () => mock.close(),
	};
}

// ---- Notebooks ----

test('listNotebooks filters deleted and encrypted folders and omits note_count', async () => {
	const ctx = await setup();
	try {
		const root = ctx.mock.seedFolder({ title: 'Root' });
		const child = ctx.mock.seedFolder({ title: 'Child', parent_id: root.id });
		ctx.mock.seedFolder({ title: 'Deleted', deleted_time: 1000 });
		ctx.mock.seedFolder({ title: 'Encrypted', encryption_applied: 1 });
		ctx.mock.seedNote({ title: 'Inside', parent_id: root.id });

		const result = await ctx.org.listNotebooks(TEST_AUTH);
		assert.equal(result.notebooks.length, 2);
		for (const nb of result.notebooks) {
			assert.equal(Object.hasOwn(nb, 'note_count'), false);
		}
		const byId = new Map(result.notebooks.map(n => [n.id, n]));
		assert.deepEqual(byId.get(root.id), { id: root.id, title: 'Root', parent_id: null });
		assert.deepEqual(byId.get(child.id), { id: child.id, title: 'Child', parent_id: root.id });
		assert.equal(ctx.mock.getRequests().some(r => r.path.startsWith('/notes')), false);
	} finally {
		await ctx.close();
	}
});

test('createNotebook preserves spaces, rejects reserved Conflicts, validates parent, and maps read_only_item', async () => {
	const ctx = await setup();
	try {
		const parent = ctx.mock.seedFolder({ title: 'Parent' });
		const readOnlyParent = ctx.mock.seedFolder({ title: 'RO Parent', readOnly: true });
		const encryptedParent = ctx.mock.seedFolder({ title: 'Enc', encryption_applied: 1 });
		const trashedParent = ctx.mock.seedFolder({ title: 'Trash', deleted_time: 500 });

		const created = await ctx.org.createNotebook({ title: '  Spaced Title  ', parentId: parent.id }, TEST_AUTH);
		assert.equal(created.title, '  Spaced Title  ');
		assert.equal(created.parent_id, parent.id);

		const rootCreated = await ctx.org.createNotebook({ title: 'Top', parentId: null }, TEST_AUTH);
		assert.equal(rootCreated.parent_id, null);

		await assert.rejects(() => ctx.org.createNotebook({ title: '  Conflicts ' }, TEST_AUTH), { code: 'validation_error', outcomeUnknown: false });
		await assert.rejects(() => ctx.org.createNotebook({ title: 'bad\0name' }, TEST_AUTH), { code: 'validation_error', outcomeUnknown: false });
		await assert.rejects(() => ctx.org.createNotebook({ title: '   ' }, TEST_AUTH), { code: 'validation_error', outcomeUnknown: false });
		await assert.rejects(() => ctx.org.createNotebook({ title: 'x'.repeat(4097) }, TEST_AUTH), { code: 'validation_error', outcomeUnknown: false });

		await assert.rejects(() => ctx.org.createNotebook({ title: 'A', parentId: '0'.repeat(32) }, TEST_AUTH), { code: 'notebook_unavailable' });
		await assert.rejects(() => ctx.org.createNotebook({ title: 'A', parentId: encryptedParent.id }, TEST_AUTH), { code: 'notebook_unavailable' });
		await assert.rejects(() => ctx.org.createNotebook({ title: 'A', parentId: trashedParent.id }, TEST_AUTH), { code: 'notebook_unavailable' });
		await assert.rejects(() => ctx.org.createNotebook({ title: 'Child', parentId: readOnlyParent.id }, TEST_AUTH), { code: 'notebook_read_only', outcomeUnknown: false });
	} finally {
		await ctx.close();
	}
});

test('updateNotebook enforces cycle check, root shared rejection, share_id clearing, and read-only mapping', async () => {
	const ctx = await setup();
	try {
		const a = ctx.mock.seedFolder({ title: 'A' });
		const b = ctx.mock.seedFolder({ title: 'B', parent_id: a.id });
		const c = ctx.mock.seedFolder({ title: 'C', parent_id: b.id });
		const rootShared = ctx.mock.seedFolder({ title: 'SharedRoot', share_id: 'share-1' });
		const sharedChild = ctx.mock.seedFolder({ title: 'SharedChild', parent_id: rootShared.id, share_id: 'share-1' });
		const roFolder = ctx.mock.seedFolder({ title: 'RO', readOnly: true });
		const encFolder = ctx.mock.seedFolder({ title: 'Enc', encryption_applied: 1 });

		// Self and descendant moves rejected.
		await assert.rejects(() => ctx.org.updateNotebook({ id: a.id, parentId: a.id }, TEST_AUTH), { code: 'invalid_notebook_parent' });
		await assert.rejects(() => ctx.org.updateNotebook({ id: a.id, parentId: c.id }, TEST_AUTH), { code: 'invalid_notebook_parent' });

		// Nesting a root shared notebook under another folder is rejected; renaming it is allowed.
		await assert.rejects(() => ctx.org.updateNotebook({ id: rootShared.id, parentId: a.id }, TEST_AUTH), { code: 'invalid_notebook_parent' });
		const renamedShared = await ctx.org.updateNotebook({ id: rootShared.id, title: 'SharedRoot Renamed' }, TEST_AUTH);
		assert.equal(renamedShared.title, 'SharedRoot Renamed');
		assert.equal(renamedShared.parent_id, null);

		// Moving a shared subfolder to root explicitly sends share_id: '' to detach it cleanly.
		ctx.mock.clearRequests();
		const detached = await ctx.org.updateNotebook({ id: sharedChild.id, parentId: null }, TEST_AUTH);
		assert.equal(detached.parent_id, null);
		const putReq = ctx.mock.getRequests().find(r => r.method === 'PUT' && r.path === `/folders/${sharedChild.id}`);
		assert.equal(putReq.body.parent_id, '');
		assert.equal(putReq.body.share_id, '');
		assert.equal(ctx.mock.state.folders.get(sharedChild.id).share_id, '');

		// Target/destination validation and read-only error mapping.
		await assert.rejects(() => ctx.org.updateNotebook({ id: encFolder.id, title: 'Nope' }, TEST_AUTH), { code: 'notebook_unavailable' });
		await assert.rejects(() => ctx.org.updateNotebook({ id: a.id, parentId: encFolder.id }, TEST_AUTH), { code: 'notebook_unavailable' });
		await assert.rejects(() => ctx.org.updateNotebook({ id: a.id, title: 'Conflicts' }, TEST_AUTH), { code: 'validation_error', outcomeUnknown: false });
		await assert.rejects(() => ctx.org.updateNotebook({ id: roFolder.id, title: 'Edit' }, TEST_AUTH), { code: 'notebook_read_only', outcomeUnknown: false });
	} finally {
		await ctx.close();
	}
});

// ---- Tags ----

test('listTags, createTag, and renameTag enforce encryption and title checks', async () => {
	const ctx = await setup();
	try {
		const plain = ctx.mock.seedTag({ title: 'alpha' });
		const encrypted = ctx.mock.seedTag({ title: 'secret', encryption_applied: 1 });

		const listed = await ctx.org.listTags(TEST_AUTH);
		assert.deepEqual(listed.tags, [{ id: plain.id, title: 'alpha' }]);

		const created = await ctx.org.createTag({ title: '  beta  ' }, TEST_AUTH);
		assert.equal(created.title, 'beta');
		await assert.rejects(() => ctx.org.createTag({ title: 'beta' }, TEST_AUTH), { code: 'validation_error', outcomeUnknown: false });

		const renamed = await ctx.org.renameTag({ id: plain.id, title: '  gamma  ' }, TEST_AUTH);
		assert.equal(renamed.title, 'gamma');

		await assert.rejects(() => ctx.org.renameTag({ id: encrypted.id, title: 'new' }, TEST_AUTH), { code: 'tag_unavailable', outcomeUnknown: false });
		await assert.rejects(() => ctx.org.renameTag({ id: '0'.repeat(32), title: 'new' }, TEST_AUTH), { code: 'tag_unavailable', outcomeUnknown: false });
	} finally {
		await ctx.close();
	}
});

test('manageTags uses NFC + created_time ASC tie-breaking and rejects encrypted matches before mutating', async () => {
	const ctx = await setup();
	try {
		const note = ctx.mock.seedNote({ title: 'Tagged' });
		// Decomposed vs precomposed NFC match; older decrypted tag wins over newer encrypted duplicate.
		const olderPlain = ctx.mock.seedTag({ title: 'caf\u00e9', created_time: 100 });
		ctx.mock.seedTag({ title: 'CAF\u00c9', created_time: 200, encryption_applied: 1 });
		// Older encrypted tag wins over newer decrypted duplicate and must block BEFORE any mutation.
		ctx.mock.seedTag({ title: 'blocked', created_time: 50, encryption_applied: 1 });
		ctx.mock.seedTag({ title: 'BLOCKED', created_time: 150, encryption_applied: 0 });
		const removable = ctx.mock.seedTag({ title: 'old-tag', created_time: 300 });
		ctx.mock.attachTag(removable.id, note.id);

		ctx.mock.clearRequests();
		await assert.rejects(
			() => ctx.org.manageTags({ noteId: note.id, add: ['new-one'], remove: ['Blocked'] }, TEST_AUTH),
			{ code: 'tag_unavailable', outcomeUnknown: false },
		);
		assert.equal(ctx.mock.getRequests().some(r => r.method === 'POST' || r.method === 'DELETE'), false);

		const result = await ctx.org.manageTags({ noteId: note.id, add: ['cafe\u0301', 'Fresh'], remove: ['OLD-TAG'] }, TEST_AUTH);
		assert.equal(result.note_id, note.id);
		assert.deepEqual([...result.tags].sort(), ['Fresh', 'caf\u00e9']);
		assert.equal(ctx.mock.state.noteTags.get(olderPlain.id)?.has(note.id), true);
		assert.equal(ctx.mock.state.noteTags.get(removable.id)?.has(note.id), false);
	} finally {
		await ctx.close();
	}
});

test('manageTags returns write_outcome_unknown on failure after the first tag mutation commits', async () => {
	let attachCalls = 0;
	const ctx = await setup({
		fetchImpl: async (url, init) => {
			if (init?.method === 'POST' && new URL(url).pathname.endsWith('/notes')) {
				attachCalls++;
				if (attachCalls === 2) {
					return new Response(JSON.stringify({ error: 'Internal Server Error: boom' }), { status: 500 });
				}
			}
			return globalThis.fetch(url, init);
		},
	});
	try {
		const note = ctx.mock.seedNote({ title: 'Partial' });
		await assert.rejects(
			() => ctx.org.manageTags({ noteId: note.id, add: ['one', 'two'] }, TEST_AUTH),
			{ code: 'write_outcome_unknown', outcomeUnknown: true },
		);
		assert.equal(attachCalls, 2);
	} finally {
		await ctx.close();
	}
});

test('manageTags returns write_outcome_unknown when final tag reload fails after mutation', async () => {
	let targetPath = '';
	const ctx = await setup({
		fetchImpl: async (url, init) => {
			if (targetPath && (!init?.method || init.method === 'GET') && new URL(url).pathname === targetPath) {
				return new Response(JSON.stringify({ error: 'Internal Server Error: reload failed' }), { status: 500 });
			}
			return globalThis.fetch(url, init);
		},
	});
	try {
		const note = ctx.mock.seedNote({ title: 'Reload Fail' });
		targetPath = `/notes/${note.id}/tags`;
		await assert.rejects(
			() => ctx.org.manageTags({ noteId: note.id, add: ['added-tag'] }, TEST_AUTH),
			{ code: 'write_outcome_unknown', outcomeUnknown: true },
		);
	} finally {
		await ctx.close();
	}
});

test('createNotebook, updateNotebook, createTag, and renameTag guard malformed post-commit responses', async () => {
	const id = '11111111111111111111111111111111';
	const fakeDesktop = {
		async requestJson(method, pathname) {
			if (method === 'GET' && pathname === '/folders') {
				return { items: [{ id, title: 'NB', parent_id: '', encryption_applied: 0, deleted_time: 0 }], has_more: false };
			}
			if (method === 'GET' && pathname === `/tags/${id}`) {
				return { id, title: 'tag', encryption_applied: 0 };
			}
			return {}; // Missing/malformed id on POST/PUT commit response.
		},
		async collectAllPages(fetchPage) {
			return (await fetchPage(1)).items;
		},
	};
	const org = createOrganizationDomain(fakeDesktop);
	await assert.rejects(() => org.createNotebook({ title: 'New' }, TEST_AUTH), { code: 'write_outcome_unknown', outcomeUnknown: true });
	await assert.rejects(() => org.updateNotebook({ id, title: 'Renamed' }, TEST_AUTH), { code: 'write_outcome_unknown', outcomeUnknown: true });
	await assert.rejects(() => org.createTag({ title: 'NewTag' }, TEST_AUTH), { code: 'write_outcome_unknown', outcomeUnknown: true });
	await assert.rejects(() => org.renameTag({ id, title: 'RenamedTag' }, TEST_AUTH), { code: 'write_outcome_unknown', outcomeUnknown: true });
});

// ---- Trash ----

test('listTrash includes trashed conflicts, masks encrypted titles, sorts stably, and paginates accurately', async () => {
	const ctx = await setup();
	try {
		ctx.mock.seedNote({ title: 'Active' });
		const n1 = ctx.mock.seedNote({ title: 'ConflictTrash', is_conflict: 1, deleted_time: 3000, updated_time: 3000 });
		const f1 = ctx.mock.seedFolder({ title: 'FolderTrash', deleted_time: 3000, updated_time: 2500 });
		const n2 = ctx.mock.seedNote({ title: 'Secret', encryption_applied: 1, deleted_time: 2000, updated_time: 2000 });
		const n3 = ctx.mock.seedNote({ title: 'OldNote', deleted_time: 1000, updated_time: 1000 });

		const page1 = await ctx.org.listTrash({ page: 1, limit: 2 }, TEST_AUTH);
		assert.equal(page1.hasMore, true);
		assert.deepEqual(page1.items.map(i => [i.id, i.type]), [[n1.id, 'note'], [f1.id, 'notebook']]);
		assert.equal(page1.items[0].is_conflict, true);
		assert.equal(Object.hasOwn(page1.items[1], 'is_conflict'), false);

		const page2 = await ctx.org.listTrash({ page: 2, limit: 2 }, TEST_AUTH);
		assert.equal(page2.hasMore, false);
		assert.deepEqual(page2.items.map(i => i.id), [n2.id, n3.id]);
		assert.equal(page2.items[0].title, 'Encrypted');
		assert.equal(page2.items[1].is_conflict, false);
	} finally {
		await ctx.close();
	}
});

test('moveNoteToTrash uses PUT for shared notes (note_read_only) and DELETE for local notes', async () => {
	const ctx = await setup();
	try {
		const local = ctx.mock.seedNote({ title: 'Local' });
		const sharedFolder = ctx.mock.seedFolder({ title: 'Shared', share_id: 's1', readOnly: true });
		const sharedRo = ctx.mock.seedNote({ title: 'SharedRO', parent_id: sharedFolder.id, share_id: 's1', user_updated_time: 4242 });
		const sharedRw = ctx.mock.seedNote({ title: 'SharedRW', share_id: 's2', user_updated_time: 5151 });
		const conflict = ctx.mock.seedNote({ title: 'Conf', is_conflict: 1 });
		const locked = ctx.mock.seedNote({ title: 'Lock', is_locked: 1 });
		const encrypted = ctx.mock.seedNote({ title: 'Enc', encryption_applied: 1 });

		await assert.rejects(() => ctx.org.moveNoteToTrash({ id: conflict.id }, TEST_AUTH), { code: 'note_unavailable' });
		await assert.rejects(() => ctx.org.moveNoteToTrash({ id: locked.id }, TEST_AUTH), { code: 'note_unavailable' });
		await assert.rejects(() => ctx.org.moveNoteToTrash({ id: encrypted.id }, TEST_AUTH), { code: 'note_unavailable' });

		// Shared read-only note uses PUT -> read-only error mapped to note_read_only (not bypassed via DELETE).
		ctx.mock.clearRequests();
		await assert.rejects(() => ctx.org.moveNoteToTrash({ id: sharedRo.id }, TEST_AUTH), { code: 'note_read_only', outcomeUnknown: false });
		assert.equal(ctx.mock.getRequests().some(r => r.method === 'DELETE'), false);
		assert.equal(ctx.mock.state.notes.get(sharedRo.id).deleted_time, 0);

		// Shared writable note uses PUT and preserves user_updated_time.
		ctx.mock.clearRequests();
		assert.deepEqual(await ctx.org.moveNoteToTrash({ id: sharedRw.id }, TEST_AUTH), { id: sharedRw.id, trashed: true });
		const putReq = ctx.mock.getRequests().find(r => r.method === 'PUT' && r.path === `/notes/${sharedRw.id}`);
		assert.ok(putReq);
		assert.equal(putReq.body.user_updated_time, 5151);
		assert.ok(ctx.mock.state.notes.get(sharedRw.id).deleted_time > 0);

		// Local note uses DELETE without permanent=1.
		ctx.mock.clearRequests();
		assert.deepEqual(await ctx.org.moveNoteToTrash({ id: local.id }, TEST_AUTH), { id: local.id, trashed: true });
		const delReq = ctx.mock.getRequests().find(r => r.method === 'DELETE' && r.path === `/notes/${local.id}`);
		assert.ok(delReq);
		assert.equal(delReq.query.permanent, undefined);
		assert.ok(ctx.mock.state.notes.get(local.id).deleted_time > 0);
	} finally {
		await ctx.close();
	}
});

test('moveNotebookToTrash excludes conflicts from counts, enforces recursive/protected/branch/cycle rules, and separates empty vs non-empty read-only errors', async () => {
	const ctx = await setup();
	try {
		// 1. Subtree with active note, conflict note (excluded!), and active sub-notebook.
		const parent = ctx.mock.seedFolder({ title: 'Parent' });
		const child = ctx.mock.seedFolder({ title: 'Child', parent_id: parent.id });
		ctx.mock.seedNote({ title: 'RealNote', parent_id: child.id });
		ctx.mock.seedNote({ title: 'ConflictNote', parent_id: parent.id, is_conflict: 1 });
		ctx.mock.seedNote({ title: 'AlreadyTrashed', parent_id: parent.id, deleted_time: 100 });

		await assert.rejects(
			() => ctx.org.moveNotebookToTrash({ id: parent.id }, TEST_AUTH),
			err => err.code === 'notebook_not_empty' && err.details.active_notes === 1 && err.details.active_sub_notebooks === 1,
		);
		const trashed = await ctx.org.moveNotebookToTrash({ id: parent.id, recursive: true }, TEST_AUTH);
		assert.deepEqual(trashed, { id: parent.id, trashed: true, trashed_notes: 1, trashed_notebooks: 2 });

		// 2. Empty read-only folder -> notebook_read_only (outcomeUnknown: false).
		const emptyRo = ctx.mock.seedFolder({ title: 'EmptyRO', readOnly: true });
		await assert.rejects(
			() => ctx.org.moveNotebookToTrash({ id: emptyRo.id }, TEST_AUTH),
			{ code: 'notebook_read_only', outcomeUnknown: false },
		);

		// 3. Non-empty read-only folder -> write_outcome_unknown (outcomeUnknown: true).
		const nonEmptyRo = ctx.mock.seedFolder({ title: 'NonEmptyRO', readOnly: true });
		ctx.mock.seedNote({ title: 'InsideRO', parent_id: nonEmptyRo.id });
		await assert.rejects(
			() => ctx.org.moveNotebookToTrash({ id: nonEmptyRo.id, recursive: true }, TEST_AUTH),
			{ code: 'write_outcome_unknown', outcomeUnknown: true },
		);

		// 4. Protected items and stranded active branch under trashed sub-notebook.
		const withEncFolder = ctx.mock.seedFolder({ title: 'HasEncFolder' });
		ctx.mock.seedFolder({ title: 'EncChild', parent_id: withEncFolder.id, encryption_applied: 1, deleted_time: 50 });
		await assert.rejects(() => ctx.org.moveNotebookToTrash({ id: withEncFolder.id, recursive: true }, TEST_AUTH), { code: 'notebook_contains_protected_items' });

		const withLockedNote = ctx.mock.seedFolder({ title: 'HasLocked' });
		ctx.mock.seedNote({ title: 'Locked', parent_id: withLockedNote.id, is_locked: 1 });
		await assert.rejects(() => ctx.org.moveNotebookToTrash({ id: withLockedNote.id, recursive: true }, TEST_AUTH), { code: 'notebook_contains_protected_items' });

		const withTrashedBranch = ctx.mock.seedFolder({ title: 'RootBranch' });
		const trashedMid = ctx.mock.seedFolder({ title: 'TrashedMid', parent_id: withTrashedBranch.id, deleted_time: 200 });
		ctx.mock.seedNote({ title: 'StrandedActive', parent_id: trashedMid.id, deleted_time: 0 });
		await assert.rejects(() => ctx.org.moveNotebookToTrash({ id: withTrashedBranch.id, recursive: true }, TEST_AUTH), { code: 'notebook_trashed_branch_active' });

		// 5. Cycle guard.
		const cycA = ctx.mock.seedFolder({ title: 'CycA' });
		const cycB = ctx.mock.seedFolder({ title: 'CycB', parent_id: cycA.id });
		ctx.mock.state.folders.get(cycA.id).parent_id = cycB.id;
		await assert.rejects(() => ctx.org.moveNotebookToTrash({ id: cycA.id, recursive: true }, TEST_AUTH), { code: 'notebook_cycle_detected' });
	} finally {
		await ctx.close();
	}
});

test('restoreNote rejects encrypted, allows locked metadata-only restore, preserves user_updated_time, and falls back to root', async () => {
	const ctx = await setup();
	try {
		const activeParent = ctx.mock.seedFolder({ title: 'ActiveParent' });
		const deletedParent = ctx.mock.seedFolder({ title: 'DeletedParent', deleted_time: 99 });
		const encryptedParent = ctx.mock.seedFolder({ title: 'EncryptedParent', encryption_applied: 1 });

		const encryptedNote = ctx.mock.seedNote({ title: 'Enc', deleted_time: 500, encryption_applied: 1 });
		const activeNote = ctx.mock.seedNote({ title: 'Active', deleted_time: 0 });
		const lockedNote = ctx.mock.seedNote({ title: 'Locked', parent_id: activeParent.id, deleted_time: 500, is_locked: 1, user_updated_time: 7777 });
		const orphanEmpty = ctx.mock.seedNote({ title: 'RootEmpty', parent_id: '', deleted_time: 500, user_updated_time: 8888 });
		const orphanDeleted = ctx.mock.seedNote({ title: 'DeletedP', parent_id: deletedParent.id, deleted_time: 500, user_updated_time: 1234 });
		const orphanEnc = ctx.mock.seedNote({ title: 'EncP', parent_id: encryptedParent.id, deleted_time: 500, user_updated_time: 5678 });

		await assert.rejects(() => ctx.org.restoreNote({ id: encryptedNote.id }, TEST_AUTH), { code: 'note_unavailable', outcomeUnknown: false });
		await assert.rejects(() => ctx.org.restoreNote({ id: activeNote.id }, TEST_AUTH), { code: 'note_unavailable', outcomeUnknown: false });

		ctx.mock.clearRequests();
		assert.deepEqual(await ctx.org.restoreNote({ id: lockedNote.id }, TEST_AUTH), { id: lockedNote.id, restored: true, parent_id: activeParent.id });
		const lockedPut = ctx.mock.getRequests().find(r => r.method === 'PUT' && r.path === `/notes/${lockedNote.id}`);
		assert.equal(Object.hasOwn(lockedPut.body, 'body'), false);
		assert.equal(lockedPut.body.user_updated_time, 7777);
		assert.equal(ctx.mock.state.notes.get(lockedNote.id).user_updated_time, 7777);

		// Empty parent_id must NEVER call GET /folders/.
		ctx.mock.clearRequests();
		assert.deepEqual(await ctx.org.restoreNote({ id: orphanEmpty.id }, TEST_AUTH), { id: orphanEmpty.id, restored: true, parent_id: null });
		assert.equal(ctx.mock.getRequests().some(r => r.path.startsWith('/folders')), false);

		assert.deepEqual(await ctx.org.restoreNote({ id: orphanDeleted.id }, TEST_AUTH), { id: orphanDeleted.id, restored: true, parent_id: null });
		assert.deepEqual(await ctx.org.restoreNote({ id: orphanEnc.id }, TEST_AUTH), { id: orphanEnc.id, restored: true, parent_id: null });
	} finally {
		await ctx.close();
	}
});

test('restoreNotebook checks encryption upfront, scans only subtree, guards cycles, allows locked notes, and preserves user_updated_time', async () => {
	const ctx = await setup();
	try {
		const unrelatedFolder = ctx.mock.seedFolder({ title: 'Unrelated' });
		const deletedRootParent = ctx.mock.seedFolder({ title: 'DeletedRootParent', deleted_time: 100 });

		const root = ctx.mock.seedFolder({ title: 'SubRoot', parent_id: deletedRootParent.id, deleted_time: 500 });
		const child = ctx.mock.seedFolder({ title: 'SubChild', parent_id: root.id, deleted_time: 500 });
		const lockedChildNote = ctx.mock.seedNote({ title: 'LockedSub', parent_id: child.id, deleted_time: 500, is_locked: 1, user_updated_time: 9090 });
		const conflictChildNote = ctx.mock.seedNote({ title: 'ConflictSub', parent_id: child.id, deleted_time: 500, is_conflict: 1 });

		ctx.mock.clearRequests();
		const restored = await ctx.org.restoreNotebook({ id: root.id }, TEST_AUTH);
		assert.deepEqual(restored, { id: root.id, restored: true, parent_id: null });

		const reqs = ctx.mock.getRequests();
		// Subtree-only note reads: never queries unrelatedFolder or global /notes.
		assert.equal(reqs.some(r => r.path === `/folders/${unrelatedFolder.id}/notes`), false);
		assert.equal(reqs.some(r => r.method === 'GET' && r.path === '/notes'), false);
		assert.equal(ctx.mock.state.folders.get(root.id).deleted_time, 0);
		assert.equal(ctx.mock.state.folders.get(child.id).deleted_time, 0);
		assert.equal(ctx.mock.state.notes.get(lockedChildNote.id).deleted_time, 0);
		assert.equal(ctx.mock.state.notes.get(lockedChildNote.id).user_updated_time, 9090);
		assert.equal(ctx.mock.state.notes.get(conflictChildNote.id).deleted_time, 500);

		// Upfront encrypted subtree rejection issues zero PUTs.
		const encRoot = ctx.mock.seedFolder({ title: 'EncRoot', deleted_time: 600 });
		const encChild = ctx.mock.seedFolder({ title: 'EncChild', parent_id: encRoot.id, deleted_time: 600 });
		ctx.mock.seedNote({ title: 'EncNote', parent_id: encChild.id, deleted_time: 600, encryption_applied: 1 });
		ctx.mock.clearRequests();
		await assert.rejects(() => ctx.org.restoreNotebook({ id: encRoot.id }, TEST_AUTH), { code: 'notebook_contains_protected_items', outcomeUnknown: false });
		assert.equal(ctx.mock.getRequests().some(r => r.method === 'PUT'), false);

		// Cycle guard on deleted subtree.
		const cycA = ctx.mock.seedFolder({ title: 'DelCycA', deleted_time: 700 });
		const cycB = ctx.mock.seedFolder({ title: 'DelCycB', parent_id: cycA.id, deleted_time: 700 });
		ctx.mock.state.folders.get(cycA.id).parent_id = cycB.id;
		await assert.rejects(() => ctx.org.restoreNotebook({ id: cycA.id }, TEST_AUTH), { code: 'notebook_cycle_detected', outcomeUnknown: false });
	} finally {
		await ctx.close();
	}
});

test('restoreNotebook returns write_outcome_unknown after the first PUT commits', async () => {
	let putCount = 0;
	const ctx = await setup({
		fetchImpl: async (url, init) => {
			if (init?.method === 'PUT') {
				putCount++;
				if (putCount === 2) {
					return new Response(JSON.stringify({ error: 'Internal Server Error: Cannot change or delete a read-only item' }), { status: 500 });
				}
			}
			return globalThis.fetch(url, init);
		},
	});
	try {
		const root = ctx.mock.seedFolder({ title: 'Root', deleted_time: 500 });
		ctx.mock.seedFolder({ title: 'Child', parent_id: root.id, deleted_time: 500 });

		await assert.rejects(
			() => ctx.org.restoreNotebook({ id: root.id }, TEST_AUTH),
			{ code: 'write_outcome_unknown', outcomeUnknown: true },
		);
		assert.equal(putCount, 2);
	} finally {
		await ctx.close();
	}
});

// ---- Conflicts ----

test('listConflicts filters ineligible conflicts, sorts updated_time DESC, and paginates accurately', async () => {
	const ctx = await setup();
	try {
		const orig = ctx.mock.seedNote({ title: 'Original' });
		const c1 = ctx.mock.seedNote({ title: 'Newer', is_conflict: 1, conflict_original_id: orig.id, updated_time: 3000, created_time: 1000 });
		const c2 = ctx.mock.seedNote({ title: 'Older', is_conflict: 1, conflict_original_id: '', updated_time: 2000, created_time: 900 });
		ctx.mock.seedNote({ title: 'TrashedConf', is_conflict: 1, deleted_time: 100, updated_time: 5000 });
		ctx.mock.seedNote({ title: 'EncConf', is_conflict: 1, encryption_applied: 1, updated_time: 5000 });
		ctx.mock.seedNote({ title: 'LockedConf', is_conflict: 1, is_locked: 1, updated_time: 5000 });

		const page1 = await ctx.org.listConflicts({ page: 1, limit: 1 }, TEST_AUTH);
		assert.equal(page1.hasMore, true);
		assert.deepEqual(page1.conflicts, [{
			id: c1.id,
			title: 'Newer',
			conflict_original_id: orig.id,
			created_time: 1000,
			updated_time: 3000,
		}]);

		const page2 = await ctx.org.listConflicts({ page: 2, limit: 1 }, TEST_AUTH);
		assert.equal(page2.hasMore, false);
		assert.equal(page2.conflicts[0].id, c2.id);
		assert.equal(page2.conflicts[0].conflict_original_id, null);
	} finally {
		await ctx.close();
	}
});

test('readConflict classifies all six side statuses and attaches note snapshots only when available', async () => {
	const ctx = await setup();
	try {
		const normal = ctx.mock.seedNote({ title: 'Normal' });
		await assert.rejects(() => ctx.org.readConflict({ id: normal.id }, TEST_AUTH), { code: 'conflict_not_found' });
		await assert.rejects(() => ctx.org.readConflict({ id: '0'.repeat(32) }, TEST_AUTH), { code: 'conflict_not_found' });

		// available + available
		const origAvail = ctx.mock.seedNote({ title: 'Orig', body: 'orig body' });
		const confAvail = ctx.mock.seedNote({ title: 'Conf', body: 'conf body', is_conflict: 1, conflict_original_id: origAvail.id });
		const bothAvail = await ctx.org.readConflict({ id: confAvail.id }, TEST_AUTH);
		assert.equal(bothAvail.conflict.status, 'available');
		assert.equal(bothAvail.conflict.note.body, 'conf body');
		assert.equal(bothAvail.original.status, 'available');
		assert.equal(bothAvail.original.note.body, 'orig body');

		// unlinked
		const confUnlinked = ctx.mock.seedNote({ title: 'Unlinked', is_conflict: 1, conflict_original_id: '' });
		assert.deepEqual((await ctx.org.readConflict({ id: confUnlinked.id }, TEST_AUTH)).original, { id: null, status: 'unlinked' });

		// missing
		const missingId = 'a'.repeat(32);
		const confMissing = ctx.mock.seedNote({ title: 'MissingOrig', is_conflict: 1, conflict_original_id: missingId });
		assert.deepEqual((await ctx.org.readConflict({ id: confMissing.id }, TEST_AUTH)).original, { id: missingId, status: 'missing' });

		// trashed, encrypted, locked (on both conflict and original sides)
		const origTrashed = ctx.mock.seedNote({ title: 'OT', body: 'secret', deleted_time: 100 });
		const confTrashed = ctx.mock.seedNote({ title: 'CT', body: 'secret', is_conflict: 1, deleted_time: 100, conflict_original_id: origTrashed.id });
		const resTrashed = await ctx.org.readConflict({ id: confTrashed.id }, TEST_AUTH);
		assert.deepEqual(resTrashed.conflict, { id: confTrashed.id, status: 'trashed' });
		assert.deepEqual(resTrashed.original, { id: origTrashed.id, status: 'trashed' });

		const origEnc = ctx.mock.seedNote({ title: 'OE', body: 'secret', encryption_applied: 1 });
		const confEnc = ctx.mock.seedNote({ title: 'CE', body: 'secret', is_conflict: 1, encryption_applied: 1, conflict_original_id: origEnc.id });
		const resEnc = await ctx.org.readConflict({ id: confEnc.id }, TEST_AUTH);
		assert.deepEqual(resEnc.conflict, { id: confEnc.id, status: 'encrypted' });
		assert.deepEqual(resEnc.original, { id: origEnc.id, status: 'encrypted' });

		const origLocked = ctx.mock.seedNote({ title: 'OL', body: 'secret', is_locked: 1 });
		const confLocked = ctx.mock.seedNote({ title: 'CL', body: 'secret', is_conflict: 1, is_locked: 1, conflict_original_id: origLocked.id });
		const resLocked = await ctx.org.readConflict({ id: confLocked.id }, TEST_AUTH);
		assert.deepEqual(resLocked.conflict, { id: confLocked.id, status: 'locked' });
		assert.deepEqual(resLocked.original, { id: origLocked.id, status: 'locked' });
	} finally {
		await ctx.close();
	}
});
