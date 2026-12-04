/** MCP schema for native 32-character Joplin identifiers. */
const id = { type: 'string', pattern: '^[a-f0-9]{32}$' };
/** MCP schema for the service's supported page-number range. */
const page = { type: 'integer', minimum: 1, maximum: 1000000, default: 1 };
/** MCP schema for the existing tool page-size range. */
const limit = { type: 'integer', minimum: 1, maximum: 100, default: 20 };
/** Build a closed input object so callers cannot add backend selectors. */
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
/** MCP annotations for read-only note search. */
const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** Register the line-oriented search tool for the exact current note bodies. */
export function registerGrepTools(add, service) {
	add('grep_notes',
		'Exact literal or per-line regex search in note bodies (use search_notes for keyword/filter queries or semantic_search_notes for semantic chunks). Optional note_ids and notebook_ids are unioned (unavailable explicit ids fail). Regex has a 30s budget. Returns revision_id usable with update_note.',
		object({
			pattern: { type: 'string', minLength: 1, maxLength: 1024, description: 'Literal or per-line regex pattern.' },
			mode: { type: 'string', enum: ['literal', 'regex'], default: 'literal', description: 'Match mode.' },
			case_sensitive: { type: 'boolean', default: true, description: 'Case-sensitive match.' },
			note_ids: { type: 'array', description: 'Filter by note ids.', items: { ...id } },
			notebook_ids: { type: 'array', description: 'Filter by notebook ids.', items: { ...id } },
			include_descendants: { type: 'boolean', default: true, description: 'Include child notebooks.' },
			context_before: { type: 'integer', minimum: 0, maximum: 100, default: 0, description: 'Context lines before match.' },
			context_after: { type: 'integer', minimum: 0, maximum: 100, default: 0, description: 'Context lines after match.' },
			max_line_chars: { type: 'integer', minimum: 1, description: 'UTF-16 line preview clip length.' },
			page: { ...page, description: 'Page number.' },
			limit: { ...limit, description: 'Max matching lines per page.' },
		}, ['pattern']),
		(args, signal) => service.grepNotes({
			pattern: args.pattern,
			mode: args.mode ?? 'literal',
			case_sensitive: args.case_sensitive ?? true,
			note_ids: args.note_ids,
			notebook_ids: args.notebook_ids,
			include_descendants: args.include_descendants ?? true,
			context_before: args.context_before ?? 0,
			context_after: args.context_after ?? 0,
			max_line_chars: args.max_line_chars,
			page: args.page ?? 1,
			limit: args.limit ?? 20,
		}, signal),
		readAnnotations,
	);
}
