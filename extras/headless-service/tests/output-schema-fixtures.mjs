import { ServiceError } from '../index.mjs';
import { createMcpSession } from '../mcp.mjs';

export const accountId = 'alice';
export const noteId = 'a'.repeat(32);
export const notebookId = 'b'.repeat(32);
export const revisionId = 'c'.repeat(32);
export const tagId = 'd'.repeat(32);
export const resourceId = 'e'.repeat(32);
export const conflictId = 'f'.repeat(32);

const note = {
	id: noteId, accountId, parent_id: '', title: 'A note', body: 'Body 🔧',
	created_time: 1, updated_time: 2, is_todo: 1, todo_completed: 0,
	markup_language: 1, encryption_applied: 0, deleted_time: 0, is_locked: 0,
};
const attachment = {
	id: resourceId, accountId, filename: 'diagram.png', title: 'Diagram', mime: 'image/png',
	file_extension: 'png', size: 2, created_time: 1, updated_time: 2,
	encryption_applied: 0, encryption_blob_encrypted: 0, is_locked: 0,
};

const sampleArguments = {
	get_status: {},
	get_storage_summary: {},
	list_notebooks: {},
	list_tags: {},
	list_notes: {},
	search_notes: { query: 'Body', mode: 'keyword' },
	semantic_search_notes: { query: 'meaning' },
	grep_notes: { pattern: 'Body', note_ids: [noteId], page: 1, limit: 5 },
	read_note: { id: noteId },
	create_note: { title: 'Created', notebook_id: notebookId },
	update_note: { id: noteId, base_revision_id: revisionId, body: 'Updated' },
	create_notebook: { title: 'Top-level', parent_id: null },
	manage_tags: { note_id: noteId, add: ['idea'] },
	list_revisions: { note_ids: [noteId] },
	read_note_revision: { note_id: noteId, revision_id: revisionId },
	compare_note_revisions: { note_id: noteId, from_revision_id: revisionId },
	list_conflicts: {},
	read_conflict: { id: conflictId },
	update_notebook: { id: notebookId, title: 'Renamed', parent_id: null },
	create_tag: { title: 'idea' },
	rename_tag: { id: tagId, title: 'inspiration' },
	list_note_attachments: { note_id: noteId },
	list_trash: {},
	move_note_to_trash: { id: noteId },
	move_notebook_to_trash: { id: notebookId },
	restore_note: { id: noteId },
	restore_notebook: { id: notebookId },
	read_attachment: { id: resourceId },
	create_attachment: { filename: 'new.bin', content_base64: 'AQI=' },
	update_attachment: { id: resourceId, title: 'Updated diagram' },
	list_attachment_notes: { id: resourceId },
};

/** Return native attachment metadata, including bytes only for attachment reads. */
function attachmentResult(contentBase64) {
	return { ...attachment, ...(contentBase64 === undefined ? {} : { contentBase64 }) };
}

/** Build the same MCP runner used by both protocol versions around a fixed service fixture. */
export function createOutputSchemaTestSession({ allowWrites = true } = {}) {
	const service = {
		async status() {
			return {
				accountId, accountEmail: 'alice@example.test', semantic: { state: 'unavailable', reason: 'not_implemented' },
				observedAt: 3, serviceStartedAt: 1,
				sync: { running: false, pending: false, kind: null, lastPeriodicFullSync: null, report: null },
				decryption: { state: 'idle', batch: null, missingMasterKey: false, disabledItemCount: 0 },
			};
		},
		async storageSummary() {
			return {
				notes: { count: 1, bytes: 12 },
				revisions: { count: 2, bytes: 24 },
				attachments: { count: 1, bytes: 2 },
				trash: { notes_count: 1, notebooks_count: 1, bytes: 8 },
				conflicts: { count: 1, bytes: 9 },
				disk: {
					total_bytes: 8192,
					database_bytes: 4096,
					resources_bytes: 1024,
					semantic_index_bytes: null,
					other_profile_bytes: 3072,
				},
				notebooks: [{
					id: notebookId,
					title: 'Notes',
					parent_id: null,
					notes_count: 1,
					notes_bytes: 12,
					revisions_bytes: 24,
				}],
			};
		},
		async listAllNotebooks() {
			return { accountId, notebooks: [{ id: notebookId, title: 'Notes', parent_id: '', note_count: 1 }] };
		},
		async listTags() { return { tags: [{ id: tagId, title: 'idea' }] }; },
		async listNotes() { return { items: [note], hasMore: false }; },
		async search({ mode = 'keyword', notebookId } = {}) {
			const hybridFields = mode === 'hybrid' ? {
				provenance: mode, score: 0.875, semanticExcerpt: 'Body 🔧',
				chunk: { ordinal: 0, start: 0, end: 8, offsetUnit: 'utf8-byte' },
			} : {};
			return {
				accountId, requestedMode: mode, executedMode: mode,
				...(notebookId === undefined ? {} : { notebookId }),
				semantic: mode === 'keyword' ? { state: 'unavailable', reason: 'not_implemented' } : { state: 'ready' },
				items: [{ ...note, body: 'Body 🔧', ...hybridFields }], hasMore: false, total: 1,
			};
		},
		async semanticSearchNotes() {
			return {
				items: [{
					noteId, title: note.title, notebookId: '',
					chunkIndex: 2, chunkText: 'The complete matching source chunk.', score: 0.87654,
				}],
				total: 1,
			};
		},
		async grepNotes() {
			return {
				accountId: 'root',
				items: [{
					note_id: noteId, title: note.title, notebook_id: notebookId, revision_id: revisionId,
					line_number: 1, text: 'Body 🔧', truncated: false, line_length: 'Body 🔧'.length,
					context_before: [], context_after: [],
				}],
				page: 1, limit: 5, hasMore: false,
			};
		},
		async readNoteWithRevision(id) {
			if (id === 'f'.repeat(32)) throw new ServiceError('note_unavailable');
			return { ...note, revision_id: revisionId, previous_revision_id: null, changed: false };
		},
		async updateNoteWithRevision(_id, changes) {
			return { ...note, body: changes.body ?? note.body, updated_time: 4, revision_id: '1'.repeat(32), previous_revision_id: revisionId, changed: true };
		},
		async createNoteWithRevision(input) {
			return {
				...note, id: '2'.repeat(32), title: input.title,
				parent_id: input.notebook_id,
				notebook_id: input.notebook_id,
				body: input.body ?? '', updated_time: 4, revision_id: '2'.repeat(32),
			};
		},
		async trashNote({ id }) { return { id, trashed: true, accountId }; },
		async createNotebook(args) {
			if (Object.hasOwn(args, 'parent_id')) throw new Error('Root create must omit the service parent selector');
			return { id: '3'.repeat(32), title: 'Top-level', parent_id: '' };
		},
		async manageTags() { return { note_id: noteId, added: ['idea'], removed: [], tags: ['idea'] }; },
		async listRevisions({ page = 1, limit = 20 } = {}) {
			return {
				accountId, page, limit, hasMore: false,
				items: [{
					note_id: noteId, revision_id: revisionId, parent_revision_id: null,
					captured_time: 10, current_title: note.title, current_notebook_id: null,
				}],
			};
		},
		async readNoteRevision() {
			return { note_id: noteId, revision_id: revisionId, captured_time: 10, title: 'Earlier', body: 'Old body', metadata: { is_todo: 1, labels: ['work', null] }, accountId };
		},
		async compareNoteRevisions() {
			return {
				accountId, note_id: noteId, from_revision_id: revisionId, to_revision_id: '1'.repeat(32),
				to_current: true, title_diff: '', body_diff: '',
				from_body_total_line_count: 1, to_body_total_line_count: 1,
				metadata_changes: [
					{ field: 'is_todo', from: { present: true, value: 1 }, to: { present: false } },
				],
			};
		},
		async listConflicts() {
			return { accountId, items: [{ id: conflictId, title: 'Conflict', conflict_original_id: noteId, created_time: 1, updated_time: 2 }], hasMore: false };
		},
		async readConflict() {
			return {
				accountId,
				conflict: {
					id: conflictId, status: 'available', note: {
						id: conflictId, parent_id: notebookId, title: 'A conflict', body: 'Body 🔧',
						created_time: 1, updated_time: 2, is_todo: 1, todo_completed: 0,
						markup_language: 1, is_conflict: 1, conflict_original_id: noteId,
					},
				},
				original: { id: noteId, status: 'locked' },
			};
		},
		async updateNotebook(id, changes) {
			if (changes.parent_id !== '') throw new Error('Expected native root parent');
			return { id, title: changes.title, parent_id: '', accountId };
		},
		async trashNotebook({ id }) { return { id, trashed: true, trashed_notes: 0, trashed_notebooks: 1, accountId }; },
		async createTag() { return { id: tagId, title: 'idea', accountId }; },
		async renameTag() { return { id: tagId, title: 'inspiration', accountId }; },
		async listNoteAttachments() { return [attachmentResult()]; },
		async listTrash() {
			return {
				accountId,
				items: [
					{ id: noteId, type: 'note', title: 'A note', parent_id: notebookId, deleted_time: 5, updated_time: 4, is_conflict: 0 },
					{ id: notebookId, type: 'notebook', title: 'Notes', parent_id: '', deleted_time: 3, updated_time: 2 },
				],
				hasMore: false,
			};
		},
		async restoreNote() { return { accountId, id: noteId, parent_id: '', restored: true }; },
		async restoreNotebook() { return { accountId, id: notebookId, parent_id: '', restored: true }; },
		async listAttachmentNotes() {
			return {
				accountId, attachment_id: resourceId,
				items: [{ id: noteId, title: 'A note', parent_id: '', created_time: 1, updated_time: 2, deleted_time: 0, is_conflict: 0 }],
				hasMore: false,
			};
		},
		async readAttachment() { return attachmentResult('AQI='); },
		async createAttachment() { return { ...attachmentResult(), id: '4'.repeat(32) }; },
		async updateAttachment() { return { ...attachment, title: 'Updated diagram' }; },
	};
	return createMcpSession(service, { allowWrites, stateless: true });
}

/** Call one sample for each catalog tool through the actual session and runner. */
export async function callOutputSchemaSamples(session) {
	const tools = (await session.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools;
	const byName = new Map(tools.map(tool => [tool.name, tool]));
	const results = new Map();
	let requestId = 2;
	for (const [name, args] of Object.entries(sampleArguments)) {
		if (!byName.has(name)) continue;
		const response = await session.handle({
			jsonrpc: '2.0', id: requestId++, method: 'tools/call', params: { name, arguments: args },
		});
		results.set(name, response.result);
	}
	const errorSamples = new Map();
	for (const [label, args] of [
		['read_note_unavailable', { id: 'f'.repeat(32) }],
		['read_note_invalid_arguments', { id: noteId, extra: true }],
	]) {
		const response = await session.handle({
			jsonrpc: '2.0', id: requestId++, method: 'tools/call', params: { name: 'read_note', arguments: args },
		});
		errorSamples.set(label, response.result);
	}
	return { tools, results, errorSamples };
}
