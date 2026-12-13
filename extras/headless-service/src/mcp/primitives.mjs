import { createHash } from 'node:crypto';
import { bodyTotalLineCount } from './body-line-count.mjs';

/** MCP schema for a native 32-character lowercase hexadecimal Joplin ID. */
export const id = { type: 'string', pattern: '^[a-f0-9]{32}$' };

/** MCP schema for a native Joplin ID or a null root value. */
export const nullableId = { type: ['string', 'null'], pattern: '^[a-f0-9]{32}$' };

/** MCP schema for the standard page number range and default. */
export const page = { type: 'integer', minimum: 1, maximum: 1000000, default: 1 };

/** MCP schema for the standard page size range and default. */
export const limit = { type: 'integer', minimum: 1, maximum: 100, default: 20 };

/** Build an open JSON Schema object, requiring every property unless specified. */
export function object(properties, required = Object.keys(properties), description) {
	return {
		type: 'object',
		properties,
		required,
		...(description === undefined ? {} : { description }),
	};
}

/** Build a closed JSON Schema object, requiring every property unless specified. */
export function exactObject(properties, required = Object.keys(properties), description) {
	return {
		...object(properties, required, description),
		additionalProperties: false,
	};
}

/** Tool inputs reject unknown arguments and require only the listed selectors. */
export function inputObject(properties, required = []) {
	return exactObject(properties, required);
}

/** MCP annotations for a read-only operation. */
export const readAnnotations = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};

/** MCP annotations for a closed-world, non-idempotent create operation. */
export const createAnnotations = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: false,
	openWorldHint: false,
};

/** MCP annotations for a create operation that can affect external resources. */
export const openWorldCreateAnnotations = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: false,
	openWorldHint: true,
};

/** MCP annotations for a non-idempotent update that can affect external resources. */
export const openWorldUpdateAnnotations = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: false,
	openWorldHint: true,
};

/** MCP annotations for an idempotent write that does not affect external resources. */
export const idempotentWriteAnnotations = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};

/** MCP annotations for a destructive, non-idempotent delete operation. */
export const deleteAnnotations = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: false,
	openWorldHint: false,
};

/** Measure note body length, UTF-8 bytes, digest, and newline-derived line count. */
export function bodyMetadata(text) {
	return {
		body_length: text.length,
		body_size_bytes: Buffer.byteLength(text, 'utf8'),
		body_sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
		body_total_line_count: bodyTotalLineCount(text),
	};
}

/** Normalize Joplin's empty or absent parent identifier to the MCP root value. */
export function normalizeRootParent(value) {
	return value === '' ? null : (value ?? null);
}

/** Convert the MCP root value to Joplin's empty-string parent identifier. */
export function denormalizeRootParent(value) {
	return value === null ? '' : value;
}

/** Move a UTF-16 start index back when it falls between a surrogate pair. */
export function adjustUtf16Start(text, offset, bound = 0) {
	if (offset > bound && isSplitSurrogateBoundary(text, offset)) return offset - 1;
	return offset;
}

/** Move a UTF-16 end index forward when it falls between a surrogate pair. */
export function adjustUtf16End(text, offset, bound = text.length) {
	if (offset < bound && isSplitSurrogateBoundary(text, offset)) return offset + 1;
	return offset;
}

/** Return an inline body slice with whole surrogate pairs and absolute offsets. */
export function sliceUtf16(text, requestedOffset, requestedLength, startBound = 0, endBound = text.length) {
	let offset = Math.max(startBound, Math.min(requestedOffset ?? startBound, endBound));
	offset = adjustUtf16Start(text, offset, startBound);
	let end = requestedLength === undefined || requestedLength === 0
		? endBound
		: Math.min(offset + requestedLength, endBound);
	end = adjustUtf16End(text, end, endBound);
	return { body: text.slice(offset, end), offset, end };
}

/** Return a prefix that stays within its UTF-16 limit without splitting a pair. */
export function utf16Prefix(text, maxLength) {
	let end = Math.min(text.length, maxLength);
	end = adjustUtf16Start(text, end);
	return { text: text.slice(0, end), end, truncated: end < text.length };
}

/** Map an index in lowercased text back to its source UTF-16 character start. */
export function lowercaseIndexToUtf16Offset(text, lowercaseIndex) {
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

/** Check whether an index separates a high surrogate from its low surrogate. */
function isSplitSurrogateBoundary(text, offset) {
	const previous = text.charCodeAt(offset - 1);
	const next = text.charCodeAt(offset);
	return previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}
