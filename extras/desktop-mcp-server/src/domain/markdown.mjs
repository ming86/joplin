import { createHash } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import { ServiceError } from '../errors.mjs';

/** Cached parser instance shared across outline and search-section lookups. */
let markdownParser;

/** Return the lazily initialized markdown-it parser instance. */
function markdownIt() {
	if (!markdownParser) markdownParser = new MarkdownIt();
	return markdownParser;
}

/** Check whether an index splits a UTF-16 high surrogate from its following low surrogate. */
function isSplitSurrogateBoundary(text, offset) {
	const previous = text.charCodeAt(offset - 1);
	const next = text.charCodeAt(offset);
	return previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

/** Move a UTF-16 start index back by one unit when it lands inside a surrogate pair. */
function adjustUtf16Start(text, offset, bound = 0) {
	if (offset > bound && isSplitSurrogateBoundary(text, offset)) return offset - 1;
	return offset;
}

/** Move a UTF-16 end index forward by one unit when it lands inside a surrogate pair. */
function adjustUtf16End(text, offset, bound = text.length) {
	if (offset < bound && isSplitSurrogateBoundary(text, offset)) return offset + 1;
	return offset;
}

/** Return a prefix staying within maxLength UTF-16 code units without splitting a pair. */
function utf16Prefix(text, maxLength) {
	let end = Math.min(text.length, maxLength);
	end = adjustUtf16Start(text, end);
	return { text: text.slice(0, end), end, truncated: end < text.length };
}

/** Map an index in lowercased text back to its corresponding source UTF-16 offset. */
function lowercaseIndexToUtf16Offset(text, lowercaseIndex) {
	let lowercaseOffset = 0;
	let sourceOffset = 0;
	for (const character of text) {
		const lowercaseLength = character.toLowerCase().length;
		if (lowercaseOffset + lowercaseLength > lowercaseIndex) return sourceOffset;
		lowercaseOffset += lowercaseLength;
		sourceOffset += character.length;
	}
	return sourceOffset;
}

/** Collapse heading whitespace so outline values can be passed back as selectors. */
function normalizeHeading(heading) {
	return heading.replace(/\s+/g, ' ').trim();
}

/**
 * Count logical body lines: CRLF, LF, and CR each count as one break; empty text has one line,
 * and a trailing break adds a final empty line.
 * @param {string} text
 * @returns {number}
 */
export function bodyLineCount(text) {
	let count = 1;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code === 13) {
			count++;
			if (text.charCodeAt(index + 1) === 10) index++;
		} else if (code === 10) {
			count++;
		}
	}
	return count;
}

/**
 * Compute full UTF-16 length, UTF-8 byte size, SHA-256 hex digest, and logical line count.
 * @param {string} text
 * @returns {{body_length: number, body_size_bytes: number, body_sha256: string, body_total_line_count: number}}
 */
export function bodyMetadata(text) {
	return {
		body_length: text.length,
		body_size_bytes: Buffer.byteLength(text, 'utf8'),
		body_sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
		body_total_line_count: bodyLineCount(text),
	};
}

/**
 * Split text into logical lines retaining exact source UTF-16 offsets and separators.
 * @param {string} text
 * @returns {Array<{line_number: number, start: number, end: number, separator_end: number, text: string}>}
 */
export function bodyLines(text) {
	const lines = [];
	let start = 0;
	let lineNumber = 1;

	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code !== 10 && code !== 13) continue;

		const end = index;
		let separatorEnd = index + 1;
		if (code === 13 && text.charCodeAt(separatorEnd) === 10) separatorEnd++;
		lines.push({
			line_number: lineNumber++,
			start,
			end,
			separator_end: separatorEnd,
			text: text.slice(start, end),
		});
		start = separatorEnd;
		index = separatorEnd - 1;
	}

	// Represents both an empty body and the final empty line after a trailing break.
	lines.push({
		line_number: lineNumber,
		start,
		end: text.length,
		separator_end: text.length,
		text: text.slice(start),
	});
	return lines;
}

/**
 * Return a surrogate-pair-safe UTF-16 slice bounded to `[startBound, endBound]`.
 * A `maxChars` of `0` (or omitted) reads through `endBound`.
 * @param {string} text
 * @param {number} [offset]
 * @param {number} [maxChars]
 * @param {number} [startBound]
 * @param {number} [endBound]
 * @returns {{body: string, body_offset: number, body_returned_chars: number, has_more: boolean, next_offset: number | null}}
 */
export function sliceUtf16(text, offset = 0, maxChars = 0, startBound = 0, endBound = text.length) {
	let actualOffset = Math.max(startBound, Math.min(offset ?? startBound, endBound));
	actualOffset = adjustUtf16Start(text, actualOffset, startBound);
	let end = !maxChars ? endBound : Math.min(actualOffset + maxChars, endBound);
	end = adjustUtf16End(text, end, endBound);
	const body = text.slice(actualOffset, end);
	const hasMore = end < endBound;
	return {
		body,
		body_offset: actualOffset,
		body_returned_chars: body.length,
		has_more: hasMore,
		next_offset: hasMore ? end : null,
	};
}

/**
 * Slice a 1-based inclusive logical line range preserving original line separators.
 * Clamps `endLine` to the total line count; returns empty text with null line bounds if `startLine` exceeds total lines.
 * @param {string} body
 * @param {{startLine?: number, endLine?: number}} [range]
 * @returns {{body: string, body_offset: number, body_returned_chars: number, body_start_line: number | null, body_end_line: number | null, has_more: boolean, next_offset: number | null}}
 */
export function sliceBodyLines(body, { startLine, endLine } = {}) {
	if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
		throw new ServiceError('invalid_note_line_range', { outcomeUnknown: false });
	}
	const lines = bodyLines(body);
	const requestedStart = startLine ?? 1;
	const requestedEnd = endLine ?? lines.length;
	if (requestedStart > lines.length) {
		return {
			body: '',
			body_offset: body.length,
			body_returned_chars: 0,
			body_start_line: null,
			body_end_line: null,
			has_more: false,
			next_offset: null,
		};
	}
	const start = lines[requestedStart - 1];
	const end = lines[Math.min(requestedEnd, lines.length) - 1];
	const chunk = body.slice(start.start, end.separator_end);
	const hasMore = end.separator_end < body.length;
	return {
		body: chunk,
		body_offset: start.start,
		body_returned_chars: chunk.length,
		body_start_line: start.line_number,
		body_end_line: end.line_number,
		has_more: hasMore,
		next_offset: hasMore ? end.separator_end : null,
	};
}

/** Parse top-level Markdown heading tokens and map their token-map line indexes to source offsets. */
function parseHeadings(body, lines) {
	const tokens = markdownIt().parse(body, {});
	const headings = [];

	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.type !== 'heading_open' || !token.map || token.level !== 0) continue;

		const inline = tokens[index + 1];
		headings.push({
			level: Number(token.tag.slice(1)),
			heading: inline?.type === 'inline' ? normalizeHeading(inline.content) : '',
			lineIndex: token.map[0],
			start: lines[token.map[0]]?.start ?? body.length,
		});
	}
	return headings;
}

/** Assign positional paths using the nearest preceding shallower heading. */
function buildPaths(headings) {
	const stack = [];
	const siblingCounts = new Map();
	const paths = [];

	for (const heading of headings) {
		while (stack.length && stack[stack.length - 1].level >= heading.level) stack.pop();
		const parentPath = stack.map(item => item.counter).join('.');
		const counter = (siblingCounts.get(parentPath) ?? 0) + 1;
		siblingCounts.set(parentPath, counter);
		stack.push({ level: heading.level, counter });
		paths.push(stack.map(item => item.counter).join('.'));
	}
	return paths;
}

/** Compute each heading's exclusive end offset at the next equal or shallower heading. */
function sectionEnds(headings, bodyLength) {
	const ends = Array(headings.length).fill(bodyLength);
	const openSections = [];

	for (let index = 0; index < headings.length; index++) {
		const heading = headings[index];
		while (openSections.length && headings[openSections[openSections.length - 1]].level >= heading.level) {
			ends[openSections.pop()] = heading.start;
		}
		openSections.push(index);
	}
	return ends;
}

/** Convert an exclusive source offset into the last inclusive 1-based line number. */
function endLineForOffset(lines, offset) {
	let low = 0;
	let high = lines.length;
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		if (lines[middle].start < offset) low = middle + 1;
		else high = middle;
	}
	if (lines[low]?.start === offset) return Math.max(1, low);
	return lines[low - 1]?.line_number ?? 1;
}

/**
 * Build the complete Markdown outline with whole-source UTF-16 offsets and 1-based line bounds.
 * Returns an empty array when the note contains no top-level headings.
 * @param {string} body
 * @returns {Array<{path: string, heading: string, level: number, start_offset: number, end_offset: number, start_line: number, end_line: number}>}
 */
export function noteOutline(body) {
	const lines = bodyLines(body);
	const headings = parseHeadings(body, lines);
	if (headings.length === 0) return [];

	const paths = buildPaths(headings);
	const ends = sectionEnds(headings, body.length);
	const sections = [];
	const preambleEnd = headings[0].start;
	if (preambleEnd > 0) {
		sections.push({
			path: '0',
			heading: '',
			level: 0,
			start_offset: 0,
			end_offset: preambleEnd,
			start_line: 1,
			end_line: endLineForOffset(lines, preambleEnd),
		});
	}

	for (let index = 0; index < headings.length; index++) {
		const heading = headings[index];
		const end = ends[index];
		sections.push({
			path: paths[index],
			heading: heading.heading,
			level: heading.level,
			start_offset: heading.start,
			end_offset: end,
			start_line: heading.lineIndex + 1,
			end_line: endLineForOffset(lines, end),
		});
	}
	return sections;
}

/**
 * Resolve a Markdown section by positional path or exact case-insensitive heading text.
 * @param {string} body
 * @param {string} selector
 * @returns {{path: string, heading: string, level: number, start_offset: number, end_offset: number, start_line: number, end_line: number}}
 * @throws {ServiceError} `note_section_not_found` or `note_section_ambiguous`.
 */
export function resolveNoteSection(body, selector) {
	const sections = noteOutline(body);
	const normalizedAddress = normalizeHeading(selector);
	const byPath = sections.find(section => section.path === normalizedAddress);
	if (byPath) return byPath;

	const matchingSections = sections.filter(
		section => section.path !== '0' && section.heading.toLowerCase() === normalizedAddress.toLowerCase(),
	);
	if (matchingSections.length === 1) return matchingSections[0];
	if (matchingSections.length > 1) throw new ServiceError('note_section_ambiguous', { outcomeUnknown: false });
	throw new ServiceError('note_section_not_found', { outcomeUnknown: false });
}

/**
 * Return a surrogate-pair-safe preview prefix and truncation indicator.
 * @param {string} [body]
 * @param {number} [maxChars]
 * @returns {{preview: string, bodyTruncated: boolean}}
 */
export function makePreview(body = '', maxChars = 320) {
	const prefix = utf16Prefix(body, maxChars);
	return { preview: prefix.text, bodyTruncated: prefix.truncated };
}

/** Extract positive, non-filter keyword needles matching Joplin search semantics. */
function queryKeywords(query) {
	return (query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [])
		.filter(token => !token.includes(':') && !token.startsWith('-'))
		.flatMap(token => token.split(/\s+/))
		.map(token => token.replace(/^["*]+|["*]+$/g, '').toLowerCase())
		.filter(Boolean);
}

/**
 * Center a whitespace-normalized excerpt near the first positive keyword without splitting surrogate pairs.
 * @param {string} body
 * @param {string} query
 * @param {number} [maxChars]
 * @returns {string}
 */
export function makeSnippet(body, query, maxChars = 240) {
	const normalised = (body ?? '').replace(/\s+/g, ' ').trim();
	if (!normalised) return '';
	if (normalised.length <= maxChars) return normalised;

	const keywords = queryKeywords(query ?? '');
	const lower = normalised.toLowerCase();
	let anchor = -1;
	for (const keyword of keywords) {
		const match = lower.indexOf(keyword);
		if (match >= 0) {
			anchor = lowercaseIndexToUtf16Offset(normalised, match);
			break;
		}
	}
	if (anchor < 0) return `${utf16Prefix(normalised, maxChars).text.trimEnd()}…`;

	const start = adjustUtf16Start(normalised, Math.max(0, anchor - Math.floor(maxChars / 3)));
	const end = adjustUtf16End(normalised, Math.min(normalised.length, start + maxChars));
	const prefix = start > 0 ? '…' : '';
	const suffix = end < normalised.length ? '…' : '';
	return `${prefix}${normalised.slice(start, end).trim()}${suffix}`;
}

/**
 * Locate the deepest enclosing Markdown section for the first positive keyword match.
 * Returns an empty object for HTML notes (`markup_language === 2`) or when no keyword matches.
 * @param {{body?: string, markup_language?: number}} note
 * @param {string} query
 * @returns {{section?: string, section_heading?: string}}
 */
export function searchSection(note, query) {
	if (!note || note.markup_language === 2) return {};
	const text = note.body ?? '';
	const lower = text.toLowerCase();
	let anchor = -1;
	for (const keyword of queryKeywords(query ?? '')) {
		const match = lower.indexOf(keyword);
		if (match < 0) continue;
		// Lowercasing can expand a Unicode character; convert back to source UTF-16 coordinates.
		anchor = lowercaseIndexToUtf16Offset(text, match);
		break;
	}
	if (anchor < 0) return {};
	// Children follow parents in outline order, so the last enclosing entry is deepest.
	const section = noteOutline(text).findLast(entry => anchor >= entry.start_offset && anchor < entry.end_offset);
	return section ? { section: section.path, section_heading: section.heading } : {};
}
