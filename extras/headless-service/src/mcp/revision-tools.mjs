import { ServiceError } from '../errors.mjs';
import { embeddedResourcesResult } from './attachment-tools.mjs';
import { bodyMetadata, inputObject as object, id, readAnnotations, sliceUtf16 } from './primitives.mjs';
import { bodyTotalLineCount } from './body-line-count.mjs';

/** Safe positive-integer pagination ceiling for combined history pages (page * limit + 1 <= MAX_SAFE_INTEGER). */
const combinedPagination = { type: 'integer', minimum: 1, maximum: 10_000_000 };
/** Signed safe-integer Unix-millisecond bounds for native revision timestamps. */
const revisionTimestamp = { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER };
/** Fields that only describe an inline body slice and do not belong in metadata or file output. */
const sliceFields = ['body_offset', 'body_returned_chars', 'has_more', 'next_offset'];

/** Register read-only MCP tools for native Joplin note revisions. */
export function registerRevisionTools(add, service, { getFileResources, allowWrites = false } = {}) {
	const revisionListDescription = 'List native note revisions across the account or selected note_ids/notebook_ids (unioned; includes deleted notes; pass note_ids: [id] for one note). captured_time is native item_updated_time.';
	const listRevisionsSchema = object({
		note_ids: { type: 'array', items: { ...id }, description: 'Filter by note ids (includes deleted).' },
		notebook_ids: { type: 'array', items: { ...id }, description: 'Filter by current notebook ids.' },
		include_descendants: { type: 'boolean', default: true, description: 'Include descendant notebooks.' },
		since: { ...revisionTimestamp, description: 'Inclusive lower bound on captured_time (Unix epoch ms).' },
		until: { ...revisionTimestamp, description: 'Exclusive upper bound on captured_time (Unix epoch ms).' },
		page: { ...combinedPagination, default: 1, description: 'Page number.' },
		limit: { ...combinedPagination, default: 20, description: 'Max rows per page (values above 100 accepted).' },
	});
	add('list_revisions', revisionListDescription, listRevisionsSchema, (args, signal) => service.listRevisions({
		...(args.note_ids === undefined ? {} : { note_ids: args.note_ids }),
		...(args.notebook_ids === undefined ? {} : { notebook_ids: args.notebook_ids }),
		include_descendants: args.include_descendants ?? true,
		...(args.since === undefined ? {} : { since: args.since }),
		...(args.until === undefined ? {} : { until: args.until }),
		page: args.page ?? 1,
		limit: args.limit ?? 20,
	}, signal), readAnnotations);

	const readSchema = object({
		note_id: { ...id, description: 'Note id (works after deletion).' },
		revision_id: { ...id, description: 'Revision id from list_revisions.' },
		output: {
			type: 'string', enum: ['inline', 'file', 'metadata'], default: 'inline',
			description: 'inline (body), metadata (size/hash), or file (export). Non-inline rejects offset/max_chars.',
		},
		offset: { type: 'integer', default: 0, minimum: 0, description: 'UTF-16 start offset.' },
		max_chars: { type: 'integer', minimum: 0, description: 'Max UTF-16 code units (0 returns remainder).' },
	}, ['note_id', 'revision_id']);
	const readRevisionDescription = `Read one immutable note revision (works after deletion). Use output=metadata for size/hash or output=file for large revisions.${allowWrites ? ' Read-only snapshot; call read_note on the live note for update_note.base_revision_id.' : ''}`;
	add('read_note_revision',
		readRevisionDescription,
		readSchema,
		async (args, signal, context = {}) => {
			const output = args.output ?? 'inline';
			if (output !== 'inline' && (Object.hasOwn(args, 'offset') || Object.hasOwn(args, 'max_chars'))) {
				throw new ServiceError('note_file_slice_conflict');
			}

			// Historical reads work from the native history record alone, including after live-note deletion.
			const revision = await service.readNoteRevision({ note_id: args.note_id, revision_id: args.revision_id }, signal);
			const text = revision.body;
			if (output === 'metadata') {
				const { body: _body, ...metadata } = revision;
				for (const field of sliceFields) delete metadata[field];
				return { ...metadata, ...bodyMetadata(text) };
			}
			if (output === 'file') {
				const { body: _body, ...metadata } = revision;
				for (const field of sliceFields) delete metadata[field];
				const markupLanguage = revision.metadata?.markup_language;
				const extension = markupLanguage === 2 ? 'html' : 'md';
				const mimeType = markupLanguage === 2 ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8';
				const filename = `note-${args.note_id}-revision-${args.revision_id}.${extension}`;
				const { file, resource } = getFileResources().exportText({ text, filename, mimeType }, context.responsePayload);
				return embeddedResourcesResult({ ...metadata, body_total_line_count: bodyTotalLineCount(text), file }, [resource]);
			}

			// Keep continuation offsets aligned with complete UTF-16 surrogate pairs.
			const { body, offset, end } = sliceUtf16(text, args.offset ?? 0, args.max_chars);
			const hasMore = end < text.length;
			return {
				...revision,
				body,
				body_total_line_count: bodyTotalLineCount(text),
				body_length: text.length,
				body_offset: offset,
				body_returned_chars: body.length,
				has_more: hasMore,
				next_offset: hasMore ? end : null,
			};
		},
		readAnnotations,
	);

	const compareSchema = object({
		note_id: { ...id, description: 'Note id.' },
		from_revision_id: { ...id, description: 'Base revision id.' },
		to_revision_id: { ...id, description: 'Target revision id (omit to compare against the live note).' },
		output: {
			type: 'string', enum: ['inline', 'file'], default: 'inline',
			description: 'inline or file (.diff export).',
		},
	}, ['note_id', 'from_revision_id']);
	add('compare_note_revisions',
		'Compare from_revision_id against to_revision_id (works after deletion) or the live note when to_revision_id is omitted. Use output=file for large diffs.',
		compareSchema,
		async (args, signal, context = {}) => {
			const comparison = await service.compareNoteRevisions({
				note_id: args.note_id,
				from_revision_id: args.from_revision_id,
				...(args.to_revision_id === undefined ? {} : { to_revision_id: args.to_revision_id }),
			}, signal);
			if ((args.output ?? 'inline') !== 'file') return comparison;

			const { title_diff: titleDiff, body_diff: bodyDiff, ...metadata } = comparison;
			const text = `=== title diff ===\n${titleDiff}\n\n=== body diff ===\n${bodyDiff}`;
			const filename = `note-${args.note_id}-revisions-${args.from_revision_id}-${comparison.to_revision_id}.diff`;
			const { file, resource } = getFileResources().exportText({ text, filename, mimeType: 'text/x-diff; charset=utf-8' }, context.responsePayload);
			return embeddedResourcesResult({ ...metadata, file }, [resource]);
		},
		readAnnotations,
	);
}
