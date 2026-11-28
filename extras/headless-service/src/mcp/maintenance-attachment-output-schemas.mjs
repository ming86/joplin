const id = { type: 'string', pattern: '^[a-f0-9]{32}$' };
const accountEmail = { type: ['string', 'null'] };
const nullableString = { type: ['string', 'null'] };
const bit = { type: 'integer', enum: [0, 1] };
const nonNegativeInt = { type: 'integer', minimum: 0 };

const object = (properties, required = Object.keys(properties), description) => ({
	type: 'object',
	...(description ? { description } : {}),
	properties,
	required,
	additionalProperties: false,
});

const notebook = {
	id,
	title: { type: 'string' },
	parent_id: { type: 'string', description: 'Parent notebook id, or an empty string for a top-level notebook.' },
	accountEmail,
};

const tag = {
	id,
	title: { type: 'string' },
	accountEmail,
};

const attachment = {
	id,
	accountEmail,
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

const attachmentRequired = ['id', 'accountEmail'];

/** Success output schemas for maintenance and attachment tools' structuredContent. */
export const maintenanceAttachmentOutputSchemas = {
	update_notebook: object(notebook, ['id', 'title', 'parent_id', 'accountEmail']),
	delete_notebook: object({
		id,
		trashed: { type: 'boolean', const: true },
		accountEmail,
	}, ['id', 'trashed', 'accountEmail']),
	create_tag: object(tag, ['id', 'title', 'accountEmail']),
	rename_tag: object(tag, ['id', 'title', 'accountEmail']),
	list_note_attachments: object({
		note_id: id,
		attachments: { type: 'array', items: object(attachment, attachmentRequired) },
	}, ['note_id', 'attachments']),
	read_attachment: object({
		...attachment,
		filename: { type: 'string' },
		uri: { type: 'string', description: 'joplin-resource URI for the embedded file bytes.' },
	}, ['id', 'accountEmail', 'filename', 'uri']),
	create_attachment: object({
		...attachment,
		filename: { type: 'string' },
		resource_id: id,
		markdown_link: { type: 'string', description: 'Joplin Markdown link to insert with update_note.' },
	}, ['id', 'accountEmail', 'filename', 'resource_id', 'markdown_link']),
	update_attachment: object(attachment, attachmentRequired),
};
