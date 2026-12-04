import { createHash } from 'node:crypto';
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
import { getToolOutputSchema } from './output-schemas.mjs';
import { createAccountResultPresenter } from './account-identity.mjs';

const id = { type: 'string', pattern: '^[a-f0-9]{32}$' };
const page = { type: 'integer', minimum: 1, maximum: 1000000, default: 1 };
const limit = { type: 'integer', minimum: 1, maximum: 100, default: 20 };
const title = { type: 'string' };
const body = { type: 'string' };
/** Build a closed object schema so callers cannot smuggle extra selectors. */
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

/** Strip descriptions when cloning root properties into anyOf branches to avoid repeating prose. */
function bareProperties(properties) {
	return Object.fromEntries(Object.entries(properties).map(([key, prop]) => {
		if (!prop || typeof prop !== 'object' || !Object.hasOwn(prop, 'description')) return [key, prop];
		const { description: _description, ...rest } = prop;
		return [key, rest];
	}));
}

/** Complete shorthand required-only anyOf branches for clients that inspect branches independently. */
function completeRequiredOnlyAnyOfBranches(schema) {
	if (schema.type !== 'object' || !schema.properties || !Array.isArray(schema.anyOf)) return schema;
	const branchProperties = bareProperties(schema.properties);
	return {
		...schema,
		anyOf: schema.anyOf.map(branch => {
			if (Object.keys(branch).length !== 1 || !Array.isArray(branch.required)) return branch;
			return {
				type: schema.type,
				properties: branchProperties,
				required: [...new Set([...(schema.required ?? []), ...branch.required])],
				additionalProperties: schema.additionalProperties,
			};
		}),
	};
}

/** Human-readable titles for every tool in the fixed MCP catalog. */
const toolTitles = Object.freeze({
	get_status: 'Get Status',
	list_notebooks: 'List Notebooks',
	list_tags: 'List Tags',
	list_notes: 'List Notes',
	search_notes: 'Search Notes',
	semantic_search_notes: 'Semantic Search Notes',
	grep_notes: 'Grep Notes',
	read_note: 'Read Note',
	get_note: 'Get Note (Deprecated)',
	create_note: 'Create Note',
	update_note: 'Update Note',
	delete_note: 'Delete Note',
	create_notebook: 'Create Notebook',
	manage_tags: 'Manage Tags',
	list_revisions: 'List Revisions',
	list_note_revisions: 'List Note Revisions',
	read_note_revision: 'Read Note Revision',
	compare_note_revisions: 'Compare Note Revisions',
	list_conflicts: 'List Conflicts',
	read_conflict: 'Read Conflict',
	list_trash: 'List Trash',
	restore_note: 'Restore Note',
	restore_notebook: 'Restore Notebook',
	list_attachment_notes: 'List Attachment Notes',
	update_notebook: 'Update Notebook',
	delete_notebook: 'Delete Notebook',
	create_tag: 'Create Tag',
	rename_tag: 'Rename Tag',
	list_note_attachments: 'List Note Attachments',
	read_attachment: 'Read Attachment',
	create_attachment: 'Create Attachment',
	update_attachment: 'Update Attachment',
});

const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const createAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const openWorldCreateAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const openWorldUpdateAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const idempotentWriteAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const deleteAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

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
	['note_slice_conflict', 'Line selectors cannot be combined with offset, max_chars or length.'],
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
	['note_patch_body_conflict', 'body_patch cannot be combined with body_file, body or replace_text. Choose one body-edit mode.'],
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
	['invalid_attachment_input', 'The attachment request is invalid.'],
	['unsupported_attachment_property', 'The attachment update contains an unsupported property.'],
	['empty_attachment_update', 'The attachment update does not contain any changes.'],
	['attachment_unavailable', 'The attachment is not available.'],
	['attachment_file_unavailable', 'The attachment file bytes are not available locally.'],
	['attachment_content_conflict', 'content_base64 and content_file cannot be combined.'],
	['attachment_content_required', 'Supply either content_base64 or content_file.'],
	['invalid_attachment_reference_input', 'The attachment reference request is invalid.'],
	['invalid_query', 'The search query must not be blank.'],
	['invalid_search_mode', 'Search mode must be keyword, semantic, or hybrid.'],
	['notebook_filter_requires_semantic_engine', 'notebookId filtering in search_notes requires an available semantic engine.'],
	['semantic_query_syntax_not_supported', 'Semantic and hybrid search require plain text without Joplin filter syntax.'],
	['semantic_pagination_not_supported', 'Semantic and hybrid search support page 1 only.'],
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
]);
const revisionToolNames = new Set([
	'read_note', 'get_note', 'update_note',
	'list_revisions', 'list_note_revisions', 'read_note_revision', 'compare_note_revisions',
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

/** Return a bounded preview for the existing sidecar list and search fields. */
function summary(note) {
	const { body = '', ...metadata } = note;
	return { ...metadata, preview: body.slice(0, 320), bodyTruncated: body.length > 320 };
}

/** Measure a note body using the UTF-16 and exact UTF-8 conventions exposed by read tools. */
function bodyMetadata(text) {
	return {
		body_length: text.length,
		body_size_bytes: Buffer.byteLength(text, 'utf8'),
		body_sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
		body_total_line_count: bodyTotalLineCount(text),
	};
}

/** Preserve native to-do timing and origin metadata, using Joplin's empty values when omitted. */
function nativeNoteMetadata(note) {
	return {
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

/** Locate a real keyword in source text before resolving its enclosing Markdown section. */
function searchSection(note, query, keywordSource) {
	if (!keywordSource || note.markup_language === 2) return {};
	const text = note.body ?? '';
	const lower = text.toLowerCase();
	let anchor = -1;
	for (const keyword of queryKeywords(query)) {
		const match = lower.indexOf(keyword);
		if (match < 0) continue;
		// Lowercasing can expand a Unicode character; convert that index back to source coordinates.
		let lowerOffset = 0;
		let sourceOffset = 0;
		for (const character of text) {
			const lowerLength = character.toLowerCase().length;
			if (lowerOffset + lowerLength > match) break;
			lowerOffset += lowerLength;
			sourceOffset += character.length;
		}
		anchor = sourceOffset;
		break;
	}
	if (anchor < 0) return {};
	// Children follow parents, so the last enclosing entry is the most specific section.
	const section = noteOutline(text).findLast(entry => anchor >= entry.start_offset && anchor < entry.end_offset);
	return section ? { section: section.path, section_heading: section.heading } : {};
}

/** Center a 240-character excerpt near the first non-filter query keyword. */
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
		if (match >= 0) { anchor = match; break; }
	}
	if (anchor < 0) return normalised.slice(0, snippetChars).trimEnd() + '…';

	const start = Math.max(0, anchor - Math.floor(snippetChars / 3));
	const end = Math.min(normalised.length, start + snippetChars);
	const prefix = start > 0 ? '…' : '';
	const suffix = end < normalised.length ? '…' : '';
	return prefix + normalised.slice(start, end).trim() + suffix;
}

/**
 * Register the Desktop-compatible catalog with one shared active-payload allowance.
 * Calls retain supplied request/response owners through transport cleanup; direct calls release their temporary owners on completion.
 * @param {object} service Account-scoped service that supplies the catalog operations.
 * @param {object} [options] Catalog construction options.
 * @param {boolean} [options.allowWrites=false] Enables MCP write tools.
 * @param {boolean} [options.allowAttachmentWrites=true] Keeps attachment mutation tools available when general writes are enabled.
 */
export function createTools(service, { allowWrites = false, allowAttachmentWrites = true, noteFileResources, readBodyFile = readNoteBodyFile, readFile = readBinaryFile, payloadCapacity = createPayloadCapacity() } = {}) {
	if (typeof allowWrites !== 'boolean' || typeof allowAttachmentWrites !== 'boolean') throw new Error('invalid_mcp_write_flags');
	const present = createAccountResultPresenter(service);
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
		// The host rewrites a file property at the root; that rewrite does not reach copies nested in completed anyOf branches.
		const publishedInputSchema = Object.hasOwn(metadata ?? {}, 'openai/fileParams')
			? inputSchema
			: completeRequiredOnlyAnyOfBranches(inputSchema);
		tools.set(name, {
			definition: {
				name,
				title: toolTitle,
				description,
				inputSchema: publishedInputSchema,
				outputSchema: getToolOutputSchema(name),
				annotations: { ...annotations },
				...(metadata ? { _meta: metadata } : {}),
			},
			run,
		});
	}

	add('get_status', 'Return account identity, semantic index state, sync status, and decryption state.', object({}), (_args, signal) => service.status(signal));
	add('list_notebooks', 'List notebooks with ids, titles, parent_id (null for root), and active note counts.', object({}), async (_args, signal) => {
		const result = await service.listAllNotebooks(signal);
		// This Desktop-compatible tool exposes the complete notebook list without sidecar pagination metadata.
		return { notebooks: result.notebooks };
	});
	add('list_tags', 'List all tags (including unused) with ids and titles.', object({}), (_args, signal) => service.listTags(signal));
	add('list_notes', 'List notes ordered by id ascending with 320-char previews (filtered after paging). Use read_note for full content.', object({
		notebookId: { ...id, description: 'Filter by notebook id.' },
		page: { ...page, description: 'Page number.' },
		limit: { ...limit, description: 'Max notes per page.' },
	}), async (args, signal) => {
		const result = await service.listNotes({ notebookId: args.notebookId, page: args.page, limit: args.limit ?? 20 }, signal);
		return { ...result, items: result.items.map(summary) };
	});
	add('search_notes', [
		'Note-level keyword (default), semantic, or hybrid search (one row per note). Use semantic_search_notes for semantic chunks or grep_notes for exact/regex line search.',
		'Keyword filters (AND with spaces, - negates): notebook:"Name", tag:Name, title:Text, body:Text, any:1, type:note|todo, iscompleted:0|1, created:/updated:/due:YYYYMMDD or day-N/week-N/month-N/year-N, sourceurl:, resource:mime.',
		'Semantic/hybrid require plain text, support page 1 only, and accept optional notebookId; without notebookId, hybrid falls back to keyword when semantic is unavailable.',
	].join('\n'), object({
		query: { type: 'string', description: 'Joplin filter query in keyword mode; plain text in semantic/hybrid.', minLength: 1 },
		limit: { ...limit, description: 'Max results.' },
		page: { ...page, description: 'Page number (keyword mode only).' },
		mode: { type: 'string', enum: ['keyword', 'semantic', 'hybrid'], default: 'keyword', description: 'Search mode.' },
		notebookId: { ...id, description: 'Notebook id filter (semantic/hybrid).' },
	}, ['query']), async (args, signal) => {
		const result = await service.search({ ...args, limit: args.limit ?? 20 }, signal);
		const { items, ...metadata } = result;
		const includeSearchMetadata = args.mode === 'semantic' || args.mode === 'hybrid';
		// Keep one Desktop-style row per match; semantic modes add their engine details to that row.
		const results = items.map(note => ({
			id: note.id,
			title: note.title,
			notebook_id: note.parent_id ?? note.notebook_id ?? null,
			updated_time: note.updated_time,
			snippet: makeSnippet(note.body ?? '', args.query),
			...searchSection(note, args.query, result.executedMode === 'keyword'
				|| (args.mode === 'hybrid' && ['keyword', 'hybrid'].includes(note.provenance))),
			...(includeSearchMetadata ? Object.fromEntries(
				['score', 'provenance', 'semanticExcerpt', 'chunk']
					.filter(key => Object.hasOwn(note, key))
					.map(key => [key, note[key]]),
			) : {}),
		}));
		return {
			...metadata,
			results,
		};
	});
	add('semantic_search_notes', [
		'Chunk-level semantic search (no pagination; multiple chunks per note possible). Use search_notes for note-level keyword/hybrid queries or grep_notes for exact/regex lines.',
		'Scope optionally with notebook_id or tag_id (mutually exclusive). Relevance caps: strict (5), normal (10), loose (20).',
	].join(' '), object({
		query: { type: 'string', minLength: 1, description: 'Free-text semantic query.' },
		notebook_id: { ...id, description: 'Notebook id scope (mutually exclusive with tag_id).' },
		tag_id: { ...id, description: 'Tag id scope (mutually exclusive with notebook_id).' },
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
				notebook_id: item.notebookId ?? null,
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
		length: { type: 'integer', description: 'Legacy alias for max_chars.', minimum: 1 },
		start_line: { type: 'integer', description: 'Inclusive 1-based first line (rejects char selectors).', minimum: 1 },
		end_line: { type: 'integer', description: 'Inclusive 1-based last line (rejects char selectors).', minimum: 1 },
	}, ['id']);
	const legacyReadSchema = object({
		id: { ...id, description: 'Note id.' },
		output: { type: 'string', enum: ['inline', 'file', 'metadata'], default: 'inline', description: 'Output mode.' },
		outline: { type: 'boolean', description: 'Return Markdown outline.' },
		section: { type: 'string', minLength: 1, description: 'Markdown section path or heading.' },
		offset: { type: 'integer', minimum: 0, description: 'UTF-16 start offset.' },
		max_chars: { type: 'integer', minimum: 0, description: 'Max UTF-16 code units.' },
		length: { type: 'integer', minimum: 1, description: 'Legacy alias for max_chars.' },
		start_line: { type: 'integer', minimum: 1, description: 'First 1-based line.' },
		end_line: { type: 'integer', minimum: 1, description: 'Last 1-based line.' },
	}, ['id']);
	const readDescription = [
		'Read one note by id with its revision_id (for update_note.base_revision_id), metadata, and line count.',
		'Slice inline by UTF-16 offset/max_chars or 1-based start_line/end_line (mutually exclusive). For Markdown, outline=true lists heading paths/ranges and section reads one path or unique heading (path 0 is preamble; refresh outline if revision_id changes).',
		'Use output=metadata for size/hash only or output=file to export large notes.',
	].join(' ');
	/** Read one native snapshot, then derive inline, outline, file or metadata output from that exact source. */
	const readNote = async (args, signal, context, legacyFields = false) => {
		const lineMode = Object.hasOwn(args, 'start_line') || Object.hasOwn(args, 'end_line');
		const hasCharacterSelector = ['offset', 'max_chars', 'length'].some(key => Object.hasOwn(args, key));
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
		if ((outlineMode || sectionMode) && note.markup_language === 2) throw new ServiceError('note_navigation_unsupported');
		const sections = outlineMode || sectionMode ? noteOutline(text) : undefined;
		const selectedSection = sectionMode ? resolveNoteSection(sections, args.section) : undefined;
		if (outlineMode) {
			const { body: _body, ...metadata } = note;
			return {
				...metadata, ...nativeNoteMetadata(note),
				notebook_id: note.notebook_id ?? note.parent_id ?? null,
				notebook_title: note.notebook_title ?? null,
				tags: Array.isArray(note.tags) ? note.tags : [],
				is_todo: legacyFields ? (note.is_todo ?? 0) : (note.is_todo === true || note.is_todo === 1),
				todo_completed: legacyFields ? (note.todo_completed ?? 0) : Boolean(note.todo_completed),
				body_length: text.length, totalLength: text.length,
				body_total_line_count: bodyTotalLineCount(text),
				outline: sections,
			};
		}
		if (args.output === 'file') {
			// Export the body and revision from this one native snapshot so the edited file can be checked against its source.
			const { file, resource } = getFileResources().exportNote(note, context.responsePayload);
			const { body: _body, ...metadata } = note;
			return embeddedResourceResult({
				...metadata,
				...nativeNoteMetadata(note),
				notebook_id: note.notebook_id ?? note.parent_id ?? null,
				notebook_title: note.notebook_title ?? null,
				tags: Array.isArray(note.tags) ? note.tags : [],
				is_todo: legacyFields ? (note.is_todo ?? 0) : (note.is_todo === true || note.is_todo === 1),
				todo_completed: legacyFields ? (note.todo_completed ?? 0) : Boolean(note.todo_completed),
				body_total_line_count: bodyTotalLineCount(text),
				file,
			}, resource.uri, resource.mimeType, resource.blob);
		}
		if (args.output === 'metadata') {
			const { body: _body, ...metadata } = note;
			return {
				...metadata,
				...nativeNoteMetadata(note),
				notebook_id: note.notebook_id ?? note.parent_id ?? null,
				notebook_title: note.notebook_title ?? null,
				tags: Array.isArray(note.tags) ? note.tags : [],
				is_todo: legacyFields ? (note.is_todo ?? 0) : (note.is_todo === true || note.is_todo === 1),
				todo_completed: legacyFields ? (note.todo_completed ?? 0) : Boolean(note.todo_completed),
				...bodyMetadata(text),
			};
		}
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
			offset = Math.max(sliceStart, Math.min(args.offset ?? sliceStart, sliceEnd));
			// Keep both the start and end of a chunk outside any split surrogate pair.
			if (offset > sliceStart && offset < sliceEnd && /[\uDC00-\uDFFF]/.test(text[offset] ?? '')) offset--;
			const requestedLength = args.max_chars ?? args.length;
			end = requestedLength === undefined || requestedLength === 0
				? sliceEnd
				: Math.min(offset + requestedLength, sliceEnd);
			if (end < sliceEnd && /[\uD800-\uDBFF]/.test(text[end - 1] ?? '')) end++;
			chunk = text.slice(offset, end);
		}
		const nextOffset = end < sliceEnd ? end : null;
		return {
			...note,
			...nativeNoteMetadata(note),
			body: chunk,
			body_total_line_count: bodyTotalLineCount(text),
			...(returnedLineRange ?? {}),
			...(selectedSection ? {
				section_path: selectedSection.path, section_heading: selectedSection.heading,
				section_start_offset: sliceStart, section_end_offset: sliceEnd,
			} : {}),
			notebook_id: note.notebook_id ?? note.parent_id ?? null,
			notebook_title: note.notebook_title ?? null,
			tags: Array.isArray(note.tags) ? note.tags : [],
			is_todo: legacyFields ? (note.is_todo ?? 0) : (note.is_todo === true || note.is_todo === 1),
			todo_completed: legacyFields ? (note.todo_completed ?? 0) : Boolean(note.todo_completed),
			body_length: text.length,
			body_offset: offset,
			body_returned_chars: chunk.length,
			has_more: end < sliceEnd,
			// Backward-compatible get_note fields use the same UTF-16 offsets.
			offset,
			nextOffset,
			totalLength: text.length,
			offsetUnit: 'utf16-code-unit',
		};
	};
	add('read_note', readDescription, readSchema, readNote);
	add('get_note', 'Deprecated alias for read_note (returns numeric is_todo 0/1 and todo_completed epoch ms). Use read_note instead.', legacyReadSchema, (args, signal, context) => readNote(args, signal, context, true));

	if (allowWrites) {
		const createNoteSchema = object({
			title: { ...title, minLength: 1, description: 'Note title.' },
			body: { ...body, description: 'Markdown note body.' },
			body_file: {
				...object({
					download_url: { type: 'string', minLength: 1, description: 'HTTPS download URL.' },
					file_id: { type: 'string', minLength: 1, description: 'Client file id.' },
					mime_type: { type: 'string', description: 'MIME type.' },
					file_name: { type: 'string', description: 'File name.' },
				}, ['download_url', 'file_id']),
				description: 'UTF-8 file for large notes (HTTPS download host only; mutually exclusive with body).',
			},
			notebook_id: { ...id, description: 'Destination notebook id (see list_notebooks; or pass parentId).' },
			parentId: { ...id, description: 'Legacy alias for notebook_id.' },
			is_todo: { type: 'boolean', description: 'Create as a to-do.' },
			todo_due: { type: 'integer', description: 'To-do due time in Unix epoch ms (0 = none).' },
			source_url: { type: 'string', description: 'Origin URL.' },
		}, ['title']);
		createNoteSchema.anyOf = [{ required: ['notebook_id'] }, { required: ['parentId'] }];
		add('create_note', 'Create a Markdown note in a notebook (notebook_id or legacy parentId). Returns revision_id and body measurements. Use body_file for large notes on HTTPS-file hosts.',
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
					notebook_id: note.notebook_id ?? note.parent_id,
					updated_time: note.updated_time,
					revision_id: note.revision_id,
					...bodyMetadata(note.body),
				};
			}, openWorldCreateAnnotations, { 'openai/fileParams': ['body_file'] });

		const updateSchema = object({
			id: { ...id, description: 'Note id.' },
			base_revision_id: { ...id, description: 'Current revision_id from read_note, grep_notes, create_note, or update_note.' },
			title: { ...title, description: 'Note title.' },
			body: { ...body, description: 'Full replacement body (overrides replace_text; conflicts with body_patch/body_file).' },
			body_file: {
				...object({
					download_url: { type: 'string', minLength: 1, description: 'HTTPS download URL.' },
					file_id: { type: 'string', minLength: 1, description: 'Client file id.' },
					mime_type: { type: 'string', description: 'MIME type.' },
					file_name: { type: 'string', description: 'File name.' },
				}, ['download_url', 'file_id']),
				description: 'UTF-8 replacement file for large rewrites (HTTPS download host only; conflicts with body/body_patch/replace_text).',
			},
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

Each source sequence must match once; hunks must be ordered and nonoverlapping. Prefix blank lines (a trailing empty line controls the final newline). Conflicts with body/body_file/replace_text.`,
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
			todo_due: { type: 'integer', description: 'To-do due time in Unix epoch ms (0 clears).' },
			todo_completed: { type: 'boolean', description: 'Mark to-do complete or open.' },
			source_url: { type: 'string', description: 'Origin URL ("" clears).' },
		}, ['id', 'base_revision_id']);
		// Require an update field alongside the two identifiers without repeating the file schema in union branches.
		updateSchema.minProperties = 3;
		// Preserve the host hint: it supplies a downloadable file reference; this server cannot read client-local paths.
		add('update_note', 'Update note fields using base_revision_id (reread on note_conflict). Body modes: replace_text (unique snippet), body_patch (line hunks), body (full replacement), or body_file (large rewrite). Preserves Markdown/HTML format.', updateSchema, async ({ id: noteId, ...changes }, signal, context) => {
			const patchUpdate = Object.hasOwn(changes, 'body_patch');
			if (patchUpdate && ['body_file', 'body', 'replace_text'].some(key => Object.hasOwn(changes, key))) {
				throw new ServiceError('note_patch_body_conflict');
			}
			const bodyUpdate = ['body', 'body_file', 'body_patch', 'replace_text']
				.some(key => Object.hasOwn(changes, key));
			const fileUpdate = Object.hasOwn(changes, 'body_file');
			if (fileUpdate) {
				if (['body', 'replace_text'].some(key => Object.hasOwn(changes, key))) throw new ServiceError('note_file_body_conflict');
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

		add('delete_note', 'Move a note to Trash (recoverable via list_trash / restore_note).', object({ id: { ...id, description: 'Note id.' } }, ['id']), async ({ id: noteId }, signal) => {
			const result = await service.deleteNote(noteId, signal);
			return { id: result.id ?? noteId, trashed: true };
		}, deleteAnnotations);
		add('create_notebook', 'Create a notebook, optionally under parent_id.', object({
			title: { ...title, description: 'Notebook title.', minLength: 1 },
			parent_id: { ...id, description: 'Parent notebook id.' },
		}, ['title']), (args, signal) => service.createNotebook(args, signal), createAnnotations);
		const manageTagsSchema = object({
			note_id: { ...id, description: 'Note id.' },
			add: { type: 'array', minItems: 1, description: 'Tag titles to attach (created if missing).', items: { type: 'string', minLength: 1 } },
			remove: { type: 'array', minItems: 1, description: 'Tag titles to detach.', items: { type: 'string', minLength: 1 } },
		}, ['note_id']);
		manageTagsSchema.anyOf = [{ required: ['add'] }, { required: ['remove'] }];
		add('manage_tags', 'Add or remove tags on a note by title (missing added tags are created).', manageTagsSchema, (args, signal) => service.manageTags(args, signal), idempotentWriteAnnotations);
	}

	registerRevisionTools(add, service, { getFileResources });
	registerGrepTools(add, service);
	registerConflictTools(add, service, { getFileResources });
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
			// Keep the public schema and local validation aligned while returning the documented error code.
			const missingCreateNoteDestination = name === 'create_note'
				&& args && typeof args === 'object' && !Array.isArray(args)
				&& !Object.hasOwn(args, 'notebook_id') && !Object.hasOwn(args, 'parentId')
				&& validateArguments({ ...tool.definition.inputSchema, anyOf: undefined }, args) === null;
			if (missingCreateNoteDestination) {
				return toolResult({ error: { code: 'notebook_id_required', message: 'Provide notebook_id or parentId (see list_notebooks).' } }, true);
			}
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
					const metadata = await present(name, value.structuredContent, signal);
					value.structuredContent = metadata;
					value.content[0] = { type: 'text', text: JSON.stringify(metadata) };
					return value;
				}
				return toolResult(await present(name, value, signal));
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
					if (name === 'update_note' && code === 'validation_error' && error.message !== error.code) {
						safeMessage = error.message;
					} else if (name === 'create_note' && code === 'validation_error') {
						safeMessage = revisionErrorMessages.get(code);
					} else if (revisionToolNames.has(name)
						|| (name === 'create_note' && (code.startsWith('note_file_') || code === 'invalid_note_file_input'))) {
						safeMessage = revisionErrorMessages.get(code);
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
