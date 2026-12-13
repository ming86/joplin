import { exactObject, id, nullableId } from './primitives.mjs';

const nonNegativeInt = { type: 'integer', minimum: 0 };
const lineCount = { type: 'integer', minimum: 1 };
const sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const jsonValueSchema = { type: ['string', 'number', 'boolean', 'null', 'array', 'object'] };

/** Record one side of a metadata change while preserving field presence. */
const metadataValue = exactObject({
	present: { type: 'boolean' },
	value: jsonValueSchema,
}, ['present']);

/** File metadata returned when a complete text body is stored as an MCP resource. */
const fileDescriptor = exactObject({
	uri: { type: 'string' },
	filename: { type: 'string' },
	mime_type: { type: 'string' },
	size: nonNegativeInt,
	sha256,
	expires_at: { type: 'string', format: 'date-time' },
});

/** Body fields for inline slices, full measurements, and file exports. */
const bodyOutputProperties = {
	body_total_line_count: lineCount,
	body: { type: 'string' },
	body_length: { ...nonNegativeInt, description: 'Full UTF-16 length.' },
	body_size_bytes: { ...nonNegativeInt, description: 'Full UTF-8 size.' },
	body_sha256: { ...sha256, description: 'Full UTF-8 digest.' },
	body_offset: { ...nonNegativeInt, description: 'UTF-16 start.' },
	body_returned_chars: { ...nonNegativeInt, description: 'Slice UTF-16 length.' },
	has_more: { type: 'boolean' },
	next_offset: { type: ['integer', 'null'], minimum: 0, description: 'Next UTF-16 offset or null at end.' },
	file: fileDescriptor,
};

/** One tracked metadata field changed between two revision snapshots. */
const metadataChange = exactObject({
	field: { type: 'string' },
	from: metadataValue,
	to: metadataValue,
});

/** Current native note fields retained for every available conflict output mode. */
const conflictNoteContext = {
	id,
	parent_id: nullableId,
	title: { type: 'string' },
	created_time: { type: 'integer' },
	updated_time: { type: 'integer' },
	is_todo: { type: 'integer', enum: [0, 1] },
	todo_completed: { type: 'integer' },
	markup_language: { type: 'integer' },
	is_conflict: { type: 'integer', enum: [0, 1] },
	conflict_original_id: { type: 'string' },
};

/** Note snapshot and applicable body fields for an available conflict side. */
const conflictNote = exactObject({
	...conflictNoteContext,
	...bodyOutputProperties,
}, [...Object.keys(conflictNoteContext), 'body_total_line_count']);

/** A stored conflict copy whose content is returned when it is available. */
const conflictSide = exactObject({
	id,
	status: { type: 'string', enum: ['available', 'trashed', 'encrypted', 'locked'] },
	note: conflictNote,
}, ['id', 'status']);

/** The linked original, which can also be missing or have no recorded link. */
const originalSide = exactObject({
	id: nullableId,
	status: { type: 'string', enum: ['available', 'missing', 'trashed', 'encrypted', 'locked', 'unlinked'] },
	note: conflictNote,
}, ['id', 'status']);

/** Historical note metadata returned in every revision read mode. */
const revisionContext = {
	note_id: id,
	revision_id: id,
	captured_time: { type: 'integer' },
	title: { type: 'string' },
	metadata: { type: 'object', additionalProperties: jsonValueSchema },
};

/** Revision identities and full line counts returned in every comparison mode. */
const compareContext = {
	note_id: id,
	from_revision_id: id,
	to_revision_id: id,
	to_current: { type: 'boolean' },
	from_body_total_line_count: lineCount,
	to_body_total_line_count: lineCount,
};

/** Success output JSON Schemas for the native revision and conflict MCP tools. */
export const revisionConflictOutputSchemas = {
	list_revisions: exactObject({
		items: {
			type: 'array',
			items: exactObject({
				note_id: id,
				revision_id: id,
				parent_revision_id: nullableId,
				captured_time: {
					type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER,
					description: 'Native item_updated_time (Unix epoch ms).',
				},
				current_title: { type: ['string', 'null'] },
				current_notebook_id: nullableId,
			}),
		},
		page: { type: 'integer', minimum: 1, maximum: 10_000_000 },
		limit: { type: 'integer', minimum: 1, maximum: 10_000_000 },
		hasMore: { type: 'boolean' },
	}),
	read_note_revision: exactObject({
		...revisionContext,
		...bodyOutputProperties,
	}, [...Object.keys(revisionContext), 'body_total_line_count']),
	compare_note_revisions: exactObject({
		...compareContext,
		metadata_changes: { type: 'array', items: metadataChange },
		title_diff: { type: 'string' },
		body_diff: { type: 'string' },
		file: fileDescriptor,
	}, [...Object.keys(compareContext), 'metadata_changes']),
	list_conflicts: exactObject({
		items: {
			type: 'array',
			items: exactObject({
				id,
				title: { type: 'string' },
				conflict_original_id: { type: 'string' },
				created_time: { type: 'integer' },
				updated_time: { type: 'integer' },
			}),
		},
		hasMore: { type: 'boolean' },
	}),
	read_conflict: exactObject({
		conflict: conflictSide,
		original: originalSide,
	}),
};
