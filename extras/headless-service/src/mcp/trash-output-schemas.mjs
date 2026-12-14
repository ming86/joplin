import { exactObject, id, nullableId } from './primitives.mjs';

const parentId = { ...nullableId, description: 'Null at root.' };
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
		exactObject({ ...trashItemProperties, type: { type: 'string', const: 'note' }, is_conflict: { type: 'integer', enum: [0, 1] } }),
		exactObject({ ...trashItemProperties, type: { type: 'string', const: 'notebook' } }),
	],
};

/** Success output schemas for native Joplin Trash tools. */
export const trashOutputSchemas = {
	list_trash: exactObject({
		items: { type: 'array', items: trashItem },
		hasMore: { type: 'boolean' },
	}),
	move_note_to_trash: exactObject({
		id,
		trashed: { type: 'boolean', const: true },
	}),
	move_notebook_to_trash: exactObject({
		id,
		trashed: { type: 'boolean', const: true },
		trashed_notes: { type: 'integer', minimum: 0, description: 'Number of active notes moved to Trash.' },
		trashed_notebooks: { type: 'integer', minimum: 1, description: 'Total active notebooks moved to Trash, including the target notebook.' },
	}),
	restore_note: exactObject({
		id,
		parent_id: parentId,
		restored: { type: 'boolean', const: true },
	}),
	restore_notebook: exactObject({
		id,
		parent_id: parentId,
		restored: { type: 'boolean', const: true },
	}),
};
