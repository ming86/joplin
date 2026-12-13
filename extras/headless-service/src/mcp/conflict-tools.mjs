import { ServiceError } from '../errors.mjs';
import { embeddedResourcesResult } from './attachment-tools.mjs';
import { bodyTotalLineCount } from './body-line-count.mjs';
import { bodyMetadata, inputObject as object, id, limit, normalizeRootParent, page, readAnnotations, sliceUtf16 } from './primitives.mjs';

/** Return one UTF-16-safe body slice and its continuation metadata. */
function bodyChunk(text, requestedOffset, requestedLength) {
	const { body, offset, end } = sliceUtf16(text, requestedOffset ?? 0, requestedLength);
	const hasMore = end < text.length;
	return {
		body,
		body_total_line_count: bodyTotalLineCount(text),
		body_length: text.length,
		body_offset: offset,
		body_returned_chars: body.length,
		has_more: hasMore,
		next_offset: hasMore ? end : null,
	};
}

/** Normalize the root notebook reference on an available conflict note. */
function normalizeConflictNote(note) {
	return { ...note, parent_id: normalizeRootParent(note.parent_id) };
}

/** Keep an unavailable side's status and relation while returning no content. */
function chunkSide(side, offset, maxChars) {
	if (side.status !== 'available' || !side.note) return { id: side.id, status: side.status };
	return {
		id: side.id,
		status: side.status,
		note: { ...normalizeConflictNote(side.note), ...bodyChunk(side.note.body, offset, maxChars) },
	};
}

/** Return an available side without its body, plus metadata or an immutable file export. */
function completeSide(side, output, exported) {
	if (side.status !== 'available' || !side.note) return { value: { id: side.id, status: side.status } };
	const { body, ...note } = side.note;
	if (output === 'metadata') {
		return { value: { id: side.id, status: side.status, note: { ...normalizeConflictNote(note), ...bodyMetadata(body) } } };
	}

	const { file, resource } = exported;
	return { value: { id: side.id, status: side.status, note: { ...normalizeConflictNote(note), body_total_line_count: bodyTotalLineCount(body), file } }, resource };
}

/** Register the two read-only MCP tools for device-local sync conflicts. */
export function registerConflictTools(add, service, { getFileResources, allowWrites = false } = {}) {
	add('list_conflicts',
		'List device-local sync conflicts, newest first. Inspect details with read_conflict.',
		object({
			page: { ...page, description: 'Page number.' },
			limit: { ...limit, description: 'Max conflicts per page.' },
		}),
		(args, signal) => service.listConflicts({ page: args.page, limit: args.limit ?? 20 }, signal),
		readAnnotations,
	);

	const readConflictDescription = `Read the conflict copy and linked original note for one sync conflict. Use output=metadata for size/hash or output=file for large bodies.${allowWrites ? ' Read-only snapshot; call read_note on the live note for update_note.base_revision_id.' : ''}`;
	add('read_conflict',
		readConflictDescription,
		object({
			id: { ...id, description: 'Conflict note id from list_conflicts.' },
			output: { type: 'string', enum: ['inline', 'file', 'metadata'], default: 'inline', description: 'inline, metadata, or file (non-inline rejects offset/max_chars).' },
			offset: { type: 'integer', default: 0, minimum: 0, description: 'UTF-16 start offset per available side.' },
			max_chars: { type: 'integer', minimum: 0, description: 'Max UTF-16 code units per available side (0 returns remainder).' },
		}, ['id']),
		async (args, signal, context = {}) => {
			const output = args.output ?? 'inline';
			if (output !== 'inline' && ['offset', 'max_chars'].some(key => Object.hasOwn(args, key))) {
				throw new ServiceError('note_file_slice_conflict');
			}

			const result = await service.readConflict({ id: args.id }, signal);
			if (output === 'inline') {
				return {
					...result,
					conflict: chunkSide(result.conflict, args.offset, args.max_chars),
					original: chunkSide(result.original, args.offset, args.max_chars),
				};
			}

			const available = [['conflict', result.conflict], ['original', result.original]]
				.filter(([, side]) => side.status === 'available' && side.note);
			// Publish both sides together so saturation cannot retain an export whose URI was never returned.
			const exported = output === 'file' && available.length ? getFileResources().exportTexts(available.map(([name, side]) => ({
				text: side.note.body,
				filename: `${name}-${side.note.id}.${side.note.markup_language === 2 ? 'html' : 'md'}`,
				mimeType: side.note.markup_language === 2 ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8',
			})), context.responsePayload) : [];
			const bySide = new Map(available.map(([name], index) => [name, exported[index]]));
			const conflict = completeSide(result.conflict, output, bySide.get('conflict'));
			const original = completeSide(result.original, output, bySide.get('original'));
			const metadata = { ...result, conflict: conflict.value, original: original.value };
			if (output === 'metadata') return metadata;

			return embeddedResourcesResult(metadata, [conflict.resource, original.resource].filter(Boolean));
		},
		readAnnotations,
	);
}
