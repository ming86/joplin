/** Build a closed output object for a fixed Trash result shape. */
const object = (properties, required = Object.keys(properties), description) => ({
	type: 'object',
	properties,
	required,
	additionalProperties: false,
	...(description ? { description } : {}),
});

const accountEmail = { type: ['string', 'null'] };
const id = { type: 'string', pattern: '^[a-f0-9]{32}$' };
const parentId = { type: 'string', description: 'Parent notebook id, or empty string for root.' };
const trashItemProperties = {
	id,
	type: { type: 'string', enum: ['note', 'notebook'] },
	title: { type: 'string' },
	parent_id: parentId,
	deleted_time: { type: 'integer', minimum: 1 },
	updated_time: { type: 'integer', minimum: 0 },
};
/** Note rows retain the native conflict flag; notebook rows do not have one. */
const trashItem = {
	oneOf: [
		object({ ...trashItemProperties, type: { type: 'string', const: 'note' }, is_conflict: { type: 'integer', enum: [0, 1] } }),
		object({ ...trashItemProperties, type: { type: 'string', const: 'notebook' } }),
	],
};

/** Success output schemas for native Joplin Trash tools. */
export const trashOutputSchemas = {
	list_trash: object({
		accountEmail,
		items: { type: 'array', items: trashItem },
		hasMore: { type: 'boolean' },
	}),
	restore_note: object({
		accountEmail,
		id,
		parent_id: parentId,
		restored: { type: 'boolean', const: true },
	}),
	restore_notebook: object({
		accountEmail,
		id,
		parent_id: parentId,
		restored: { type: 'boolean', const: true },
	}),
};
