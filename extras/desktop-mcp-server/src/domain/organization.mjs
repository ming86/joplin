import {
	ServiceError,
	requireValue,
	isHexId,
	pagination,
	assertValidTitle,
	assertValidNotebookTitle,
} from '../errors.mjs';

const PAGE_LIMIT = 100;
const FOLDER_LIST_FIELDS = 'id,title,parent_id,encryption_applied,deleted_time';
const FOLDER_MUTATION_FIELDS = 'id,title,parent_id,encryption_applied,deleted_time,share_id';
const FOLDER_RESTORE_FIELDS = 'id,parent_id,deleted_time,encryption_applied';
const TAG_FIELDS = 'id,title,encryption_applied';
const TAG_MATCH_FIELDS = 'id,title,encryption_applied,created_time';
const NOTE_ELIGIBILITY_FIELDS = 'id,encryption_applied,deleted_time,is_locked,is_conflict';
const NOTE_TRASH_FIELDS = 'id,parent_id,deleted_time,encryption_applied,is_locked,is_conflict,share_id,user_updated_time';
const NOTE_RESTORE_FIELDS = 'id,parent_id,deleted_time,encryption_applied,is_locked,is_conflict,user_updated_time';
const SUBTREE_NOTE_FIELDS = 'id,parent_id,deleted_time,encryption_applied,is_locked,is_conflict';
const SUBTREE_RESTORE_NOTE_FIELDS = 'id,parent_id,deleted_time,encryption_applied,is_locked,is_conflict,user_updated_time';
const TRASH_NOTE_FIELDS = 'id,title,parent_id,deleted_time,updated_time,encryption_applied,is_conflict,is_locked';
const TRASH_FOLDER_FIELDS = 'id,title,parent_id,deleted_time,updated_time,encryption_applied';
const CONFLICT_LIST_FIELDS = 'id,title,conflict_original_id,created_time,updated_time,deleted_time,encryption_applied,is_locked,is_conflict';
const CONFLICT_SIDE_FIELDS = 'id,parent_id,title,body,created_time,updated_time,is_todo,todo_due,todo_completed,source,source_application,source_url,markup_language,encryption_applied,deleted_time,is_locked,is_conflict,conflict_original_id';

/** Return true when a folder or tag is present, decrypted, and not deleted. */
function isActiveDecrypted(item) {
	return Boolean(item) && item.encryption_applied === 0 && !(item.deleted_time > 0);
}

/** Return true when a note is present, decrypted, active, unlocked, and not a conflict copy. */
function isEligibleNote(note) {
	return Boolean(note)
		&& note.encryption_applied === 0
		&& !(note.deleted_time > 0)
		&& !note.is_locked
		&& !note.is_conflict;
}

/** Return true when an error represents an HTTP 404 from Desktop. */
function isNotFound(error) {
	return error instanceof ServiceError && error.code === 'not_found';
}

/** Validate a lowercase 32-hex Joplin ID or throw the given ServiceError code. */
function assertHexId(value, code) {
	if (!isHexId(value)) throw new ServiceError(code);
	return value;
}

/** Remap a pre-commit read_only_item error to a domain-specific read-only error code. */
function rethrowReadOnly(error, code) {
	if (error instanceof ServiceError && error.code === 'read_only_item' && !error.outcomeUnknown) {
		throw new ServiceError(code, {
			outcomeUnknown: false,
			message: error.message,
			cause: error,
			diagnostics: error.diagnostics,
		});
	}
	throw error;
}

/** Compare two string values in ascending UTF-16 code-unit order. */
function compareIdsAsc(a, b) {
	if (a < b) return -1;
	if (a > b) return 1;
	return 0;
}

/** Normalize a tag title for trimmed NFC case-insensitive matching. */
function normalizeTagTitle(title) {
	return title.trim().normalize('NFC').toLowerCase();
}

/** Group folder records by their normalized parent ID (empty string for root). */
function indexChildrenByParent(folders) {
	const childrenByParent = new Map();
	for (const folder of folders) {
		const parentKey = folder.parent_id || '';
		const siblings = childrenByParent.get(parentKey);
		if (siblings) {
			siblings.push(folder);
		} else {
			childrenByParent.set(parentKey, [folder]);
		}
	}
	return childrenByParent;
}

/** Slice a sorted array into a 1-based page with an exact hasMore flag. */
function slicePage(items, page, limit) {
	const offset = (page - 1) * limit;
	return {
		items: items.slice(offset, offset + limit),
		hasMore: items.length > offset + limit,
	};
}

/** Build the public snapshot for a readable conflict or original note side. */
function toConflictNoteSnapshot(note) {
	return {
		id: note.id,
		parent_id: note.parent_id || null,
		title: note.title ?? '',
		body: note.body ?? '',
		created_time: note.created_time ?? 0,
		updated_time: note.updated_time ?? 0,
		is_todo: note.is_todo ?? 0,
		todo_due: note.todo_due ?? 0,
		todo_completed: note.todo_completed ?? 0,
		source: note.source ?? '',
		source_application: note.source_application ?? '',
		source_url: note.source_url ?? '',
		markup_language: note.markup_language ?? 1,
		is_conflict: note.is_conflict ?? 0,
		conflict_original_id: note.conflict_original_id || null,
	};
}

/**
 * Create the Desktop-backed organization domain covering notebooks, tags, Trash, and conflicts.
 * @param {ReturnType<import('../desktop/client.mjs').createDesktopClient>} desktop
 */
export function createOrganizationDomain(desktop) {
	requireValue(
		desktop && typeof desktop.requestJson === 'function' && typeof desktop.collectAllPages === 'function',
		'invalid_configuration',
	);

	/** Paginate a standard collection endpoint in deterministic id ASC order. */
	function collectCollection(pathname, fields, extraQuery, auth, signal) {
		return desktop.collectAllPages(
			page => desktop.requestJson('GET', pathname, {
				query: {
					...extraQuery,
					order_by: 'id',
					order_dir: 'ASC',
					limit: PAGE_LIMIT,
					page,
					fields,
				},
				auth,
				signal,
			}),
			{ signal },
		);
	}

	/** Load one note for conflict inspection and classify its availability without leaking protected bodies. */
	async function loadConflictSide(noteId, auth, signal) {
		let note;
		try {
			note = await desktop.requestJson('GET', `/notes/${noteId}`, {
				query: { fields: CONFLICT_SIDE_FIELDS },
				auth,
				signal,
			});
		} catch (error) {
			if (isNotFound(error)) return { row: null, side: { id: noteId, status: 'missing' } };
			throw error;
		}
		if (note.deleted_time > 0) return { row: note, side: { id: noteId, status: 'trashed' } };
		if (note.encryption_applied !== 0) return { row: note, side: { id: noteId, status: 'encrypted' } };
		if (note.is_locked) return { row: note, side: { id: noteId, status: 'locked' } };
		return { row: note, side: { id: noteId, status: 'available', note: toConflictNoteSnapshot(note) } };
	}

	// ---- Notebooks ----

	/** List all active, decrypted notebooks without scanning notes for counts. */
	async function listNotebooks(auth, signal) {
		const folders = await collectCollection('/folders', FOLDER_LIST_FIELDS, undefined, auth, signal);
		return {
			notebooks: folders
				.filter(isActiveDecrypted)
				.map(folder => ({
					id: folder.id,
					title: folder.title,
					parent_id: folder.parent_id || null,
				})),
		};
	}

	/** Create a notebook at root or under a validated active, decrypted parent notebook. */
	async function createNotebook({ title, parentId }, auth, signal) {
		assertValidNotebookTitle(title);
		const body = { title };
		if (parentId !== undefined && parentId !== null && parentId !== '') {
			assertHexId(parentId, 'invalid_notebook_input');
			let parent;
			try {
				parent = await desktop.requestJson('GET', `/folders/${parentId}`, {
					query: { fields: 'id,encryption_applied,deleted_time' },
					auth,
					signal,
				});
			} catch (error) {
				if (isNotFound(error)) throw new ServiceError('notebook_unavailable');
				throw error;
			}
			if (!isActiveDecrypted(parent)) throw new ServiceError('notebook_unavailable');
			body.parent_id = parentId;
		}
		let created;
		try {
			created = await desktop.requestJson('POST', '/folders', {
				body,
				writing: true,
				auth,
				signal,
			});
		} catch (error) {
			rethrowReadOnly(error, 'notebook_read_only');
		}
		if (!created || typeof created !== 'object' || Array.isArray(created) || !isHexId(created.id)) {
			throw new ServiceError('write_outcome_unknown', { outcomeUnknown: true });
		}
		return {
			id: created.id,
			title: created.title ?? title,
			parent_id: created.parent_id || null,
		};
	}

	/** Update a notebook's title and/or parent while enforcing cycle and share_id invariants. */
	async function updateNotebook({ id, title, parentId }, auth, signal) {
		assertHexId(id, 'invalid_notebook_input');
		if (title === undefined && parentId === undefined) {
			throw new ServiceError('empty_notebook_update');
		}
		if (title !== undefined) assertValidNotebookTitle(title);
		if (parentId !== undefined && parentId !== null && !isHexId(parentId)) {
			throw new ServiceError('invalid_notebook_input');
		}

		const allFolders = await collectCollection('/folders', FOLDER_MUTATION_FIELDS, { include_deleted: 1 }, auth, signal);
		const folderMap = new Map(allFolders.map(folder => [folder.id, folder]));
		const target = folderMap.get(id);
		if (!isActiveDecrypted(target)) throw new ServiceError('notebook_unavailable');

		const body = {};
		if (title !== undefined) body.title = title;
		if (parentId !== undefined) {
			if (parentId !== null) {
				const destination = folderMap.get(parentId);
				if (!isActiveDecrypted(destination)) throw new ServiceError('notebook_unavailable');
				// Reject moving a notebook into itself or any descendant (bounded against pre-existing ancestor cycles).
				const visited = new Set([id]);
				let currentId = parentId;
				while (currentId) {
					if (currentId === id) {
						throw new ServiceError('invalid_notebook_parent', {
							message: 'Cannot move a notebook into itself or a descendant',
						});
					}
					if (visited.has(currentId)) break;
					visited.add(currentId);
					currentId = folderMap.get(currentId)?.parent_id || '';
				}
				// Mirror Folder.canNestUnder: root shared notebooks cannot be nested under another folder.
				if (target.share_id && !target.parent_id) {
					throw new ServiceError('invalid_notebook_parent', {
						message: 'Cannot nest a root shared notebook under another notebook',
					});
				}
				body.parent_id = parentId;
			} else {
				body.parent_id = '';
				// Mirror Folder.moveToFolder: clear share_id when detaching a shared subfolder to root.
				if (target.share_id && target.parent_id) {
					body.share_id = '';
				}
			}
		}

		let updated;
		try {
			updated = await desktop.requestJson('PUT', `/folders/${id}`, {
				body,
				writing: true,
				auth,
				signal,
			});
		} catch (error) {
			rethrowReadOnly(error, 'notebook_read_only');
		}
		if (!updated || typeof updated !== 'object' || Array.isArray(updated) || updated.id !== id) {
			throw new ServiceError('write_outcome_unknown', { outcomeUnknown: true });
		}
		return {
			id: updated.id,
			title: updated.title ?? (title !== undefined ? title : target.title),
			parent_id: updated.parent_id || null,
		};
	}

	// ---- Tags ----

	/** List all decrypted tags in deterministic id ASC order. */
	async function listTags(auth, signal) {
		const tags = await collectCollection('/tags', TAG_FIELDS, undefined, auth, signal);
		return {
			tags: tags
				.filter(tag => tag.encryption_applied === 0)
				.map(tag => ({ id: tag.id, title: tag.title })),
		};
	}

	/** Create a standalone tag using its trimmed title. */
	async function createTag({ title }, auth, signal) {
		assertValidTitle(title);
		const trimmed = title.trim();
		const created = await desktop.requestJson('POST', '/tags', {
			body: { title: trimmed },
			writing: true,
			auth,
			signal,
		});
		if (!created || typeof created !== 'object' || Array.isArray(created) || !isHexId(created.id)) {
			throw new ServiceError('write_outcome_unknown', { outcomeUnknown: true });
		}
		return {
			id: created.id,
			title: created.title ?? trimmed,
		};
	}

	/** Rename an existing decrypted tag; rejects encrypted tags before issuing PUT. */
	async function renameTag({ id, title }, auth, signal) {
		assertHexId(id, 'invalid_tag_input');
		assertValidTitle(title);
		const trimmed = title.trim();
		let tag;
		try {
			tag = await desktop.requestJson('GET', `/tags/${id}`, {
				query: { fields: TAG_FIELDS },
				auth,
				signal,
			});
		} catch (error) {
			if (isNotFound(error)) throw new ServiceError('tag_unavailable', { outcomeUnknown: false });
			throw error;
		}
		if (tag.encryption_applied !== 0) {
			throw new ServiceError('tag_unavailable', { outcomeUnknown: false });
		}
		const updated = await desktop.requestJson('PUT', `/tags/${id}`, {
			body: { title: trimmed },
			writing: true,
			auth,
			signal,
		});
		if (!updated || typeof updated !== 'object' || Array.isArray(updated) || updated.id !== id) {
			throw new ServiceError('write_outcome_unknown', { outcomeUnknown: true });
		}
		return {
			id: updated.id,
			title: updated.title ?? trimmed,
		};
	}

	/** Add and/or remove tags on an eligible note using NFC case-insensitive matching (oldest created_time wins). */
	async function manageTags({ noteId, add = [], remove = [] }, auth, signal) {
		assertHexId(noteId, 'invalid_tag_input');
		if (!Array.isArray(add) || !Array.isArray(remove)) {
			throw new ServiceError('invalid_tag_input');
		}
		if (add.length === 0 && remove.length === 0) {
			throw new ServiceError('tag_change_required');
		}
		for (const rawTitle of add) assertValidTitle(rawTitle);
		for (const rawTitle of remove) assertValidTitle(rawTitle);

		let note;
		try {
			note = await desktop.requestJson('GET', `/notes/${noteId}`, {
				query: { fields: NOTE_ELIGIBILITY_FIELDS },
				auth,
				signal,
			});
		} catch (error) {
			if (isNotFound(error)) throw new ServiceError('note_unavailable');
			throw error;
		}
		if (!isEligibleNote(note)) throw new ServiceError('note_unavailable');

		// Index all tags (including encrypted) ordered by created_time ASC, then id ASC.
		const allTags = await collectCollection('/tags', TAG_MATCH_FIELDS, undefined, auth, signal);
		allTags.sort((a, b) => {
			const timeDiff = Number(a.created_time ?? 0) - Number(b.created_time ?? 0);
			if (timeDiff !== 0) return timeDiff;
			return compareIdsAsc(a.id, b.id);
		});
		const tagsByKey = new Map();
		for (const tag of allTags) {
			const key = normalizeTagTitle(tag.title ?? '');
			if (!tagsByKey.has(key)) tagsByKey.set(key, tag);
		}

		// Pre-check every requested tag match before issuing the first mutation.
		for (const rawTitle of [...add, ...remove]) {
			const matched = tagsByKey.get(normalizeTagTitle(rawTitle));
			if (matched && matched.encryption_applied !== 0) {
				throw new ServiceError('tag_unavailable', { outcomeUnknown: false });
			}
		}

		let hasMutated = false;
		try {
			for (const rawTitle of add) {
				const trimmed = rawTitle.trim();
				const key = normalizeTagTitle(trimmed);
				let tag = tagsByKey.get(key);
				if (!tag) {
					tag = await desktop.requestJson('POST', '/tags', {
						body: { title: trimmed },
						writing: true,
						postCommit: hasMutated,
						auth,
						signal,
					});
					hasMutated = true;
					tagsByKey.set(key, { ...tag, encryption_applied: 0 });
				}
				await desktop.requestJson('POST', `/tags/${tag.id}/notes`, {
					body: { id: noteId },
					writing: true,
					postCommit: hasMutated,
					auth,
					signal,
				});
				hasMutated = true;
			}
			for (const rawTitle of remove) {
				const tag = tagsByKey.get(normalizeTagTitle(rawTitle));
				if (tag) {
					await desktop.requestJson('DELETE', `/tags/${tag.id}/notes/${noteId}`, {
						writing: true,
						postCommit: hasMutated,
						auth,
						signal,
					});
					hasMutated = true;
				}
			}
			const noteTags = await collectCollection(`/notes/${noteId}/tags`, TAG_FIELDS, undefined, auth, signal);
			return {
				note_id: noteId,
				tags: noteTags
					.filter(tag => tag.encryption_applied === 0)
					.map(tag => tag.title),
			};
		} catch (error) {
			if (!hasMutated) throw error;
			throw new ServiceError('write_outcome_unknown', {
				outcomeUnknown: true,
				cause: error,
				diagnostics: error?.diagnostics,
			});
		}
	}

	// ---- Trash ----

	/** List trashed notes (including trashed conflicts) and notebooks sorted by deletion time descending. */
	async function listTrash({ page = 1, limit = 20 } = {}, auth, signal) {
		const paged = pagination({ page, limit });
		const [notes, folders] = await Promise.all([
			collectCollection('/notes', TRASH_NOTE_FIELDS, { include_deleted: 1, include_conflicts: 1 }, auth, signal),
			collectCollection('/folders', TRASH_FOLDER_FIELDS, { include_deleted: 1 }, auth, signal),
		]);

		const rows = [];
		for (const note of notes) {
			if (!(note.deleted_time > 0)) continue;
			rows.push({
				id: note.id,
				type: 'note',
				title: note.encryption_applied !== 0 ? 'Encrypted' : (note.title ?? ''),
				parent_id: note.parent_id || null,
				deleted_time: note.deleted_time,
				updated_time: note.updated_time ?? 0,
				is_conflict: Boolean(note.is_conflict),
			});
		}
		for (const folder of folders) {
			if (!(folder.deleted_time > 0)) continue;
			rows.push({
				id: folder.id,
				type: 'notebook',
				title: folder.encryption_applied !== 0 ? 'Encrypted' : (folder.title ?? ''),
				parent_id: folder.parent_id || null,
				deleted_time: folder.deleted_time,
				updated_time: folder.updated_time ?? 0,
			});
		}

		rows.sort((a, b) => {
			if (b.deleted_time !== a.deleted_time) return b.deleted_time - a.deleted_time;
			const typeDiff = compareIdsAsc(a.type, b.type);
			if (typeDiff !== 0) return typeDiff;
			return compareIdsAsc(a.id, b.id);
		});
		return slicePage(rows, paged.page, paged.limit);
	}

	/** Move an eligible active note to Trash; uses PUT for shared notes so Desktop enforces read-only shares. */
	async function moveNoteToTrash({ id }, auth, signal) {
		assertHexId(id, 'invalid_trash_input');
		let note;
		try {
			note = await desktop.requestJson('GET', `/notes/${id}`, {
				query: { fields: NOTE_TRASH_FIELDS },
				auth,
				signal,
			});
		} catch (error) {
			if (isNotFound(error)) throw new ServiceError('note_unavailable');
			throw error;
		}
		if (!isEligibleNote(note)) throw new ServiceError('note_unavailable');

		if (typeof note.share_id === 'string' && note.share_id.length > 0) {
			try {
				await desktop.requestJson('PUT', `/notes/${id}`, {
					body: { deleted_time: Date.now(), user_updated_time: note.user_updated_time },
					writing: true,
					auth,
					signal,
				});
			} catch (error) {
				rethrowReadOnly(error, 'note_read_only');
			}
		} else {
			await desktop.requestJson('DELETE', `/notes/${id}`, {
				writing: true,
				auth,
				signal,
			});
		}
		return { id, trashed: true };
	}

	/** Move an active notebook (and active subtree when recursive: true) to Trash after preflight checks. */
	async function moveNotebookToTrash({ id, recursive = false }, auth, signal) {
		assertHexId(id, 'invalid_trash_input');
		if (typeof recursive !== 'boolean') throw new ServiceError('invalid_trash_input');

		const allFolders = await collectCollection('/folders', FOLDER_MUTATION_FIELDS, { include_deleted: 1 }, auth, signal);
		const folderMap = new Map(allFolders.map(folder => [folder.id, folder]));
		const target = folderMap.get(id);
		if (!isActiveDecrypted(target)) throw new ServiceError('notebook_unavailable');

		const childrenByParent = indexChildrenByParent(allFolders);

		// Walk entire subtree (including already-trashed descendants) with a cycle guard.
		const subtreeFolders = [];
		const visitedAll = new Set([target.id]);
		const allQueue = [target];
		for (let i = 0; i < allQueue.length; i++) {
			const current = allQueue[i];
			subtreeFolders.push(current);
			for (const child of childrenByParent.get(current.id) ?? []) {
				if (visitedAll.has(child.id)) {
					throw new ServiceError('notebook_cycle_detected', {
						outcomeUnknown: false,
						message: 'The notebook hierarchy contains a cycle',
					});
				}
				visitedAll.add(child.id);
				allQueue.push(child);
			}
		}

		// Partition active folders reachable solely through active parents from target.
		const activeFolderSet = new Set([target.id]);
		const activeQueue = [target];
		for (let i = 0; i < activeQueue.length; i++) {
			const current = activeQueue[i];
			for (const child of childrenByParent.get(current.id) ?? []) {
				if (child.deleted_time > 0 || activeFolderSet.has(child.id)) continue;
				activeFolderSet.add(child.id);
				activeQueue.push(child);
			}
		}
		const hasHiddenActiveFolder = subtreeFolders.some(
			folder => !(folder.deleted_time > 0) && !activeFolderSet.has(folder.id),
		);

		// Inspect active non-conflict notes across every folder in the subtree (including trashed branches).
		let hasProtectedNote = false;
		let hasHiddenActiveNote = false;
		let activeNotes = 0;
		for (const folder of subtreeFolders) {
			const folderNotes = await collectCollection(
				`/folders/${folder.id}/notes`,
				SUBTREE_NOTE_FIELDS,
				{ include_deleted: 1 },
				auth,
				signal,
			);
			const inActiveBranch = activeFolderSet.has(folder.id);
			for (const note of folderNotes) {
				if (note.is_conflict !== 0 || note.deleted_time > 0) continue;
				if (note.encryption_applied !== 0 || note.is_locked) {
					hasProtectedNote = true;
				}
				if (inActiveBranch) {
					activeNotes++;
				} else {
					hasHiddenActiveNote = true;
				}
			}
		}

		// Reject protected items (encrypted folders in subtree or encrypted/locked active notes) first.
		if (subtreeFolders.some(folder => folder.encryption_applied !== 0) || hasProtectedNote) {
			throw new ServiceError('notebook_contains_protected_items', { outcomeUnknown: false });
		}
		// Reject active items stranded beneath already-trashed sub-notebooks.
		if (hasHiddenActiveFolder || hasHiddenActiveNote) {
			throw new ServiceError('notebook_trashed_branch_active', { outcomeUnknown: false });
		}

		const activeSubNotebooks = activeFolderSet.size - 1;
		if ((activeNotes > 0 || activeSubNotebooks > 0) && !recursive) {
			throw new ServiceError('notebook_not_empty', {
				outcomeUnknown: false,
				details: { active_notes: activeNotes, active_sub_notebooks: activeSubNotebooks },
			});
		}

		// Folder.batchDelete trashes children before checking folder read-only state; only empty deletes map cleanly.
		const isEmpty = activeNotes === 0 && activeSubNotebooks === 0;
		try {
			await desktop.requestJson('DELETE', `/folders/${id}`, {
				writing: true,
				allowPreCommitErrorMapping: isEmpty,
				auth,
				signal,
			});
		} catch (error) {
			if (isEmpty) rethrowReadOnly(error, 'notebook_read_only');
			throw error;
		}
		return {
			id,
			trashed: true,
			trashed_notes: activeNotes,
			trashed_notebooks: activeFolderSet.size,
		};
	}

	/** Restore one trashed decrypted note (allowing locked metadata-only restore) preserving user_updated_time. */
	async function restoreNote({ id }, auth, signal) {
		assertHexId(id, 'invalid_trash_input');
		let note;
		try {
			note = await desktop.requestJson('GET', `/notes/${id}`, {
				query: { fields: NOTE_RESTORE_FIELDS },
				auth,
				signal,
			});
		} catch (error) {
			if (isNotFound(error)) throw new ServiceError('note_unavailable');
			throw error;
		}
		if (!(note.deleted_time > 0) || note.encryption_applied !== 0) {
			throw new ServiceError('note_unavailable', { outcomeUnknown: false });
		}

		// Never call GET /folders/ when parent_id is empty; fall back to root if parent is missing, trashed, or encrypted.
		let targetParentId = '';
		if (note.parent_id && isHexId(note.parent_id)) {
			try {
				const parent = await desktop.requestJson('GET', `/folders/${note.parent_id}`, {
					query: { fields: 'id,deleted_time,encryption_applied' },
					auth,
					signal,
				});
				if (isActiveDecrypted(parent)) targetParentId = note.parent_id;
			} catch (error) {
				if (!isNotFound(error)) throw error;
			}
		}

		try {
			await desktop.requestJson('PUT', `/notes/${id}`, {
				body: {
					deleted_time: 0,
					parent_id: targetParentId,
					user_updated_time: note.user_updated_time,
				},
				writing: true,
				auth,
				signal,
			});
		} catch (error) {
			rethrowReadOnly(error, 'note_read_only');
		}
		return { id, restored: true, parent_id: targetParentId || null };
	}

	/** Restore a deleted notebook and its deleted subtree top-down after upfront encryption checks. */
	async function restoreNotebook({ id }, auth, signal) {
		assertHexId(id, 'invalid_trash_input');
		const allFolders = await collectCollection('/folders', FOLDER_RESTORE_FIELDS, { include_deleted: 1 }, auth, signal);
		const folderMap = new Map(allFolders.map(folder => [folder.id, folder]));
		const target = folderMap.get(id);
		if (!target || !(target.deleted_time > 0) || target.encryption_applied !== 0) {
			throw new ServiceError('notebook_unavailable', { outcomeUnknown: false });
		}

		const childrenByParent = indexChildrenByParent(allFolders);

		// Collect deleted subtree top-down (BFS ensures each parent is restored before its descendants).
		const deletedFolders = [];
		const visited = new Set([target.id]);
		const queue = [target];
		for (let i = 0; i < queue.length; i++) {
			const current = queue[i];
			deletedFolders.push(current);
			for (const child of childrenByParent.get(current.id) ?? []) {
				if (!(child.deleted_time > 0)) continue;
				if (visited.has(child.id)) {
					throw new ServiceError('notebook_cycle_detected', {
						outcomeUnknown: false,
						message: 'The deleted notebook hierarchy contains a cycle',
					});
				}
				visited.add(child.id);
				queue.push(child);
			}
		}

		if (deletedFolders.some(folder => folder.encryption_applied !== 0)) {
			throw new ServiceError('notebook_contains_protected_items', { outcomeUnknown: false });
		}

		// Read notes only for folders inside the deleted subtree and check encryption upfront.
		const notesToRestore = [];
		for (const folder of deletedFolders) {
			const folderNotes = await collectCollection(
				`/folders/${folder.id}/notes`,
				SUBTREE_RESTORE_NOTE_FIELDS,
				{ include_deleted: 1 },
				auth,
				signal,
			);
			for (const note of folderNotes) {
				if (!(note.deleted_time > 0) || note.is_conflict !== 0) continue;
				if (note.encryption_applied !== 0) {
					throw new ServiceError('notebook_contains_protected_items', { outcomeUnknown: false });
				}
				notesToRestore.push(note);
			}
		}

		let rootParentId = '';
		if (target.parent_id) {
			const parent = folderMap.get(target.parent_id);
			if (isActiveDecrypted(parent)) rootParentId = target.parent_id;
		}

		let hasMutated = false;
		try {
			for (const folder of deletedFolders) {
				const parentId = folder.id === target.id ? rootParentId : folder.parent_id;
				await desktop.requestJson('PUT', `/folders/${folder.id}`, {
					body: { deleted_time: 0, parent_id: parentId },
					writing: true,
					postCommit: hasMutated,
					auth,
					signal,
				});
				hasMutated = true;
			}
			for (const note of notesToRestore) {
				await desktop.requestJson('PUT', `/notes/${note.id}`, {
					body: {
						deleted_time: 0,
						parent_id: note.parent_id,
						user_updated_time: note.user_updated_time,
					},
					writing: true,
					postCommit: hasMutated,
					auth,
					signal,
				});
				hasMutated = true;
			}
		} catch (error) {
			if (!hasMutated) rethrowReadOnly(error, 'notebook_read_only');
			throw new ServiceError('write_outcome_unknown', {
				outcomeUnknown: true,
				cause: error,
				diagnostics: error?.diagnostics,
			});
		}
		return { id, restored: true, parent_id: rootParentId || null };
	}

	// ---- Conflicts ----

	/** List active, decrypted, unlocked conflict notes sorted by updated_time descending. */
	async function listConflicts({ page = 1, limit = 20 } = {}, auth, signal) {
		const paged = pagination({ page, limit });
		const notes = await collectCollection('/notes', CONFLICT_LIST_FIELDS, { include_conflicts: 1 }, auth, signal);
		const conflicts = notes
			.filter(note => note.is_conflict === 1 && !(note.deleted_time > 0) && note.encryption_applied === 0 && !note.is_locked)
			.sort((a, b) => {
				const timeDiff = Number(b.updated_time ?? 0) - Number(a.updated_time ?? 0);
				if (timeDiff !== 0) return timeDiff;
				return compareIdsAsc(a.id, b.id);
			});

		const sliced = slicePage(conflicts, paged.page, paged.limit);
		return {
			conflicts: sliced.items.map(note => ({
				id: note.id,
				title: note.title ?? '',
				conflict_original_id: note.conflict_original_id || null,
				created_time: note.created_time ?? 0,
				updated_time: note.updated_time ?? 0,
			})),
			hasMore: sliced.hasMore,
		};
	}

	/** Read one conflict note and its linked original note with explicit per-side statuses. */
	async function readConflict({ id }, auth, signal) {
		assertHexId(id, 'invalid_conflict_input');
		const conflict = await loadConflictSide(id, auth, signal);
		if (!conflict.row || !conflict.row.is_conflict) {
			throw new ServiceError('conflict_not_found');
		}
		const originalId = conflict.row.conflict_original_id;
		let original;
		if (!originalId) {
			original = { id: null, status: 'unlinked' };
		} else if (!isHexId(originalId)) {
			original = { id: originalId, status: 'missing' };
		} else {
			original = (await loadConflictSide(originalId, auth, signal)).side;
		}
		return { conflict: conflict.side, original };
	}

	return Object.freeze({
		listNotebooks,
		createNotebook,
		updateNotebook,
		listTags,
		createTag,
		renameTag,
		manageTags,
		listTrash,
		moveNoteToTrash,
		moveNotebookToTrash,
		restoreNote,
		restoreNotebook,
		listConflicts,
		readConflict,
	});
}
