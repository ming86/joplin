const id = { type: 'string', pattern: '^[a-f0-9]{32}$' };
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const createAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const idempotentUpdateAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const deleteAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

/** Add the fixed notebook and tag maintenance tools to the existing MCP catalog. */
export function registerMaintenanceTools(add, service) {
	const updateNotebookSchema = object({
		id: { ...id, description: 'Notebook id.' },
		title: { type: 'string', minLength: 1, description: 'Notebook title.' },
		parent_id: { type: 'string', pattern: '^(?:[a-f0-9]{32})?$', description: 'Destination parent notebook id, or "" for root.' },
	}, ['id']);
	updateNotebookSchema.anyOf = [{ required: ['title'] }, { required: ['parent_id'] }];
	add('update_notebook',
		'Rename a notebook, move it under parent_id ("" for root), or both.',
		updateNotebookSchema, async (args, signal) => service.updateNotebook(args.id, {
			...(Object.hasOwn(args, 'title') ? { title: args.title } : {}),
			...(Object.hasOwn(args, 'parent_id') ? { parent_id: args.parent_id } : {}),
		}, signal), idempotentUpdateAnnotations);

	add('delete_notebook', 'Move a notebook and its descendants to Trash (recoverable via list_trash / restore_notebook).', object({
		id: { ...id, description: 'Notebook id.' },
	}, ['id']), (args, signal) => service.deleteNotebook(args.id, signal), deleteAnnotations);

	add('create_tag', 'Create a tag; attach to notes with manage_tags.', object({
		title: { type: 'string', minLength: 1, description: 'Tag title.' },
	}, ['title']), (args, signal) => service.createTag(args.title, signal), createAnnotations);

	add('rename_tag', 'Rename a tag by id, preserving note associations.', object({
		id: { ...id, description: 'Tag id.' },
		title: { type: 'string', minLength: 1, description: 'New tag title.' },
	}, ['id', 'title']), (args, signal) => service.renameTag(args.id, args.title, signal), idempotentUpdateAnnotations);
}
