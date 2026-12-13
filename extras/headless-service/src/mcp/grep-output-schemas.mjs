import { exactObject, id, nullableId } from './primitives.mjs';

const line = exactObject({
	line_number: { type: 'integer', minimum: 1 },
	text: { type: 'string' },
	truncated: { type: 'boolean' },
	line_length: { type: 'integer', minimum: 0 },
});

const match = exactObject({
	note_id: id,
	title: { type: 'string' },
	notebook_id: nullableId,
	revision_id: id,
	line_number: { type: 'integer', minimum: 1 },
	text: { type: 'string' },
	truncated: { type: 'boolean' },
	line_length: { type: 'integer', minimum: 0 },
	context_before: { type: 'array', items: line },
	context_after: { type: 'array', items: line },
});

/** Success output schema for grep_notes structuredContent. */
export const grepOutputSchemas = {
	grep_notes: exactObject({
		items: { type: 'array', items: match },
		page: { type: 'integer', minimum: 1 },
		limit: { type: 'integer', minimum: 1, maximum: 100 },
		hasMore: { type: 'boolean' },
	}),
};
