import { ServiceError, pagination, requireValue } from './errors.mjs';
import { requestDiagnostics, withDiagnostics } from './diagnostics.mjs';

/** Recognize plain JSON records returned by the fixed headless API. */
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Validate a native Joplin note or notebook identifier. */
const nativeId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
/** The native API uses an empty parent id for an item at the notebook root. */
const nativeParentId = value => value === '' || nativeId(value);
/** Fixed safe messages for documented Trash action failures. */
const knownCoreErrors = new Map([
	['invalid_trash_input', 'The Trash request is invalid.'],
	['trash_item_not_found', 'The requested Trash item was not found.'],
	['trash_item_not_deleted', 'The requested item is no longer in the Trash.'],
	['note_unavailable', 'The note is not available.'],
	['note_read_only', 'The note is read-only.'],
	['notebook_unavailable', 'The notebook is not available.'],
	['notebook_contains_protected_items', 'The notebook contains encrypted or locked items and cannot be moved to Trash.'],
	['notebook_trashed_branch_active', 'The notebook contains active items inside an already-trashed sub-notebook and cannot be moved to Trash.'],
	['notebook_not_empty', 'The notebook contains active notes or sub-notebooks. Confirm that the entire subtree should move to Trash before calling again with recursive: true.'],
	['notebook_read_only', 'The notebook or a descendant item is read-only.'],
]);
/** Allowed pre-mutation error codes per fixed Trash action. */
const actionErrorCodes = {
	listTrash: new Set(['invalid_trash_input']),
	trashNote: new Set(['invalid_trash_input', 'note_unavailable', 'note_read_only']),
	trashNotebook: new Set([
		'invalid_trash_input',
		'notebook_unavailable',
		'notebook_contains_protected_items',
		'notebook_trashed_branch_active',
		'notebook_not_empty',
		'notebook_read_only',
	]),
	restoreNote: new Set(['invalid_trash_input', 'trash_item_not_found', 'trash_item_not_deleted']),
	restoreNotebook: new Set(['invalid_trash_input', 'trash_item_not_found', 'trash_item_not_deleted']),
};

/** Validate and allowlist one note or notebook from the Trash page. */
function trashItem(data) {
	requireValue(record(data) && nativeId(data.id)
		&& (data.type === 'note' || data.type === 'notebook')
		&& typeof data.title === 'string'
		&& nativeParentId(data.parent_id)
		&& Number.isSafeInteger(data.deleted_time) && data.deleted_time > 0
		&& Number.isSafeInteger(data.updated_time) && data.updated_time >= 0
		&& (data.type !== 'note' || data.is_conflict === 0 || data.is_conflict === 1), 'invalid_backend_response');
	return {
		id: data.id,
		type: data.type,
		title: data.title,
		parent_id: data.parent_id,
		deleted_time: data.deleted_time,
		updated_time: data.updated_time,
		...(data.type === 'note' ? { is_conflict: data.is_conflict } : {}),
	};
}

/** Validate optional non-negative active descendant counts on notebook_not_empty failures. */
function notebookNotEmptyDetails(details) {
	if (!record(details)) return undefined;
	if (!Number.isSafeInteger(details.active_notes) || details.active_notes < 0) return undefined;
	if (!Number.isSafeInteger(details.active_sub_notebooks) || details.active_sub_notebooks < 0) return undefined;
	return {
		active_notes: details.active_notes,
		active_sub_notebooks: details.active_sub_notebooks,
	};
}

/** Translate only documented native failures that certify no write was applied. */
function actionResult(data, writing, allowedCodes) {
	if (!record(data) || !Object.hasOwn(data, 'error')) return data;
	const failure = data.error;
	if (record(failure) && failure.applied === false && typeof failure.message === 'string'
		&& allowedCodes.has(failure.code) && knownCoreErrors.has(failure.code)) {
		const details = failure.code === 'notebook_not_empty' ? notebookNotEmptyDetails(failure.details) : undefined;
		throw new ServiceError(failure.code, false, knownCoreErrors.get(failure.code), details ? { details } : undefined);
	}
	if (writing) throw new ServiceError('write_outcome_unknown', true);
	throw new ServiceError('invalid_backend_response');
}

/** Fixed-action client for inspecting, moving to, and restoring items in the native Joplin Trash. */
export function createTrashClient(request) {
	requireValue(typeof request === 'function');
	const post = (action, values, signal, writeOperation = false) => request(
		'services/headless', {}, 'POST', { ...values, action }, signal, { writeOperation },
	);
	/** Map HTTP 404 on fixed Trash write actions to backend_request_failed so version skew is never mistaken for a missing item. */
	async function postTrashWrite(action, values, signal, startedAt) {
		try {
			return await post(action, values, signal, true);
		} catch (error) {
			// Missing items return HTTP 200 with an error envelope; 404 here signals core/adapter version skew.
			if (error instanceof ServiceError && error.code === 'not_found') {
				throw new ServiceError('backend_request_failed', false, undefined, {
					cause: error,
					diagnostics: error.diagnostics ?? requestDiagnostics({
						method: 'POST', path: 'services/headless', operation: action,
						elapsedMs: Date.now() - startedAt, status: 404, stage: 'http_response',
					}),
				});
			}
			throw error;
		}
	}
	/** Keep native action failures recognizable while adding fixed validation context. */
	function validatedActionResult(response, action, writing, startedAt) {
		try { return actionResult(response, writing, actionErrorCodes[action]); }
		catch (error) {
			if (!(error instanceof ServiceError)) throw error;
			throw withDiagnostics(error, requestDiagnostics({
				method: 'POST', path: 'services/headless', operation: action,
				elapsedMs: Date.now() - startedAt, stage: 'validation',
			}));
		}
	}

	return Object.freeze({
		/** List one page of native deleted notes and notebooks. */
		async listTrash(input = {}, signal) {
			requireValue(record(input) && Object.keys(input).every(key => ['page', 'limit'].includes(key)), 'invalid_trash_input');
			let page;
			try { page = pagination({ page: input.page, limit: input.limit ?? 20 }); }
			catch { throw new ServiceError('invalid_trash_input'); }
			const startedAt = Date.now();
			const response = await post('listTrash', page, signal);
			const data = validatedActionResult(response, 'listTrash', false, startedAt);
			try {
				requireValue(record(data) && Array.isArray(data.items) && typeof data.hasMore === 'boolean', 'invalid_backend_response');
				return { items: data.items.map(trashItem), hasMore: data.hasMore };
			} catch (error) {
				throw withDiagnostics(error, requestDiagnostics({
					method: 'POST', path: 'services/headless', operation: 'listTrash',
					elapsedMs: Date.now() - startedAt, stage: 'validation',
				}));
			}
		},
		/** Move an eligible active note to native Joplin Trash. */
		async trashNote(input, signal) {
			requireValue(record(input) && Object.keys(input).length === 1 && Object.hasOwn(input, 'id') && nativeId(input.id), 'invalid_trash_input');
			const id = input.id;
			const startedAt = Date.now();
			const response = await postTrashWrite('trashNote', { id }, signal, startedAt);
			const data = validatedActionResult(response, 'trashNote', true, startedAt);
			try {
				requireValue(record(data) && data.id === id && data.trashed === true, 'invalid_backend_response');
				return { id: data.id, trashed: true };
			} catch (error) {
				throw new ServiceError('write_outcome_unknown', true, undefined, {
					cause: error,
					diagnostics: requestDiagnostics({
						method: 'POST', path: 'services/headless', operation: 'trashNote',
						elapsedMs: Date.now() - startedAt, stage: 'validation',
					}),
				});
			}
		},
		/** Move an active notebook (and optionally its active subtree) to native Joplin Trash. */
		async trashNotebook(input, signal) {
			requireValue(record(input) && Object.keys(input).every(key => ['id', 'recursive'].includes(key))
				&& Object.hasOwn(input, 'id') && nativeId(input.id)
				&& (input.recursive === undefined || typeof input.recursive === 'boolean'), 'invalid_trash_input');
			const id = input.id;
			const recursive = input.recursive;
			const startedAt = Date.now();
			const response = await postTrashWrite('trashNotebook', { id, ...(recursive === undefined ? {} : { recursive }) }, signal, startedAt);
			const data = validatedActionResult(response, 'trashNotebook', true, startedAt);
			try {
				requireValue(record(data) && data.id === id && data.trashed === true
					&& Number.isSafeInteger(data.trashed_notes) && data.trashed_notes >= 0
					&& Number.isSafeInteger(data.trashed_notebooks) && data.trashed_notebooks >= 1, 'invalid_backend_response');
				return {
					id: data.id,
					trashed: true,
					trashed_notes: data.trashed_notes,
					trashed_notebooks: data.trashed_notebooks,
				};
			} catch (error) {
				throw new ServiceError('write_outcome_unknown', true, undefined, {
					cause: error,
					diagnostics: requestDiagnostics({
						method: 'POST', path: 'services/headless', operation: 'trashNotebook',
						elapsedMs: Date.now() - startedAt, stage: 'validation',
					}),
				});
			}
		},
		/** Restore one deleted note and return its resulting notebook parent. */
		async restoreNote(input, signal) {
			return restoreItem('restoreNote', input, signal);
		},
		/** Restore one deleted notebook and its descendant notebooks and notes. */
		async restoreNotebook(input, signal) {
			return restoreItem('restoreNotebook', input, signal);
		},
	});

	/** Restore one item through its fixed action and preserve uncertain write outcomes. */
	async function restoreItem(action, input, signal) {
		requireValue(record(input) && Object.keys(input).length === 1 && Object.hasOwn(input, 'id') && nativeId(input.id), 'invalid_trash_input');
		const id = input.id;
		const startedAt = Date.now();
		const response = await post(action, { id }, signal, true);
		const data = validatedActionResult(response, action, true, startedAt);
		try {
			requireValue(record(data) && data.id === id && nativeParentId(data.parent_id) && data.restored === true, 'invalid_backend_response');
			return { id: data.id, parent_id: data.parent_id, restored: true };
		} catch (error) {
			throw new ServiceError('write_outcome_unknown', true, undefined, {
				cause: error,
				diagnostics: requestDiagnostics({
					method: 'POST', path: 'services/headless', operation: action,
					elapsedMs: Date.now() - startedAt, stage: 'validation',
				}),
			});
		}
	}
}
