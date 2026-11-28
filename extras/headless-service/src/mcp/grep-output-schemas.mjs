/** Build a closed object schema for fixed result records. */
const object = (properties, required = Object.keys(properties)) => ({
	type: 'object',
	properties,
	required,
	additionalProperties: false,
});

const line = object({
	line_number: { type: 'integer', minimum: 1 },
	text: { type: 'string' },
	truncated: { type: 'boolean' },
	line_length: { type: 'integer', minimum: 0, description: 'Original line length in UTF-16 code units.' },
});

const match = object({
	note_id: { type: 'string', pattern: '^[a-f0-9]{32}$' },
	title: { type: 'string' },
	notebook_id: { type: ['string', 'null'], pattern: '^[a-f0-9]{32}$' },
	revision_id: { type: 'string', pattern: '^[a-f0-9]{32}$', description: 'Pass as base_revision_id to update_note.' },
	line_number: { type: 'integer', minimum: 1 },
	text: { type: 'string' },
	truncated: { type: 'boolean' },
	line_length: { type: 'integer', minimum: 0, description: 'Original line length in UTF-16 code units.' },
	context_before: { type: 'array', items: line },
	context_after: { type: 'array', items: line },
});

/** Success output schema for grep_notes structuredContent. */
export const grepOutputSchemas = {
	grep_notes: object({
		accountEmail: { type: ['string', 'null'] },
		items: { type: 'array', items: match },
		page: { type: 'integer', minimum: 1 },
		limit: { type: 'integer', minimum: 1, maximum: 100 },
		hasMore: { type: 'boolean' },
	}, ['accountEmail', 'items', 'page', 'limit', 'hasMore']),
};
