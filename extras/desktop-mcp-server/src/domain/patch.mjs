import { ServiceError } from '../errors.mjs';

/** Throw a fixed, content-free error for malformed patch syntax. */
function invalidPatch() {
	throw new ServiceError('note_patch_invalid', {
		outcomeUnknown: false,
		message: 'The body patch is invalid.',
	});
}

/** Validate that a hunk contains at least one source line and at least one edit operation. */
function validateHunk(hunk) {
	if (
		!hunk.sourceLines.length
		|| !hunk.operations.some(operation => operation.kind === 'addition' || !operation.operation.keep)
	) {
		invalidPatch();
	}
}

/**
 * Parse bare `@@` contextual line hunks using LF, CRLF, or lone-CR syntax lines.
 * One trailing line separator is treated as line termination rather than a blank operation.
 * @param {string} patchText
 * @returns {Array<{operations: Array<{kind: 'source', operation: {text: string, keep: boolean}} | {kind: 'addition', operation: {text: string}}>, sourceLines: string[]}>}
 */
export function parsePatch(patchText) {
	if (typeof patchText !== 'string' || !patchText) invalidPatch();
	const lines = patchText.split(/\r\n|\r|\n/);
	if (/(?:\r\n|\r|\n)$/.test(patchText)) lines.pop();

	const hunks = [];
	let current = null;
	for (const line of lines) {
		if (line === '@@') {
			if (current) validateHunk(current);
			current = { operations: [], sourceLines: [] };
			hunks.push(current);
			continue;
		}

		if (!current || !line.length) invalidPatch();
		const prefix = line[0];
		const text = line.slice(1);
		if (prefix === ' ') {
			current.operations.push({ kind: 'source', operation: { text, keep: true } });
			current.sourceLines.push(text);
		} else if (prefix === '-') {
			current.operations.push({ kind: 'source', operation: { text, keep: false } });
			current.sourceLines.push(text);
		} else if (prefix === '+') {
			current.operations.push({ kind: 'addition', operation: { text } });
		} else {
			invalidPatch();
		}
	}

	if (current) validateHunk(current);
	if (!hunks.length) invalidPatch();
	return hunks;
}

/**
 * Split note text into logical lines while retaining each exact following separator.
 * Empty text and a trailing separator each produce a final empty record with separator `''`.
 * @param {string} body
 * @returns {Array<{text: string, separator: string}>}
 */
export function splitBody(body) {
	const lines = [];
	let start = 0;
	for (let index = 0; index < body.length; index++) {
		const code = body.charCodeAt(index);
		if (code !== 10 && code !== 13) continue;

		const lineEnd = index;
		let separatorEnd = index + 1;
		if (code === 13 && body.charCodeAt(separatorEnd) === 10) separatorEnd++;
		lines.push({ text: body.slice(start, lineEnd), separator: body.slice(lineEnd, separatorEnd) });
		start = separatorEnd;
		index = separatorEnd - 1;
	}

	// Represents both an empty body and the empty logical line after a trailing separator.
	lines.push({ text: body.slice(start), separator: '' });
	return lines;
}

/** Return the first non-empty line separator in a record slice. */
function firstSeparator(records) {
	return records.find(record => record.separator.length > 0)?.separator;
}

/** Locate exactly one matching source sequence in the original logical lines. */
function findUniqueMatch(hunk, records) {
	let matchStart = -1;
	const finalStart = records.length - hunk.sourceLines.length;
	for (let start = 0; start <= finalStart; start++) {
		let matches = true;
		for (let line = 0; line < hunk.sourceLines.length; line++) {
			if (records[start + line].text !== hunk.sourceLines[line]) {
				matches = false;
				break;
			}
		}
		if (!matches) continue;
		if (matchStart >= 0) {
			throw new ServiceError('note_patch_ambiguous', {
				outcomeUnknown: false,
				message: 'The body patch matched the note body more than once.',
			});
		}
		matchStart = start;
	}

	if (matchStart < 0) {
		throw new ServiceError('note_patch_not_found', {
			outcomeUnknown: false,
			message: 'The body patch did not match the note body.',
		});
	}
	return matchStart;
}

/** Select the line separator used for boundaries introduced by a changed hunk. */
function selectFallbackSeparator(window, bodyRecords) {
	return firstSeparator(window) || firstSeparator(bodyRecords) || '\n';
}

/** Apply one matched hunk while keeping original records verbatim for unchanged replacements. */
function applyHunk(match, records) {
	const sourceRecords = records.slice(match.start, match.end);
	const output = [];
	let sourceIndex = 0;
	for (const { kind, operation } of match.hunk.operations) {
		if (kind === 'addition') {
			output.push({ text: operation.text, separator: '', fallbackSeparator: match.fallbackSeparator });
			continue;
		}

		const source = sourceRecords[sourceIndex++];
		if (operation.keep) output.push({ ...source, fallbackSeparator: match.fallbackSeparator });
	}

	// Identical replacements preserve their exact original records and mixed line endings.
	if (output.length === sourceRecords.length && output.every((line, index) => line.text === sourceRecords[index].text)) {
		return sourceRecords;
	}
	return output;
}

/** Render logical lines using original separators first and hunk fallbacks at new boundaries. */
function renderBody(lines) {
	let body = '';
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		body += line.text;
		if (index < lines.length - 1) body += line.separator || line.fallbackSeparator || '\n';
	}
	return body;
}

/**
 * Apply exact, unique, source-ordered contextual hunks while preserving original separators.
 * @param {string} originalBody
 * @param {string} patchText
 * @returns {string}
 * @throws {ServiceError} `note_patch_invalid`, `note_patch_not_found`, `note_patch_ambiguous`, or `note_patch_order`.
 */
export function applyBodyPatch(originalBody, patchText) {
	const hunks = parsePatch(patchText);
	const originalRecords = splitBody(originalBody);
	const matches = [];
	let previousEnd = 0;
	for (const hunk of hunks) {
		const start = findUniqueMatch(hunk, originalRecords);
		const end = start + hunk.sourceLines.length;
		if (matches.length && start < previousEnd) {
			throw new ServiceError('note_patch_order', {
				outcomeUnknown: false,
				message: 'The body patch hunks are out of order or overlap.',
			});
		}
		const window = originalRecords.slice(start, end);
		matches.push({ hunk, start, end, fallbackSeparator: selectFallbackSeparator(window, originalRecords) });
		previousEnd = end;
	}

	const output = [];
	let sourceCursor = 0;
	for (const match of matches) {
		for (const line of originalRecords.slice(sourceCursor, match.start)) output.push(line);
		for (const line of applyHunk(match, originalRecords)) output.push(line);
		sourceCursor = match.end;
	}
	for (const line of originalRecords.slice(sourceCursor)) output.push(line);
	return renderBody(output);
}
