import { createAnnotations, deleteAnnotations, denormalizeRootParent, nullableId, normalizeRootParent, inputObject as object, id, idempotentWriteAnnotations } from './primitives.mjs';

/** Add the fixed notebook and tag maintenance tools to the existing MCP catalog. */
export function registerMaintenanceTools(add, service) {
	const updateNotebookSchema = object({
		id: { ...id, description: 'Notebook id.' },
		title: { type: 'string', minLength: 1, description: 'Notebook title.' },
		parent_id: { ...nullableId, description: 'Destination parent notebook id, or null for root.' },
	}, ['id']);
	updateNotebookSchema.minProperties = 2;
	add('update_notebook',
		'Rename a notebook, move it under parent_id (null for root), or both.',
		updateNotebookSchema, async ({ id, ...changes }, signal) => {
			if (Object.hasOwn(changes, 'parent_id')) changes.parent_id = denormalizeRootParent(changes.parent_id);
			const notebook = await service.updateNotebook(id, changes, signal);
			return { ...notebook, parent_id: normalizeRootParent(notebook.parent_id) };
		}, idempotentWriteAnnotations);

	add('delete_notebook', 'Move a notebook and its descendants to Trash (recoverable via list_trash / restore_notebook).', object({
		id: { ...id, description: 'Notebook id.' },
	}, ['id']), (args, signal) => service.deleteNotebook(args.id, signal), deleteAnnotations);

	add('create_tag', 'Create a tag; attach to notes with manage_tags.', object({
		title: { type: 'string', minLength: 1, description: 'Tag title.' },
	}, ['title']), (args, signal) => service.createTag(args.title, signal), createAnnotations);

	add('rename_tag', 'Rename a tag by id, preserving note associations.', object({
		id: { ...id, description: 'Tag id.' },
		title: { type: 'string', minLength: 1, description: 'New tag title.' },
	}, ['id', 'title']), (args, signal) => service.renameTag(args.id, args.title, signal), idempotentWriteAnnotations);
}
