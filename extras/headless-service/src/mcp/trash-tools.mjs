import { createAnnotations as restoreAnnotations, deleteAnnotations, inputObject as object, id, limit, normalizeRootParent, page, readAnnotations } from './primitives.mjs';

/** Normalize root notebook references on Trash rows and restore results. */
function normalizeParentRecords(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
	let result = Object.hasOwn(value, 'parent_id')
		? { ...value, parent_id: normalizeRootParent(value.parent_id) }
		: value;
	if (Array.isArray(value.items) && value.items.some(item => item && typeof item === 'object' && Object.hasOwn(item, 'parent_id'))) {
		result = {
			...result,
			items: value.items.map(item => item && typeof item === 'object' && Object.hasOwn(item, 'parent_id')
				? { ...item, parent_id: normalizeRootParent(item.parent_id) }
				: item),
		};
	}
	return result;
}

/** Register Trash inspection and optional move-to-Trash / restore tools. */
export function registerTrashTools(add, service, { allowWrites = false } = {}) {
	add('list_trash',
		'List deleted notes and notebooks in Trash, newest first (metadata only; encrypted titles masked).',
		object({
			page: { ...page, description: 'Page number.' },
			limit: { ...limit, description: 'Max Trash items per page.' },
		}),
		async (args, signal) => normalizeParentRecords(await service.listTrash({ page: args.page, limit: args.limit ?? 20 }, signal)),
		readAnnotations,
	);

	if (allowWrites) {
		add('move_note_to_trash',
			'Move a note to Trash (recoverable via list_trash / restore_note; not permanent deletion; rejects locked, encrypted, conflict, or read-only notes).',
			object({
				id: { ...id, description: 'Note id.' },
			}, ['id']),
			async (args, signal) => service.trashNote({ id: args.id }, signal),
			deleteAnnotations,
		);

		add('move_notebook_to_trash',
			'Move an empty notebook to Trash, or pass recursive: true to move a notebook and its active descendants to Trash (recoverable via list_trash / restore_notebook; not permanent deletion; rejects subtrees with encrypted, locked, or stranded active items under trashed folders).',
			object({
				id: { ...id, description: 'Notebook id.' },
				recursive: { type: 'boolean', default: false, description: 'Required (true) when the notebook contains active notes or sub-notebooks.' },
			}, ['id']),
			async (args, signal) => service.trashNotebook(
				args.recursive === undefined ? { id: args.id } : { id: args.id, recursive: args.recursive },
				signal,
			),
			deleteAnnotations,
		);

		add('restore_note',
			'Restore a deleted note from Trash to its original notebook or root.',
			object({ id: { ...id, description: 'Deleted note id from list_trash.' } }, ['id']),
			async (args, signal) => normalizeParentRecords(await service.restoreNote({ id: args.id }, signal)),
			restoreAnnotations,
		);

		add('restore_notebook',
			'Restore a deleted notebook and its deleted descendants from Trash to its original parent or root.',
			object({ id: { ...id, description: 'Deleted notebook id from list_trash.' } }, ['id']),
			async (args, signal) => normalizeParentRecords(await service.restoreNotebook({ id: args.id }, signal)),
			restoreAnnotations,
		);
	}
}
