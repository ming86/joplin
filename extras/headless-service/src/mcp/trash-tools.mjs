import { createAnnotations as restoreAnnotations, inputObject as object, id, limit, normalizeRootParent, page, readAnnotations } from './primitives.mjs';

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

/** Register Trash inspection and optional restore tools. */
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
