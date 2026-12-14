import BaseModel, { ModelType } from '../BaseModel';
import BaseItem from '../models/BaseItem';
import Folder from '../models/Folder';
import ItemChange from '../models/ItemChange';
import Note from '../models/Note';
import Setting from '../models/Setting';
import HeadlessTrash, { TrashNoteRequest, TrashNotebookRequest } from './HeadlessTrash';
import getTrashFolderId from './trash/getTrashFolderId';
import { FolderEntity, NoteEntity } from './database/types';
import { db, setupDatabaseAndSynchronizer, simulateReadOnlyShareEnv, switchClient } from '../testing/test-utils';

const itemId = (last: string): string => last.padStart(32, '0');

/** Save a native note fixture without letting the current clock change its timestamps. */
const saveNote = async (id: string, values: Partial<NoteEntity> = {}): Promise<NoteEntity> => Note.save({
	id,
	parent_id: '',
	title: `Note ${id}`,
	body: `Body ${id}`,
	created_time: 100,
	updated_time: 100,
	is_todo: 0,
	todo_completed: 0,
	markup_language: 1,
	is_conflict: 0,
	conflict_original_id: '',
	deleted_time: 0,
	encryption_applied: 0,
	is_locked: 0,
	...values,
}, { isNew: true, autoTimestamp: false });

/** Save a native notebook fixture without letting the current clock change its timestamps. */
const saveNotebook = async (id: string, values: Partial<FolderEntity> = {}): Promise<FolderEntity> => Folder.save({
	id,
	parent_id: '',
	title: `Notebook ${id}`,
	created_time: 100,
	updated_time: 100,
	deleted_time: 0,
	encryption_applied: 0,
	...values,
}, { isNew: true, autoTimestamp: false });

describe('services/HeadlessTrash', () => {
	beforeEach(async () => {
		await setupDatabaseAndSynchronizer(1);
		await switchClient(1);
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it('lists notes and notebooks in stable mixed order with exact hasMore pagination', async () => {
		const [noteA, noteB, notebookA, notebookB] = ['1', '2', '3', '4'].map(itemId);
		await saveNote(noteB, { deleted_time: 300, updated_time: 11 });
		await saveNote(noteA, { deleted_time: 300, updated_time: 12 });
		await saveNotebook(notebookB, { deleted_time: 300, updated_time: 13 });
		await saveNotebook(notebookA, { deleted_time: 300, updated_time: 14 });
		await saveNote(itemId('5'), { deleted_time: 0 });
		await saveNotebook(itemId('6'), { deleted_time: 0 });

		const firstPage = await HeadlessTrash.listTrash({ limit: 2 });
		expect(firstPage.items.map(item => [item.type, item.id])).toEqual([
			['note', noteA],
			['note', noteB],
		]);
		expect(firstPage.hasMore).toBe(true);

		const exactFinalPage = await HeadlessTrash.listTrash({ page: 2, limit: 2 });
		expect(exactFinalPage.items.map(item => [item.type, item.id])).toEqual([
			['notebook', notebookA],
			['notebook', notebookB],
		]);
		expect(exactFinalPage.hasMore).toBe(false);
	});

	it('includes trashed encrypted, locked, and conflict notes while masking encrypted titles', async () => {
		const encryptedConflictId = itemId('10');
		const lockedConflictId = itemId('11');
		await saveNote(encryptedConflictId, {
			title: 'Private encrypted title',
			deleted_time: 100,
			encryption_applied: 1,
			is_locked: 1,
			is_conflict: 1,
		});
		await saveNote(lockedConflictId, {
			title: 'Locked conflict title',
			deleted_time: 100,
			is_locked: 1,
			is_conflict: 1,
		});

		const result = await HeadlessTrash.listTrash({});
		const encrypted = result.items.find(item => item.id === encryptedConflictId);
		const locked = result.items.find(item => item.id === lockedConflictId);
		expect(encrypted).toMatchObject({
			type: 'note',
			title: BaseItem.displayTitle({ title: 'Private encrypted title', encryption_applied: 1 }),
			is_conflict: 1,
		});
		expect(encrypted.title).not.toContain('Private encrypted title');
		expect(locked).toMatchObject({ type: 'note', title: 'Locked conflict title', is_conflict: 1 });
	});

	it('restores a note to its valid parent and to the root when its parent is missing', async () => {
		const parentId = itemId('20');
		const childId = itemId('21');
		const orphanId = itemId('22');
		await saveNotebook(parentId);
		await saveNote(childId, { parent_id: parentId, deleted_time: 100 });
		await saveNote(orphanId, { parent_id: itemId('23'), deleted_time: 100 });

		expect(await HeadlessTrash.restoreNote({ id: childId })).toEqual({ id: childId, parent_id: parentId, restored: true });
		expect(await Note.load(childId, { fields: ['deleted_time', 'parent_id'] })).toMatchObject({ deleted_time: 0, parent_id: parentId });
		expect(await HeadlessTrash.restoreNote({ id: orphanId })).toEqual({ id: orphanId, parent_id: '', restored: true });
		expect(await Note.load(orphanId, { fields: ['deleted_time', 'parent_id'] })).toMatchObject({ deleted_time: 0, parent_id: '' });
	});

	it('restores a notebook and deleted descendants through the native subtree restore', async () => {
		const parentId = itemId('30');
		const rootId = itemId('31');
		const childFolderId = itemId('32');
		const childNoteId = itemId('33');
		await saveNotebook(parentId);
		await saveNotebook(rootId, { parent_id: parentId, deleted_time: 100 });
		await saveNotebook(childFolderId, { parent_id: rootId, deleted_time: 100 });
		await saveNote(childNoteId, { parent_id: childFolderId, deleted_time: 100 });

		expect(await HeadlessTrash.restoreNotebook({ id: rootId })).toEqual({ id: rootId, parent_id: parentId, restored: true });
		expect(await Folder.load(rootId, { fields: ['deleted_time'] })).toMatchObject({ deleted_time: 0 });
		expect(await Folder.load(childFolderId, { fields: ['deleted_time'] })).toMatchObject({ deleted_time: 0 });
		expect(await Note.load(childNoteId, { fields: ['deleted_time'] })).toMatchObject({ deleted_time: 0 });
	});

	it('rejects an active target before native restore mutation', async () => {
		const activeNoteId = itemId('40');
		await saveNote(activeNoteId);

		await expect(HeadlessTrash.restoreNote({ id: activeNoteId })).rejects.toMatchObject({ code: 'trash_item_not_deleted' });
		expect(await Note.load(activeNoteId, { fields: ['deleted_time'] })).toMatchObject({ deleted_time: 0 });
	});

	it('returns stable errors for malformed listing and restore requests', async () => {
		await expect(HeadlessTrash.listTrash({ page: Number.MAX_SAFE_INTEGER, limit: 2 })).rejects.toMatchObject({ code: 'invalid_trash_input' });
		await expect(HeadlessTrash.restoreNote({ id: 'bad' })).rejects.toMatchObject({ code: 'invalid_trash_input' });
		await expect(HeadlessTrash.restoreNotebook({ id: itemId('50') })).rejects.toMatchObject({ code: 'trash_item_not_found' });
		await expect(HeadlessTrash.listTrash({ unknown: true } as never)).rejects.toMatchObject({ code: 'invalid_trash_input' });
	});

	it('trashes an active note while preserving user_updated_time, recording ItemChange, and dispatching NOTE_DELETE', async () => {
		const folderId = itemId('51');
		const noteId = itemId('52');
		await saveNotebook(folderId);
		await saveNote(noteId, { parent_id: folderId, updated_time: 100, user_updated_time: 222 });
		await ItemChange.waitForAllSaved();
		await db().exec('DELETE FROM item_changes');

		const dispatched: { type: string; id?: string }[] = [];
		const originalDispatch = BaseModel.dispatch;
		BaseModel.dispatch = (action: { type: string; id?: string }) => { dispatched.push(action); };
		const observedAt = Date.now();

		try {
			const result = await HeadlessTrash.trashNote({ id: noteId });
			expect(result).toEqual({ id: noteId, trashed: true });

			const stored = await Note.load(noteId);
			expect(stored.deleted_time).toBeGreaterThanOrEqual(observedAt);
			expect(stored.updated_time).toBe(stored.deleted_time);
			expect(stored.user_updated_time).toBe(222);

			const changes = await db().selectAll<{ item_type: number; item_id: string; type: number }>(
				'SELECT item_type, item_id, type FROM item_changes ORDER BY item_id ASC',
			);
			expect(changes).toEqual([
				{ item_type: ModelType.Note, item_id: noteId, type: ItemChange.TYPE_UPDATE },
			]);
			expect(dispatched.filter(action => action.type === 'NOTE_DELETE').map(action => action.id)).toEqual([noteId]);
		} finally {
			BaseModel.dispatch = originalDispatch;
		}
	});

	it('rejects invalid inputs and missing, already-trashed, conflict, encrypted, or locked notes', async () => {
		const invalidInputs: unknown[] = [null, undefined, [], new Date(), { id: 'bad' }, { id: itemId('53'), extra: 1 }];
		for (const bad of invalidInputs) {
			await expect(HeadlessTrash.trashNote(bad as TrashNoteRequest)).rejects.toMatchObject({ code: 'invalid_trash_input' });
		}

		await expect(HeadlessTrash.trashNote({ id: itemId('54') })).rejects.toMatchObject({ code: 'note_unavailable' });

		const trashedId = itemId('55');
		const conflictId = itemId('56');
		const encryptedId = itemId('57');
		const lockedId = itemId('58');
		await saveNote(trashedId, { deleted_time: 500 });
		await saveNote(conflictId, { is_conflict: 1 });
		await saveNote(encryptedId, { encryption_applied: 1 });
		await saveNote(lockedId, { is_locked: 1 });

		for (const id of [trashedId, conflictId, encryptedId, lockedId]) {
			await expect(HeadlessTrash.trashNote({ id })).rejects.toMatchObject({ code: 'note_unavailable' });
		}
		expect((await Note.load(trashedId)).deleted_time).toBe(500);
		expect((await Note.load(conflictId)).deleted_time).toBe(0);
		expect((await Note.load(encryptedId)).deleted_time).toBe(0);
		expect((await Note.load(lockedId)).deleted_time).toBe(0);
	});

	it('allows writable shared notes (with or without invitations) and rejects read-only shared notes', async () => {
		// Case 1: Joplin Server/Cloud enabled with shareInvitations empty (needsShareReadOnlyChecks skips).
		const ownedFolderId = itemId('59');
		const ownedNoteId = itemId('5a');
		await saveNotebook(ownedFolderId, { share_id: 'owned-note-share' });
		await saveNote(ownedNoteId, { parent_id: ownedFolderId, share_id: 'owned-note-share' });

		Setting.setValue('sync.target', 10);
		Setting.setValue('sync.userId', 'owner-user');
		BaseItem.syncShareCache = {
			processingShareInvitationResponse: false,
			shares: [{ id: 'owned-note-share', folder_id: ownedFolderId, master_key_id: '', note_id: '', type: 1, user: { id: 'owner-user', email: 'owner@example.invalid' } }],
			shareInvitations: [],
			shareUsers: {},
		};
		try {
			expect(await HeadlessTrash.trashNote({ id: ownedNoteId })).toEqual({ id: ownedNoteId, trashed: true });
			expect((await Note.load(ownedNoteId)).deleted_time).toBeGreaterThan(0);
		} finally {
			BaseItem.syncShareCache = null;
			Setting.setValue('sync.userId', '');
		}

		// Case 2: Read-only shared note rejects with note_read_only without mutating the note.
		const roNoteId = itemId('5b');
		await saveNote(roNoteId, { share_id: 'ro-note-share' });
		const cleanup = simulateReadOnlyShareEnv('ro-note-share');
		try {
			await expect(HeadlessTrash.trashNote({ id: roNoteId })).rejects.toMatchObject({ code: 'note_read_only' });
			expect((await Note.load(roNoteId)).deleted_time).toBe(0);
		} finally {
			cleanup();
		}

		// Case 3: Writable invitation (can_write: 1) succeeds even when share checks run.
		const rwFolderId = itemId('5c');
		const rwNoteId = itemId('5d');
		await saveNotebook(rwFolderId, { share_id: 'rw-note-share' });
		await saveNote(rwNoteId, { parent_id: rwFolderId, share_id: 'rw-note-share' });
		Setting.setValue('sync.target', 10);
		Setting.setValue('sync.userId', 'collab-user');
		const rwShare = { id: 'rw-note-share', folder_id: rwFolderId, master_key_id: '', note_id: '', type: 1 };
		BaseItem.syncShareCache = {
			processingShareInvitationResponse: false,
			shares: [rwShare],
			shareInvitations: [{ id: 'inv-note-1', master_key: {}, status: 0, share: rwShare, can_read: 1, can_write: 1 }],
			shareUsers: {},
		};
		try {
			expect(await HeadlessTrash.trashNote({ id: rwNoteId })).toEqual({ id: rwNoteId, trashed: true });
			expect((await Note.load(rwNoteId)).deleted_time).toBeGreaterThan(0);
		} finally {
			BaseItem.syncShareCache = null;
			Setting.setValue('sync.userId', '');
		}
	});

	it('trashes an empty notebook with default recursive false and dispatches FOLDER_DELETE', async () => {
		const rootId = itemId('60');
		await saveNotebook(rootId, { updated_time: 100, user_updated_time: 100 });
		await ItemChange.waitForAllSaved();
		await db().exec('DELETE FROM item_changes');

		const dispatched: { type: string; id?: string }[] = [];
		const originalDispatch = BaseModel.dispatch;
		BaseModel.dispatch = (action: { type: string; id?: string }) => { dispatched.push(action); };
		const observedAt = Date.now();

		try {
			const result = await HeadlessTrash.trashNotebook({ id: rootId });
			expect(result).toEqual({
				id: rootId,
				trashed: true,
				trashed_notes: 0,
				trashed_notebooks: 1,
			});

			const stored = await Folder.load(rootId);
			expect(stored.deleted_time).toBeGreaterThanOrEqual(observedAt);
			expect(stored.updated_time).toBeGreaterThanOrEqual(observedAt);
			expect(stored.user_updated_time).toBeGreaterThanOrEqual(observedAt);
			expect(dispatched.filter(action => action.type === 'FOLDER_DELETE')).toEqual([{ type: 'FOLDER_DELETE', id: rootId }]);
			expect(await db().selectAll('SELECT * FROM item_changes')).toEqual([]);
		} finally {
			BaseModel.dispatch = originalDispatch;
		}
	});

	it('rejects reserved virtual trash and conflicts folder ids even when a physical row exists', async () => {
		for (const virtualId of [getTrashFolderId(), Folder.conflictFolderId()]) {
			await db().exec(
				'INSERT INTO folders (id, title, created_time, updated_time, user_created_time, user_updated_time, parent_id, deleted_time, encryption_applied) VALUES (?, ?, 100, 100, 100, 100, ?, 0, 0)',
				[virtualId, 'Virtual', ''],
			);
			await expect(HeadlessTrash.trashNotebook({ id: virtualId })).rejects.toMatchObject({ code: 'notebook_unavailable' });
			await expect(HeadlessTrash.trashNotebook({ id: virtualId, recursive: true })).rejects.toMatchObject({ code: 'notebook_unavailable' });
			const row = await db().selectOne('SELECT deleted_time FROM folders WHERE id = ?', [virtualId]);
			expect(row.deleted_time).toBe(0);
		}
	});

	it('rejects invalid inputs and missing, encrypted, or already-trashed target notebooks', async () => {
		const invalidInputs: unknown[] = [null, undefined, [], new Date(), { id: 'bad' }, { id: itemId('70'), recursive: 'yes' }, { id: itemId('70'), extra: 1 }];
		for (const bad of invalidInputs) {
			await expect(HeadlessTrash.trashNotebook(bad as TrashNotebookRequest)).rejects.toMatchObject({ code: 'invalid_trash_input' });
		}
		await expect(HeadlessTrash.trashNotebook({ id: itemId('71') })).rejects.toMatchObject({ code: 'notebook_unavailable' });

		const encryptedId = itemId('72');
		const trashedId = itemId('73');
		await saveNotebook(encryptedId, { encryption_applied: 1 });
		await saveNotebook(trashedId, { deleted_time: 500 });
		await expect(HeadlessTrash.trashNotebook({ id: encryptedId })).rejects.toMatchObject({ code: 'notebook_unavailable' });
		await expect(HeadlessTrash.trashNotebook({ id: trashedId })).rejects.toMatchObject({ code: 'notebook_unavailable' });
	});

	it('rejects a non-empty notebook with exact counts unless recursive is true, then trashes multi-level active items while preserving conflict notes', async () => {
		const rootId = itemId('80');
		const subAId = itemId('81');
		const subBId = itemId('82');
		const noteAId = itemId('83');
		const noteBId = itemId('84');
		const conflictNoteId = itemId('85');
		await saveNotebook(rootId, { user_updated_time: 100 });
		await saveNotebook(subAId, { parent_id: rootId, user_updated_time: 100 });
		await saveNotebook(subBId, { parent_id: subAId, user_updated_time: 100 });
		await saveNote(noteAId, { parent_id: rootId, user_updated_time: 222 });
		await saveNote(noteBId, { parent_id: subBId, user_updated_time: 333 });
		await saveNote(conflictNoteId, { parent_id: rootId, is_conflict: 1, user_updated_time: 444 });
		await ItemChange.waitForAllSaved();
		await db().exec('DELETE FROM item_changes');

		await expect(HeadlessTrash.trashNotebook({ id: rootId })).rejects.toMatchObject({
			code: 'notebook_not_empty',
			details: { active_notes: 2, active_sub_notebooks: 2 },
		});
		expect((await Folder.load(rootId)).deleted_time).toBe(0);

		const dispatched: { type: string; id?: string }[] = [];
		const originalDispatch = BaseModel.dispatch;
		BaseModel.dispatch = (action: { type: string; id?: string }) => { dispatched.push(action); };

		try {
			const observedAt = Date.now();
			const result = await HeadlessTrash.trashNotebook({ id: rootId, recursive: true });
			expect(result).toEqual({
				id: rootId,
				trashed: true,
				trashed_notes: 2,
				trashed_notebooks: 3,
			});

			for (const folderId of [rootId, subAId, subBId]) {
				const storedFolder = await Folder.load(folderId);
				expect(storedFolder.deleted_time).toBeGreaterThanOrEqual(observedAt);
				expect(storedFolder.updated_time).toBeGreaterThanOrEqual(observedAt);
				expect(storedFolder.user_updated_time).toBeGreaterThanOrEqual(observedAt);
			}
			for (const [noteId, expectedUserUpdated] of [[noteAId, 222], [noteBId, 333]] as const) {
				const storedNote = await Note.load(noteId);
				expect(storedNote.deleted_time).toBeGreaterThanOrEqual(observedAt);
				expect(storedNote.updated_time).toBe(storedNote.deleted_time);
				expect(storedNote.user_updated_time).toBe(expectedUserUpdated);
			}
			// Conflict notes live in Joplin's virtual Conflicts folder and are left untouched.
			expect((await Note.load(conflictNoteId)).deleted_time).toBe(0);

			const changes = await db().selectAll<{ item_type: number; item_id: string; type: number }>(
				'SELECT item_type, item_id, type FROM item_changes ORDER BY item_id ASC',
			);
			expect(changes).toEqual([
				{ item_type: ModelType.Note, item_id: noteAId, type: ItemChange.TYPE_UPDATE },
				{ item_type: ModelType.Note, item_id: noteBId, type: ItemChange.TYPE_UPDATE },
			]);
			expect(dispatched.filter(action => action.type === 'NOTE_DELETE').map(action => action.id).sort()).toEqual([noteAId, noteBId]);
			expect(dispatched.filter(action => action.type === 'FOLDER_DELETE').map(action => action.id).sort()).toEqual([rootId, subAId, subBId]);
		} finally {
			BaseModel.dispatch = originalDispatch;
		}
	});

	it('allows trashing an active notebook containing an already-trashed empty sub-notebook without recursive', async () => {
		const rootId = itemId('86');
		const trashedSubId = itemId('87');
		const trashedNoteId = itemId('88');
		await saveNotebook(rootId);
		await saveNotebook(trashedSubId, { parent_id: rootId, deleted_time: 777 });
		await saveNote(trashedNoteId, { parent_id: rootId, deleted_time: 888 });

		const result = await HeadlessTrash.trashNotebook({ id: rootId });
		expect(result).toEqual({
			id: rootId,
			trashed: true,
			trashed_notes: 0,
			trashed_notebooks: 1,
		});
		expect((await Folder.load(rootId)).deleted_time).toBeGreaterThan(0);
		expect((await Folder.load(trashedSubId)).deleted_time).toBeGreaterThan(0);
		expect((await Note.load(trashedNoteId)).deleted_time).toBe(888);
	});

	it('blocks protected active descendants both directly and beneath an already-trashed sub-notebook under both recursive settings', async () => {
		// Case 1: Active locked note, active encrypted note, and active encrypted sub-folder.
		const activeRootId = itemId('90');
		const activeLockedNoteId = itemId('91');
		await saveNotebook(activeRootId);
		await saveNote(activeLockedNoteId, { parent_id: activeRootId, is_locked: 1 });
		for (const recursive of [false, true]) {
			await expect(HeadlessTrash.trashNotebook({ id: activeRootId, recursive })).rejects.toMatchObject({
				code: 'notebook_contains_protected_items',
			});
		}

		await db().exec('UPDATE notes SET is_locked = 0, encryption_applied = 1 WHERE id = ?', [activeLockedNoteId]);
		for (const recursive of [false, true]) {
			await expect(HeadlessTrash.trashNotebook({ id: activeRootId, recursive })).rejects.toMatchObject({
				code: 'notebook_contains_protected_items',
			});
		}

		await db().exec('DELETE FROM notes WHERE id = ?', [activeLockedNoteId]);
		const activeEncryptedSubId = itemId('92');
		await saveNotebook(activeEncryptedSubId, { parent_id: activeRootId, encryption_applied: 1 });
		for (const recursive of [false, true]) {
			await expect(HeadlessTrash.trashNotebook({ id: activeRootId, recursive })).rejects.toMatchObject({
				code: 'notebook_contains_protected_items',
			});
		}
		expect((await Folder.load(activeRootId)).deleted_time).toBe(0);

		// Case 2: Protected active descendants hidden beneath an already-trashed sub-notebook.
		const rootId = itemId('93');
		const trashedBranchId = itemId('94');
		const lockedNoteId = itemId('95');
		await saveNotebook(rootId);
		await saveNotebook(trashedBranchId, { parent_id: rootId, deleted_time: 500 });
		await saveNote(lockedNoteId, { parent_id: trashedBranchId, is_locked: 1 });

		for (const recursive of [false, true]) {
			await expect(HeadlessTrash.trashNotebook({ id: rootId, recursive })).rejects.toMatchObject({
				code: 'notebook_contains_protected_items',
			});
		}

		await db().exec('UPDATE notes SET is_locked = 0, encryption_applied = 1 WHERE id = ?', [lockedNoteId]);
		for (const recursive of [false, true]) {
			await expect(HeadlessTrash.trashNotebook({ id: rootId, recursive })).rejects.toMatchObject({
				code: 'notebook_contains_protected_items',
			});
		}

		await db().exec('DELETE FROM notes WHERE id = ?', [lockedNoteId]);
		const encryptedSubId = itemId('96');
		await saveNotebook(encryptedSubId, { parent_id: trashedBranchId, encryption_applied: 1 });
		for (const recursive of [false, true]) {
			await expect(HeadlessTrash.trashNotebook({ id: rootId, recursive })).rejects.toMatchObject({
				code: 'notebook_contains_protected_items',
			});
		}
		expect((await Folder.load(rootId)).deleted_time).toBe(0);

		// Case 3: An already-trashed encrypted sub-notebook must not be mutated by native Folder.delete.
		const encryptedTrashedRootId = itemId('97');
		const encryptedTrashedChildId = itemId('98');
		await saveNotebook(encryptedTrashedRootId);
		await saveNotebook(encryptedTrashedChildId, { parent_id: encryptedTrashedRootId, deleted_time: 700, encryption_applied: 1 });
		for (const recursive of [false, true]) {
			await expect(HeadlessTrash.trashNotebook({ id: encryptedTrashedRootId, recursive })).rejects.toMatchObject({
				code: 'notebook_contains_protected_items',
			});
		}
		expect((await Folder.load(encryptedTrashedRootId)).deleted_time).toBe(0);
		expect((await Folder.load(encryptedTrashedChildId)).deleted_time).toBe(700);
	});

	it('blocks ordinary active notes or folders stranded beneath an already-trashed sub-notebook', async () => {
		const rootId = itemId('a0');
		const trashedBranchId = itemId('a1');
		const strandedNoteId = itemId('a2');
		await saveNotebook(rootId);
		await saveNotebook(trashedBranchId, { parent_id: rootId, deleted_time: 500 });
		await saveNote(strandedNoteId, { parent_id: trashedBranchId });

		for (const recursive of [false, true]) {
			await expect(HeadlessTrash.trashNotebook({ id: rootId, recursive })).rejects.toMatchObject({
				code: 'notebook_trashed_branch_active',
			});
		}

		await db().exec('DELETE FROM notes WHERE id = ?', [strandedNoteId]);
		const strandedFolderId = itemId('a3');
		await saveNotebook(strandedFolderId, { parent_id: trashedBranchId });
		for (const recursive of [false, true]) {
			await expect(HeadlessTrash.trashNotebook({ id: rootId, recursive })).rejects.toMatchObject({
				code: 'notebook_trashed_branch_active',
			});
		}
		expect((await Folder.load(rootId)).deleted_time).toBe(0);
	});

	it('rejects circular folder hierarchies safely without stack overflow', async () => {
		// Active cycle: root -> cycleChild -> root.
		const rootId = itemId('b0');
		const cycleChildId = itemId('b1');
		await saveNotebook(rootId);
		await saveNotebook(cycleChildId, { parent_id: rootId });
		await db().exec('UPDATE folders SET parent_id = ? WHERE id = ?', [cycleChildId, rootId]);

		for (const recursive of [false, true]) {
			await expect(HeadlessTrash.trashNotebook({ id: rootId, recursive })).rejects.toMatchObject({
				code: 'notebook_unavailable',
			});
		}
		expect((await Folder.load(rootId)).deleted_time).toBe(0);

		// Cycle through an already-trashed sub-folder: trashedCycleRoot -> trashedChild -> trashedCycleRoot.
		const trashedCycleRootId = itemId('b2');
		const trashedCycleChildId = itemId('b3');
		await saveNotebook(trashedCycleRootId);
		await saveNotebook(trashedCycleChildId, { parent_id: trashedCycleRootId, deleted_time: 500 });
		await db().exec('UPDATE folders SET parent_id = ? WHERE id = ?', [trashedCycleChildId, trashedCycleRootId]);

		for (const recursive of [false, true]) {
			await expect(HeadlessTrash.trashNotebook({ id: trashedCycleRootId, recursive })).rejects.toMatchObject({
				code: 'notebook_unavailable',
			});
		}
		expect((await Folder.load(trashedCycleRootId)).deleted_time).toBe(0);
	});

	it('allows writable shared notebooks (including when shareInvitations is empty) and rejects read-only shared items', async () => {
		const writableRootId = itemId('100');
		const writableNoteId = itemId('101');
		await saveNotebook(writableRootId, { share_id: 'owned-share' });
		await saveNote(writableNoteId, { parent_id: writableRootId, share_id: 'owned-share' });

		// Case 1: Joplin Server/Cloud enabled with shareInvitations empty (needsShareReadOnlyChecks skips).
		Setting.setValue('sync.target', 10);
		Setting.setValue('sync.userId', 'owner-user');
		BaseItem.syncShareCache = {
			processingShareInvitationResponse: false,
			shares: [{ id: 'owned-share', folder_id: writableRootId, master_key_id: '', note_id: '', type: 1, user: { id: 'owner-user', email: 'owner@example.invalid' } }],
			shareInvitations: [],
			shareUsers: {},
		};
		try {
			expect(await HeadlessTrash.trashNotebook({ id: writableRootId, recursive: true })).toEqual({
				id: writableRootId,
				trashed: true,
				trashed_notes: 1,
				trashed_notebooks: 1,
			});
		} finally {
			BaseItem.syncShareCache = null;
			Setting.setValue('sync.userId', '');
		}

		// Case 2: Read-only share on active descendant note or folder rejects via simulateReadOnlyShareEnv.
		const roRootId = itemId('102');
		const roNoteId = itemId('103');
		await saveNotebook(roRootId);
		await saveNote(roNoteId, { parent_id: roRootId, share_id: 'ro-share' });
		const cleanup = simulateReadOnlyShareEnv('ro-share');
		try {
			await expect(HeadlessTrash.trashNotebook({ id: roRootId, recursive: true })).rejects.toMatchObject({
				code: 'notebook_read_only',
			});
			expect((await Folder.load(roRootId)).deleted_time).toBe(0);
			expect((await Note.load(roNoteId)).deleted_time).toBe(0);
		} finally {
			cleanup();
		}

		// Case 3: Read-only share on an already-trashed empty sub-notebook rejects before native Folder.delete saves it.
		const roTrashedParentId = itemId('104');
		const roTrashedSubId = itemId('105');
		await saveNotebook(roTrashedParentId);
		await saveNotebook(roTrashedSubId, { parent_id: roTrashedParentId, deleted_time: 500, share_id: 'ro-sub-share' });
		const subCleanup = simulateReadOnlyShareEnv('ro-sub-share');
		try {
			await expect(HeadlessTrash.trashNotebook({ id: roTrashedParentId })).rejects.toMatchObject({
				code: 'notebook_read_only',
			});
			expect((await Folder.load(roTrashedParentId)).deleted_time).toBe(0);
		} finally {
			subCleanup();
		}

		// Case 4: Writable invitation (can_write: 1) succeeds even when share checks run.
		const collabRootId = itemId('106');
		await saveNotebook(collabRootId, { share_id: 'rw-share' });
		Setting.setValue('sync.target', 10);
		Setting.setValue('sync.userId', 'collab-user');
		const rwShare = { id: 'rw-share', folder_id: collabRootId, master_key_id: '', note_id: '', type: 1 };
		BaseItem.syncShareCache = {
			processingShareInvitationResponse: false,
			shares: [rwShare],
			shareInvitations: [{ id: 'inv-1', master_key: {}, status: 0, share: rwShare, can_read: 1, can_write: 1 }],
			shareUsers: {},
		};
		try {
			expect(await HeadlessTrash.trashNotebook({ id: collabRootId })).toEqual({
				id: collabRootId,
				trashed: true,
				trashed_notes: 0,
				trashed_notebooks: 1,
			});
		} finally {
			BaseItem.syncShareCache = null;
			Setting.setValue('sync.userId', '');
		}
	});
});
