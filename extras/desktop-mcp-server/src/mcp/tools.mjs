import { ServiceError } from '../errors.mjs';
import { logOperationError } from '../diagnostics.mjs';
import { tokenDigest } from '../desktop/client.mjs';
import { createNotesDomain, noteFingerprint } from '../domain/notes.mjs';
import {
	bodyLineCount,
	bodyMetadata,
	noteOutline,
	resolveNoteSection,
	sliceBodyLines,
	sliceUtf16,
} from '../domain/markdown.mjs';
import { createGrepDomain } from '../domain/grep.mjs';
import { createOrganizationDomain } from '../domain/organization.mjs';
import { createAttachmentsDomain } from '../domain/attachments.mjs';
import { createPayloadCapacity } from './payload-capacity.mjs';
import { createNoteFileResources, readBinaryFile, readNoteBodyFile } from './files.mjs';
import {
	attachmentResourceUri,
	createAnnotations,
	deleteAnnotations,
	exactObject,
	fileInputSchema,
	fingerprintSchema,
	idempotentWriteAnnotations,
	idSchema,
	inputObject,
	limitSchema,
	nonEmptyString,
	normalizeRootParent,
	nullableId,
	openWorldCreateAnnotations,
	openWorldUpdateAnnotations,
	pageSchema,
	readAnnotations,
	validateArguments,
} from './primitives.mjs';
import { getToolOutputSchema } from './schemas.mjs';

const NATIVE_RESULT = Symbol('desktop_mcp_tool_result');
/** Raster image MIME types that MCP clients render natively as image blocks. */
const RASTER_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const ATTACHMENT_WRITE_TOOLS = new Set(['create_attachment', 'update_attachment']);

/** Human-readable titles for all 27 Desktop MCP tools. */
const TOOL_TITLES = Object.freeze({
	get_status: 'Get Status',
	list_notebooks: 'List Notebooks',
	list_tags: 'List Tags',
	list_notes: 'List Notes',
	search_notes: 'Search Notes',
	semantic_search_notes: 'Semantic Search Notes',
	grep_notes: 'Grep Notes',
	read_note: 'Read Note',
	list_trash: 'List Trash',
	list_conflicts: 'List Conflicts',
	read_conflict: 'Read Conflict',
	list_note_attachments: 'List Note Attachments',
	list_attachment_notes: 'List Attachment Notes',
	read_attachment: 'Read Attachment',
	create_note: 'Create Note',
	update_note: 'Update Note',
	create_notebook: 'Create Notebook',
	update_notebook: 'Update Notebook',
	create_tag: 'Create Tag',
	rename_tag: 'Rename Tag',
	manage_tags: 'Manage Tags',
	move_note_to_trash: 'Move Note to Trash',
	move_notebook_to_trash: 'Move Notebook to Trash',
	restore_note: 'Restore Note',
	restore_notebook: 'Restore Notebook',
	create_attachment: 'Create Attachment',
	update_attachment: 'Update Attachment',
});

/** Remap shared HTTPS downloader errors to attachment-specific codes for attachment write tools. */
const ATTACHMENT_FILE_ERROR_MAP = new Map([
	['invalid_note_file_input', ['invalid_attachment_file_input', 'Supply content_file with download_url and file_id for the binary file.']],
	['note_file_invalid_url', ['attachment_file_invalid_url', 'The attachment file must have a valid public HTTPS download URL without credentials.']],
	['note_file_unsafe_url', ['attachment_file_unsafe_url', 'The attachment file download URL must resolve to a public network address.']],
	['note_file_download_failed', ['attachment_file_download_failed', 'The attachment file could not be downloaded. Supply a fresh accessible file and retry.']],
]);

/** Allowlisted ServiceError codes mapped to fixed, content-free public messages. */
const PUBLIC_ERROR_MESSAGES = new Map([
	['unauthorized', 'Authentication with Joplin Desktop failed. Verify the configured API token.'],
	['forbidden', 'This operation is forbidden by Joplin Desktop.'],
	['desktop_unavailable', 'Joplin Desktop Web Clipper server is not reachable.'],
	['backend_request_failed', 'The request to Joplin Desktop failed.'],
	['invalid_backend_response', 'Joplin Desktop returned an unexpected response.'],
	['write_outcome_unknown', 'The write outcome is unknown. Inspect the affected item or list before retrying.'],
	['request_cancelled', 'The request was cancelled.'],
	['scan_limit_exceeded', 'The vault scan exceeded the maximum page limit.'],
	['validation_error', 'The request did not pass validation.'],
	['invalid_pagination', 'The pagination request is invalid.'],
	['invalid_query', 'The search query must not be blank.'],
	['invalid_tool_arguments', 'The tool arguments are invalid.'],
	['semantic_search_unavailable', 'Semantic search is not enabled or available on Joplin Desktop.'],
	['note_conflict', 'The note changed after it was read. Read the current note and review it before retrying.'],
	['note_unavailable', 'The note is not available.'],
	['note_read_only', 'The note or destination notebook is read-only.'],
	['read_only_item', 'The target item is read-only.'],
	['invalid_note_input', 'The note request is invalid.'],
	['invalid_note_id', 'The note id is invalid.'],
	['note_body_mode_conflict', 'Choose one body-edit mode: body, body_file, body_patch, or replace_text.'],
	['note_file_body_conflict', 'body_file cannot be combined with other body fields.'],
	['note_file_slice_conflict', 'File and metadata output cannot be combined with body selectors or navigation.'],
	['note_navigation_conflict', 'Outline and section selectors cannot be combined. Outline rejects body selectors; section rejects line selectors.'],
	['note_navigation_unsupported', 'Outline and section navigation require a Markdown note.'],
	['note_section_not_found', 'The requested section was not found. Read a fresh outline and select a returned path or exact heading.'],
	['note_section_ambiguous', 'The heading identifies more than one section. Read a fresh outline and select its positional path.'],
	['note_slice_conflict', 'Line selectors cannot be combined with offset or max_chars.'],
	['invalid_note_line_range', 'end_line must be greater than or equal to start_line.'],
	['replace_text_empty_find', 'replace_text.find must not be empty.'],
	['replace_text_not_found', 'The text to replace was not found.'],
	['replace_text_ambiguous', 'The text to replace must occur exactly once.'],
	['note_patch_invalid', 'Each body_patch hunk needs a source line and an edit; a - line counts as both. Prefix blank body lines, and put a bare @@ before each hunk.'],
	['note_patch_not_found', 'A body_patch source sequence was not found. Read the current source and correct the patch.'],
	['note_patch_ambiguous', 'A body_patch source sequence is not unique. Add unchanged context to identify one occurrence.'],
	['note_patch_order', 'body_patch hunks overlap or are out of source order. Combine hunks that share context or reorder them.'],
	['invalid_note_file_input', 'Supply body_file with download_url and file_id for the edited UTF-8 file.'],
	['note_file_invalid_url', 'The edited file must have a valid public HTTPS download URL without credentials.'],
	['note_file_unsafe_url', 'The edited file download URL must resolve to a public network address.'],
	['note_file_download_failed', 'The edited file could not be downloaded. Supply a fresh accessible file and retry.'],
	['note_file_invalid_utf8', 'The edited file must contain valid UTF-8 text.'],
	['note_file_unavailable', 'The exported note file is no longer available. Read the note again to export a fresh file.'],
	['invalid_grep_input', 'The grep request is invalid.'],
	['invalid_grep_pattern', 'The pattern must be a valid JavaScript regular expression applied independently to each line.'],
	['regex_timeout', 'Regex matching exceeded its cumulative time allowance. Narrow the search or simplify the pattern before trying again.'],
	['regex_worker_failed', 'Regex matching could not complete. No partial results were returned.'],
	['notebook_unavailable', 'The notebook is not available.'],
	['notebook_read_only', 'The notebook or a descendant item is read-only.'],
	['invalid_notebook_input', 'The notebook request is invalid.'],
	['empty_notebook_update', 'Provide title, parent_id, or both to update a notebook.'],
	['invalid_notebook_parent', 'Cannot move a notebook into itself, a descendant, or nest a root shared notebook.'],
	['notebook_cycle_detected', 'The notebook hierarchy contains a cycle and cannot be modified safely.'],
	['notebook_contains_protected_items', 'The notebook contains encrypted or locked items and cannot be processed.'],
	['notebook_trashed_branch_active', 'The notebook contains active items inside an already-trashed sub-notebook and cannot be moved to Trash.'],
	['notebook_not_empty', 'The notebook contains active notes or sub-notebooks. Confirm that the entire subtree should move to Trash before calling again with recursive: true.'],
	['tag_unavailable', 'The tag is not available.'],
	['invalid_tag_input', 'The tag request is invalid.'],
	['tag_change_required', 'Supply at least one tag to add or remove.'],
	['invalid_trash_input', 'The Trash request is invalid.'],
	['conflict_not_found', 'The requested device-local sync conflict was not found.'],
	['invalid_conflict_input', 'The conflict request is invalid.'],
	['invalid_attachment_input', 'The attachment request is invalid.'],
	['invalid_attachment_id', 'The attachment id is invalid.'],
	['attachment_update_required', 'The attachment update does not contain any changes.'],
	['attachment_unavailable', 'The attachment is not available.'],
	['attachment_read_only', 'The attachment is read-only.'],
	['attachment_not_decrypted', 'The attachment file bytes are still encrypted on Joplin Desktop.'],
	['attachment_not_downloaded', 'The attachment file bytes are not downloaded locally on Joplin Desktop.'],
	['attachment_extension_change_requires_content', 'Changing an attachment effective file extension requires supplying replacement bytes via content_base64 or content_file.'],
	['attachment_content_conflict', 'content_base64 and content_file cannot be combined.'],
	['attachment_content_required', 'Supply either content_base64 or content_file.'],
]);

/**
 * Format a standard MCP tool result. Error results intentionally omit structuredContent.
 * @param {object} value
 * @param {boolean} [isError]
 */
export function toolResult(value, isError = false) {
	if (isError) return { content: [{ type: 'text', text: JSON.stringify(value) }], isError: true };
	return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false };
}

/** Return true when a tool handler returned a prebuilt multipart MCP result with binary/resource blocks. */
export function isMcpToolResult(value) {
	return Boolean(value && typeof value === 'object' && value[NATIVE_RESULT] === true);
}

/** Mark an MCP result carrying metadata plus image or embedded resource content blocks. */
function nativeContentResult(metadata, extraBlocks) {
	const result = {
		content: [
			{ type: 'text', text: JSON.stringify(metadata) },
			...extraBlocks,
		],
		structuredContent: metadata,
		isError: false,
	};
	Object.defineProperty(result, NATIVE_RESULT, { value: true });
	return result;
}

/** Build a native MCP result with metadata JSON and embedded resource blocks. */
function embeddedResourcesResult(metadata, resources) {
	return nativeContentResult(metadata, resources.map(resource => ({ type: 'resource', resource })));
}

/** Build a native MCP result with metadata JSON and a single embedded resource block. */
function embeddedResourceResult(metadata, uri, mimeType, blob) {
	return embeddedResourcesResult(metadata, [{ uri, mimeType, blob }]);
}

/** Compute exact decoded byte length of a canonical base64 string before allocating a Buffer. */
function decodedBase64Length(encoded) {
	if (encoded.length === 0) return 0;
	const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
	return Math.floor((encoded.length * 3) / 4) - padding;
}

/** Decode base64 bytes after charging the decoded payload size to requestPayload. */
function decodeAttachmentBase64(encoded, requestPayload) {
	const byteLength = decodedBase64Length(encoded);
	requestPayload.reserve(byteLength);
	return Buffer.from(encoded, 'base64');
}

/** Normalize request auth context so tokenDigest is always present for exports and Desktop calls. */
function normalizeAuthContext(auth) {
	if (!auth || typeof auth !== 'object' || typeof auth.token !== 'string' || !auth.token) {
		throw new ServiceError('unauthorized', { outcomeUnknown: false });
	}
	const digest = typeof auth.tokenDigest === 'string' && /^[a-f0-9]{64}$/.test(auth.tokenDigest)
		? auth.tokenDigest
		: tokenDigest(auth.token);
	return { token: auth.token, tokenDigest: digest };
}

/** Project a note summary to the exact flat list_notes output contract. */
function projectListNoteSummary(item) {
	return {
		id: item.id,
		title: item.title ?? '',
		notebook_id: normalizeRootParent(item.notebook_id),
		preview: item.preview ?? '',
		body_length: item.body_length ?? 0,
		body_truncated: Boolean(item.body_truncated),
		is_todo: item.is_todo ? 1 : 0,
		todo_completed: Number(item.todo_completed ?? 0),
		todo_due: Number(item.todo_due ?? 0),
		created_time: Number(item.created_time ?? 0),
		updated_time: Number(item.updated_time ?? 0),
	};
}

/** Project a note snapshot to the exact read_note base metadata contract. */
function projectReadNoteMetadata({ note, notebook_id, notebook_title, tags, note_fingerprint }) {
	const todoCompletedTime = Number(note.todo_completed ?? 0);
	return {
		id: note.id,
		parent_id: normalizeRootParent(note.parent_id),
		title: note.title ?? '',
		created_time: Number(note.created_time ?? 0),
		updated_time: Number(note.updated_time ?? 0),
		is_todo: note.is_todo === true || note.is_todo === 1,
		todo_due: Number(note.todo_due ?? 0),
		todo_completed: Boolean(todoCompletedTime),
		todo_completed_time: todoCompletedTime,
		source_url: note.source_url ?? '',
		source: note.source ?? '',
		source_application: note.source_application ?? '',
		markup_language: Number(note.markup_language ?? 1),
		note_fingerprint,
		notebook_id: normalizeRootParent(notebook_id),
		notebook_title: notebook_title ?? null,
		tags: Array.isArray(tags) ? tags : [],
	};
}

/** Project an available conflict side note to the exact conflictNoteContext fields. */
function projectConflictNoteContext(note) {
	return {
		id: note.id,
		parent_id: normalizeRootParent(note.parent_id),
		title: note.title ?? '',
		created_time: Number(note.created_time ?? 0),
		updated_time: Number(note.updated_time ?? 0),
		is_todo: note.is_todo ? 1 : 0,
		todo_completed: Number(note.todo_completed ?? 0),
		markup_language: Number(note.markup_language ?? 1),
		is_conflict: note.is_conflict ? 1 : 0,
		conflict_original_id: note.conflict_original_id ?? null,
	};
}

/** Project normalized attachment metadata for read/create/update output contracts. */
function projectAttachmentBase(attachment) {
	return {
		id: attachment.id,
		title: attachment.title ?? '',
		filename: attachment.filename,
		mime: attachment.mime || 'application/octet-stream',
		file_extension: attachment.file_extension ?? '',
		...(typeof attachment.size === 'number' && attachment.size >= 0 ? { size: attachment.size } : {}),
		created_time: Number(attachment.created_time ?? 0),
		updated_time: Number(attachment.updated_time ?? 0),
	};
}

/** Project a list_note_attachments row, converting boolean encryption_blob_encrypted to a 0/1 bit. */
function projectAttachmentListItem(attachment) {
	return {
		...projectAttachmentBase(attachment),
		encryption_blob_encrypted: attachment.encryption_blob_encrypted ? 1 : 0,
	};
}

/** Format an inline conflict side with UTF-16 slicing and line count metadata. */
function formatConflictSideInline(side, offset, maxChars) {
	if (side.status !== 'available' || !side.note) return { id: side.id, status: side.status };
	const body = side.note.body ?? '';
	const slice = sliceUtf16(body, offset ?? 0, maxChars ?? 0);
	return {
		id: side.id,
		status: side.status,
		note: {
			...projectConflictNoteContext(side.note),
			body: slice.body,
			body_total_line_count: bodyLineCount(body),
			body_length: body.length,
			body_offset: slice.body_offset,
			body_returned_chars: slice.body_returned_chars,
			has_more: slice.has_more,
			next_offset: slice.next_offset,
		},
	};
}

/** Format a metadata or file conflict side without inline body text. */
function formatConflictSideComplete(side, output, exported) {
	if (side.status !== 'available' || !side.note) return { value: { id: side.id, status: side.status } };
	const body = side.note.body ?? '';
	const context = projectConflictNoteContext(side.note);
	if (output === 'metadata') {
		return { value: { id: side.id, status: side.status, note: { ...context, ...bodyMetadata(body) } } };
	}
	return {
		value: {
			id: side.id,
			status: side.status,
			note: {
				...context,
				body_total_line_count: bodyLineCount(body),
				file: exported.descriptor,
			},
		},
		resource: exported.resource,
	};
}

/** Map a caught tool error into a safe public MCP error object without leaking secrets or raw exceptions. */
function formatSafeToolError(toolName, error) {
	const known = error instanceof ServiceError;
	if (!known) {
		return { error: { code: 'operation_failed', message: 'The operation failed.' } };
	}

	let code = error.code;
	let message;
	let details;

	if (ATTACHMENT_WRITE_TOOLS.has(toolName) && ATTACHMENT_FILE_ERROR_MAP.has(code)) {
		[code, message] = ATTACHMENT_FILE_ERROR_MAP.get(code);
	} else if (code === 'resource_capacity_exceeded') {
		message = error.message;
	} else if (code === 'notebook_not_empty') {
		if (
			error.details && typeof error.details === 'object' && !Array.isArray(error.details)
			&& Number.isSafeInteger(error.details.active_notes) && error.details.active_notes >= 0
			&& Number.isSafeInteger(error.details.active_sub_notebooks) && error.details.active_sub_notebooks >= 0
		) {
			const { active_notes, active_sub_notebooks } = error.details;
			details = { active_notes, active_sub_notebooks };
			message = `This notebook contains ${active_notes} active ${active_notes === 1 ? 'note' : 'notes'} and ${active_sub_notebooks} active ${active_sub_notebooks === 1 ? 'sub-notebook' : 'sub-notebooks'}. Confirm that the entire subtree should move to Trash before calling again with recursive: true.`;
		} else {
			message = PUBLIC_ERROR_MESSAGES.get(code);
		}
	} else if (code === 'invalid_tool_arguments' && error.message === 'Pass either "notebook_id" or "tag_id"') {
		message = error.message;
	} else if (PUBLIC_ERROR_MESSAGES.has(code)) {
		message = PUBLIC_ERROR_MESSAGES.get(code);
	} else {
		code = 'operation_failed';
		message = 'The operation failed.';
	}

	return {
		error: {
			code,
			message,
			...(error.outcomeUnknown ? { outcomeUnknown: true } : {}),
			...(details ? { details } : {}),
		},
	};
}

/**
 * Construct all domain modules wired to one Desktop HTTP client.
 * @param {ReturnType<import('../desktop/client.mjs').createDesktopClient>} desktop
 */
export function createDesktopDomains(desktop) {
	return Object.freeze({
		notes: createNotesDomain(desktop),
		grep: createGrepDomain(desktop, { noteFingerprint }),
		organization: createOrganizationDomain(desktop),
		attachments: createAttachmentsDomain(desktop),
	});
}

/**
 * Build one static Desktop MCP tool catalog for a fixed write/attachment-write/semantic configuration.
 * @param {object} options
 */
export function createToolCatalog({
	desktop,
	domains,
	notes,
	grep,
	organization,
	attachments,
	allowWrites = false,
	allowAttachmentWrites = true,
	semanticAvailable = false,
	noteFileResources,
	readBodyFile = readNoteBodyFile,
	readFile = readBinaryFile,
	payloadCapacity = createPayloadCapacity(),
} = {}) {
	if (typeof allowWrites !== 'boolean' || typeof allowAttachmentWrites !== 'boolean' || typeof semanticAvailable !== 'boolean') {
		throw new Error('invalid_mcp_write_flags');
	}
	const resolvedDomains = domains ?? (desktop ? createDesktopDomains(desktop) : {});
	const notesDomain = notes ?? resolvedDomains.notes;
	const grepDomain = grep ?? resolvedDomains.grep;
	const orgDomain = organization ?? resolvedDomains.organization;
	const attDomain = attachments ?? resolvedDomains.attachments;
	const effectiveAttachmentWrites = allowWrites && allowAttachmentWrites;

	let lazyFileResources = noteFileResources;
	const getFileResources = contextResources => {
		if (contextResources) return contextResources;
		lazyFileResources ??= createNoteFileResources({ payloadCapacity });
		return lazyFileResources;
	};

	const tools = new Map();
	function add(name, description, inputSchema, run, annotations = readAnnotations, metadata) {
		const title = TOOL_TITLES[name];
		if (!title) throw new Error(`Missing title for MCP tool: ${name}`);
		tools.set(name, {
			definition: {
				name,
				title,
				description,
				inputSchema,
				outputSchema: getToolOutputSchema(name),
				annotations: { ...annotations },
				...(metadata ? { _meta: metadata } : {}),
			},
			run,
		});
	}

	// ---- Read-Only Tools (13 base + 1 conditional semantic) ----

	add(
		'get_status',
		'Return Joplin Desktop Web Clipper reachability, port, write permissions, and Desktop built-in MCP semantic search availability.',
		inputObject({}),
		async (_args, { auth, signal }) => {
			const ping = await desktop.ping(signal);
			const probe = ping.reachable
				? await desktop.probeSemanticSearch(auth, signal)
				: { desktopMcpEnabled: false, semanticSearchAvailable: false };
			return {
				desktop_reachable: ping.reachable,
				desktop_port: ping.port,
				allow_writes: allowWrites,
				allow_attachment_writes: effectiveAttachmentWrites,
				desktop_mcp_enabled: probe.desktopMcpEnabled,
				semantic_search_available: probe.semanticSearchAvailable,
			};
		},
		readAnnotations,
	);

	add(
		'list_notebooks',
		'List active decrypted notebooks with ids, titles, and parent_id (null for root). Omits note counts to avoid full-vault scans.',
		inputObject({}),
		(_args, { auth, signal }) => orgDomain.listNotebooks(auth, signal),
		readAnnotations,
	);

	add(
		'list_tags',
		'List all decrypted tags (including unused) with ids and titles.',
		inputObject({}),
		(_args, { auth, signal }) => orgDomain.listTags(auth, signal),
		readAnnotations,
	);

	add(
		'list_notes',
		'List active decrypted notes by ascending id with 320-unit previews. Even empty pages can have hasMore=true; continue until hasMore=false.',
		inputObject({
			notebook_id: { ...idSchema, description: 'Filter by notebook id.' },
			page: { ...pageSchema, description: 'Page number.' },
			limit: { ...limitSchema, description: 'Max notes per page.' },
		}),
		async (args, { auth, signal }) => {
			const result = await notesDomain.listNotes({
				...(args.notebook_id === undefined ? {} : { notebookId: args.notebook_id }),
				page: args.page ?? 1,
				limit: args.limit ?? 20,
			}, auth, signal);
			return {
				notes: result.notes.map(projectListNoteSummary),
				hasMore: result.hasMore,
			};
		},
		readAnnotations,
	);

	const searchDescription = [
		'Search notes via Joplin Desktop GET /search (one row per note). Plain free-text queries without search operators or a leading / automatically blend Desktop semantic hits when Desktop AI indexing is enabled.',
		'Keyword filters (AND with spaces, - negates): notebook:"Name", tag:Name, title:Text, body:Text, any:1, type:note|todo, iscompleted:0|1, created:/updated:/due:YYYYMMDD or day-N/week-N/month-N/year-N, sourceurl:, resource:mime.',
		`Even empty pages can have hasMore=true; continue until hasMore=false. Use grep_notes for exact/regex line search${semanticAvailable ? ' or semantic_search_notes for ranked semantic chunks' : ''}.`,
	].join('\n');
	add(
		'search_notes',
		searchDescription,
		inputObject({
			query: { type: 'string', minLength: 1, description: 'Joplin filter query or plain free-text query.' },
			page: { ...pageSchema, description: 'Page number.' },
			limit: { ...limitSchema, description: 'Max results per page.' },
		}, ['query']),
		(args, { auth, signal }) => notesDomain.searchNotes({
			query: args.query,
			page: args.page ?? 1,
			limit: args.limit ?? 20,
		}, auth, signal),
		readAnnotations,
	);

	if (semanticAvailable) {
		const semanticSchema = inputObject({
			query: { type: 'string', minLength: 1, description: 'Free-text semantic query.' },
			notebook_id: { ...idSchema, description: 'Notebook scope (mutually exclusive with tag_id).' },
			tag_id: { ...idSchema, description: 'Tag scope (mutually exclusive with notebook_id).' },
			relevance: {
				type: 'string',
				enum: ['strict', 'normal', 'loose'],
				default: 'normal',
				description: 'Similarity preset and result cap: strict (5), normal (10), or loose (20).',
			},
		}, ['query']);
		semanticSchema.not = { required: ['notebook_id', 'tag_id'] };
		add(
			'semantic_search_notes',
			'Rank indexed note chunks by meaning via Joplin Desktop built-in MCP. Multiple hits per note, no paging; use at most one of notebook_id and tag_id. Unindexed vaults may return empty results.',
			semanticSchema,
			async (args, { auth, signal }) => {
				const result = await notesDomain.semanticSearchNotes({
					query: args.query,
					...(args.notebook_id === undefined ? {} : { notebookId: args.notebook_id }),
					...(args.tag_id === undefined ? {} : { tagId: args.tag_id }),
					relevance: args.relevance ?? 'normal',
				}, auth, signal);
				return {
					results: result.results.map(row => ({
						note_id: row.note_id,
						title: row.title ?? null,
						notebook_id: normalizeRootParent(row.notebook_id),
						chunk_index: row.chunk_index,
						chunk_text: row.chunk_text,
						score: Number(Number(row.score).toFixed(3)),
					})),
					total: result.total,
				};
			},
			readAnnotations,
		);
	}

	const grepSemanticHint = semanticAvailable ? ' or semantic_search_notes for semantic chunks' : '';
	const grepWriteHint = allowWrites ? ' Returns note_fingerprint usable with update_note.base_fingerprint.' : '';
	add(
		'grep_notes',
		`Exact literal or per-line regex search in active note bodies (use search_notes for keyword/filter queries${grepSemanticHint}). Optional note_ids and notebook_ids are unioned (unavailable explicit ids fail upfront). Regex has a 30s budget.${grepWriteHint}`,
		inputObject({
			pattern: { type: 'string', minLength: 1, maxLength: 1024, description: 'Literal or per-line regex pattern.' },
			mode: { type: 'string', enum: ['literal', 'regex'], default: 'literal', description: 'Match mode.' },
			case_sensitive: { type: 'boolean', default: true, description: 'Case-sensitive match.' },
			note_ids: { type: 'array', description: 'Filter by note ids.', items: { ...idSchema } },
			notebook_ids: { type: 'array', description: 'Filter by notebook ids.', items: { ...idSchema } },
			include_descendants: { type: 'boolean', default: true, description: 'Include child notebooks.' },
			context_before: { type: 'integer', minimum: 0, maximum: 100, default: 0, description: 'Context lines before match.' },
			context_after: { type: 'integer', minimum: 0, maximum: 100, default: 0, description: 'Context lines after match.' },
			max_line_chars: { type: 'integer', minimum: 1, description: 'UTF-16 line preview clip length.' },
			page: { ...pageSchema, description: 'Page number.' },
			limit: { ...limitSchema, description: 'Max matching lines per page.' },
		}, ['pattern']),
		(args, { auth, signal }) => grepDomain.grepNotes({
			pattern: args.pattern,
			mode: args.mode ?? 'literal',
			case_sensitive: args.case_sensitive ?? true,
			...(args.note_ids === undefined ? {} : { note_ids: args.note_ids }),
			...(args.notebook_ids === undefined ? {} : { notebook_ids: args.notebook_ids }),
			include_descendants: args.include_descendants ?? true,
			context_before: args.context_before ?? 0,
			context_after: args.context_after ?? 0,
			...(args.max_line_chars === undefined ? {} : { max_line_chars: args.max_line_chars }),
			page: args.page ?? 1,
			limit: args.limit ?? 20,
		}, auth, signal),
		readAnnotations,
	);

	add(
		'read_note',
		[
			`Read one note by id with its note_fingerprint${allowWrites ? ' (for update_note.base_fingerprint)' : ''}, metadata, and line count.`,
			'Slice by UTF-16 offsets or 1-based lines. Markdown outline=true lists paths. Read a section by path ("0" for preamble) or unique heading; refresh outline after edits.',
			'Use output=metadata for size/hash only or output=file to export large notes as a joplin-note-file:// resource.',
		].join(' '),
		inputObject({
			id: { ...idSchema, description: 'Note id.' },
			output: { type: 'string', enum: ['inline', 'file', 'metadata'], default: 'inline', description: 'inline (body), metadata (size/hash only), or file (UTF-8 export). Non-inline rejects selectors.' },
			outline: { type: 'boolean', description: 'Return Markdown heading outline only (inline, no selectors).' },
			section: { type: 'string', minLength: 1, description: 'Markdown outline path (e.g. "0", "1.2") or unique heading, including subsections.' },
			offset: { type: 'integer', minimum: 0, description: 'UTF-16 start offset.' },
			max_chars: { type: 'integer', minimum: 0, description: 'Max UTF-16 code units (0 returns remainder).' },
			start_line: { type: 'integer', minimum: 1, description: 'Inclusive 1-based first line (rejects char selectors).' },
			end_line: { type: 'integer', minimum: 1, description: 'Inclusive 1-based last line (rejects char selectors).' },
		}, ['id']),
		async (args, { auth, signal, responsePayload, noteFileResources: ctxResources }) => {
			const lineMode = Object.hasOwn(args, 'start_line') || Object.hasOwn(args, 'end_line');
			const hasCharacterSelector = Object.hasOwn(args, 'offset') || Object.hasOwn(args, 'max_chars');
			const outlineMode = args.outline === true;
			const sectionMode = Object.hasOwn(args, 'section');
			const output = args.output ?? 'inline';

			if (output !== 'inline' && (hasCharacterSelector || lineMode || outlineMode || sectionMode)) {
				throw new ServiceError('note_file_slice_conflict');
			}
			if ((outlineMode && (sectionMode || hasCharacterSelector || lineMode)) || (sectionMode && lineMode)) {
				throw new ServiceError('note_navigation_conflict');
			}
			if (lineMode && hasCharacterSelector) throw new ServiceError('note_slice_conflict');
			if (lineMode && args.start_line !== undefined && args.end_line !== undefined && args.end_line < args.start_line) {
				throw new ServiceError('invalid_note_line_range');
			}

			const loaded = await notesDomain.readNote({ id: args.id }, auth, signal);
			const text = loaded.note.body ?? '';
			const metadata = projectReadNoteMetadata(loaded);

			if ((outlineMode || sectionMode) && loaded.note.markup_language === 2) {
				throw new ServiceError('note_navigation_unsupported');
			}
			if (outlineMode) {
				return {
					...metadata,
					body_length: text.length,
					body_total_line_count: bodyLineCount(text),
					outline: noteOutline(text),
				};
			}
			if (output === 'file') {
				const { descriptor, resource } = getFileResources(ctxResources).exportNote({
					ownerTokenDigest: auth.tokenDigest,
					note: {
						id: loaded.note.id,
						title: loaded.note.title ?? '',
						body: text,
						markup_language: Number(loaded.note.markup_language ?? 1),
					},
					noteFingerprint: loaded.note_fingerprint,
				}, responsePayload);
				return embeddedResourceResult(
					{ ...metadata, body_total_line_count: bodyLineCount(text), file: descriptor },
					resource.uri,
					resource.mimeType,
					resource.blob,
				);
			}
			if (output === 'metadata') {
				return { ...metadata, ...bodyMetadata(text) };
			}

			const selectedSection = sectionMode ? resolveNoteSection(text, args.section) : undefined;
			const sliceStart = selectedSection?.start_offset ?? 0;
			const sliceEnd = selectedSection?.end_offset ?? text.length;

			if (lineMode) {
				const slice = sliceBodyLines(text, { startLine: args.start_line, endLine: args.end_line });
				return {
					...metadata,
					body: slice.body,
					body_total_line_count: bodyLineCount(text),
					body_length: text.length,
					body_offset: slice.body_offset,
					body_returned_chars: slice.body_returned_chars,
					body_start_line: slice.body_start_line,
					body_end_line: slice.body_end_line,
					has_more: slice.has_more,
					next_offset: slice.next_offset,
				};
			}

			const slice = sliceUtf16(text, args.offset, args.max_chars, sliceStart, sliceEnd);
			return {
				...metadata,
				body: slice.body,
				body_total_line_count: bodyLineCount(text),
				...(selectedSection ? {
					section_path: selectedSection.path,
					section_heading: selectedSection.heading,
					section_start_offset: sliceStart,
					section_end_offset: sliceEnd,
				} : {}),
				body_length: text.length,
				body_offset: slice.body_offset,
				body_returned_chars: slice.body_returned_chars,
				has_more: slice.has_more,
				next_offset: slice.next_offset,
			};
		},
		readAnnotations,
	);

	add(
		'list_trash',
		'List deleted notes (including trashed conflicts) and notebooks in Trash, newest first (metadata only; encrypted titles masked).',
		inputObject({
			page: { ...pageSchema, description: 'Page number.' },
			limit: { ...limitSchema, description: 'Max Trash items per page.' },
		}),
		async (args, { auth, signal }) => {
			const result = await orgDomain.listTrash({ page: args.page ?? 1, limit: args.limit ?? 20 }, auth, signal);
			return {
				items: result.items.map(item => ({
					id: item.id,
					type: item.type,
					title: item.title,
					parent_id: normalizeRootParent(item.parent_id),
					deleted_time: item.deleted_time,
					updated_time: item.updated_time,
					...(Object.hasOwn(item, 'is_conflict') ? { is_conflict: item.is_conflict ? 1 : 0 } : {}),
				})),
				hasMore: result.hasMore,
			};
		},
		readAnnotations,
	);

	add(
		'list_conflicts',
		'List active device-local sync conflicts, newest first. Inspect details with read_conflict.',
		inputObject({
			page: { ...pageSchema, description: 'Page number.' },
			limit: { ...limitSchema, description: 'Max conflicts per page.' },
		}),
		(args, { auth, signal }) => orgDomain.listConflicts({ page: args.page ?? 1, limit: args.limit ?? 20 }, auth, signal),
		readAnnotations,
	);

	add(
		'read_conflict',
		`Read the conflict copy and linked original note for one sync conflict. Use output=metadata for size/hash or output=file for large bodies.${allowWrites ? ' Read-only snapshot; call read_note on the live note for update_note.base_fingerprint.' : ''}`,
		inputObject({
			id: { ...idSchema, description: 'Conflict note id from list_conflicts.' },
			output: { type: 'string', enum: ['inline', 'file', 'metadata'], default: 'inline', description: 'inline, metadata, or file (non-inline rejects offset/max_chars).' },
			offset: { type: 'integer', default: 0, minimum: 0, description: 'UTF-16 start offset per available side.' },
			max_chars: { type: 'integer', minimum: 0, description: 'Max UTF-16 code units per available side (0 returns remainder).' },
		}, ['id']),
		async (args, { auth, signal, responsePayload, noteFileResources: ctxResources }) => {
			const output = args.output ?? 'inline';
			if (output !== 'inline' && (Object.hasOwn(args, 'offset') || Object.hasOwn(args, 'max_chars'))) {
				throw new ServiceError('note_file_slice_conflict');
			}
			const result = await orgDomain.readConflict({ id: args.id }, auth, signal);
			if (output === 'inline') {
				return {
					conflict: formatConflictSideInline(result.conflict, args.offset, args.max_chars),
					original: formatConflictSideInline(result.original, args.offset, args.max_chars),
				};
			}

			const available = [['conflict', result.conflict], ['original', result.original]]
				.filter(([, side]) => side.status === 'available' && side.note);
			// Export both available sides atomically so saturation never retains partial files.
			const exported = output === 'file' && available.length
				? getFileResources(ctxResources).exportTexts({
					ownerTokenDigest: auth.tokenDigest,
					items: available.map(([name, side]) => ({
						text: side.note.body ?? '',
						filename: `${name}-${side.note.id}.${side.note.markup_language === 2 ? 'html' : 'md'}`,
						mimeType: side.note.markup_language === 2 ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8',
					})),
				}, responsePayload)
				: [];
			const bySide = new Map(available.map(([name], index) => [name, exported[index]]));
			const conflict = formatConflictSideComplete(result.conflict, output, bySide.get('conflict'));
			const original = formatConflictSideComplete(result.original, output, bySide.get('original'));
			const metadata = { conflict: conflict.value, original: original.value };
			if (output === 'metadata') return metadata;
			const resources = [conflict.resource, original.resource].filter(Boolean);
			return resources.length ? embeddedResourcesResult(metadata, resources) : metadata;
		},
		readAnnotations,
	);

	add(
		'list_note_attachments',
		'Given note_id, list decrypted metadata for unlocked attachments linked from that note, including blobs awaiting local decryption; use list_attachment_notes for reverse lookup.',
		inputObject({
			note_id: { ...idSchema, description: 'Note id.' },
		}, ['note_id']),
		async (args, { auth, signal }) => {
			const result = await attDomain.listNoteAttachments({ noteId: args.note_id }, auth, signal);
			return {
				note_id: result.note_id,
				attachments: result.attachments.map(projectAttachmentListItem),
			};
		},
		readAnnotations,
	);

	add(
		'list_attachment_notes',
		'Given an attachment id, list decrypted unlocked notes whose indexed bodies reference it (:/id), including Trash and conflicts. Reflects Desktop asynchronous note_resources indexing.',
		inputObject({
			id: { ...idSchema, description: 'Attachment id.' },
			page: { ...pageSchema, description: 'Page number.' },
			limit: { ...limitSchema, description: 'Max notes per page.' },
		}, ['id']),
		(args, { auth, signal }) => attDomain.listAttachmentNotes({
			id: args.id,
			page: args.page ?? 1,
			limit: args.limit ?? 20,
		}, auth, signal),
		readAnnotations,
	);

	const attachmentSources = effectiveAttachmentWrites
		? 'list_note_attachments, create_attachment, or :/id links'
		: 'list_note_attachments or :/id links';
	add(
		'read_attachment',
		`Read an attachment by id (from ${attachmentSources}). Returns metadata and file bytes as an image block for PNG, JPEG, WebP, or GIF, or as an embedded resource (including SVG) otherwise.`,
		inputObject({
			id: { ...idSchema, description: 'Attachment id.' },
		}, ['id']),
		async (args, { auth, signal, responsePayload }) => {
			const { attachment, base64 } = await attDomain.readAttachment(
				{ id: args.id },
				auth,
				signal,
				{ payloadOwner: responsePayload },
			);
			const resourceUri = attachmentResourceUri(attachment.id, attachment.filename);
			const metadata = {
				...projectAttachmentBase(attachment),
				resource_uri: resourceUri,
			};
			const mimeType = attachment.mime || 'application/octet-stream';
			const normalizedMime = mimeType.split(';', 1)[0].trim().toLowerCase();
			if (RASTER_IMAGE_MIMES.has(normalizedMime)) {
				return nativeContentResult(metadata, [{ type: 'image', data: base64, mimeType: normalizedMime }]);
			}
			return embeddedResourceResult(metadata, resourceUri, mimeType, base64);
		},
		readAnnotations,
	);

	// ---- Write Tools (+11 when allowWrites: true) ----

	if (allowWrites) {
		const bodyFile = {
			...fileInputSchema,
			description: 'UTF-8 body. Populated automatically by file-upload hosts; do not supply local paths or invented URLs.',
		};

		add(
			'create_note',
			'Create a Markdown note in notebook_id from list_notebooks. Returns note_fingerprint and body measurements. Use body_file for large notes on HTTPS-file hosts.',
			inputObject({
				title: { type: 'string', minLength: 1, description: 'Note title.' },
				body: { type: 'string', description: 'Markdown note body. End non-empty notes with a trailing newline.' },
				body_file: bodyFile,
				notebook_id: { ...idSchema, description: 'Destination notebook id from list_notebooks.' },
				is_todo: { type: 'boolean', description: 'Create as a to-do.' },
				todo_due: { type: 'integer', description: 'Unix epoch ms (0 = none).' },
				source_url: { type: 'string', description: 'Origin URL.' },
			}, ['title', 'notebook_id']),
			async (args, { auth, signal, requestPayload }) => {
				if (Object.hasOwn(args, 'body') && Object.hasOwn(args, 'body_file')) {
					throw new ServiceError('note_file_body_conflict');
				}
				const body = Object.hasOwn(args, 'body_file')
					? await readBodyFile(args.body_file, signal, requestPayload)
					: (args.body ?? '');
				return notesDomain.createNote({
					title: args.title,
					notebookId: args.notebook_id,
					body,
					isTodo: args.is_todo,
					todoDue: args.todo_due,
					sourceUrl: args.source_url,
				}, auth, signal);
			},
			openWorldCreateAnnotations,
			{ 'openai/fileParams': ['body_file'] },
		);

		const updateNoteSchema = inputObject({
			id: { ...idSchema, description: 'Note id.' },
			base_fingerprint: { ...fingerprintSchema, description: 'Current note_fingerprint from read_note, grep_notes, create_note, or update_note.' },
			title: { type: 'string', description: 'Note title.' },
			body: { type: 'string', description: 'Replaces the entire note body; never pass a partial slice or section from read_note. Conflicts with body_file, body_patch, and replace_text. End non-empty notes with a trailing newline.' },
			body_file: bodyFile,
			body_patch: {
				type: 'string',
				minLength: 1,
				description: `Line-hunk patch against the original body. Start each hunk with bare @@; prefix unchanged lines with space, removed with -, added with + (- counts as both source and edit). Example:
@@
-old
+new
@@
 anchor
+added

Each source sequence must match once; hunks must be ordered and nonoverlapping. Prefix blank lines. End non-empty notes with a trailing newline.`,
			},
			replace_text: exactObject({
				find: { type: 'string', minLength: 1, description: 'Exact snippet occurring once in the body.' },
				replace: { type: 'string', description: 'Replacement text.' },
			}, ['find', 'replace'], 'Replace one unique exact snippet.'),
			notebook_id: { ...idSchema, description: 'Move to notebook id.' },
			is_todo: { type: 'boolean', description: 'Convert to/from a to-do (resets todo_due and todo_completed unless explicitly supplied).' },
			todo_due: { type: 'integer', description: 'Unix epoch ms (0 clears).' },
			todo_completed: { type: 'boolean', description: 'Mark to-do complete or open.' },
			source_url: { type: 'string', description: 'Origin URL ("" clears).' },
		}, ['id', 'base_fingerprint']);
		updateNoteSchema.minProperties = 3;

		add(
			'update_note',
			'Update note metadata or edit the body with best-effort base_fingerprint check. Supply at most one of replace_text, body_patch, body, or body_file. Preserves Markdown/HTML. Reread on note_conflict.',
			updateNoteSchema,
			async (args, { auth, signal, requestPayload }) => {
				const selectedBodyModes = ['body', 'body_file', 'body_patch', 'replace_text']
					.filter(key => Object.hasOwn(args, key));
				if (selectedBodyModes.length > 1) throw new ServiceError('note_body_mode_conflict');

				const body = Object.hasOwn(args, 'body_file')
					? await readBodyFile(args.body_file, signal, requestPayload)
					: args.body;

				return notesDomain.updateNote({
					id: args.id,
					baseFingerprint: args.base_fingerprint,
					title: args.title,
					body,
					bodyPatch: args.body_patch,
					replaceText: args.replace_text,
					notebookId: args.notebook_id,
					isTodo: args.is_todo,
					todoDue: args.todo_due,
					todoCompleted: args.todo_completed,
					sourceUrl: args.source_url,
				}, auth, signal);
			},
			openWorldUpdateAnnotations,
			{ 'openai/fileParams': ['body_file'] },
		);

		add(
			'create_notebook',
			'Create a notebook at root or under parent_id.',
			inputObject({
				title: { type: 'string', minLength: 1, description: 'Notebook title.' },
				parent_id: { ...nullableId, description: 'Parent notebook id, or null for the root.' },
			}, ['title']),
			(args, { auth, signal }) => orgDomain.createNotebook({
				title: args.title,
				parentId: args.parent_id ?? null,
			}, auth, signal),
			createAnnotations,
		);

		const updateNotebookSchema = inputObject({
			id: { ...idSchema, description: 'Notebook id.' },
			title: { type: 'string', minLength: 1, description: 'Notebook title.' },
			parent_id: { ...nullableId, description: 'Destination parent notebook id, or null for root.' },
		}, ['id']);
		updateNotebookSchema.minProperties = 2;

		add(
			'update_notebook',
			'Rename a notebook, move it under parent_id (null for root), or both.',
			updateNotebookSchema,
			(args, { auth, signal }) => orgDomain.updateNotebook({
				id: args.id,
				...(Object.hasOwn(args, 'title') ? { title: args.title } : {}),
				...(Object.hasOwn(args, 'parent_id') ? { parentId: args.parent_id } : {}),
			}, auth, signal),
			idempotentWriteAnnotations,
		);

		add(
			'create_tag',
			'Create a tag; attach to notes with manage_tags.',
			inputObject({
				title: { type: 'string', minLength: 1, description: 'Tag title.' },
			}, ['title']),
			(args, { auth, signal }) => orgDomain.createTag({ title: args.title }, auth, signal),
			createAnnotations,
		);

		add(
			'rename_tag',
			'Rename a tag by id, preserving note associations.',
			inputObject({
				id: { ...idSchema, description: 'Tag id.' },
				title: { type: 'string', minLength: 1, description: 'New tag title.' },
			}, ['id', 'title']),
			(args, { auth, signal }) => orgDomain.renameTag({ id: args.id, title: args.title }, auth, signal),
			idempotentWriteAnnotations,
		);

		const manageTagsSchema = inputObject({
			note_id: { ...idSchema, description: 'Note id.' },
			add: { type: 'array', minItems: 1, description: 'Tag titles to attach (created if missing).', items: nonEmptyString },
			remove: { type: 'array', minItems: 1, description: 'Tag titles to detach.', items: nonEmptyString },
		}, ['note_id']);
		manageTagsSchema.minProperties = 2;

		add(
			'manage_tags',
			'Add or remove tags on a note by title (missing added tags are created; NFC case-insensitive match).',
			manageTagsSchema,
			(args, { auth, signal }) => orgDomain.manageTags({
				noteId: args.note_id,
				add: args.add ?? [],
				remove: args.remove ?? [],
			}, auth, signal),
			idempotentWriteAnnotations,
		);

		add(
			'move_note_to_trash',
			'Move a note to Trash (recoverable via list_trash / restore_note; not permanent deletion; rejects locked, encrypted, conflict, or read-only notes).',
			inputObject({
				id: { ...idSchema, description: 'Note id.' },
			}, ['id']),
			(args, { auth, signal }) => orgDomain.moveNoteToTrash({ id: args.id }, auth, signal),
			deleteAnnotations,
		);

		add(
			'move_notebook_to_trash',
			'Move an empty notebook to Trash, or pass recursive: true to move a notebook and its active descendants to Trash (recoverable via list_trash / restore_notebook; rejects subtrees with encrypted, locked, or stranded active items).',
			inputObject({
				id: { ...idSchema, description: 'Notebook id.' },
				recursive: { type: 'boolean', default: false, description: 'Required (true) when the notebook contains active notes or sub-notebooks.' },
			}, ['id']),
			(args, { auth, signal }) => orgDomain.moveNotebookToTrash({
				id: args.id,
				recursive: args.recursive ?? false,
			}, auth, signal),
			deleteAnnotations,
		);

		add(
			'restore_note',
			'Restore a deleted note from Trash to its original notebook or root.',
			inputObject({
				id: { ...idSchema, description: 'Deleted note id from list_trash.' },
			}, ['id']),
			(args, { auth, signal }) => orgDomain.restoreNote({ id: args.id }, auth, signal),
			createAnnotations,
		);

		add(
			'restore_notebook',
			'Restore a deleted notebook and its deleted descendants from Trash to its original parent or root.',
			inputObject({
				id: { ...idSchema, description: 'Deleted notebook id from list_trash.' },
			}, ['id']),
			(args, { auth, signal }) => orgDomain.restoreNotebook({ id: args.id }, auth, signal),
			createAnnotations,
		);
	}

	// ---- Attachment Write Tools (+2 when allowWrites && allowAttachmentWrites) ----

	if (effectiveAttachmentWrites) {
		const contentFile = exactObject({
			download_url: { type: 'string', minLength: 1, description: 'HTTPS download URL.' },
			file_id: { type: 'string', minLength: 1, description: 'Client file id.' },
			mime_type: { type: 'string', description: 'Ignored; use top-level mime.' },
			file_name: { type: 'string', description: 'Ignored; use top-level filename.' },
		}, ['download_url', 'file_id'], 'Populated automatically by file-upload hosts; do not supply local paths or invented URLs.');

		const createAttachmentSchema = inputObject({
			filename: { type: 'string', minLength: 1, description: 'Pathless filename.' },
			content_base64: { type: 'string', format: 'base64', description: 'Base64-encoded file bytes.' },
			content_file: contentFile,
			title: { type: 'string', description: 'Display title (overrides filename).' },
			mime: { type: 'string', description: 'MIME type.' },
		}, ['filename']);
		createAttachmentSchema.anyOf = [{ required: ['content_base64'] }, { required: ['content_file'] }];
		createAttachmentSchema.not = { required: ['content_base64', 'content_file'] };

		add(
			'create_attachment',
			'Upload an attachment via content_base64 or content_file (mutually exclusive). Returns flattened attachment metadata and a Joplin Markdown link.',
			createAttachmentSchema,
			async (args, { auth, signal, requestPayload }) => {
				const hasBase64 = Object.hasOwn(args, 'content_base64');
				const hasFile = Object.hasOwn(args, 'content_file');
				if (hasBase64 && hasFile) throw new ServiceError('attachment_content_conflict');
				if (!hasBase64 && !hasFile) throw new ServiceError('attachment_content_required');
				const bytes = hasBase64
					? decodeAttachmentBase64(args.content_base64, requestPayload)
					: await readFile(args.content_file, signal, requestPayload);
				const { attachment, markdown_link } = await attDomain.createAttachment({
					filename: args.filename,
					bytes,
					title: args.title,
					mime: args.mime,
				}, auth, signal);
				return {
					...projectAttachmentBase(attachment),
					markdown_link,
				};
			},
			openWorldCreateAnnotations,
			{ 'openai/fileParams': ['content_file'] },
		);

		const updateAttachmentSchema = inputObject({
			id: { ...idSchema, description: 'Attachment id.' },
			title: { type: 'string', description: 'Display title (overrides filename).' },
			filename: { type: 'string', minLength: 1, description: 'Pathless filename (changing effective extension requires replacement bytes).' },
			mime: { type: 'string', description: 'MIME type (changing effective extension requires replacement bytes).' },
			content_base64: { type: 'string', format: 'base64', description: 'Replacement base64 file bytes.' },
			content_file: contentFile,
		}, ['id']);
		updateAttachmentSchema.minProperties = 2;
		updateAttachmentSchema.not = { required: ['content_base64', 'content_file'] };

		add(
			'update_attachment',
			'Update attachment metadata or replace file bytes via content_base64 or content_file (mutually exclusive; changing effective disk extension requires replacement bytes and may leave the prior extension blob on Desktop disk).',
			updateAttachmentSchema,
			async (args, { auth, signal, requestPayload }) => {
				const hasBase64 = Object.hasOwn(args, 'content_base64');
				const hasFile = Object.hasOwn(args, 'content_file');
				if (hasBase64 && hasFile) throw new ServiceError('attachment_content_conflict');
				const bytes = hasBase64
					? decodeAttachmentBase64(args.content_base64, requestPayload)
					: hasFile
						? await readFile(args.content_file, signal, requestPayload)
						: undefined;
				const { attachment } = await attDomain.updateAttachment({
					id: args.id,
					filename: args.filename,
					title: args.title,
					mime: args.mime,
					bytes,
				}, auth, signal);
				return projectAttachmentBase(attachment);
			},
			openWorldUpdateAnnotations,
			{ 'openai/fileParams': ['content_file'] },
		);
	}

	return Object.freeze({
		list: () => [...tools.values()].map(tool => structuredClone(tool.definition)),
		has: name => tools.has(name),
		async call(name, args = {}, context = {}) {
			const tool = tools.get(name);
			if (!tool) throw new ServiceError('unknown_tool');
			const requestPayload = context.requestPayload ?? payloadCapacity.createOwner({ operation: name, stage: 'request' });
			const responsePayload = context.responsePayload ?? payloadCapacity.createOwner({ operation: name, stage: 'response' });
			const signal = context.signal;
			try {
				const validationError = validateArguments(tool.definition.inputSchema, args);
				if (validationError !== null) {
					return toolResult({ error: { code: 'invalid_tool_arguments', message: validationError } }, true);
				}
				if (signal?.aborted) throw new ServiceError('request_cancelled', { cause: signal.reason });
				const auth = normalizeAuthContext(context.auth);
				const value = await tool.run(args, {
					auth,
					signal,
					requestPayload,
					responsePayload,
					noteFileResources: context.noteFileResources,
				});
				if (isMcpToolResult(value)) return value;
				return toolResult(value);
			} catch (error) {
				logOperationError(error, { tool: name });
				return toolResult(formatSafeToolError(name, error), true);
			} finally {
				if (!context.requestPayload) requestPayload.release();
				if (!context.responsePayload) responsePayload.release();
			}
		},
	});
}

/**
 * Prebuild both static tool catalogs (withoutSemantic and withSemantic) sharing domains and capacities.
 * @param {object} options
 */
export function createDesktopToolCatalogs(options = {}) {
	const domains = options.domains ?? (options.desktop ? createDesktopDomains(options.desktop) : undefined);
	const shared = { ...options, domains };
	return Object.freeze({
		domains,
		withoutSemantic: createToolCatalog({ ...shared, semanticAvailable: false }),
		withSemantic: createToolCatalog({ ...shared, semanticAvailable: true }),
	});
}
