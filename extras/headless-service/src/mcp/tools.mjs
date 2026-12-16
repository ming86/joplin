import { ServiceError } from '../errors.mjs';
import { logOperationError } from '../diagnostics.mjs';
import { registerRevisionTools } from './revision-tools.mjs';
import { registerConflictTools } from './conflict-tools.mjs';
import { registerTrashTools } from './trash-tools.mjs';
import { registerAttachmentReferenceTools } from './attachment-reference-tools.mjs';
import { registerGrepTools } from './grep-tools.mjs';
import { registerMaintenanceTools } from './maintenance-tools.mjs';
import { embeddedResourceResult, isMcpToolResult, registerAttachmentTools } from './attachment-tools.mjs';
import { createNoteFileResources } from './note-file-resources.mjs';
import { readBinaryFile, readNoteBodyFile } from './note-file-input.mjs';
import { createPayloadCapacity } from '../payload-capacity.mjs';
import { bodyLines } from '../body-lines.mjs';
import { noteOutline, resolveNoteSection } from '../note-outline.mjs';
import { bodyTotalLineCount } from './body-line-count.mjs';
import {
	id, nullableId, page, limit, inputObject as object,
	readAnnotations, createAnnotations, openWorldCreateAnnotations, openWorldUpdateAnnotations,
	idempotentWriteAnnotations, bodyMetadata, normalizeRootParent,
	adjustUtf16End, adjustUtf16Start, lowercaseIndexToUtf16Offset, sliceUtf16, utf16Prefix,
} from './primitives.mjs';
import { getToolOutputSchema } from './output-schemas.mjs';
import { createAccountResultPresenter } from './account-identity.mjs';

const title = { type: 'string' };
const body = { type: 'string' };

/** Human-readable titles for every tool in the fixed MCP catalog. */
const toolTitles = Object.freeze({
	get_status: 'Get Status',
	get_storage_summary: 'Get Storage Summary',
	list_notebooks: 'List Notebooks',
	list_tags: 'List Tags',
	list_notes: 'List Notes',
	search_notes: 'Search Notes',
	semantic_search_notes: 'Semantic Search Notes',
	grep_notes: 'Grep Notes',
	read_note: 'Read Note',
	create_note: 'Create Note',
	update_note: 'Update Note',
	create_notebook: 'Create Notebook',
	manage_tags: 'Manage Tags',
	list_revisions: 'List Revisions',
	read_note_revision: 'Read Note Revision',
	compare_note_revisions: 'Compare Note Revisions',
	list_conflicts: 'List Conflicts',
	read_conflict: 'Read Conflict',
	list_trash: 'List Trash',
	move_note_to_trash: 'Move Note to Trash',
	move_notebook_to_trash: 'Move Notebook to Trash',
	restore_note: 'Restore Note',
	restore_notebook: 'Restore Notebook',
	list_attachment_notes: 'List Attachment Notes',
	update_notebook: 'Update Notebook',
	create_tag: 'Create Tag',
	rename_tag: 'Rename Tag',
	list_note_attachments: 'List Note Attachments',
	read_attachment: 'Read Attachment',
	create_attachment: 'Create Attachment',
	update_attachment: 'Update Attachment',
});


/** Fixed safe detail for native revision and note-file errors; backend arbitrary messages are never returned. */
const revisionErrorMessages = new Map([
	['invalid_note_file_input', 'Supply body_file with download_url and file_id for the edited UTF-8 file.'],
	['note_file_invalid_url', 'The edited file must have a valid public HTTPS download URL without credentials.'],
	['note_file_unsafe_url', 'The edited file download URL must resolve to a public network address.'],
	['note_file_download_failed', 'The edited file could not be downloaded. Supply a fresh accessible file and retry.'],
	['note_file_invalid_utf8', 'The edited file must contain valid UTF-8 text.'],
	['note_file_unavailable', 'The exported note file is no longer available. Read the note again to export a fresh file.'],
	['note_file_slice_conflict', 'File and metadata output cannot be combined with body selectors or navigation.'],
	['note_navigation_conflict', 'Outline and section selectors cannot be combined. Outline rejects body selectors; section rejects line selectors.'],
	['note_navigation_unsupported', 'Outline and section navigation require a Markdown note.'],
	['note_section_not_found', 'The requested section was not found. Read a fresh outline and select a returned path or exact heading.'],
	['note_section_ambiguous', 'The heading identifies more than one section. Read a fresh outline and select its positional path.'],
	['note_slice_conflict', 'Line selectors cannot be combined with offset or max_chars.'],
	['invalid_note_line_range', 'end_line must be greater than or equal to start_line.'],
	['note_file_body_conflict', 'body_file cannot be combined with other body fields.'],
	['revision_invalid_request', 'The revision request is invalid.'],
	['revision_not_found', 'The requested note revision was not found.'],
	['revision_forbidden', 'This note revision cannot be accessed.'],
	['revision_encrypted', 'This note revision is encrypted.'],
	['revision_history_broken', 'The note revision history could not be reconstructed.'],
	['note_conflict', 'The note changed after it was read. Read the current note and review it before retrying.'],
	['note_unavailable', 'The note is not available.'],
	['note_read_only', 'The note or destination notebook is read-only.'],
	['notebook_unavailable', 'The destination notebook is not available.'],
	['unsupported_note_property', 'The note update contains an unsupported property.'],
	['invalid_note_input', 'The note update is invalid.'],
	['replace_text_empty_find', 'replace_text.find must not be empty.'],
	['replace_text_not_found', 'The text to replace was not found.'],
	['replace_text_ambiguous', 'The text to replace must occur exactly once.'],
	['note_patch_invalid', 'Each body_patch hunk needs a source line and an edit; a - line counts as both. Prefix blank body lines, and put a bare @@ before each hunk.'],
	['note_patch_not_found', 'A body_patch source sequence was not found. Read the current source and correct the patch.'],
	['note_patch_ambiguous', 'A body_patch source sequence is not unique. Add unchanged context to identify one occurrence.'],
	['note_patch_order', 'body_patch hunks overlap or are out of source order. Combine hunks that share context or reorder them.'],
	['note_body_mode_conflict', 'Choose one body-edit mode: body, body_file, body_patch, or replace_text.'],
	['validation_error', 'The request did not pass validation.'],
]);
/** Fixed safe detail for device-local conflict inspection errors. */
const conflictErrorMessages = new Map([
	['conflict_not_found', 'The requested device-local sync conflict was not found.'],
	['invalid_conflict_input', 'The conflict request is invalid.'],
	['note_file_slice_conflict', 'File and metadata output cannot be combined with body selectors.'],
]);
/** Fixed safe details for regular-expression note search errors. */
const grepErrorMessages = new Map([
	['regex_timeout', 'Regex matching exceeded its cumulative time allowance. Narrow the search or simplify the pattern before trying again.'],
	['regex_worker_failed', 'Regex matching could not complete. No partial results were returned.'],
	['invalid_grep_pattern', 'The pattern must be a valid JavaScript regular expression applied independently to each line.'],
	['invalid_grep_input', 'The grep request is invalid.'],
	['notebook_unavailable', 'The notebook is not available.'],
	['note_unavailable', 'One or more requested notes are not available.'],
]);
/** Map shared downloader error codes to attachment-specific codes and safe messages. */
const attachmentFileErrorMap = new Map([
	['invalid_note_file_input', ['invalid_attachment_file_input', 'Supply content_file with download_url and file_id for the binary file.']],
	['note_file_invalid_url', ['attachment_file_invalid_url', 'The attachment file must have a valid public HTTPS download URL without credentials.']],
	['note_file_unsafe_url', ['attachment_file_unsafe_url', 'The attachment file download URL must resolve to a public network address.']],
	['note_file_download_failed', ['attachment_file_download_failed', 'The attachment file could not be downloaded. Supply a fresh accessible file and retry.']],
]);
/** Fixed safe details for Trash, attachment, maintenance, search, and general service errors. */
const generalErrorMessages = new Map([
	['invalid_trash_input', 'The Trash request is invalid.'],
	['trash_item_not_found', 'The requested Trash item was not found.'],
	['trash_item_not_deleted', 'The requested item is no longer in the Trash.'],
	['notebook_contains_protected_items', 'The notebook contains encrypted or locked items and cannot be moved to Trash.'],
	['notebook_trashed_branch_active', 'The notebook contains active items inside an already-trashed sub-notebook and cannot be moved to Trash.'],
	['notebook_not_empty', 'The notebook contains active notes or sub-notebooks. Confirm that the entire subtree should move to Trash before calling again with recursive: true.'],
	['notebook_read_only', 'The notebook or a descendant item is read-only.'],
	['invalid_attachment_input', 'The attachment request is invalid.'],
	['unsupported_attachment_property', 'The attachment update contains an unsupported property.'],
	['empty_attachment_update', 'The attachment update does not contain any changes.'],
	['attachment_update_required', 'The attachment update does not contain any changes.'],
	['attachment_unavailable', 'The attachment is not available.'],
	['attachment_file_unavailable', 'The attachment file bytes are not available locally.'],
	['attachment_content_conflict', 'content_base64 and content_file cannot be combined.'],
	['attachment_content_required', 'Supply either content_base64 or content_file.'],
	['invalid_attachment_reference_input', 'The attachment reference request is invalid.'],
	['invalid_query', 'The search query must not be blank.'],
	['invalid_search_mode', 'Search mode must be keyword or hybrid.'],
	['notebook_filter_requires_semantic_engine', 'notebook_id in search_notes requires mode="hybrid" with an available semantic engine (for keyword mode, use notebook:"Name" in query).'],
	['semantic_query_syntax_not_supported', 'Hybrid search requires plain text without Joplin filter syntax.'],
	['semantic_pagination_not_supported', 'Hybrid search supports page 1 only.'],
	['semantic_scope_conflict', 'notebook_id and tag_id are mutually exclusive.'],
	['semantic_unavailable', 'Semantic search is not enabled or available on this server.'],
	['invalid_relevance', 'Relevance must be strict, normal, or loose.'],
	['invalid_semantic_search_input', 'The semantic search request is invalid.'],
	['embedding_provider_unavailable', 'The embedding provider is currently unavailable.'],
	['embedding_rate_limited', 'The embedding provider rate-limited this request. Retry later.'],
	['notebook_unavailable', 'The notebook is not available.'],
	['note_unavailable', 'The note is not available.'],
	['note_read_only', 'The note or destination notebook is read-only.'],
	['tag_unavailable', 'The tag is not available.'],
	['invalid_note_input', 'The note input is invalid.'],
	['invalid_notebook_input', 'The notebook input is invalid.'],
	['invalid_tag_input', 'The tag input is invalid.'],
	['tag_change_required', 'Supply at least one tag to add or remove.'],
	['operation_not_permitted', 'This operation is not permitted for the configured account.'],
	['request_cancelled', 'The request was cancelled.'],
	['invalid_pagination', 'The pagination request is invalid.'],
	['write_outcome_unknown', 'The write outcome is unknown. Inspect the affected note or list before retrying.'],
]);
const revisionToolNames = new Set([
	'read_note', 'update_note',
	'list_revisions', 'read_note_revision', 'compare_note_revisions',
]);
const conflictToolNames = new Set(['list_conflicts', 'read_conflict']);
const grepToolNames = new Set(['grep_notes']);
const attachmentWriteToolNames = new Set(['create_attachment', 'update_attachment']);

export function toolResult(value, isError = false) {
	if (isError) return { content: [{ type: 'text', text: JSON.stringify(value) }], isError: true };
	return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false };
}

/** Check whether an object satisfies a schema branch (including required-only shorthand). */
function matchesSubschema(subschema, args, path) {
	if (subschema.type === undefined && subschema.properties === undefined) {
		return (subschema.required ?? []).every(key => Object.hasOwn(args, key));
	}
	return validateArguments(subschema, args, path) === null;
}

/** Count Unicode code points only up to the bound needed for string-length validation. */
function countCodePointsBounded(value, limit) {
	let count = 0;
	for (const _ of value) {
		count++;
		if (count > limit) return count;
	}
	return count;
}

/** Validate the JSON Schema subset used by this fixed tool catalog; returns null when valid or a diagnostic message. */
function validateArguments(schema, args, path = '') {
	if (!args || typeof args !== 'object' || Array.isArray(args)) {
		return path ? `Invalid argument '${path}': must be a JSON object.` : 'Arguments must be a JSON object.';
	}
	const properties = schema.properties ?? {};
	if (schema.additionalProperties === false) {
		const unknown = Object.keys(args).find(key => !Object.hasOwn(properties, key));
		if (unknown !== undefined) return `Unknown argument '${path ? `${path}.${unknown}` : unknown}'.`;
	}
	for (const key of schema.required ?? []) {
		if (!Object.hasOwn(args, key)) return `Missing required argument '${path ? `${path}.${key}` : key}'.`;
	}
	if (schema.minProperties !== undefined && Object.keys(args).length < schema.minProperties) {
		if (!path) return 'Provide at least one change field in addition to required identifiers.';
		return `At least ${schema.minProperties} properties are required${path ? ` on '${path}'` : ''}.`;
	}
	for (const [key, value] of Object.entries(args)) {
		const rule = properties[key];
		if (!rule) {
			if (schema.additionalProperties === false) return `Unknown argument '${path ? `${path}.${key}` : key}'.`;
			continue;
		}
		const fieldPath = path ? `${path}.${key}` : key;
		const error = validateValue(rule, value, fieldPath);
		if (error !== null) return error;
	}
	if (schema.anyOf && !schema.anyOf.some(option => matchesSubschema(option, args, path))) {
		const options = schema.anyOf.map(option => (option.required ?? []).join('+')).filter(Boolean);
		return options.length ? `Supply at least one of: ${options.join(', ')}.` : 'Arguments do not satisfy any allowed schema branch.';
	}
	if (schema.not && matchesSubschema(schema.not, args, path)) {
		const forbidden = schema.not.required ?? [];
		return forbidden.length
			? `Arguments cannot combine: ${forbidden.join(' and ')}.`
			: 'Arguments violate a mutual-exclusion constraint.';
	}
	return null;
}

/** Validate one value against a catalog property schema; returns null when valid or a diagnostic message. */
function validateValue(rule, value, fieldPath) {
	if (Array.isArray(rule.type)) {
		if (value === null && rule.type.includes('null')) return null;
		const acceptedType = rule.type.find(type => {
			if (type === 'null') return false;
			if (type === 'integer') return Number.isSafeInteger(value);
			if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
			if (type === 'array') return Array.isArray(value);
			if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
			return typeof value === type;
		});
		if (!acceptedType) {
			return `Invalid argument '${fieldPath}': must be ${rule.type.filter(type => type !== 'null').join(' or ')} or null.`;
		}
		return validateValue({ ...rule, type: acceptedType }, value, fieldPath);
	}
	if (rule.type === 'null') return value === null ? null : `Invalid argument '${fieldPath}': must be null.`;
	if (rule.type === 'object') return validateArguments(rule, value, fieldPath);
	if (rule.type === 'array') {
		if (!Array.isArray(value)) return `Invalid argument '${fieldPath}': must be an array.`;
		if (rule.minItems !== undefined && value.length < rule.minItems) {
			return `Invalid argument '${fieldPath}': must contain at least ${rule.minItems} item(s).`;
		}
		if (rule.maxItems !== undefined && value.length > rule.maxItems) {
			return `Invalid argument '${fieldPath}': must contain at most ${rule.maxItems} item(s).`;
		}
		for (let i = 0; i < value.length; i++) {
			const itemError = validateValue(rule.items ?? {}, value[i], `${fieldPath}[${i}]`);
			if (itemError !== null) return itemError;
		}
		return null;
	}
	if (rule.type === 'string') {
		if (typeof value !== 'string') return `Invalid argument '${fieldPath}': must be a string.`;
		if (rule.minLength !== undefined || rule.maxLength !== undefined) {
			const length = rule.minLength === 1 && rule.maxLength === undefined
				? (value.length < 1 ? 0 : 1)
				: countCodePointsBounded(value, rule.maxLength ?? rule.minLength);
			if (rule.minLength !== undefined && length < rule.minLength) {
				return `Invalid argument '${fieldPath}': must have at least ${rule.minLength} character(s).`;
			}
			if (rule.maxLength !== undefined && length > rule.maxLength) {
				return `Invalid argument '${fieldPath}': must have at most ${rule.maxLength} character(s).`;
			}
		}
		if (rule.pattern && !new RegExp(rule.pattern).test(value)) {
			if (rule.pattern === id.pattern) {
				return `Invalid argument '${fieldPath}': must be a 32-character lowercase hex id.`;
			}
			return `Invalid argument '${fieldPath}': does not match required format.`;
		}
		if (rule.enum && !rule.enum.includes(value)) {
			return `Invalid argument '${fieldPath}': must be one of ${rule.enum.join(', ')}.`;
		}
		return null;
	}
	if (rule.type === 'integer') {
		if (!Number.isSafeInteger(value)) return `Invalid argument '${fieldPath}': must be an integer.`;
		if (rule.minimum !== undefined && value < rule.minimum) return `Invalid argument '${fieldPath}': must be >= ${rule.minimum}.`;
		if (rule.maximum !== undefined && value > rule.maximum) return `Invalid argument '${fieldPath}': must be <= ${rule.maximum}.`;
		return null;
	}
	if (rule.type === 'number') {
		if (typeof value !== 'number' || !Number.isFinite(value)) return `Invalid argument '${fieldPath}': must be a finite number.`;
		if (rule.minimum !== undefined && value < rule.minimum) return `Invalid argument '${fieldPath}': must be >= ${rule.minimum}.`;
		if (rule.maximum !== undefined && value > rule.maximum) return `Invalid argument '${fieldPath}': must be <= ${rule.maximum}.`;
		return null;
	}
	if (rule.type === 'boolean') {
		return typeof value === 'boolean' ? null : `Invalid argument '${fieldPath}': must be a boolean.`;
	}
	return `Invalid argument '${fieldPath}'.`;
}

/**
 * Return a 320-code-unit preview and complete UTF-16 body length for a discovery row.
 * @param {object} note Native note row whose body is replaced by a preview.
 * @returns {object} Note metadata, preview, UTF-16 body length, and truncation state.
 */
function summary(note) {
	const {
		body = '',
		encryption_applied: _encryptionApplied,
		deleted_time: _deletedTime,
		is_locked: _isLocked,
		...metadata
	} = note;
	const preview = utf16Prefix(body, 320);
	return { ...metadata, parent_id: normalizeRootParent(note.parent_id), preview: preview.text, body_length: body.length, bodyTruncated: preview.truncated };
}

/** Project the same native snapshot metadata in every read mode. */
function nativeNoteMetadata(note) {
	const { body, encryption_applied, deleted_time, is_locked, ...metadata } = note;
	const todoCompletedTime = note.todo_completed ?? 0;
	return {
		...metadata,
		parent_id: normalizeRootParent(note.parent_id),
		notebook_id: normalizeRootParent(note.notebook_id ?? note.parent_id),
		notebook_title: note.notebook_title ?? null,
		tags: note.tags ?? [],
		is_todo: note.is_todo === true || note.is_todo === 1,
		todo_completed: Boolean(todoCompletedTime),
		todo_completed_time: todoCompletedTime,
		todo_due: note.todo_due ?? 0,
		source_url: note.source_url ?? '',
		source: note.source ?? '',
		source_application: note.source_application ?? '',
	};
}

/** Extract the same positive, non-filter keyword needles used by the upstream search tool. */
function queryKeywords(query) {
	return (query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [])
		.filter(token => !token.includes(':') && !token.startsWith('-'))
		.flatMap(token => token.split(/\s+/))
		.map(token => token.replace(/^["*]+|["*]+$/g, '').toLowerCase())
		.filter(Boolean);
}

/**
 * Locate a positive keyword in the note body and return its most specific Markdown section.
 * @param {object} note Search result note with optional body and markup language.
 * @param {string} query Original search query used to select positive keywords.
 * @param {boolean} keywordSource Whether this result came from keyword-matched source text.
 * @returns {{section?: string, section_heading?: string}} Matching section metadata, or an empty object.
 */
function searchSection(note, query, keywordSource) {
	if (!keywordSource || note.markup_language === 2) return {};
	const text = note.body ?? '';
	const lower = text.toLowerCase();
	let anchor = -1;
	for (const keyword of queryKeywords(query)) {
		const match = lower.indexOf(keyword);
		if (match < 0) continue;
		// Lowercasing can expand a Unicode character; convert that index back to source coordinates.
		anchor = lowercaseIndexToUtf16Offset(text, match);
		break;
	}
	if (anchor < 0) return {};
	// Children follow parents, so the last enclosing entry is the most specific section.
	const section = noteOutline(text).findLast(entry => anchor >= entry.start_offset && anchor < entry.end_offset);
	return section ? { section: section.path, section_heading: section.heading } : {};
}

/**
 * Center an excerpt near the first positive keyword without splitting a surrogate pair.
 * @param {string} bodyText Note body to normalize and excerpt.
 * @param {string} query Search query whose positive keyword anchors the excerpt.
 * @returns {string} Whitespace-normalized excerpt with ellipses where content was omitted.
 */
function makeSnippet(bodyText, query) {
	const snippetChars = 240;
	const normalised = bodyText.replace(/\s+/g, ' ').trim();
	if (!normalised) return '';
	if (normalised.length <= snippetChars) return normalised;

	const keywords = queryKeywords(query);
	const lower = normalised.toLowerCase();
	let anchor = -1;
	for (const keyword of keywords) {
		const match = lower.indexOf(keyword);
		if (match >= 0) {
			anchor = lowercaseIndexToUtf16Offset(normalised, match);
			break;
		}
	}
	if (anchor < 0) return utf16Prefix(normalised, snippetChars).text.trimEnd() + '…';

	const start = adjustUtf16Start(normalised, Math.max(0, anchor - Math.floor(snippetChars / 3)));
	const end = adjustUtf16End(normalised, Math.min(normalised.length, start + snippetChars));
	const prefix = start > 0 ? '…' : '';
	const suffix = end < normalised.length ? '…' : '';
	return prefix + normalised.slice(start, end).trim() + suffix;
}

/**
 * Register the headless MCP catalog with one shared active-payload allowance.
 * Calls retain supplied request/response owners through transport cleanup; direct calls release their temporary owners on completion.
 * @param {object} service Account-scoped service that supplies the catalog operations.
 * @param {object} [options] Catalog construction options.
 * @param {boolean} [options.allowWrites=false] Enables MCP write tools.
 * @param {boolean} [options.allowAttachmentWrites=true] Keeps attachment mutation tools available when general writes are enabled.
 * @param {boolean} [options.semanticEnabled=true] Publishes semantic and hybrid search when the semantic engine is available.
 */
export function createTools(service, { allowWrites = false, allowAttachmentWrites = true, semanticEnabled = true, noteFileResources, readBodyFile = readNoteBodyFile, readFile = readBinaryFile, payloadCapacity = createPayloadCapacity() } = {}) {
	if (typeof allowWrites !== 'boolean' || typeof allowAttachmentWrites !== 'boolean' || typeof semanticEnabled !== 'boolean') throw new Error('invalid_mcp_write_flags');
	const present = createAccountResultPresenter();
	// Direct tool users allocate a snapshot store only when a file is requested.
	let fileResources = noteFileResources;
	/** Reuse the account/server export store, allocating lazily for direct catalog callers. */
	const getFileResources = () => {
		fileResources ??= createNoteFileResources({ payloadCapacity });
		return fileResources;
	};
	const tools = new Map();
	/** Store each definition with its title, runner, and MCP safety annotations. */
	function add(name, description, inputSchema, run, annotations = readAnnotations, metadata) {
		const toolTitle = toolTitles[name];
		if (!toolTitle) throw new Error(`Missing title for MCP tool: ${name}`);
		tools.set(name, {
			definition: {
				name,
				title: toolTitle,
				description,
				inputSchema,
				outputSchema: getToolOutputSchema(name),
				annotations: { ...annotations },
				...(metadata ? { _meta: metadata } : {}),
			},
			run,
		});
	}

	add('get_status', 'Return account identity, semantic index state, sync status, and decryption state.', object({}), (_args, signal) => service.status(signal));
	add('get_storage_summary', 'Return approximate account storage usage by category (notes, revisions, attachments, trash, conflicts), local host disk usage, and per-notebook note and revision sizes.', object({}), (_args, signal) => service.storageSummary(signal));
	add('list_notebooks', 'List notebooks with ids, titles, parent_id (null for root), and active note counts.', object({}), async (_args, signal) => {
		const result = await service.listAllNotebooks(signal);
		return { notebooks: result.notebooks.map(notebook => ({
			...notebook,
			parent_id: normalizeRootParent(notebook.parent_id),
		})) };
	});
	add('list_tags', 'List all tags (including unused) with ids and titles.', object({}), (_args, signal) => service.listTags(signal));
	add('list_notes', 'List notes by ascending id with 320-unit previews. Even empty pages can have hasMore=true. Continue until hasMore=false.', object({
		notebook_id: { ...id, description: 'Filter by notebook id.' },
		page: { ...page, description: 'Page number.' },
		limit: { ...limit, description: 'Max notes per page.' },
	}), async (args, signal) => {
		const result = await service.listNotes({
			...(args.notebook_id === undefined ? {} : { notebookId: args.notebook_id }),
			page: args.page,
			limit: args.limit ?? 20,
		}, signal);
		return { ...result, items: result.items.map(summary) };
	});
	const searchDescription = [
		semanticEnabled
			? 'Keyword or hybrid search by note. For chunks use semantic_search_notes, for exact lines use grep_notes.'
			: 'Note-level keyword search (one row per note). Use grep_notes for exact/regex line search.',
		'Keyword filters (AND with spaces, - negates): notebook:"Name", tag:Name, title:Text, body:Text, any:1, type:note|todo, iscompleted:0|1, created:/updated:/due:YYYYMMDD or day-N/week-N/month-N/year-N, sourceurl:, resource:mime.',
		semanticEnabled
			? 'Hybrid takes plain text on page 1 only. Its optional notebook_id scope survives keyword fallback on provider failure.'
			: 'Use notebook:"Name" to scope keyword search. Keyword mode accepts Joplin filter syntax and supports paging.',
	].join('\n');
	const searchMode = semanticEnabled
		? { type: 'string', enum: ['keyword', 'hybrid'], default: 'keyword', description: 'Search mode.' }
		: { type: 'string', enum: ['keyword'], default: 'keyword', description: 'Keyword search only.' };
	add('search_notes', searchDescription, object({
		query: {
			type: 'string',
			minLength: 1,
			description: semanticEnabled
				? 'Joplin filter query in keyword mode; plain text in hybrid mode.'
				: 'Joplin filter query for note-level keyword search.',
		},
		limit: { ...limit, description: 'Max results.' },
		page: { ...page, description: 'Page number (keyword mode only).' },
		mode: searchMode,
		...(semanticEnabled ? { notebook_id: { ...id, description: 'Notebook id filter for hybrid mode only.' } } : {}),
	}, ['query']), async (args, signal) => {
		const mode = args.mode ?? 'keyword';
		if (args.notebook_id !== undefined && mode !== 'hybrid') throw new ServiceError('notebook_filter_requires_semantic_engine');
		const result = await service.search({
			query: args.query,
			mode,
			page: args.page,
			limit: args.limit ?? 20,
			...(args.notebook_id === undefined ? {} : { notebookId: args.notebook_id }),
		}, signal);
		const { items, notebookId, ...metadata } = result;
		const includeSearchMetadata = mode === 'hybrid';
		// Keep one row per note; hybrid results add their engine details to that row.
		const results = items.map(note => ({
			id: note.id,
			title: note.title,
			notebook_id: normalizeRootParent(note.parent_id ?? note.notebook_id),
			updated_time: note.updated_time,
			snippet: makeSnippet(note.body ?? '', args.query),
			body_length: (note.body ?? '').length,
			...searchSection(note, args.query, result.executedMode === 'keyword'
				|| (mode === 'hybrid' && ['keyword', 'hybrid'].includes(note.provenance))),
			...(includeSearchMetadata ? Object.fromEntries(
				['score', 'provenance', 'semanticExcerpt', 'chunk']
					.filter(key => Object.hasOwn(note, key))
					.map(key => [key, note[key]]),
			) : {}),
		}));
		return {
			...metadata,
			...(notebookId === undefined ? {} : { notebook_id: normalizeRootParent(notebookId) }),
			results,
		};
	});
	if (semanticEnabled) add('semantic_search_notes', [
		'Rank chunks by meaning. Multiple hits per note, no paging. Use search_notes for notes or grep_notes for lines.',
		'Use at most one of notebook_id and tag_id.',
	].join(' '), object({
		query: { type: 'string', minLength: 1, description: 'Free-text semantic query.' },
		notebook_id: { ...id, description: 'Notebook scope.' },
		tag_id: { ...id, description: 'Tag scope.' },
		relevance: {
			type: 'string',
			enum: ['strict', 'normal', 'loose'],
			description: 'Similarity preset and result cap: strict (5), normal (10), or loose (20).',
			default: 'normal',
		},
	}, ['query']), async (args, signal) => {
		if (!args.query.trim()) throw new ServiceError('invalid_query');
		if (args.notebook_id !== undefined && args.tag_id !== undefined) throw new ServiceError('semantic_scope_conflict');
		const result = await service.semanticSearchNotes({
			query: args.query,
			...(args.notebook_id === undefined ? {} : { notebookId: args.notebook_id }),
			...(args.tag_id === undefined ? {} : { tagId: args.tag_id }),
			relevance: args.relevance ?? 'normal',
		}, signal);
		return {
			results: result.items.map(item => ({
				note_id: item.noteId,
				title: item.title ?? null,
				notebook_id: normalizeRootParent(item.notebookId),
				chunk_index: item.chunkIndex,
				chunk_text: item.chunkText,
				score: Number(item.score.toFixed(3)),
			})),
			total: result.total,
		};
	});

	const readSchema = object({
		id: { ...id, description: 'Note id.' },
		output: { type: 'string', enum: ['inline', 'file', 'metadata'], default: 'inline', description: 'inline (body), metadata (size/hash only), or file (UTF-8 export). Non-inline rejects selectors.' },
		outline: { type: 'boolean', description: 'Return Markdown heading outline only (inline, no selectors).' },
		section: { type: 'string', minLength: 1, description: 'Markdown outline path (e.g. "0", "1.2") or unique heading, including subsections.' },
		offset: { type: 'integer', description: 'UTF-16 start offset.', minimum: 0 },
		max_chars: { type: 'integer', description: 'Max UTF-16 code units (0 returns remainder).', minimum: 0 },
		start_line: { type: 'integer', description: 'Inclusive 1-based first line (rejects char selectors).', minimum: 1 },
		end_line: { type: 'integer', description: 'Inclusive 1-based last line (rejects char selectors).', minimum: 1 },
	}, ['id']);
	const readDescription = [
		`Read one note by id with its revision_id${allowWrites ? ' (for update_note.base_revision_id)' : ''}, metadata, and line count.`,
		'Slice by UTF-16 offsets or 1-based lines. Markdown outline=true lists paths. Read a section by path (0 for preamble) or unique heading. Refresh outline after edits.',
		'Use output=metadata for size/hash only or output=file to export large notes.',
	].join(' ');
	/** Read one native snapshot, then derive inline, outline, file or metadata output from that exact source. */
	const readNote = async (args, signal, context) => {
		const lineMode = Object.hasOwn(args, 'start_line') || Object.hasOwn(args, 'end_line');
		const hasCharacterSelector = ['offset', 'max_chars'].some(key => Object.hasOwn(args, key));
		const outlineMode = args.outline === true;
		const sectionMode = Object.hasOwn(args, 'section');
		if (['file', 'metadata'].includes(args.output) && (hasCharacterSelector || lineMode || outlineMode || sectionMode)) {
			throw new ServiceError('note_file_slice_conflict');
		}
		if ((outlineMode && (sectionMode || hasCharacterSelector || lineMode)) || (sectionMode && lineMode)) {
			throw new ServiceError('note_navigation_conflict');
		}
		if (lineMode && hasCharacterSelector) throw new ServiceError('note_slice_conflict');
		if (lineMode && args.start_line !== undefined && args.end_line !== undefined && args.end_line < args.start_line) {
			throw new ServiceError('invalid_note_line_range');
		}
		const note = await service.readNoteWithRevision(args.id, signal);
		const text = note.body ?? '';
		const metadata = nativeNoteMetadata(note);
		if ((outlineMode || sectionMode) && note.markup_language === 2) throw new ServiceError('note_navigation_unsupported');
		const sections = outlineMode || sectionMode ? noteOutline(text) : undefined;
		const selectedSection = sectionMode ? resolveNoteSection(sections, args.section) : undefined;
		if (outlineMode) {
			return { ...metadata, body_length: text.length, body_total_line_count: bodyTotalLineCount(text), outline: sections };
		}
		if (args.output === 'file') {
			// Export the same snapshot whose revision will guard a later update.
			const { file, resource } = getFileResources().exportNote(note, context.responsePayload);
			return embeddedResourceResult({
				...metadata, body_total_line_count: bodyTotalLineCount(text), file,
			}, resource.uri, resource.mimeType, resource.blob);
		}
		if (args.output === 'metadata') return { ...metadata, ...bodyMetadata(text) };
		const sliceStart = selectedSection?.start_offset ?? 0;
		const sliceEnd = selectedSection?.end_offset ?? text.length;
		let offset;
		let end;
		let chunk;
		let returnedLineRange;
		if (lineMode) {
			const lines = bodyLines(text);
			const requestedStart = args.start_line ?? 1;
			const requestedEnd = args.end_line ?? lines.length;
			if (requestedStart > lines.length) {
				offset = text.length;
				end = text.length;
				chunk = '';
				returnedLineRange = { body_start_line: null, body_end_line: null };
			} else {
				const startLine = lines[requestedStart - 1];
				const endLine = lines[Math.min(requestedEnd, lines.length) - 1];
				offset = startLine.start;
				end = endLine.separator_end;
				chunk = text.slice(offset, end);
				returnedLineRange = {
					body_start_line: startLine.line_number,
					body_end_line: endLine.line_number,
				};
			}
		} else {
			({ body: chunk, offset, end } = sliceUtf16(text, args.offset, args.max_chars, sliceStart, sliceEnd));
		}
		const nextOffset = end < sliceEnd ? end : null;
		return {
			...metadata,
			body: chunk,
			body_total_line_count: bodyTotalLineCount(text),
			...(returnedLineRange ?? {}),
			...(selectedSection ? {
				section_path: selectedSection.path, section_heading: selectedSection.heading,
				section_start_offset: sliceStart, section_end_offset: sliceEnd,
			} : {}),
			body_length: text.length,
			body_offset: offset,
			body_returned_chars: chunk.length,
			has_more: end < sliceEnd,
			next_offset: nextOffset,
		};
	};
	add('read_note', readDescription, readSchema, readNote);

	if (allowWrites) {
		/** Host-supplied file reference shared by both note write operations. */
		const bodyFile = {
			...object({
				download_url: { type: 'string', minLength: 1, description: 'HTTPS download URL.' },
				file_id: { type: 'string', minLength: 1, description: 'Client file id.' },
				mime_type: { type: 'string', description: 'MIME type.' },
				file_name: { type: 'string', description: 'File name.' },
			}, ['download_url', 'file_id']),
			description: 'UTF-8 body. Populated automatically by file-upload hosts; do not supply local paths or invented URLs.',
		};
		const createNoteSchema = object({
			title: { ...title, minLength: 1, description: 'Note title.' },
			body: { ...body, description: 'Markdown note body. End non-empty notes with a trailing newline.' },
			body_file: bodyFile,
			notebook_id: { ...id, description: 'Destination id from list_notebooks.' },
			is_todo: { type: 'boolean', description: 'Create as a to-do.' },
			todo_due: { type: 'integer', description: 'Unix epoch ms (0 = none).' },
			source_url: { type: 'string', description: 'Origin URL.' },
		}, ['title', 'notebook_id']);
		add('create_note', 'Create a Markdown note in notebook_id from list_notebooks. Returns revision_id and body measurements. Use body_file for large notes on HTTPS-file hosts.',
			createNoteSchema, async (args, signal, context) => {
				if (Object.hasOwn(args, 'body_file') && Object.hasOwn(args, 'body')) throw new ServiceError('note_file_body_conflict');
				let createArgs = args;
				if (Object.hasOwn(args, 'body_file')) {
					const { body_file, ...noteFields } = args;
					createArgs = { ...noteFields, body: await readBodyFile(body_file, signal, context.requestPayload) };
				}
				const note = await service.createNoteWithRevision(createArgs, signal);
				if (typeof note?.body !== 'string') throw new ServiceError('write_outcome_unknown', true);
				return {
					id: note.id,
					title: note.title,
					notebook_id: normalizeRootParent(note.notebook_id ?? note.parent_id),
					updated_time: note.updated_time,
					revision_id: note.revision_id,
					...bodyMetadata(note.body),
				};
			}, openWorldCreateAnnotations, { 'openai/fileParams': ['body_file'] });

		const updateSchema = object({
			id: { ...id, description: 'Note id.' },
			base_revision_id: { ...id, description: 'Current revision_id from read_note, grep_notes, create_note, or update_note.' },
			title: { ...title, description: 'Note title.' },
			body: { ...body, description: 'Replaces the entire note body; never pass a partial slice or section from read_note. Conflicts with body_file, body_patch, and replace_text. End non-empty notes with a trailing newline.' },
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
			replace_text: {
				...object({
					find: { type: 'string', minLength: 1, description: 'Exact snippet occurring once in the body.' },
					replace: { type: 'string', description: 'Replacement text.' },
				}, ['find', 'replace']),
				description: 'Replace one unique exact snippet.',
			},
			notebook_id: { ...id, description: 'Move to notebook id.' },
			is_todo: { type: 'boolean', description: 'Convert to/from a to-do (resets todo_due and todo_completed unless explicitly supplied).' },
			todo_due: { type: 'integer', description: 'Unix epoch ms (0 clears).' },
			todo_completed: { type: 'boolean', description: 'Mark to-do complete or open.' },
			source_url: { type: 'string', description: 'Origin URL ("" clears).' },
		}, ['id', 'base_revision_id']);
		// Require at least one update field alongside the two identifiers.
		updateSchema.minProperties = 3;
		// Preserve the host hint: it supplies a downloadable file reference; this server cannot read client-local paths.
		add('update_note', 'Use base_revision_id to update metadata or edit the body. Supply at most one of replace_text, body_patch, body or body_file. Preserves Markdown/HTML. Reread on note_conflict.', updateSchema, async ({ id: noteId, ...changes }, signal, context) => {
			const bodyModes = ['body', 'body_file', 'body_patch', 'replace_text'];
			const selectedBodyModes = bodyModes.filter(key => Object.hasOwn(changes, key));
			if (selectedBodyModes.length > 1) throw new ServiceError('note_body_mode_conflict');
			const bodyUpdate = selectedBodyModes.length === 1;
			const fileUpdate = Object.hasOwn(changes, 'body_file');
			if (fileUpdate) {
				const { body_file, ...fields } = changes;
				// Finish the download and UTF-8 validation before any note write can start.
				changes = { ...fields, body: await readBodyFile(body_file, signal, context.requestPayload) };
			}
			const note = await service.updateNoteWithRevision(noteId, changes, signal);
			let savedBodyMetadata = {};
			if (bodyUpdate) {
				if (typeof note?.body !== 'string') throw new ServiceError('write_outcome_unknown', true);
				// The returned body and revision are one committed snapshot; measuring it avoids a racy reread.
				savedBodyMetadata = bodyMetadata(note.body);
			}
			return {
				id: note.id ?? noteId,
				updated_time: note.updated_time,
				revision_id: note.revision_id,
				previous_revision_id: note.previous_revision_id,
				changed: note.changed,
				...savedBodyMetadata,
			};
		}, openWorldUpdateAnnotations, { 'openai/fileParams': ['body_file'] });

		add('create_notebook', 'Create a notebook at root or under parent_id.', object({
			title: { ...title, description: 'Notebook title.', minLength: 1 },
			parent_id: { ...nullableId, description: 'Parent notebook id, or null for the root.' },
		}, ['title']), async (args, signal) => {
			const { parent_id: parentId, ...fields } = args;
			const notebook = await service.createNotebook({
				...fields,
				...(parentId == null ? {} : { parent_id: parentId }),
			}, signal);
			return {
				...notebook,
				parent_id: normalizeRootParent(notebook.parent_id),
			};
		}, createAnnotations);
		const manageTagsSchema = object({
			note_id: { ...id, description: 'Note id.' },
			add: { type: 'array', minItems: 1, description: 'Tag titles to attach (created if missing).', items: { type: 'string', minLength: 1 } },
			remove: { type: 'array', minItems: 1, description: 'Tag titles to detach.', items: { type: 'string', minLength: 1 } },
		}, ['note_id']);
		manageTagsSchema.minProperties = 2;
		add('manage_tags', 'Add or remove tags on a note by title (missing added tags are created).', manageTagsSchema, (args, signal) => service.manageTags(args, signal), idempotentWriteAnnotations);
	}

	registerRevisionTools(add, service, { getFileResources, allowWrites });
	registerGrepTools(add, service, { allowWrites, semanticEnabled });
	registerConflictTools(add, service, { getFileResources, allowWrites });
	registerTrashTools(add, service, { allowWrites });
	registerAttachmentReferenceTools(add, service);
	if (allowWrites) registerMaintenanceTools(add, service);
	registerAttachmentTools(add, service, { allowWrites: allowWrites && allowAttachmentWrites, readFile });

	return Object.freeze({
		list: () => [...tools.values()].map(tool => structuredClone(tool.definition)),
		has: name => tools.has(name),
		async call(name, args = {}, signal, context = {}) {
			const tool = tools.get(name);
			if (!tool) throw new ServiceError('unknown_tool');
			const validationError = validateArguments(tool.definition.inputSchema, args);
			if (validationError !== null) {
				return toolResult({ error: { code: 'invalid_tool_arguments', message: validationError } }, true);
			}
			// Direct catalog callers own temporary lifetimes; transports keep supplied owners until their cleanup.
			const requestPayload = context.requestPayload ?? payloadCapacity.createOwner({ operation: name, stage: 'request' });
			const responsePayload = context.responsePayload ?? payloadCapacity.createOwner({ operation: name, stage: 'response' });
			try {
				if (signal?.aborted) throw new ServiceError('request_cancelled');
				const value = await tool.run(args, signal, { requestPayload, responsePayload });
				if (isMcpToolResult(value)) {
					// Project resource metadata without traversing or serializing its file bytes.
					const metadata = present(name, value.structuredContent);
					value.structuredContent = metadata;
					value.content[0] = { type: 'text', text: JSON.stringify(metadata) };
					return value;
				}
				return toolResult(present(name, value));
			} catch (error) {
				// Report infrastructure and unexpected failures while keeping public tool errors stable.
				logOperationError(error, { tool: name });
				const known = error instanceof ServiceError;
				let code = known ? error.code : 'operation_failed';
				let safeMessage;
				if (known && code === 'clip_notebook_unavailable') {
					code = 'notebook_unavailable';
				}
				if (known && attachmentWriteToolNames.has(name) && attachmentFileErrorMap.has(code)) {
					[code, safeMessage] = attachmentFileErrorMap.get(code);
				} else if (known && code === 'resource_capacity_exceeded') {
					safeMessage = error.message;
				} else if (known) {
					if (code === 'notebook_not_empty'
						&& error.details && typeof error.details === 'object' && !Array.isArray(error.details)
						&& Number.isSafeInteger(error.details.active_notes) && error.details.active_notes >= 0
						&& Number.isSafeInteger(error.details.active_sub_notebooks) && error.details.active_sub_notebooks >= 0) {
						const { active_notes, active_sub_notebooks } = error.details;
						safeMessage = `This notebook contains ${active_notes} active ${active_notes === 1 ? 'note' : 'notes'} and ${active_sub_notebooks} active ${active_sub_notebooks === 1 ? 'sub-notebook' : 'sub-notebooks'}. Confirm that the entire subtree should move to Trash before calling again with recursive: true.`;
					} else if (name === 'update_note' && code === 'validation_error' && error.message !== error.code) {
						safeMessage = error.message;
					} else if (name === 'create_note' && code === 'validation_error') {
						safeMessage = revisionErrorMessages.get(code);
					} else if (revisionToolNames.has(name)
						|| (name === 'create_note' && (code.startsWith('note_file_') || code === 'invalid_note_file_input'))) {
							safeMessage = name === 'read_note_revision' && code === 'note_file_slice_conflict'
								? conflictErrorMessages.get(code)
								: revisionErrorMessages.get(code);
					} else if (conflictToolNames.has(name)) {
						safeMessage = conflictErrorMessages.get(code);
					} else if (grepToolNames.has(name)) {
						safeMessage = grepErrorMessages.get(code);
					} else if (code === 'validation_error' && error.message !== error.code) {
						safeMessage = error.message;
					}
					safeMessage ??= generalErrorMessages.get(code);
				}
				return toolResult({ error: {
					code,
					...(safeMessage ? { message: safeMessage } : {}),
					outcomeUnknown: known && error.outcomeUnknown,
					...(known && error.outcomeUnknown ? { action: 'Inspect the note/list before retrying. The write may have committed; no automatic retry was performed.' } : {}),
				} }, true);
			} finally {
				if (!context.requestPayload) requestPayload.release();
				if (!context.responsePayload) responsePayload.release();
			}
		},
	});
}
