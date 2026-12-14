import { ModelType } from '../BaseModel';
import { ErrorCode } from '../errors';
import BaseItem from '../models/BaseItem';
import Folder from '../models/Folder';
import ItemChange from '../models/ItemChange';
import Note from '../models/Note';
import { checkIfItemsCanBeChanged, ItemSlice, needsShareReadOnlyChecks } from '../models/utils/readOnly';
import getTrashFolderId from './trash/getTrashFolderId';
import restoreItems from './trash/restoreItems';
import type { FolderEntity, NoteEntity } from './database/types';

/** Pagination options for listing native Trash items. */
export interface ListTrashRequest {
	/** One-based page number; defaults to 1. */
	page?: number;
	/** Number of items to return; defaults to 20. */
	limit?: number;
}

/** Shared metadata returned for a trashed note or notebook. */
interface TrashListItemBase {
	/** Stable native note or notebook ID. */
	id: string;
	/** Display-safe title, with encrypted titles masked by Joplin. */
	title: string;
	/** Original native parent notebook ID, or an empty string when rooted at the top level. */
	parent_id: string;
	/** Native deletion time in milliseconds. */
	deleted_time: number;
	/** Native update time in milliseconds. */
	updated_time: number;
}

/** Metadata for one trashed note. */
export interface TrashNoteListItem extends TrashListItemBase {
	/** Identifies a note rather than a notebook. */
	type: 'note';
	/** Native numeric conflict flag. */
	is_conflict: number;
}

/** Metadata for one trashed notebook. */
export interface TrashNotebookListItem extends TrashListItemBase {
	/** Identifies a notebook rather than a note. */
	type: 'notebook';
}

/** One page of native Trash items in stable deletion order. */
export interface ListTrashResult {
	/** Trashed notes and notebooks on this page. */
	items: (TrashNoteListItem|TrashNotebookListItem)[];
	/** Whether another trashed item exists after this page. */
	hasMore: boolean;
}

/** Identifies one trashed native note or notebook to restore. */
export interface RestoreTrashItemRequest {
	/** Stable lowercase 32-character Joplin item ID. */
	id: string;
}

/** Result of restoring one native note or notebook. */
export interface RestoreTrashItemResult {
	/** Stable ID of the restored native item. */
	id: string;
	/** Parent notebook after native restore handling; empty for the root. */
	parent_id: string;
	/** Confirms the item was restored. */
	restored: true;
}

/** Identifies one active note to move to Trash. */
export interface TrashNoteRequest {
	/** Stable lowercase 32-character Joplin note ID. */
	id: string;
}

/** Result of moving one active note to Trash. */
export interface TrashNoteResult {
	/** Stable ID of the trashed note. */
	id: string;
	/** Confirms the note moved to Trash rather than being permanently deleted. */
	trashed: true;
}

/** Details attached when rejecting a non-empty notebook without recursive: true. */
export interface TrashNotebookNotEmptyDetails {
	/** Active non-conflict notes currently inside the active subtree. */
	active_notes: number;
	/** Active descendant notebooks currently inside the active subtree, excluding the target. */
	active_sub_notebooks: number;
}

/** Identifies one active notebook to move to Trash. */
export interface TrashNotebookRequest {
	/** Stable lowercase 32-character Joplin notebook ID. */
	id: string;
	/** Required (true) when the notebook contains active notes or sub-notebooks. */
	recursive?: boolean;
}

/** Result of moving one active notebook and any active descendants to Trash. */
export interface TrashNotebookResult {
	/** Stable ID of the trashed target notebook. */
	id: string;
	/** Confirms the notebook moved to Trash rather than being permanently deleted. */
	trashed: true;
	/** Number of active notes moved to Trash. */
	trashed_notes: number;
	/** Total active notebooks moved to Trash, including the target notebook. */
	trashed_notebooks: number;
}

/** Stable pre-mutation error codes raised by HeadlessTrash actions. */
export type HeadlessTrashErrorCode =
	'invalid_trash_input' |
	'trash_item_not_found' |
	'trash_item_not_deleted' |
	'note_unavailable' |
	'note_read_only' |
	'notebook_unavailable' |
	'notebook_contains_protected_items' |
	'notebook_trashed_branch_active' |
	'notebook_not_empty' |
	'notebook_read_only';

/** A typed request failure raised before any Trash mutation commits. */
export class HeadlessTrashRequestError extends Error {
	/** Stable pre-mutation error code for the headless Trash contract. */
	public readonly code: HeadlessTrashErrorCode;
	/** Optional structured counts attached when rejecting a non-empty notebook without recursive: true. */
	public readonly details?: TrashNotebookNotEmptyDetails;

	/** Creates a stable pre-mutation error for the headless Trash contract. */
	public constructor(message: string, code: HeadlessTrashErrorCode, details?: TrashNotebookNotEmptyDetails) {
		super(message);
		this.name = 'HeadlessTrashRequestError';
		this.code = code;
		if (details !== undefined) this.details = details;
	}
}

/** Shape of the allowlisted SQL row used to build the public Trash listing. */
interface TrashListRow {
	/** Stable native note or notebook ID. */
	id: string;
	/** Whether this row represents a note or notebook. */
	type: 'note'|'notebook';
	/** Stored item title, masked before it is returned when encrypted. */
	title: string;
	/** Native encryption flag used by BaseItem.displayTitle. */
	encryption_applied: number;
	/** Original native parent notebook ID. */
	parent_id: string;
	/** Native deletion time in milliseconds. */
	deleted_time: number;
	/** Native update time in milliseconds. */
	updated_time: number;
	/** Native numeric conflict flag for notes; null for notebooks. */
	is_conflict: number|null;
}

/** One folder or active note row returned by the single-snapshot subtree discovery query. */
interface SubtreeDiscoveryRow {
	/** Discriminates folder rows from active non-conflict note rows. */
	kind: 'folder'|'note';
	/** Stable native item ID. */
	id: string;
	/** Native parent notebook ID, or null/empty at root. */
	parent_id: string|null;
	/** Native deletion timestamp in milliseconds, or 0/null when active. */
	deleted_time: number|null;
	/** Native encryption flag (0 when decrypted). */
	encryption_applied: number|null;
	/** Native share ID, or null/empty when unshared. */
	share_id: string|null;
	/** Native lock flag for notes, or null for folders. */
	is_locked: number|null;
}

/** Default to the first page when no page is requested. */
const defaultPage = 1;
/** Match the headless sidecar's documented default page size. */
const defaultLimit = 20;

/** Cycle-safe recursive CTE traversing every descendant folder regardless of deleted_time. */
const allSubtreeCte = `all_subtree(id) AS (
	SELECT id FROM folders WHERE id = ?
	UNION
	SELECT f.id FROM folders f JOIN all_subtree s ON f.parent_id = s.id
)`;

/** Raise the stable error used for malformed Trash requests and pagination. */
const invalidRequest = (message: string): never => {
	throw new HeadlessTrashRequestError(message, 'invalid_trash_input');
};

/** Reject non-object requests and properties outside the action's fixed contract. */
const validateRequest = (value: unknown, allowedFields: string[]): void => {
	if (!value || typeof value !== 'object' || Array.isArray(value)) invalidRequest('A Trash request is required.');
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) invalidRequest('A Trash request is required.');
	if (Object.keys(value).some(key => !allowedFields.includes(key))) invalidRequest('The Trash request contains an unsupported property.');
};

/** Build a Joplin ItemSlice record for share read-only permission verification. */
const toItemSlice = (row: SubtreeDiscoveryRow): ItemSlice => ({
	id: row.id,
	share_id: row.share_id ?? '',
	deleted_time: row.deleted_time ?? 0,
});

/** Verify one note against the current cached share write permissions. */
const assertNoteWritable = (note: NoteEntity): void => {
	const shareState = BaseItem.syncShareCache;
	try {
		if (needsShareReadOnlyChecks(ModelType.Note, null, shareState)) {
			checkIfItemsCanBeChanged(ModelType.Note, null, [{
				id: note.id,
				share_id: note.share_id ?? '',
				deleted_time: note.deleted_time ?? 0,
			}], shareState);
		}
	} catch (error) {
		if (error && typeof error === 'object' && (error as { code?: unknown }).code === ErrorCode.IsReadOnly) {
			throw new HeadlessTrashRequestError(
				'This note is in a read-only share and cannot be moved to Trash.',
				'note_read_only',
			);
		}
		throw error;
	}
};

/** Verify discovered folders and active notes against the current cached share write permissions. */
const assertSubtreeWritable = (folderSlices: ItemSlice[], noteSlices: ItemSlice[]): void => {
	const shareState = BaseItem.syncShareCache;
	try {
		if (needsShareReadOnlyChecks(ModelType.Folder, null, shareState)) {
			checkIfItemsCanBeChanged(ModelType.Folder, null, folderSlices, shareState);
		}
		if (noteSlices.length && needsShareReadOnlyChecks(ModelType.Note, null, shareState)) {
			checkIfItemsCanBeChanged(ModelType.Note, null, noteSlices, shareState);
		}
	} catch (error) {
		if (error && typeof error === 'object' && (error as { code?: unknown }).code === ErrorCode.IsReadOnly) {
			throw new HeadlessTrashRequestError(
				'This notebook or one of its items is in a read-only share and cannot be moved to Trash.',
				'notebook_read_only',
			);
		}
		throw error;
	}
};

/** Validate a stable lowercase 32-character Joplin item ID. */
const validateId = (value: unknown): void => {
	if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) invalidRequest('A valid Trash item ID is required.');
};

/** Load a note or notebook's deletion metadata and reject absent or active items. */
const requireDeletedItem = async (itemType: ModelType.Note|ModelType.Folder, id: string): Promise<NoteEntity|FolderEntity> => {
	const item = itemType === ModelType.Note
		? await Note.load(id, { fields: ['id', 'deleted_time'] })
		: await Folder.load(id, { fields: ['id', 'deleted_time'] });

	if (!item || item.id !== id) {
		throw new HeadlessTrashRequestError('The requested Trash item was not found.', 'trash_item_not_found');
	}
	if (!(item.deleted_time > 0)) {
		throw new HeadlessTrashRequestError('The requested item is not in the Trash.', 'trash_item_not_deleted');
	}
	return item;
};

/** Native Trash listing, trashing, and restore actions for headless access. */
export default class HeadlessTrash {
	/** Lists deleted notes and notebooks in stable deletion order with safe pagination. */
	public static async listTrash(request: ListTrashRequest): Promise<ListTrashResult> {
		validateRequest(request, ['page', 'limit']);

		const page = request.page ?? defaultPage;
		const limit = request.limit ?? defaultLimit;
		if (!Number.isSafeInteger(page) || page < 1) invalidRequest('page must be a positive integer.');
		if (!Number.isSafeInteger(limit) || limit < 1) invalidRequest('limit must be a positive integer.');
		const offset = (page - 1) * limit;
		if (!Number.isSafeInteger(offset)) invalidRequest('The requested page is too large.');
		const fetchLimit = limit + 1;
		if (!Number.isSafeInteger(fetchLimit) || !Number.isSafeInteger(offset + fetchLimit)) invalidRequest('The requested page is too large.');

		const rows = await Note.modelSelectAll<TrashListRow>(`
			SELECT id, type, title, encryption_applied, parent_id, deleted_time, updated_time, is_conflict
			FROM (
				SELECT id, 'note' AS type, title, encryption_applied, parent_id, deleted_time, updated_time, is_conflict
				FROM notes
				WHERE deleted_time > 0
				UNION ALL
				SELECT id, 'notebook' AS type, title, encryption_applied, parent_id, deleted_time, updated_time, NULL AS is_conflict
				FROM folders
				WHERE deleted_time > 0
			)
			ORDER BY deleted_time DESC, type ASC, id ASC
			LIMIT ? OFFSET ?`, [fetchLimit, offset]);

		return {
			items: rows.slice(0, limit).map(row => {
				const shared = {
					id: row.id,
					title: BaseItem.displayTitle(row),
					parent_id: row.parent_id,
					deleted_time: row.deleted_time,
					updated_time: row.updated_time,
				};
				if (row.type === 'note') return { ...shared, type: 'note', is_conflict: row.is_conflict! };
				return { ...shared, type: 'notebook' };
			}),
			hasMore: rows.length > limit,
		};
	}

	/** Restores one deleted note through the native restore service's default behavior. */
	public static async restoreNote(request: RestoreTrashItemRequest): Promise<RestoreTrashItemResult> {
		validateRequest(request, ['id']);
		validateId(request.id);
		await requireDeletedItem(ModelType.Note, request.id);

		// Keep restore-service errors outside the preflight error path: the native mutation may already have run.
		await restoreItems(ModelType.Note, [request.id]);
		const restored = await Note.load(request.id, { fields: ['id', 'parent_id'] });
		if (!restored || restored.id !== request.id) throw new Error('The restored note could not be reloaded.');
		return { id: request.id, parent_id: restored.parent_id ?? '', restored: true };
	}

	/** Restores one deleted notebook and its deleted descendants through native defaults. */
	public static async restoreNotebook(request: RestoreTrashItemRequest): Promise<RestoreTrashItemResult> {
		validateRequest(request, ['id']);
		validateId(request.id);
		await requireDeletedItem(ModelType.Folder, request.id);

		// Notebook restore recursively restores descendants inside restoreItems.
		await restoreItems(ModelType.Folder, [request.id]);
		const restored = await Folder.load(request.id, { fields: ['id', 'parent_id'] });
		if (!restored || restored.id !== request.id) throw new Error('The restored notebook could not be reloaded.');
		return { id: request.id, parent_id: restored.parent_id ?? '', restored: true };
	}

	/** Moves one active note to Trash after pre-mutation eligibility checks. */
	public static async trashNote(request: TrashNoteRequest): Promise<TrashNoteResult> {
		validateRequest(request, ['id']);
		validateId(request.id);

		const note = await Note.load(request.id, { fields: ['id', 'deleted_time', 'encryption_applied', 'is_locked', 'is_conflict', 'share_id'] });
		if (!note || note.is_conflict || (note.deleted_time ?? 0) !== 0 || note.encryption_applied !== 0 || (note.is_locked ?? 0) !== 0) {
			throw new HeadlessTrashRequestError('The requested note is unavailable.', 'note_unavailable');
		}

		assertNoteWritable(note);

		await Note.delete(request.id, { toTrash: true, sourceDescription: 'headless/trashNote' });
		await ItemChange.waitForAllSaved();
		return { id: request.id, trashed: true };
	}

	/** Moves an active notebook (and active descendants when recursive: true) to Trash through Joplin's native service. */
	public static async trashNotebook(request: TrashNotebookRequest): Promise<TrashNotebookResult> {
		validateRequest(request, ['id', 'recursive']);
		validateId(request.id);
		if (request.recursive !== undefined && typeof request.recursive !== 'boolean') {
			invalidRequest('recursive must be a boolean.');
		}
		const recursive = request.recursive ?? false;

		if (request.id === getTrashFolderId() || request.id === Folder.conflictFolderId()) {
			throw new HeadlessTrashRequestError('The requested notebook is unavailable.', 'notebook_unavailable');
		}

		// Discover the complete descendant hierarchy and active non-conflict notes from one SQLite snapshot.
		const discoveryRows = await Note.db().selectAll<SubtreeDiscoveryRow>(`
			WITH RECURSIVE ${allSubtreeCte}
			SELECT 'folder' AS kind, id, parent_id, deleted_time, encryption_applied, share_id, NULL AS is_locked
			FROM folders
			WHERE id IN (SELECT id FROM all_subtree)
			UNION ALL
			SELECT 'note' AS kind, id, parent_id, deleted_time, encryption_applied, share_id, is_locked
			FROM notes
			WHERE parent_id IN (SELECT id FROM all_subtree)
				AND is_conflict = 0
				AND COALESCE(deleted_time, 0) = 0
		`, [request.id]);

		const allFolders: SubtreeDiscoveryRow[] = [];
		const allActiveNotes: SubtreeDiscoveryRow[] = [];
		for (const row of discoveryRows) {
			if (row.kind === 'folder') {
				allFolders.push(row);
			} else {
				allActiveNotes.push(row);
			}
		}

		const targetFolder = allFolders.find(folder => folder.id === request.id);
		if (!targetFolder || (targetFolder.deleted_time ?? 0) !== 0 || targetFolder.encryption_applied !== 0) {
			throw new HeadlessTrashRequestError('The requested notebook is unavailable.', 'notebook_unavailable');
		}

		// Guard against corrupt DB folder cycles before delegating to recursive Folder.delete.
		const allChildrenByParent = new Map<string, SubtreeDiscoveryRow[]>();
		for (const folder of allFolders) {
			const parentId = folder.parent_id ?? '';
			const siblings = allChildrenByParent.get(parentId);
			if (siblings) {
				siblings.push(folder);
			} else {
				allChildrenByParent.set(parentId, [folder]);
			}
		}

		const visitedAll = new Set<string>([targetFolder.id]);
		const allQueue: string[] = [targetFolder.id];
		for (let i = 0; i < allQueue.length; i++) {
			const children = allChildrenByParent.get(allQueue[i]);
			if (!children) continue;
			for (const child of children) {
				if (visitedAll.has(child.id)) {
					throw new HeadlessTrashRequestError(
						'The notebook hierarchy contains a cycle and cannot be moved to Trash.',
						'notebook_unavailable',
					);
				}
				visitedAll.add(child.id);
				allQueue.push(child.id);
			}
		}

		// Partition discovered active folders via BFS from the target through active parents.
		const activeFolderSet = new Set<string>([targetFolder.id]);
		const activeFolders: SubtreeDiscoveryRow[] = [targetFolder];
		const activeQueue: string[] = [targetFolder.id];
		for (let i = 0; i < activeQueue.length; i++) {
			const children = allChildrenByParent.get(activeQueue[i]);
			if (!children) continue;
			for (const child of children) {
				if ((child.deleted_time ?? 0) !== 0 || activeFolderSet.has(child.id)) continue;
				activeFolderSet.add(child.id);
				activeFolders.push(child);
				activeQueue.push(child.id);
			}
		}

		const hiddenActiveFolders: SubtreeDiscoveryRow[] = [];
		for (const folder of allFolders) {
			if ((folder.deleted_time ?? 0) === 0 && !activeFolderSet.has(folder.id)) {
				hiddenActiveFolders.push(folder);
			}
		}

		const activeNotes: SubtreeDiscoveryRow[] = [];
		const hiddenActiveNotes: SubtreeDiscoveryRow[] = [];
		for (const note of allActiveNotes) {
			if (activeFolderSet.has(note.parent_id ?? '')) {
				activeNotes.push(note);
			} else {
				hiddenActiveNotes.push(note);
			}
		}

		// Pre-mutation check 1: reject any encrypted descendant folder in all_subtree (including already-trashed ones
		// that native Folder.delete would otherwise save) or any encrypted/locked active note in all_subtree.
		const hasProtectedFolder = allFolders.some(folder => folder.encryption_applied !== 0);
		const hasProtectedNote = activeNotes.some(note => note.encryption_applied !== 0 || (note.is_locked ?? 0) !== 0)
			|| hiddenActiveNotes.some(note => note.encryption_applied !== 0 || (note.is_locked ?? 0) !== 0);
		if (hasProtectedFolder || hasProtectedNote) {
			throw new HeadlessTrashRequestError(
				'This notebook contains locked or encrypted items that cannot be moved to Trash here.',
				'notebook_contains_protected_items',
			);
		}

		// Pre-mutation check 2: reject active items stranded beneath already-trashed sub-notebooks.
		if (hiddenActiveFolders.length > 0 || hiddenActiveNotes.length > 0) {
			throw new HeadlessTrashRequestError(
				'This notebook contains active items inside an already-trashed sub-notebook and cannot be moved to Trash.',
				'notebook_trashed_branch_active',
			);
		}

		// Pre-mutation check 3: reject read-only shared folders (including already-trashed sub-notebooks) or active notes.
		assertSubtreeWritable(allFolders.map(toItemSlice), activeNotes.map(toItemSlice));

		// Pre-mutation check 4: require recursive: true when active descendants exist.
		const activeSubNotebooks = activeFolders.length - 1;
		const activeNoteCount = activeNotes.length;
		if ((activeNoteCount > 0 || activeSubNotebooks > 0) && !recursive) {
			throw new HeadlessTrashRequestError(
				`This notebook contains ${activeNoteCount} active note(s) and ${activeSubNotebooks} active sub-notebook(s). Pass recursive: true to move the entire subtree to Trash.`,
				'notebook_not_empty',
				{ active_notes: activeNoteCount, active_sub_notebooks: activeSubNotebooks },
			);
		}

		await Folder.delete(request.id, { toTrash: true, sourceDescription: 'headless/trashNotebook' });
		await ItemChange.waitForAllSaved();
		return {
			id: request.id,
			trashed: true,
			trashed_notes: activeNoteCount,
			trashed_notebooks: activeFolders.length,
		};
	}
}
