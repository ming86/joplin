import { exactObject, fingerprintSchema, idSchema, nullableId, nullableParentId } from './primitives.mjs';

/** Describe a homogeneous array output property. */
const array = items => ({ type: 'array', items });
const string = { type: 'string' };
const nullableString = { type: ['string', 'null'] };
const integer = { type: 'integer' };
const nonNegativeInt = { type: 'integer', minimum: 0 };
const lineNumber = { type: 'integer', minimum: 1 };
const boolean = { type: 'boolean' };
const bit = { type: 'integer', enum: [0, 1] };
const time = { type: 'integer' };
const sha256 = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const bodyLength = { ...nonNegativeInt, description: 'Full UTF-16 length.' };
const bodySizeBytes = { ...nonNegativeInt, description: 'Full UTF-8 size.' };
const bodyHash = { ...sha256, description: 'Full UTF-8 digest.' };

/** File export descriptor for note and conflict file output modes. */
const fileDescriptor = exactObject({
	uri: string,
	filename: string,
	mime_type: string,
	size: nonNegativeInt,
	sha256,
	expires_at: { type: 'string', format: 'date-time' },
	note_fingerprint: fingerprintSchema,
}, ['uri', 'filename', 'mime_type', 'size', 'sha256', 'expires_at']);

/** One heading's range in the original Markdown body. */
const outlineEntry = exactObject({
	path: string,
	heading: string,
	level: { type: 'integer', minimum: 0, maximum: 6 },
	start_offset: { ...nonNegativeInt, description: 'UTF-16, inclusive.' },
	end_offset: { ...nonNegativeInt, description: 'UTF-16, exclusive.' },
	start_line: lineNumber,
	end_line: lineNumber,
});

/** Body fields shared by read_conflict inline, metadata, and file output modes. */
const conflictBodyProperties = {
	body_total_line_count: lineNumber,
	body: string,
	body_length: bodyLength,
	body_size_bytes: bodySizeBytes,
	body_sha256: bodyHash,
	body_offset: { ...nonNegativeInt, description: 'UTF-16 start.' },
	body_returned_chars: { ...nonNegativeInt, description: 'Slice UTF-16 length.' },
	has_more: boolean,
	next_offset: { type: ['integer', 'null'], minimum: 0, description: 'Next UTF-16 offset or null at end.' },
	file: fileDescriptor,
};

/** Current native note fields retained for every available conflict side. */
const conflictNoteContext = {
	id: idSchema,
	parent_id: nullableId,
	title: string,
	created_time: time,
	updated_time: time,
	is_todo: bit,
	todo_completed: time,
	markup_language: integer,
	is_conflict: bit,
	conflict_original_id: nullableString,
};

const conflictNote = exactObject({
	...conflictNoteContext,
	...conflictBodyProperties,
}, [...Object.keys(conflictNoteContext), 'body_total_line_count']);

const noteSummary = exactObject({
	id: idSchema,
	title: string,
	notebook_id: nullableId,
	preview: { type: 'string', description: 'Up to 320 UTF-16 units.' },
	body_length: bodyLength,
	body_truncated: boolean,
	is_todo: bit,
	todo_completed: time,
	todo_due: { type: 'integer', description: 'Unix epoch ms (0 = none).' },
	created_time: time,
	updated_time: time,
});

const searchResult = exactObject({
	id: idSchema,
	title: string,
	notebook_id: nullableId,
	updated_time: time,
	body_length: bodyLength,
	snippet: string,
	section: { type: 'string', description: 'Matching Markdown path.' },
	section_heading: { type: 'string', description: 'Heading or empty for preamble.' },
}, ['id', 'title', 'notebook_id', 'updated_time', 'body_length', 'snippet']);

const grepLine = exactObject({
	line_number: lineNumber,
	text: string,
	truncated: boolean,
	line_length: nonNegativeInt,
});

const grepMatch = exactObject({
	note_id: idSchema,
	title: string,
	notebook_id: nullableId,
	note_fingerprint: fingerprintSchema,
	line_number: lineNumber,
	text: string,
	line_length: nonNegativeInt,
	truncated: boolean,
	context_before: array(grepLine),
	context_after: array(grepLine),
});

const trashItem = exactObject({
	id: idSchema,
	type: { type: 'string', enum: ['note', 'notebook'] },
	title: string,
	parent_id: nullableParentId,
	deleted_time: { type: 'integer', minimum: 1 },
	updated_time: nonNegativeInt,
	is_conflict: bit,
}, ['id', 'type', 'title', 'parent_id', 'deleted_time', 'updated_time']);

const attachmentListItem = exactObject({
	id: idSchema,
	filename: string,
	title: nullableString,
	mime: nullableString,
	file_extension: nullableString,
	size: nonNegativeInt,
	created_time: nonNegativeInt,
	updated_time: nonNegativeInt,
	encryption_applied: bit,
	encryption_blob_encrypted: bit,
	is_locked: bit,
}, ['id']);

const attachmentNoteReference = exactObject({
	id: idSchema,
	title: string,
	parent_id: nullableId,
	created_time: nonNegativeInt,
	updated_time: nonNegativeInt,
	deleted_time: nonNegativeInt,
	is_conflict: bit,
});

const attachmentBaseProperties = {
	id: idSchema,
	title: nullableString,
	filename: string,
	mime: nullableString,
	file_extension: nullableString,
	size: nonNegativeInt,
	created_time: nonNegativeInt,
	updated_time: nonNegativeInt,
};

const attachmentBaseRequired = ['id', 'title', 'filename', 'mime', 'file_extension', 'created_time', 'updated_time'];

const notebookOutput = exactObject({
	id: idSchema,
	title: string,
	parent_id: nullableParentId,
});

const tagOutput = exactObject({
	id: idSchema,
	title: string,
});

/**
 * Flat JSON Schema success output contracts for all 27 Desktop MCP tools.
 * Every top-level schema is an object without top-level oneOf/anyOf for reliable client validation.
 */
export const outputSchemas = Object.freeze({
	get_status: exactObject({
		desktop_reachable: boolean,
		desktop_port: { type: ['integer', 'null'], minimum: 1, maximum: 65535 },
		allow_writes: boolean,
		allow_attachment_writes: boolean,
		desktop_mcp_enabled: boolean,
		semantic_search_available: boolean,
	}),
	list_notebooks: exactObject({
		notebooks: array(notebookOutput),
	}),
	list_tags: exactObject({
		tags: array(tagOutput),
	}),
	list_notes: exactObject({
		notes: array(noteSummary),
		hasMore: boolean,
	}),
	search_notes: exactObject({
		results: array(searchResult),
		hasMore: boolean,
	}),
	semantic_search_notes: exactObject({
		results: array(exactObject({
			note_id: idSchema,
			title: nullableString,
			notebook_id: nullableId,
			chunk_index: nonNegativeInt,
			chunk_text: string,
			score: { type: 'number', description: 'Cosine similarity rounded to 3 decimals.' },
		})),
		total: nonNegativeInt,
	}),
	grep_notes: exactObject({
		matches: array(grepMatch),
		hasMore: boolean,
	}),
	read_note: exactObject({
		id: idSchema,
		parent_id: nullableId,
		title: string,
		body: string,
		created_time: time,
		updated_time: time,
		is_todo: boolean,
		todo_due: { type: 'integer', description: 'Unix epoch ms (0 = none).' },
		todo_completed: boolean,
		todo_completed_time: { type: 'integer', description: 'Unix epoch ms (0 = none).' },
		source_url: { type: 'string', description: 'Origin URL ("" = none).' },
		source: string,
		source_application: string,
		markup_language: integer,
		note_fingerprint: fingerprintSchema,
		notebook_id: nullableId,
		notebook_title: nullableString,
		tags: array(string),
		body_total_line_count: lineNumber,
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
		file: fileDescriptor,
	}, [
		'id', 'parent_id', 'note_fingerprint', 'notebook_id', 'notebook_title', 'tags', 'is_todo',
		'todo_completed', 'todo_completed_time', 'todo_due', 'source_url', 'source', 'source_application', 'body_total_line_count',
	]),
	list_trash: exactObject({
		items: array(trashItem),
		hasMore: boolean,
	}),
	list_conflicts: exactObject({
		conflicts: array(exactObject({
			id: idSchema,
			title: string,
			conflict_original_id: nullableId,
			created_time: time,
			updated_time: time,
		})),
		hasMore: boolean,
	}),
	read_conflict: exactObject({
		conflict: exactObject({
			id: idSchema,
			status: { type: 'string', enum: ['available', 'trashed', 'encrypted', 'locked'] },
			note: conflictNote,
		}, ['id', 'status']),
		original: exactObject({
			id: nullableString,
			status: { type: 'string', enum: ['available', 'missing', 'trashed', 'encrypted', 'locked', 'unlinked'] },
			note: conflictNote,
		}, ['id', 'status']),
	}),
	list_note_attachments: exactObject({
		note_id: idSchema,
		attachments: array(attachmentListItem),
	}),
	list_attachment_notes: exactObject({
		attachment_id: idSchema,
		notes: array(attachmentNoteReference),
		hasMore: boolean,
	}),
	read_attachment: exactObject({
		...attachmentBaseProperties,
		resource_uri: { type: 'string', description: 'joplin-resource URI for the attachment bytes via resources/read.' },
	}, [...attachmentBaseRequired, 'resource_uri']),
	create_note: exactObject({
		id: idSchema,
		title: string,
		notebook_id: idSchema,
		updated_time: time,
		note_fingerprint: fingerprintSchema,
		body_length: bodyLength,
		body_size_bytes: bodySizeBytes,
		body_sha256: bodyHash,
		body_total_line_count: lineNumber,
	}),
	update_note: exactObject({
		id: idSchema,
		updated_time: time,
		note_fingerprint: fingerprintSchema,
		previous_fingerprint: fingerprintSchema,
		changed: boolean,
		body_length: { ...nonNegativeInt, description: 'Saved body UTF-16 length; present when any body operation is supplied.' },
		body_size_bytes: bodySizeBytes,
		body_sha256: bodyHash,
		body_total_line_count: lineNumber,
	}, ['id', 'updated_time', 'note_fingerprint', 'previous_fingerprint', 'changed']),
	create_notebook: notebookOutput,
	update_notebook: notebookOutput,
	create_tag: tagOutput,
	rename_tag: tagOutput,
	manage_tags: exactObject({
		note_id: idSchema,
		tags: array(string),
	}),
	move_note_to_trash: exactObject({
		id: idSchema,
		trashed: { type: 'boolean', const: true },
	}),
	move_notebook_to_trash: exactObject({
		id: idSchema,
		trashed: { type: 'boolean', const: true },
		trashed_notes: nonNegativeInt,
		trashed_notebooks: { type: 'integer', minimum: 1 },
	}),
	restore_note: exactObject({
		id: idSchema,
		restored: { type: 'boolean', const: true },
		parent_id: nullableParentId,
	}),
	restore_notebook: exactObject({
		id: idSchema,
		restored: { type: 'boolean', const: true },
		parent_id: nullableParentId,
	}),
	create_attachment: exactObject({
		...attachmentBaseProperties,
		markdown_link: { type: 'string', description: 'Joplin Markdown link to insert with update_note.' },
	}, [...attachmentBaseRequired, 'markdown_link']),
	update_attachment: exactObject(attachmentBaseProperties, attachmentBaseRequired),
});

/**
 * Return the flat success output schema for one registered tool name.
 * Throws if the tool name is unknown.
 * @param {string} name
 * @returns {object}
 */
export function getToolOutputSchema(name) {
	const success = outputSchemas[name];
	if (!success) throw new Error(`Missing output schema for MCP tool: ${name}`);
	return success;
}
