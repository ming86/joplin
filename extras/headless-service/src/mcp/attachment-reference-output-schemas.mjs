import { exactObject, id, nullableId } from './primitives.mjs';

const time = { type: 'integer', minimum: 0 };
const reference = exactObject({
	id,
	title: { type: 'string' },
	parent_id: nullableId,
	created_time: time,
	updated_time: time,
	deleted_time: time,
	is_conflict: { type: 'integer', enum: [0, 1] },
});

/** Success output schema for list_attachment_notes structuredContent. */
export const attachmentReferenceOutputSchemas = {
	list_attachment_notes: exactObject({
		attachment_id: id,
		items: { type: 'array', items: reference },
		hasMore: { type: 'boolean' },
	}),
};
