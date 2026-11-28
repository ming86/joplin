import { revisionConflictOutputSchemas } from './revision-conflict-output-schemas.mjs';
import { maintenanceAttachmentOutputSchemas } from './maintenance-attachment-output-schemas.mjs';
import { trashOutputSchemas } from './trash-output-schemas.mjs';
import { attachmentReferenceOutputSchemas } from './attachment-reference-output-schemas.mjs';
import { grepOutputSchemas } from './grep-output-schemas.mjs';

/** Describe an output record without closing fields retained from backend records. */
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
/** Describe a fixed public result whose keys are part of its exact contract. */
const exactObject = (properties, required = Object.keys(properties)) => ({ ...object(properties, required), additionalProperties: false });
/** Describe a list of values with the same output contract. */
const array = items => ({ type: 'array', items });
const id = { type: 'string', pattern: '^[a-f0-9]{32}$' };
const nullableId = { type: ['string', 'null'], pattern: '^[a-f0-9]{32}$' };
const string = { type: 'string' };
const integer = { type: 'integer' };
const nonNegativeInt = { type: 'integer', minimum: 0 };
const number = { type: 'number' };
const boolean = { type: 'boolean' };
const nullableString = { type: ['string', 'null'] };
const time = { type: 'integer' };
const nullableTime = { type: ['integer', 'null'] };
const accountEmail = nullableString;
const sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' };

/** Fields retained from a native note; only its identity is always required. */
const noteProperties = {
	id, parent_id: string, title: string, body: string,
	created_time: time, updated_time: time,
	is_todo: { type: 'integer', enum: [0, 1] },
	todo_due: { type: 'integer', description: 'Unix epoch milliseconds; negative values pre-1970, 0 means no due date.' },
	todo_completed: { type: 'integer' },
	source_url: { type: 'string', description: 'Origin URL; empty string means no source URL.' },
	source: string,
	source_application: string,
	markup_language: integer,
	encryption_applied: integer, deleted_time: time, is_locked: integer, accountEmail,
};
/** Note list metadata with the body replaced by a short preview. */
const { body: _body, ...summaryProperties } = noteProperties;
const summary = object({
	...summaryProperties,
	preview: { type: 'string', description: 'First 320 UTF-16 code units of the body.' },
	bodyTruncated: boolean,
}, ['id', 'accountEmail', 'preview', 'bodyTruncated']);
/** Notebook metadata normalized by the account service. */
const notebook = object({
	id,
	title: string,
	parent_id: { ...nullableId, description: 'Parent notebook id, or null for a top-level notebook.' },
});
/** Complete notebook list rows include counts of readable, non-deleted notes. */
const countedNotebook = object({ ...notebook.properties, note_count: nonNegativeInt });
/** Semantic engine state; progress fields exist only when supplied by the engine. */
const semantic = object({
	state: { type: 'string', enum: ['unavailable', 'indexing', 'ready', 'degraded'] },
	reason: string, embeddingSpaceId: string, generation: integer, initialScanComplete: boolean,
	pendingNotes: nonNegativeInt, indexedNotes: nonNegativeInt, failedNotes: nonNegativeInt,
	lastReconciledAt: nullableTime, providerRetryAt: nullableTime,
	usage: object({ inputTokens: nonNegativeInt, preparedBytes: nonNegativeInt, successfulRequests: nonNegativeInt }),
}, ['state']);
/** Available counters from the latest in-memory sync report. */
const syncCounters = object(Object.fromEntries([
	'itemConflict', 'noteConflict', 'resourceConflict', 'createRemote', 'updateRemote', 'deleteRemote',
	'createLocal', 'updateLocal', 'deleteLocal', 'fetchingTotal', 'fetchingProcessed',
].map(name => [name, nonNegativeInt])), []);
const syncReport = object({
	state: { type: ['string', 'null'], enum: ['idle', 'in_progress', null] },
	startTime: nullableTime, completedTime: nullableTime, counters: syncCounters, errorCount: nonNegativeInt,
});
const syncTimestamp = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const nullableSyncTimestamp = { type: ['integer', 'null'], minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Unix epoch milliseconds, or null until completion.' };
const periodicFullSync = object({
	startTime: syncTimestamp,
	completedTime: nullableSyncTimestamp,
});
const status = object({
	accountEmail,
	accountId: { type: 'string', description: 'Local account binding ID.' },
	semantic, observedAt: time, serviceStartedAt: time,
	sync: object({
		running: boolean,
		pending: boolean,
		kind: { type: ['string', 'null'], enum: ['full', 'upload', 'poll', null], description: 'Current scheduler kind (may be non-null during preparation and authentication while running is false).' },
		lastPeriodicFullSync: { description: 'Latest periodic full sync timing (retained including when it failed; resets when the service restarts).', anyOf: [periodicFullSync, { type: 'null' }] },
		report: { anyOf: [syncReport, { type: 'null' }] },
	}),
	decryption: object({
		state: { type: ['string', 'null'], enum: ['idle', 'started', null] },
		batch: { anyOf: [object({ itemIndex: nonNegativeInt, itemCount: nonNegativeInt }), { type: 'null' }] },
		missingMasterKey: boolean, disabledItemCount: nonNegativeInt,
	}),
});
const searchResult = exactObject({
	id, title: string, notebook_id: nullableId, updated_time: time, snippet: string,
	section: { type: 'string', description: 'Enclosing Markdown section path for a source keyword match.' },
	section_heading: { type: 'string', description: 'Enclosing section heading, or empty for preamble.' },
	provenance: { type: 'string', enum: ['keyword', 'semantic', 'hybrid'] }, score: number, semanticExcerpt: string,
	chunk: exactObject({ ordinal: nonNegativeInt, start: nonNegativeInt, end: nonNegativeInt, offsetUnit: { type: 'string', const: 'utf8-byte' } }),
}, ['id', 'notebook_id', 'snippet']);
const outlineEntry = exactObject({
	path: string,
	heading: string,
	level: { type: 'integer', minimum: 0, maximum: 6 },
	start_offset: nonNegativeInt,
	end_offset: nonNegativeInt,
	start_line: { type: 'integer', minimum: 1 },
	end_line: { type: 'integer', minimum: 1 },
});
const sectionProperties = {
	section_path: string,
	section_heading: string,
	section_start_offset: nonNegativeInt,
	section_end_offset: nonNegativeInt,
};
const pagingFields = ['body_offset', 'body_returned_chars', 'body_start_line', 'body_end_line', 'has_more', 'offset', 'nextOffset', 'offsetUnit'];
const readProperties = {
	...noteProperties, ...sectionProperties, outline: array(outlineEntry), revision_id: id, previous_revision_id: nullableId, changed: boolean,
	notebook_id: nullableId, notebook_title: nullableString, tags: array(string),
	body_length: nonNegativeInt,
	body_size_bytes: nonNegativeInt,
	body_sha256: sha256,
	body_total_line_count: { type: 'integer', minimum: 1 },
	body_offset: nonNegativeInt,
	body_returned_chars: nonNegativeInt,
	body_start_line: { type: ['integer', 'null'], minimum: 1 },
	body_end_line: { type: ['integer', 'null'], minimum: 1 },
	has_more: boolean,
	offset: nonNegativeInt,
	nextOffset: { type: ['integer', 'null'], minimum: 0 },
	totalLength: nonNegativeInt,
	offsetUnit: { type: 'string', const: 'utf16-code-unit' },
};
const readRequired = ['id', 'accountEmail', 'revision_id', 'body', 'notebook_id', 'notebook_title', 'tags', 'is_todo', 'todo_completed', 'todo_due', 'source_url', 'source', 'source_application', 'body_total_line_count', 'body_length', 'body_offset', 'body_returned_chars', 'has_more', 'offset', 'nextOffset', 'totalLength', 'offsetUnit'];
const metadataReadRequired = ['id', 'accountEmail', 'revision_id', 'notebook_id', 'notebook_title', 'tags', 'is_todo', 'todo_completed', 'todo_due', 'source_url', 'source', 'source_application', 'body_length', 'body_size_bytes', 'body_sha256', 'body_total_line_count'];
const noteFile = exactObject({
	uri: string, filename: string, mime_type: string,
	size: nonNegativeInt, sha256, expires_at: { type: 'string', format: 'date-time' },
});
/** Keep the success contract an object with distinct inline, outline, file and metadata-only branches. */
function noteReadSchema(legacy = false) {
	const todoOverrides = legacy ? {} : {
		is_todo: { type: 'boolean', description: 'Whether the note is a to-do.' },
		todo_completed: { type: 'boolean', description: 'Whether the to-do is completed.' },
	};
	return {
		...object({ ...readProperties, ...todoOverrides, file: noteFile },
			['id', 'accountEmail', 'revision_id', 'notebook_id', 'notebook_title', 'tags', 'is_todo', 'todo_completed', 'todo_due', 'source_url', 'source', 'source_application', 'body_total_line_count']),
		anyOf: [
			{
				required: readRequired,
				not: { anyOf: [{ required: ['file'] }, { required: ['outline'] }] },
				anyOf: [
					{ required: Object.keys(sectionProperties) },
					{ not: { anyOf: Object.keys(sectionProperties).map(name => ({ required: [name] })) } },
				],
			},
			{
				required: ['outline', 'body_length', 'totalLength', 'body_total_line_count'],
				not: { anyOf: ['body', 'file', ...pagingFields, ...Object.keys(sectionProperties)].map(name => ({ required: [name] })) },
			},
			{
				required: ['file'],
				not: { anyOf: ['body', 'outline', ...Object.keys(sectionProperties)].map(name => ({ required: [name] })) },
			},
			{
				required: metadataReadRequired,
				not: { anyOf: ['body', 'file', 'outline', ...Object.keys(sectionProperties)].map(name => ({ required: [name] })) },
			},
		],
	};
}
/** Success contracts for the core tools. */
const coreOutputSchemas = {
	get_status: status,
	list_notebooks: exactObject({ notebooks: array(countedNotebook) }),
	list_tags: object({ tags: array(object({ id, title: string })) }),
	list_notes: object({
		accountEmail,
		items: array(summary), hasMore: boolean,
	}, ['items', 'hasMore']),
	search_notes: exactObject({
		accountEmail, requestedMode: { type: 'string', enum: ['keyword', 'semantic', 'hybrid'] },
		executedMode: { type: ['string', 'null'], enum: ['keyword', 'semantic', 'hybrid', null] }, semantic,
		hasMore: boolean,
		results: array(searchResult),
		total: nonNegativeInt,
		candidateWindow: nonNegativeInt, truncated: boolean, notebookId: id,
	}, ['accountEmail', 'requestedMode', 'executedMode', 'semantic', 'hasMore', 'results']),
	semantic_search_notes: object({
		results: array(object({
			note_id: id, title: nullableString, notebook_id: nullableId,
			chunk_index: nonNegativeInt, chunk_text: string,
			score: { type: 'number', description: 'Cosine similarity rounded to 3 decimals.' },
		})),
		total: nonNegativeInt,
	}),
	read_note: noteReadSchema(),
	get_note: noteReadSchema(true),
	create_note: exactObject({
		id, title: string, notebook_id: id, updated_time: time, revision_id: id,
		body_length: nonNegativeInt,
		body_size_bytes: nonNegativeInt,
		body_sha256: sha256,
		body_total_line_count: { type: 'integer', minimum: 1 },
	}),
	update_note: {
		...exactObject({
			id, updated_time: time, revision_id: id, previous_revision_id: nullableId, changed: boolean,
			body_length: { type: 'integer', minimum: 0, description: 'Saved body UTF-16 length; present when any body operation is supplied.' },
			body_size_bytes: nonNegativeInt,
			body_sha256: sha256,
			body_total_line_count: { type: 'integer', minimum: 1 },
		}, ['id', 'updated_time', 'revision_id', 'previous_revision_id', 'changed']),
		anyOf: [
			{ not: { anyOf: [{ required: ['body_length'] }, { required: ['body_size_bytes'] }, { required: ['body_sha256'] }, { required: ['body_total_line_count'] }] } },
			{ required: ['body_length', 'body_size_bytes', 'body_sha256', 'body_total_line_count'] },
		],
	},
	delete_note: object({ id, trashed: { type: 'boolean', const: true } }),
	create_notebook: object({
		id,
		title: string,
		parent_id: { ...nullableId, description: 'Parent notebook id, or null for a top-level notebook.' },
	}, ['id', 'title', 'parent_id']),
	manage_tags: object({ note_id: id, added: array(string), removed: array(string), tags: array(string) }),
};

/** Exhaustive catalog mapping; missing entries are registration errors. */
const successSchemas = {
	...coreOutputSchemas,
	...revisionConflictOutputSchemas,
	...maintenanceAttachmentOutputSchemas,
	...trashOutputSchemas,
	...attachmentReferenceOutputSchemas,
	...grepOutputSchemas,
};

/** Return the flat success output schema for one registered tool; tool errors omit structuredContent. */
export function getToolOutputSchema(name) {
	const success = successSchemas[name];
	if (!success) throw new Error(`Missing output schema for MCP tool: ${name}`);
	return success;
}
