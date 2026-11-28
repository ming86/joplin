/** MCP schema for native 32-character Joplin IDs. */
const id = { type: 'string', pattern: '^[a-f0-9]{32}$' };
/** MCP schema for the existing page-number range. */
const page = { type: 'integer', minimum: 1, maximum: 1000000, default: 1 };
/** MCP schema for the headless API's page-size range and list default. */
const limit = { type: 'integer', minimum: 1, maximum: 100, default: 20 };
/** Build closed tool inputs so callers cannot add unrecognized selectors. */
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
/** MCP annotations for a read that does not change the Trash. */
const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** Restore requests recover deleted items; retrying an already-restored item returns an error. */
const restoreAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

/** Register Trash inspection and optional restore tools. */
export function registerTrashTools(add, service, { allowWrites = true } = {}) {
	add('list_trash',
		'List deleted notes and notebooks in Trash, newest first (metadata only; includes conflict copies and locked items; encrypted titles are masked).',
		object({
			page: { ...page, description: 'Page number (default 1).' },
			limit: { ...limit, description: 'Max Trash items per page (default 20, max 100).' },
		}),
		(args, signal) => service.listTrash({ page: args.page, limit: args.limit ?? 20 }, signal),
		readAnnotations,
	);

	if (allowWrites) {
		add('restore_note',
			'Restore a deleted note from Trash to its original notebook when available, else the notebook root. Keeps its ID and history; call read_note before update_note for base_revision_id.',
			object({ id: { ...id, description: 'Deleted note id from list_trash.' } }, ['id']),
			(args, signal) => service.restoreNote({ id: args.id }, signal),
			restoreAnnotations,
		);

		add('restore_notebook',
			'Restore a deleted notebook and its deleted descendant notebooks and notes from Trash to its original parent when available, else the notebook root.',
			object({ id: { ...id, description: 'Deleted notebook id from list_trash.' } }, ['id']),
			(args, signal) => service.restoreNotebook({ id: args.id }, signal),
			restoreAnnotations,
		);
	}
}
