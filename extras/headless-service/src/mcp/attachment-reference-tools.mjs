/** MCP schema for native 32-character Joplin identifiers. */
const id = { type: 'string', pattern: '^[a-f0-9]{32}$' };
/** MCP schema for the service's supported page-number range. */
const page = { type: 'integer', minimum: 1, maximum: 1000000, default: 1 };
/** MCP schema for one reference page, matching the sidecar's existing page-size range. */
const limit = { type: 'integer', minimum: 1, maximum: 100, default: 20 };
/** Build a closed input object so callers cannot add backend selectors. */
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
/** MCP annotations for read-only reference inspection. */
const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** Register the read-only MCP tool for current-body attachment references. */
export function registerAttachmentReferenceTools(add, service) {
	add('list_attachment_notes',
		'List notes whose current saved bodies reference an attachment id (including dangling links, Trash notes with deleted_time, and conflict copies with is_conflict; encrypted or locked notes are omitted). Scans bodies directly instead of the asynchronous attachment-reference index and downloads no attachment bytes.',
		object({
			id: { ...id, description: 'Attachment id (from list_note_attachments, create_attachment, or note links).' },
			page: { ...page, description: 'Page number (default 1).' },
			limit: { ...limit, description: 'Max notes per page (default 20, max 100).' },
		}, ['id']),
		(args, signal) => service.listAttachmentNotes({ id: args.id, page: args.page, limit: args.limit ?? 20 }, signal),
		readAnnotations,
	);
}
