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
		'List notes whose current bodies link an attachment id (includes dangling links, Trash notes, and conflicts).',
		object({
			id: { ...id, description: 'Attachment id.' },
			page: { ...page, description: 'Page number.' },
			limit: { ...limit, description: 'Max notes per page.' },
		}, ['id']),
		(args, signal) => service.listAttachmentNotes({ id: args.id, page: args.page, limit: args.limit ?? 20 }, signal),
		readAnnotations,
	);
}
