import { createHash } from 'node:crypto';
import {
	ServiceError,
	assertNoNullBytes,
	assertValidOptionalTitle,
	assertValidTitle,
	isHexId,
	pagination,
	requireValue,
} from '../errors.mjs';
import { bodyMetadata, makePreview, makeSnippet, searchSection } from './markdown.mjs';
import { applyBodyPatch, parsePatch } from './patch.mjs';

/** Comma-separated note fields requested for reads, lists, searches, and updates. */
export const NOTE_FIELDS = [
	'id',
	'parent_id',
	'title',
	'body',
	'created_time',
	'updated_time',
	'user_updated_time',
	'is_todo',
	'todo_due',
	'todo_completed',
	'source',
	'source_application',
	'source_url',
	'markup_language',
	'encryption_applied',
	'deleted_time',
	'is_locked',
	'is_conflict',
	'share_id',
].join(',');

/** Minimal note fields used to post-filter semantic search results for eligibility. */
export const NOTE_ELIGIBILITY_FIELDS = 'id,encryption_applied,is_locked,deleted_time,is_conflict';

const FOLDER_CHECK_FIELDS = 'id,title,parent_id,encryption_applied,deleted_time,share_id';

/**
 * Return true when a note is decrypted, active (not trashed), unlocked, and not a conflict copy.
 * @param {object | null | undefined} note
 * @returns {boolean}
 */
export function isEligibleNote(note) {
	return Boolean(
		note
		&& note.encryption_applied === 0
		&& !note.deleted_time
		&& !note.is_locked
		&& !note.is_conflict,
	);
}

/**
 * Compute the deterministic `v1:` SHA-256 fingerprint over all tracked mutable note fields.
 * Excludes timestamps and tags so metadata-preserving no-ops and tag edits keep the same token.
 * @param {object} note
 * @returns {string}
 */
export function noteFingerprint(note) {
	const serialized = JSON.stringify([
		note.title ?? '',
		note.body ?? '',
		note.parent_id ?? '',
		note.is_todo ? 1 : 0,
		Number(note.todo_due ?? 0),
		Number(note.todo_completed ?? 0),
		Number(note.markup_language ?? 1),
		note.source_url ?? '',
	]);
	return `v1:${createHash('sha256').update(serialized, 'utf8').digest('hex')}`;
}

/** Assert a folder exists, is decrypted, and is not in Trash. */
async function assertActiveNotebook(desktop, notebookId, auth, signal) {
	let folder;
	try {
		folder = await desktop.requestJson('GET', `/folders/${notebookId}`, {
			query: { fields: FOLDER_CHECK_FIELDS },
			auth,
			signal,
		});
	} catch (error) {
		if (error instanceof ServiceError && error.code === 'not_found') {
			throw new ServiceError('notebook_unavailable', { outcomeUnknown: false, cause: error, diagnostics: error.diagnostics });
		}
		throw error;
	}
	if (!folder || folder.encryption_applied !== 0 || folder.deleted_time) {
		throw new ServiceError('notebook_unavailable', { outcomeUnknown: false });
	}
	return folder;
}

/** Fetch a live note and verify it is readable (decrypted, unlocked, active, non-conflict). */
async function loadEligibleNote(desktop, id, auth, signal) {
	let note;
	try {
		note = await desktop.requestJson('GET', `/notes/${id}`, {
			query: { fields: NOTE_FIELDS },
			auth,
			signal,
		});
	} catch (error) {
		if (error instanceof ServiceError && error.code === 'not_found') {
			throw new ServiceError('note_unavailable', { outcomeUnknown: false, cause: error, diagnostics: error.diagnostics });
		}
		throw error;
	}
	if (!isEligibleNote(note)) {
		throw new ServiceError('note_unavailable', { outcomeUnknown: false });
	}
	return note;
}

/** Format a list_notes row with preview metadata and normalized root notebook_id. */
function formatNoteSummary(note) {
	const body = note.body ?? '';
	const { preview, bodyTruncated } = makePreview(body);
	return {
		id: note.id,
		title: note.title ?? '',
		notebook_id: note.parent_id || null,
		parent_id: note.parent_id || null,
		created_time: note.created_time ?? 0,
		updated_time: note.updated_time ?? 0,
		is_todo: note.is_todo ? 1 : 0,
		todo_due: Number(note.todo_due ?? 0),
		todo_completed: Number(note.todo_completed ?? 0),
		source_url: note.source_url ?? '',
		source: note.source ?? '',
		source_application: note.source_application ?? '',
		markup_language: Number(note.markup_language ?? 1),
		preview,
		body_length: body.length,
		body_truncated: bodyTruncated,
	};
}

/** Validate a replace_text edit object before performing any Desktop I/O. */
function validateReplaceText(replaceText) {
	if (
		!replaceText
		|| typeof replaceText !== 'object'
		|| Array.isArray(replaceText)
		|| typeof replaceText.find !== 'string'
		|| typeof replaceText.replace !== 'string'
	) {
		throw new ServiceError('invalid_note_input', { outcomeUnknown: false });
	}
	if (replaceText.find.length === 0) {
		throw new ServiceError('replace_text_empty_find', { outcomeUnknown: false });
	}
	assertNoNullBytes(replaceText.find);
	assertNoNullBytes(replaceText.replace);
}

/** Replace one unique literal occurrence of find with replace in text. */
function applyReplaceText(text, { find, replace }) {
	const start = text.indexOf(find);
	if (start < 0) {
		throw new ServiceError('replace_text_not_found', { outcomeUnknown: false });
	}
	if (text.indexOf(find, start + 1) >= 0) {
		throw new ServiceError('replace_text_ambiguous', { outcomeUnknown: false });
	}
	return text.slice(0, start) + replace + text.slice(start + find.length);
}

/**
 * Create the notes domain backed by the standalone Joplin Desktop HTTP client.
 * @param {ReturnType<import('../desktop/client.mjs').createDesktopClient>} desktop
 */
export function createNotesDomain(desktop) {
	/**
	 * List eligible notes globally or within one active notebook without shifting page/limit.
	 * Client-side filtering drops conflicts returned by `GET /folders/:id/notes`.
	 * @param {{notebookId?: string | null, page?: number, limit?: number}} [input]
	 * @param {{token: string, tokenDigest?: string}} auth
	 * @param {AbortSignal} [signal]
	 */
	async function listNotes({ notebookId, page = 1, limit = 20 } = {}, auth, signal) {
		const paging = pagination({ page, limit });
		let pathname = '/notes';
		if (notebookId !== undefined && notebookId !== null) {
			requireValue(isHexId(notebookId), 'invalid_note_input');
			await assertActiveNotebook(desktop, notebookId, auth, signal);
			pathname = `/folders/${notebookId}/notes`;
		}
		const result = await desktop.requestJson('GET', pathname, {
			query: {
				page: paging.page,
				limit: paging.limit,
				order_by: 'id',
				order_dir: 'ASC',
				fields: NOTE_FIELDS,
			},
			auth,
			signal,
		});
		requireValue(
			result && typeof result === 'object' && Array.isArray(result.items) && typeof result.has_more === 'boolean',
			'invalid_backend_response',
		);
		const notes = result.items.filter(isEligibleNote).map(formatNoteSummary);
		return { notes, hasMore: result.has_more };
	}

	/**
	 * Search notes via Desktop `GET /search`, filtering ineligible rows client-side.
	 * @param {{query: string, page?: number, limit?: number}} input
	 * @param {{token: string, tokenDigest?: string}} auth
	 * @param {AbortSignal} [signal]
	 */
	async function searchNotes({ query, page = 1, limit = 20 } = {}, auth, signal) {
		if (typeof query !== 'string' || !query.trim()) {
			throw new ServiceError('invalid_query', { outcomeUnknown: false });
		}
		const paging = pagination({ page, limit });
		const result = await desktop.requestJson('GET', '/search', {
			query: {
				query,
				type: 'note',
				page: paging.page,
				limit: paging.limit,
				fields: NOTE_FIELDS,
			},
			auth,
			signal,
		});
		requireValue(
			result && typeof result === 'object' && Array.isArray(result.items) && typeof result.has_more === 'boolean',
			'invalid_backend_response',
		);
		const results = result.items.filter(isEligibleNote).map(note => {
			const body = note.body ?? '';
			return {
				id: note.id,
				title: note.title ?? '',
				notebook_id: note.parent_id || null,
				updated_time: note.updated_time ?? 0,
				snippet: makeSnippet(body, query),
				body_length: body.length,
				...searchSection(note, query),
			};
		});
		return { results, hasMore: result.has_more };
	}

	/**
	 * Proxy semantic search to Desktop `POST /mcp` and post-filter chunks against live note eligibility.
	 * Guards against plaintext leakage during Desktop's asynchronous embedding index lag.
	 * @param {{query: string, notebookId?: string, tagId?: string, relevance?: string}} input
	 * @param {{token: string, tokenDigest?: string}} auth
	 * @param {AbortSignal} [signal]
	 */
	async function semanticSearchNotes({ query, notebookId, tagId, relevance = 'normal' } = {}, auth, signal) {
		if (typeof query !== 'string' || !query.trim()) {
			throw new ServiceError('invalid_query', { outcomeUnknown: false });
		}
		if (notebookId && tagId) {
			throw new ServiceError('invalid_tool_arguments', {
				outcomeUnknown: false,
				message: 'Pass either "notebook_id" or "tag_id"',
			});
		}
		const response = await desktop.callSemanticSearch({
			query,
			...(notebookId ? { notebook_id: notebookId } : {}),
			...(tagId ? { tag_id: tagId } : {}),
			relevance,
		}, auth, signal);

		const normalizedRows = response.results.map(row => ({
			...row,
			notebook_id: row.notebook_id || null,
		}));
		const uniqueNoteIds = [...new Set(normalizedRows.map(row => row.note_id).filter(Boolean))];
		const eligibleIds = new Set();

		await Promise.all(uniqueNoteIds.map(async noteId => {
			try {
				const note = await desktop.requestJson('GET', `/notes/${noteId}`, {
					query: { fields: NOTE_ELIGIBILITY_FIELDS },
					auth,
					signal,
				});
				if (isEligibleNote(note)) eligibleIds.add(noteId);
			} catch (error) {
				if (error instanceof ServiceError && error.code === 'not_found') return;
				throw error;
			}
		}));

		const filtered = normalizedRows.filter(row => eligibleIds.has(row.note_id));
		return { results: filtered, total: filtered.length };
	}

	/**
	 * Read one eligible note with its notebook title, readable tag titles, and concurrency fingerprint.
	 * @param {{id: string}} input
	 * @param {{token: string, tokenDigest?: string}} auth
	 * @param {AbortSignal} [signal]
	 */
	async function readNote({ id } = {}, auth, signal) {
		requireValue(isHexId(id), 'invalid_note_input');
		const note = await loadEligibleNote(desktop, id, auth, signal);

		let notebookTitle = null;
		if (note.parent_id) {
			try {
				const folder = await desktop.requestJson('GET', `/folders/${note.parent_id}`, {
					query: { fields: 'id,title,encryption_applied,deleted_time' },
					auth,
					signal,
				});
				if (folder && folder.encryption_applied === 0 && !folder.deleted_time) {
					notebookTitle = folder.title ?? '';
				}
			} catch (error) {
				if (!(error instanceof ServiceError && error.code === 'not_found')) throw error;
			}
		}

		const tagRows = await desktop.collectAllPages(
			page => desktop.requestJson('GET', `/notes/${id}/tags`, {
				query: { page, limit: 100, fields: 'id,title,encryption_applied' },
				auth,
				signal,
			}),
			{ signal },
		);
		const tags = tagRows
			.filter(tag => tag && tag.encryption_applied === 0)
			.map(tag => tag.title);

		return {
			note,
			notebook_id: note.parent_id || null,
			notebook_title: notebookTitle,
			tags,
			note_fingerprint: noteFingerprint(note),
		};
	}

	/**
	 * Create a Markdown note using pre-validated two-step writes so `POST /notes` never downloads external images
	 * and invalid bodies never leave orphan empty notes behind.
	 * @param {{title: string, notebookId: string, body?: string, isTodo?: boolean, todoDue?: number, sourceUrl?: string}} input
	 * @param {{token: string, tokenDigest?: string}} auth
	 * @param {AbortSignal} [signal]
	 */
	async function createNote({ title, notebookId, body = '', isTodo, todoDue, sourceUrl } = {}, auth, signal) {
		// Pre-validate every field before step 1 commits so step 2 cannot fail on local validation errors.
		assertValidTitle(title);
		requireValue(isHexId(notebookId), 'invalid_note_input');
		assertNoNullBytes(body);
		if (sourceUrl !== undefined) assertNoNullBytes(sourceUrl);
		if (isTodo !== undefined && typeof isTodo !== 'boolean') {
			throw new ServiceError('invalid_note_input', { outcomeUnknown: false });
		}
		if (todoDue !== undefined && !Number.isSafeInteger(todoDue)) {
			throw new ServiceError('invalid_note_input', { outcomeUnknown: false });
		}

		await assertActiveNotebook(desktop, notebookId, auth, signal);

		const createPayload = {
			title,
			body: '',
			parent_id: notebookId,
			is_todo: isTodo ? 1 : 0,
			todo_due: todoDue ?? 0,
			source_url: sourceUrl ?? '',
			markup_language: 1,
		};

		// Step 1: create note shell with empty body to bypass external-image downloading in POST /notes.
		let created;
		try {
			created = await desktop.requestJson('POST', '/notes', {
				body: createPayload,
				writing: true,
				auth,
				signal,
			});
		} catch (error) {
			if (error instanceof ServiceError && error.code === 'read_only_item') {
				throw new ServiceError('notebook_read_only', {
					outcomeUnknown: false,
					cause: error,
					diagnostics: error.diagnostics,
				});
			}
			throw error;
		}
		if (!created || typeof created !== 'object' || !isHexId(created.id)) {
			throw new ServiceError('write_outcome_unknown', { outcomeUnknown: true });
		}

		// Step 2: save non-empty body post-commit; any failure leaves an uncertain state.
		let finalResponse = created;
		if (body !== '') {
			try {
				finalResponse = await desktop.requestJson('PUT', `/notes/${created.id}`, {
					body: { body },
					writing: true,
					postCommit: true,
					auth,
					signal,
				});
			} catch (error) {
				throw new ServiceError('write_outcome_unknown', {
					outcomeUnknown: true,
					cause: error,
					diagnostics: error instanceof ServiceError ? error.diagnostics : undefined,
				});
			}
			if (!finalResponse || typeof finalResponse !== 'object') {
				throw new ServiceError('write_outcome_unknown', { outcomeUnknown: true });
			}
		}

		// Fill omitted POST /notes defaults so empty-body fingerprints match a subsequent readNote call.
		const normalizedNote = {
			title: finalResponse.title ?? createPayload.title,
			body,
			parent_id: finalResponse.parent_id ?? createPayload.parent_id,
			is_todo: finalResponse.is_todo ?? createPayload.is_todo,
			todo_due: finalResponse.todo_due ?? createPayload.todo_due,
			todo_completed: finalResponse.todo_completed ?? 0,
			markup_language: finalResponse.markup_language ?? createPayload.markup_language,
			source_url: finalResponse.source_url ?? createPayload.source_url,
		};

		return {
			id: created.id,
			title: normalizedNote.title,
			notebook_id: normalizedNote.parent_id || null,
			updated_time: finalResponse.updated_time ?? created.updated_time,
			note_fingerprint: noteFingerprint(normalizedNote),
			...bodyMetadata(body),
		};
	}

	/**
	 * Perform a best-effort fingerprint-guarded update with optional patch/replace edits, to-do reset rules,
	 * `share_id` propagation on notebook moves, and no-op PUT skipping.
	 * @param {object} input
	 * @param {{token: string, tokenDigest?: string}} auth
	 * @param {AbortSignal} [signal]
	 */
	async function updateNote({
		id,
		baseFingerprint,
		title,
		body,
		bodyPatch,
		replaceText,
		notebookId,
		isTodo,
		todoDue,
		todoCompleted,
		sourceUrl,
	} = {}, auth, signal) {
		requireValue(isHexId(id), 'invalid_note_input');
		requireValue(typeof baseFingerprint === 'string' && baseFingerprint.length > 0, 'invalid_note_input');

		const bodyModeCount = [body !== undefined, bodyPatch !== undefined, replaceText !== undefined]
			.filter(Boolean).length;
		if (bodyModeCount > 1) {
			throw new ServiceError('note_body_mode_conflict', { outcomeUnknown: false });
		}
		const hasBodyEdit = bodyModeCount === 1;

		// Pre-validate local input constraints before issuing any network requests.
		if (title !== undefined) assertValidOptionalTitle(title);
		if (body !== undefined) assertNoNullBytes(body);
		if (bodyPatch !== undefined) {
			assertNoNullBytes(bodyPatch);
			parsePatch(bodyPatch);
		}
		if (replaceText !== undefined) validateReplaceText(replaceText);
		if (notebookId !== undefined) requireValue(isHexId(notebookId), 'invalid_note_input');
		if (isTodo !== undefined && typeof isTodo !== 'boolean') {
			throw new ServiceError('invalid_note_input', { outcomeUnknown: false });
		}
		if (todoDue !== undefined && !Number.isSafeInteger(todoDue)) {
			throw new ServiceError('invalid_note_input', { outcomeUnknown: false });
		}
		if (todoCompleted !== undefined && typeof todoCompleted !== 'boolean') {
			throw new ServiceError('invalid_note_input', { outcomeUnknown: false });
		}
		if (sourceUrl !== undefined) assertNoNullBytes(sourceUrl);

		// Stage 1: load live snapshot and verify best-effort concurrency fingerprint.
		const live = await loadEligibleNote(desktop, id, auth, signal);
		const liveFingerprint = noteFingerprint(live);
		if (liveFingerprint !== baseFingerprint) {
			throw new ServiceError('note_conflict', {
				outcomeUnknown: false,
				message: 'The note changed after it was read.',
			});
		}

		// Stage 2: compute minimal mutated fields against live state.
		const mutation = {};
		if (title !== undefined && title !== live.title) mutation.title = title;

		if (hasBodyEdit) {
			const currentBody = live.body ?? '';
			let nextBody;
			if (body !== undefined) {
				nextBody = body;
			} else if (bodyPatch !== undefined) {
				nextBody = applyBodyPatch(currentBody, bodyPatch);
			} else {
				nextBody = applyReplaceText(currentBody, replaceText);
			}
			if (nextBody !== currentBody) mutation.body = nextBody;
		}

		if (notebookId !== undefined) {
			const targetFolder = await assertActiveNotebook(desktop, notebookId, auth, signal);
			if (notebookId !== (live.parent_id ?? '')) {
				mutation.parent_id = targetFolder.id;
				// Propagate share_id to match native Note.moveToFolder behavior over stock REST PUT.
				mutation.share_id = targetFolder.share_id ?? '';
			}
		}

		const currentIsTodo = live.is_todo ? 1 : 0;
		const currentTodoDue = Number(live.todo_due ?? 0);
		const currentTodoCompleted = Number(live.todo_completed ?? 0);
		let effectiveTodoCompleted = currentTodoCompleted;
		if (isTodo !== undefined) {
			const targetIsTodo = isTodo ? 1 : 0;
			if (targetIsTodo !== currentIsTodo) {
				// Switching note type clears prior due/completion values before applying explicit overrides.
				mutation.is_todo = targetIsTodo;
				mutation.todo_due = 0;
				mutation.todo_completed = 0;
				effectiveTodoCompleted = 0;
			}
		}
		if (todoDue !== undefined) {
			if (todoDue !== currentTodoDue || Object.hasOwn(mutation, 'todo_due')) {
				mutation.todo_due = todoDue;
			}
		}
		if (todoCompleted !== undefined) {
			const targetCompleted = todoCompleted ? (effectiveTodoCompleted || Date.now()) : 0;
			if (targetCompleted !== currentTodoCompleted || Object.hasOwn(mutation, 'todo_completed')) {
				mutation.todo_completed = targetCompleted;
			}
		}
		if (sourceUrl !== undefined && sourceUrl !== (live.source_url ?? '')) {
			mutation.source_url = sourceUrl;
		}

		// Stage 3: skip PUT when projected tracked state matches live fingerprint.
		const projectedNote = { ...live, ...mutation };
		const nextFingerprint = noteFingerprint(projectedNote);
		if (nextFingerprint === liveFingerprint) {
			return {
				id,
				updated_time: live.updated_time,
				note_fingerprint: liveFingerprint,
				previous_fingerprint: liveFingerprint,
				changed: false,
				...(hasBodyEdit ? bodyMetadata(live.body ?? '') : {}),
			};
		}

		let updated;
		try {
			updated = await desktop.requestJson('PUT', `/notes/${id}`, {
				body: mutation,
				writing: true,
				auth,
				signal,
			});
		} catch (error) {
			if (error instanceof ServiceError && error.code === 'read_only_item') {
				throw new ServiceError('note_read_only', {
					outcomeUnknown: false,
					cause: error,
					diagnostics: error.diagnostics,
				});
			}
			if (error instanceof ServiceError && error.code === 'forbidden') {
				throw new ServiceError('note_unavailable', {
					outcomeUnknown: false,
					cause: error,
					diagnostics: error.diagnostics,
				});
			}
			throw error;
		}

		if (!updated || typeof updated !== 'object') {
			throw new ServiceError('write_outcome_unknown', { outcomeUnknown: true });
		}

		return {
			id,
			updated_time: updated.updated_time ?? live.updated_time,
			note_fingerprint: nextFingerprint,
			previous_fingerprint: liveFingerprint,
			changed: true,
			...(hasBodyEdit ? bodyMetadata(projectedNote.body ?? '') : {}),
		};
	}

	return Object.freeze({
		listNotes,
		searchNotes,
		semanticSearchNotes,
		readNote,
		createNote,
		updateNote,
	});
}
