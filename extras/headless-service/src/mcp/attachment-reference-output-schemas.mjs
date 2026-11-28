/** Build a closed object schema for fixed result records. */
const object = (properties, required = Object.keys(properties)) => ({
	type: 'object',
	properties,
	required,
	additionalProperties: false,
});

const time = { type: 'integer', minimum: 0 };
const reference = object({
	id: { type: 'string', pattern: '^[a-f0-9]{32}$' },
	title: { type: 'string' },
	parent_id: { type: 'string' },
	created_time: time,
	updated_time: time,
	deleted_time: time,
	is_conflict: { type: 'integer', enum: [0, 1] },
});

/** Success output schema for list_attachment_notes structuredContent. */
export const attachmentReferenceOutputSchemas = {
	list_attachment_notes: object({
		attachment_id: { type: 'string', pattern: '^[a-f0-9]{32}$' },
		accountEmail: { type: ['string', 'null'] },
		items: { type: 'array', items: reference },
		hasMore: { type: 'boolean' },
	}, ['attachment_id', 'accountEmail', 'items', 'hasMore']),
};
