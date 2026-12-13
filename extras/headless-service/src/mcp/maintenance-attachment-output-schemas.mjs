import { exactObject, id, nullableId } from './primitives.mjs';

const nullableString = { type: ['string', 'null'] };
const bit = { type: 'integer', enum: [0, 1] };
const nonNegativeInt = { type: 'integer', minimum: 0 };

const notebook = {
	id,
	title: { type: 'string' },
	parent_id: { ...nullableId, description: 'Null at root.' },
};

const tag = {
	id,
	title: { type: 'string' },
};

const attachment = {
	id,
	filename: { type: 'string' },
	title: nullableString,
	mime: nullableString,
	file_extension: nullableString,
	size: nonNegativeInt,
	created_time: nonNegativeInt,
	updated_time: nonNegativeInt,
	encryption_applied: bit,
	encryption_blob_encrypted: bit,
	is_locked: bit,
};

const attachmentRequired = ['id'];

/** Success output schemas for maintenance and attachment tools' structuredContent. */
export const maintenanceAttachmentOutputSchemas = {
	update_notebook: exactObject(notebook),
	delete_notebook: exactObject({
		id,
		trashed: { type: 'boolean', const: true },
	}),
	create_tag: exactObject(tag),
	rename_tag: exactObject(tag),
	list_note_attachments: exactObject({
		note_id: id,
		attachments: { type: 'array', items: exactObject(attachment, attachmentRequired) },
	}, ['note_id', 'attachments']),
	read_attachment: exactObject({
		...attachment,
		filename: { type: 'string' },
		uri: { type: 'string', description: 'joplin-resource URI for the attachment bytes via resources/read.' },
	}, ['id', 'filename', 'uri']),
	create_attachment: exactObject({
		...attachment,
		filename: { type: 'string' },
		resource_id: id,
		markdown_link: { type: 'string', description: 'Joplin Markdown link to insert with update_note.' },
	}, ['id', 'filename', 'resource_id', 'markdown_link']),
	update_attachment: exactObject(attachment, attachmentRequired),
};
