import { createRegexMatcher } from './grep-matching.mjs';
import { ServiceError, isHexId, pagination, requireValue } from '../errors.mjs';

const MAX_PATTERN_LENGTH = 1024;
const MAX_CONTEXT_LINES = 100;
const MAX_SCAN_PAGES = 500;
const ALLOWED_INPUT_KEYS = new Set([
	'pattern',
	'mode',
	'case_sensitive',
	'note_ids',
	'notebook_ids',
	'include_descendants',
	'context_before',
	'context_after',
	'max_line_chars',
	'page',
	'limit',
]);
const GREP_NOTE_FIELDS = [
	'id',
	'parent_id',
	'title',
	'body',
	'created_time',
	'updated_time',
	'is_todo',
	'todo_due',
	'todo_completed',
	'markup_language',
	'source_url',
	'encryption_applied',
	'deleted_time',
	'is_locked',
	'is_conflict',
].join(',');

function isPlainObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isEligibleNote(note) {
	return Boolean(
		note
		&& typeof note === 'object'
		&& note.encryption_applied === 0
		&& !note.deleted_time
		&& !note.is_locked
		&& note.is_conflict === 0,
	);
}

function validatePattern(pattern) {
	requireValue(typeof pattern === 'string' && pattern.length > 0, 'invalid_grep_input');
	let length = 0;
	for (const _ of pattern) {
		if (++length > MAX_PATTERN_LENGTH) throw new ServiceError('invalid_grep_input');
	}
}

function validateHexIdArray(value) {
	requireValue(Array.isArray(value), 'invalid_grep_input');
	const unique = [];
	const seen = new Set();
	for (const item of value) {
		requireValue(isHexId(item), 'invalid_grep_input');
		if (!seen.has(item)) {
			seen.add(item);
			unique.push(item);
		}
	}
	return unique;
}

function compileMatcher(pattern, mode, caseSensitive) {
	const source = mode === 'literal' ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern;
	try {
		return new RegExp(source, caseSensitive ? 'u' : 'iu');
	} catch {
		throw new ServiceError('invalid_grep_pattern');
	}
}

/**
 * Split text into 1-based logical lines matching CRLF/LF/CR semantics.
 * Separators are excluded from line text; trailing breaks yield a final empty line,
 * and an empty body yields one empty line.
 * @param {string} text
 * @returns {Array<{line_number: number, text: string}>}
 */
function splitLogicalLines(text) {
	const lines = [];
	let start = 0;
	let lineNumber = 1;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code !== 10 && code !== 13) continue;
		const end = index;
		let separatorEnd = index + 1;
		if (code === 13 && text.charCodeAt(separatorEnd) === 10) separatorEnd++;
		lines.push({ line_number: lineNumber++, text: text.slice(start, end) });
		start = separatorEnd;
		index = separatorEnd - 1;
	}
	lines.push({ line_number: lineNumber, text: text.slice(start) });
	return lines;
}

/** Truncate a line preview at UTF-16 boundaries without splitting a surrogate pair. */
function previewLine(text, maxLineChars) {
	let end = maxLineChars === undefined ? text.length : Math.min(text.length, maxLineChars);
	if (end > 0 && end < text.length) {
		const previous = text.charCodeAt(end - 1);
		const next = text.charCodeAt(end);
		if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
	}
	const value = text.slice(0, end);
	return { text: value, line_length: text.length, truncated: value.length < text.length };
}

function formatLine(line, maxLineChars) {
	return { line_number: line.line_number, ...previewLine(line.text, maxLineChars) };
}

/** Fetch and validate all explicit note_ids upfront, caching loaded notes to avoid refetches. */
async function loadExplicitNotes(desktop, noteIds, auth, signal) {
	const loaded = new Map();
	for (const id of [...noteIds].sort()) {
		let note;
		try {
			note = await desktop.requestJson('GET', `/notes/${id}`, {
				query: { fields: GREP_NOTE_FIELDS },
				auth,
				signal,
			});
		} catch (error) {
			if (error instanceof ServiceError && (error.code === 'not_found' || error.code === 'note_unavailable')) {
				throw new ServiceError('note_unavailable');
			}
			throw error;
		}
		if (!isEligibleNote(note)) throw new ServiceError('note_unavailable');
		requireValue(note.id === id && typeof note.body === 'string', 'invalid_backend_response');
		loaded.set(id, note);
	}
	return loaded;
}

/** Resolve explicit notebook_ids against readable folders and expand descendants safely. */
async function resolveNotebookScope(desktop, requestedIds, includeDescendants, auth, signal) {
	if (!requestedIds.length) return [];
	const allFolders = await desktop.collectAllPages(
		page => desktop.requestJson('GET', '/folders', {
			query: {
				order_by: 'id',
				order_dir: 'ASC',
				limit: 100,
				page,
				fields: 'id,parent_id,encryption_applied,deleted_time',
			},
			auth,
			signal,
		}),
		{ maxPages: MAX_SCAN_PAGES, signal },
	);
	const readableById = new Map();
	for (const folder of allFolders) {
		if (folder && folder.encryption_applied === 0 && !folder.deleted_time) {
			readableById.set(folder.id, folder);
		}
	}
	for (const id of requestedIds) {
		if (!readableById.has(id)) throw new ServiceError('notebook_unavailable');
	}
	if (!includeDescendants) return [...requestedIds].sort();

	const roots = new Set(requestedIds);
	const expanded = new Set();
	for (const folder of readableById.values()) {
		let current = folder;
		const visited = new Set();
		while (current && !visited.has(current.id)) {
			if (roots.has(current.id)) {
				expanded.add(folder.id);
				break;
			}
			visited.add(current.id);
			current = current.parent_id ? readableById.get(current.parent_id) : undefined;
		}
	}
	return [...expanded].sort();
}

/** Stream paginated note results from a Desktop collection route until exhausted. */
async function* streamPaginatedNotes(desktop, pathname, auth, signal) {
	for (let page = 1; page <= MAX_SCAN_PAGES; page++) {
		if (signal?.aborted) throw new ServiceError('request_cancelled', { cause: signal.reason });
		const result = await desktop.requestJson('GET', pathname, {
			query: {
				order_by: 'id',
				order_dir: 'ASC',
				limit: 100,
				page,
				fields: GREP_NOTE_FIELDS,
			},
			auth,
			signal,
		});
		requireValue(
			result && typeof result === 'object' && Array.isArray(result.items) && typeof result.has_more === 'boolean',
			'invalid_backend_response',
		);
		yield* result.items;
		if (result.items.length === 0 || !result.has_more) return;
	}
	throw new ServiceError('scan_limit_exceeded', { message: 'Pagination scan limit exceeded' });
}

/** Yield deduplicated eligible candidate notes in deterministic scan order. */
async function* candidateNotes(desktop, { isScoped, sortedFolderIds, explicitNotesById, auth, signal }) {
	if (!isScoped) {
		for await (const note of streamPaginatedNotes(desktop, '/notes', auth, signal)) {
			if (!isEligibleNote(note)) continue;
			requireValue(typeof note.id === 'string' && typeof note.body === 'string', 'invalid_backend_response');
			yield note;
		}
		return;
	}

	const seenNoteIds = new Set();
	for (const folderId of sortedFolderIds) {
		for await (const note of streamPaginatedNotes(desktop, `/folders/${folderId}/notes`, auth, signal)) {
			if (!note || typeof note.id !== 'string') continue;
			if (seenNoteIds.has(note.id)) continue;
			seenNoteIds.add(note.id);
			if (!isEligibleNote(note)) continue;
			requireValue(typeof note.body === 'string', 'invalid_backend_response');
			yield note;
		}
	}
	for (const [id, note] of explicitNotesById.entries()) {
		if (seenNoteIds.has(id)) continue;
		seenNoteIds.add(id);
		yield note;
	}
}

/**
 * Create the line-oriented grep domain service backed by Desktop's Data API and regex workers.
 * @param {object} desktop Desktop client returned by `createDesktopClient`.
 * @param {{noteFingerprint: (note: object) => string, regexTimeoutMs?: number}} deps
 * @returns {{grepNotes: (input: object, auth: object, signal?: AbortSignal) => Promise<{matches: Array<object>, hasMore: boolean}>}}
 */
export function createGrepDomain(desktop, { noteFingerprint, regexTimeoutMs } = {}) {
	requireValue(
		desktop && typeof desktop === 'object'
			&& typeof desktop.requestJson === 'function'
			&& typeof desktop.collectAllPages === 'function'
			&& typeof noteFingerprint === 'function',
		'invalid_configuration',
	);

	return Object.freeze({
		/** Search eligible note bodies by literal or per-line regex pattern and return paginated line matches. */
		async grepNotes(input, auth, signal) {
			requireValue(isPlainObject(input), 'invalid_grep_input');
			requireValue(Object.keys(input).every(key => ALLOWED_INPUT_KEYS.has(key)), 'invalid_grep_input');
			validatePattern(input.pattern);

			const mode = input.mode ?? 'literal';
			requireValue(mode === 'literal' || mode === 'regex', 'invalid_grep_input');
			const caseSensitive = input.case_sensitive ?? true;
			requireValue(typeof caseSensitive === 'boolean', 'invalid_grep_input');

			const beforeCount = input.context_before ?? 0;
			const afterCount = input.context_after ?? 0;
			requireValue(
				Number.isSafeInteger(beforeCount) && beforeCount >= 0 && beforeCount <= MAX_CONTEXT_LINES
				&& Number.isSafeInteger(afterCount) && afterCount >= 0 && afterCount <= MAX_CONTEXT_LINES,
				'invalid_grep_input',
			);

			const maxLineChars = input.max_line_chars;
			if (maxLineChars !== undefined) {
				requireValue(Number.isSafeInteger(maxLineChars) && maxLineChars > 0, 'invalid_grep_input');
			}

			const { page, limit } = pagination({ page: input.page ?? 1, limit: input.limit ?? 20 });
			const offset = (page - 1) * limit;
			const pageEnd = offset + limit;

			const matcher = compileMatcher(input.pattern, mode, caseSensitive);

			const noteIdsSupplied = input.note_ids !== undefined;
			const notebookIdsSupplied = input.notebook_ids !== undefined;
			const requestedNoteIds = noteIdsSupplied ? validateHexIdArray(input.note_ids) : [];
			const requestedNotebookIds = notebookIdsSupplied ? validateHexIdArray(input.notebook_ids) : [];
			const includeDescendants = input.include_descendants ?? true;
			requireValue(typeof includeDescendants === 'boolean', 'invalid_grep_input');

			if (signal?.aborted) {
				throw new ServiceError('request_cancelled', { cause: signal.reason });
			}

			// Validate explicit note_ids upfront before scanning notebooks or folders.
			const explicitNotesById = noteIdsSupplied
				? await loadExplicitNotes(desktop, requestedNoteIds, auth, signal)
				: new Map();
			const sortedFolderIds = notebookIdsSupplied
				? await resolveNotebookScope(desktop, requestedNotebookIds, includeDescendants, auth, signal)
				: [];

			const isScoped = noteIdsSupplied || notebookIdsSupplied;
			if (isScoped && sortedFolderIds.length === 0 && explicitNotesById.size === 0) {
				return { matches: [], hasMore: false };
			}

			const matches = [];
			let matchIndex = 0;
			let hasMore = false;
			let finished = false;

			const regex = mode === 'regex'
				? createRegexMatcher({ pattern: input.pattern, caseSensitive, signal, timeoutMs: regexTimeoutMs })
				: undefined;

			try {
				const candidates = candidateNotes(desktop, {
					isScoped,
					sortedFolderIds,
					explicitNotesById,
					auth,
					signal,
				});

				for await (const note of candidates) {
					if (signal?.aborted) throw new ServiceError('request_cancelled', { cause: signal.reason });

					let matchingIndices;
					if (regex) {
						const result = await regex.match({
							kind: 'page',
							body: note.body,
							skip: Math.max(0, offset - matchIndex),
							take: pageEnd - Math.max(offset, matchIndex) + 1,
						});
						matchIndex += result.matchCount - result.indices.length;
						if (result.indices.length === 0) continue;
						matchingIndices = result.indices;
					}

					const lines = splitLogicalLines(note.body);
					if (!regex) {
						matchingIndices = [];
						for (let idx = 0; idx < lines.length; idx++) {
							if (matcher.test(lines[idx].text)) matchingIndices.push(idx);
						}
						if (matchingIndices.length === 0) continue;
					}

					let fingerprint;
					for (const lineIndex of matchingIndices) {
						if (matchIndex >= pageEnd) {
							hasMore = true;
							finished = true;
							break;
						}
						if (matchIndex >= offset) {
							fingerprint ??= noteFingerprint(note);
							const line = lines[lineIndex];
							matches.push({
								note_id: note.id,
								title: note.title ?? '',
								notebook_id: note.parent_id || null,
								note_fingerprint: fingerprint,
								...formatLine(line, maxLineChars),
								context_before: lines
									.slice(Math.max(0, lineIndex - beforeCount), lineIndex)
									.map(item => formatLine(item, maxLineChars)),
								context_after: lines
									.slice(lineIndex + 1, Math.min(lines.length, lineIndex + afterCount + 1))
									.map(item => formatLine(item, maxLineChars)),
							});
						}
						matchIndex++;
					}
					if (finished) break;
				}

				if (regex && signal?.aborted) throw new ServiceError('request_cancelled', { cause: signal.reason });
				return { matches, hasMore };
			} finally {
				await regex?.close();
			}
		},
	});
}
