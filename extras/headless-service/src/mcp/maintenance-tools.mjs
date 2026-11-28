const id = { type: 'string', pattern: '^[a-f0-9]{32}$' };
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const createAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const idempotentUpdateAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const deleteAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

/** Add the fixed notebook and tag maintenance tools to the existing MCP catalog. */
export function registerMaintenanceTools(add, service) {
	const updateNotebookSchema = object({
		id: { ...id, description: 'Notebook id from list_notebooks.' },
		title: { type: 'string', minLength: 1, description: 'New notebook title.' },
		parent_id: { type: 'string', pattern: '^(?:[a-f0-9]{32})?$', description: 'Destination parent notebook id, or "" for top level.' },
	}, ['id']);
	updateNotebookSchema.anyOf = [{ required: ['title'] }, { required: ['parent_id'] }];
	add('update_notebook',
		'Rename a notebook, move it under parent_id ("" for top level), or both. If both are supplied, one change may succeed before the other fails.',
		updateNotebookSchema, async (args, signal) => service.updateNotebook(args.id, {
			...(Object.hasOwn(args, 'title') ? { title: args.title } : {}),
			...(Object.hasOwn(args, 'parent_id') ? { parent_id: args.parent_id } : {}),
		}, signal), idempotentUpdateAnnotations);

	add('delete_notebook', 'Move a notebook and its nested notebooks and notes to the Trash. It can be restored from the trash. Inspect with list_trash and recover with restore_notebook.', object({
		id: { ...id, description: 'Notebook id from list_notebooks.' },
	}, ['id']), (args, signal) => service.deleteNotebook(args.id, signal), deleteAnnotations);

	add('create_tag', 'Create a standalone tag; use manage_tags to attach it to notes.', object({
		title: { type: 'string', minLength: 1, description: 'Tag title.' },
	}, ['title']), (args, signal) => service.createTag(args.title, signal), createAnnotations);

	add('rename_tag', 'Rename a tag by id while preserving existing note associations.', object({
		id: { ...id, description: 'Tag id from list_tags.' },
		title: { type: 'string', minLength: 1, description: 'New tag title.' },
	}, ['id', 'title']), (args, signal) => service.renameTag(args.id, args.title, signal), idempotentUpdateAnnotations);
}
