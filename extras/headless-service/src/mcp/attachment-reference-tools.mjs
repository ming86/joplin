import { id, page, limit, normalizeRootParent, exactObject, readAnnotations } from './primitives.mjs';

/** Register the read-only MCP tool for current-body attachment references. */
export function registerAttachmentReferenceTools(add, service) {
	add('list_attachment_notes',
		'Given an attachment id, list notes whose current bodies reference it (:/id), including dangling links, Trash, and conflicts.',
		exactObject({
			id: { ...id, description: 'Attachment id.' },
			page: { ...page, description: 'Page number.' },
			limit: { ...limit, description: 'Max notes per page.' },
		}, ['id']),
		async (args, signal) => {
			const result = await service.listAttachmentNotes({ id: args.id, page: args.page, limit: args.limit ?? 20 }, signal);
			return {
				...result,
				items: result.items.map(item => ({ ...item, parent_id: normalizeRootParent(item.parent_id) })),
			};
		},
		readAnnotations,
	);
}
