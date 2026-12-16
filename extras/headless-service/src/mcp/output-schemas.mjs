import { revisionConflictOutputSchemas } from './revision-conflict-output-schemas.mjs';
import { maintenanceAttachmentOutputSchemas } from './maintenance-attachment-output-schemas.mjs';
import { trashOutputSchemas } from './trash-output-schemas.mjs';
import { attachmentReferenceOutputSchemas } from './attachment-reference-output-schemas.mjs';
import { grepOutputSchemas } from './grep-output-schemas.mjs';
import { exactObject, id, nullableId, object } from './primitives.mjs';

/** Describe a list of values with the same output contract. */
const array = items => ({ type: 'array', items });
const string = { type: 'string' };
const integer = { type: 'integer' };
const nonNegativeInt = { type: 'integer', minimum: 0 };
const nullableNonNegativeInt = { type: ['integer', 'null'], minimum: 0 };
const number = { type: 'number' };
const boolean = { type: 'boolean' };
const nullableString = { type: ['string', 'null'] };
const time = { type: 'integer' };
const nullableTime = { type: ['integer', 'null'] };
const sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' };
/** Whole-body UTF-16 length used by discovery rows and full measurements. */
const bodyLength = { ...nonNegativeInt, description: 'Full UTF-16 length.' };
/** Size of the full body encoded as UTF-8. */
const bodySizeBytes = { ...nonNegativeInt, description: 'Full UTF-8 size.' };
/** Digest of the full body encoded as UTF-8. */
const bodyHash = { ...sha256, description: 'Full UTF-8 digest.' };

/** Public fields retained from a native note snapshot. */
const noteProperties = {
	id, parent_id: nullableId, title: string, body: string,
	created_time: time, updated_time: time,
	is_todo: { type: 'integer', enum: [0, 1] },
	todo_due: { type: 'integer', description: 'Unix epoch ms (0 = none).' },
	todo_completed: { type: 'integer' },
	source_url: { type: 'string', description: 'Origin URL ("" = none).' },
	source: string,
	source_application: string,
	markup_language: integer,
};
/** Note list metadata with the body replaced by a short preview. */
const { body: _body, ...summaryProperties } = noteProperties;
const summary = object({
	...summaryProperties,
	preview: { type: 'string', description: 'Up to 320 UTF-16 units.' },
	body_length: bodyLength,
	bodyTruncated: boolean,
}, ['id', 'preview', 'body_length', 'bodyTruncated']);
/** Notebook metadata normalized by the account service. */
const notebook = object({
	id,
	title: string,
	parent_id: { ...nullableId, description: 'Null at root.' },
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
const nullableSyncTimestamp = { type: ['integer', 'null'], minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const periodicFullSync = object({
	startTime: syncTimestamp,
	completedTime: nullableSyncTimestamp,
});
const status = object({
	accountEmail: nullableString,
	accountId: { type: 'string', description: 'Local account binding ID.' },
	semantic, observedAt: time, serviceStartedAt: time,
	sync: object({
		running: boolean,
		pending: boolean,
		kind: { type: ['string', 'null'], enum: ['full', 'upload', 'poll', null] },
		lastPeriodicFullSync: { anyOf: [periodicFullSync, { type: 'null' }] },
		report: { anyOf: [syncReport, { type: 'null' }] },
	}),
	decryption: object({
		state: { type: ['string', 'null'], enum: ['idle', 'started', null] },
		batch: { anyOf: [object({ itemIndex: nonNegativeInt, itemCount: nonNegativeInt }), { type: 'null' }] },
		missingMasterKey: boolean, disabledItemCount: nonNegativeInt,
	}),
});
const storageCategory = exactObject({ count: nonNegativeInt, bytes: nonNegativeInt });
const storageSummary = exactObject({
	notes: storageCategory,
	revisions: storageCategory,
	attachments: storageCategory,
	trash: exactObject({
		notes_count: nonNegativeInt,
		notebooks_count: nonNegativeInt,
		bytes: nonNegativeInt,
	}),
	conflicts: storageCategory,
	disk: exactObject({
		total_bytes: nonNegativeInt,
		database_bytes: nonNegativeInt,
		resources_bytes: nonNegativeInt,
		semantic_index_bytes: nullableNonNegativeInt,
		other_profile_bytes: nonNegativeInt,
	}),
	notebooks: array(exactObject({
		id,
		title: string,
		parent_id: nullableId,
		notes_count: nonNegativeInt,
		notes_bytes: nonNegativeInt,
		revisions_bytes: nonNegativeInt,
	})),
});
const searchResult = exactObject({
	id, title: string, notebook_id: nullableId, updated_time: time, snippet: string,
	body_length: bodyLength,
	section: { type: 'string', description: 'Matching Markdown path.' },
	section_heading: { type: 'string', description: 'Heading or empty for preamble.' },
	provenance: { type: 'string', enum: ['keyword', 'semantic', 'hybrid'] }, score: number, semanticExcerpt: string,
	chunk: exactObject({ ordinal: nonNegativeInt, start: nonNegativeInt, end: nonNegativeInt, offsetUnit: { type: 'string', const: 'utf8-byte' } }),
}, ['id', 'notebook_id', 'snippet', 'body_length']);
/** One heading's range in the original Markdown body. */
const outlineEntry = exactObject({
	path: string,
	heading: string,
	level: { type: 'integer', minimum: 0, maximum: 6 },
	start_offset: { ...nonNegativeInt, description: 'UTF-16, inclusive.' },
	end_offset: { ...nonNegativeInt, description: 'UTF-16, exclusive.' },
	start_line: { type: 'integer', minimum: 1 },
	end_line: { type: 'integer', minimum: 1 },
});
/** Metadata for a full note exported as a UTF-8 resource. */
const noteFile = exactObject({
	uri: string, filename: string, mime_type: string,
	size: nonNegativeInt, sha256, expires_at: { type: 'string', format: 'date-time' },
});
/** Live note metadata plus fields returned by the selected body output mode. */
const noteRead = exactObject({
	...noteProperties,
	revision_id: id, previous_revision_id: nullableId, changed: boolean,
	notebook_id: nullableId, notebook_title: nullableString, tags: array(string),
	is_todo: boolean,
	todo_completed: boolean,
	todo_completed_time: { type: 'integer', description: 'Unix epoch ms (0 = none).' },
	body_total_line_count: { type: 'integer', minimum: 1 },
	body_length: bodyLength,
	body_size_bytes: bodySizeBytes,
	body_sha256: bodyHash,
	body_offset: { ...nonNegativeInt, description: 'UTF-16 start.' },
	body_returned_chars: { ...nonNegativeInt, description: 'Slice UTF-16 length.' },
	body_start_line: { type: ['integer', 'null'], minimum: 1 },
	body_end_line: { type: ['integer', 'null'], minimum: 1 },
	has_more: boolean,
	next_offset: { type: ['integer', 'null'], minimum: 0, description: 'Next UTF-16 offset or null at end.' },
	section_path: string,
	section_heading: string,
	section_start_offset: { ...nonNegativeInt, description: 'UTF-16, inclusive.' },
	section_end_offset: { ...nonNegativeInt, description: 'UTF-16, exclusive.' },
	outline: array(outlineEntry),
	file: noteFile,
}, [
	'id', 'parent_id', 'revision_id', 'notebook_id', 'notebook_title', 'tags', 'is_todo',
	'todo_completed', 'todo_completed_time', 'todo_due', 'source_url', 'source', 'source_application', 'body_total_line_count',
]);
/** Success contracts for the core tools. */
const coreOutputSchemas = {
	get_status: status,
	get_storage_summary: storageSummary,
	list_notebooks: exactObject({ notebooks: array(countedNotebook) }),
	list_tags: object({ tags: array(object({ id, title: string })) }),
	list_notes: object({ items: array(summary), hasMore: boolean }),
	search_notes: exactObject({
		requestedMode: { type: 'string', enum: ['keyword', 'hybrid'] },
		executedMode: { type: 'string', enum: ['keyword', 'hybrid'] }, semantic,
		hasMore: boolean,
		results: array(searchResult),
		total: nonNegativeInt,
		candidateWindow: nonNegativeInt, truncated: boolean, notebook_id: id,
	}, ['requestedMode', 'executedMode', 'semantic', 'hasMore', 'results']),
	semantic_search_notes: object({
		results: array(object({
			note_id: id, title: nullableString, notebook_id: nullableId,
			chunk_index: nonNegativeInt, chunk_text: string,
			score: { type: 'number', description: 'Cosine similarity rounded to 3 decimals.' },
		})),
		total: nonNegativeInt,
	}),
	read_note: noteRead,
	create_note: exactObject({
		id, title: string, notebook_id: id, updated_time: time, revision_id: id,
		body_length: bodyLength,
		body_size_bytes: bodySizeBytes,
		body_sha256: bodyHash,
		body_total_line_count: { type: 'integer', minimum: 1 },
	}),
	update_note: exactObject({
		id, updated_time: time, revision_id: id, previous_revision_id: nullableId, changed: boolean,
		body_length: { ...nonNegativeInt, description: 'Saved body UTF-16 length; present when any body operation is supplied.' },
		body_size_bytes: bodySizeBytes,
		body_sha256: bodyHash,
		body_total_line_count: { type: 'integer', minimum: 1 },
	}, ['id', 'updated_time', 'revision_id', 'previous_revision_id', 'changed']),
	create_notebook: object({
		id,
		title: string,
		parent_id: { ...nullableId, description: 'Null at root.' },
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
