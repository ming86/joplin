import { isHexId } from '../errors.mjs';

/** MCP schema for a native 32-character lowercase hexadecimal Joplin ID. */
export const idSchema = { type: 'string', pattern: '^[a-f0-9]{32}$' };

/** MCP schema for a native Joplin ID or a null root value. */
export const nullableId = { type: ['string', 'null'], pattern: '^[a-f0-9]{32}$' };

/** MCP schema for a nullable parent notebook ID at root level. */
export const nullableParentId = { ...nullableId, description: 'Null at root.' };

/** MCP schema for a versioned best-effort note content fingerprint. */
export const fingerprintSchema = { type: 'string', pattern: '^v1:[a-f0-9]{64}$' };

/** MCP schema for a non-empty string. */
export const nonEmptyString = { type: 'string', minLength: 1 };

/** MCP schema for the standard page number range and default. */
export const pageSchema = { type: 'integer', minimum: 1, maximum: 1000000, default: 1 };

/** MCP schema for the standard page size range and default. */
export const limitSchema = { type: 'integer', minimum: 1, maximum: 100, default: 20 };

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

/** Host-supplied HTTPS file reference accepted by file-upload MCP tools. */
export const fileInputSchema = exactObject({
	download_url: { type: 'string', minLength: 1, description: 'HTTPS download URL.' },
	file_id: { type: 'string', minLength: 1, description: 'Client file id.' },
	mime_type: { type: 'string', description: 'MIME type.' },
	file_name: { type: 'string', description: 'File name.' },
}, ['download_url', 'file_id'], 'Populated automatically by file-upload hosts; do not supply local paths or invented URLs.');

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

/** Normalize Joplin's empty or absent parent identifier to the MCP root value. */
export function normalizeRootParent(value) {
	return value === '' ? null : (value ?? null);
}

/** Convert the MCP root value to Joplin's empty-string parent identifier. */
export function denormalizeRootParent(value) {
	return value === null ? '' : value;
}

const attachmentResourceUriPattern = /^joplin-resource:\/\/([a-f0-9]{32})\/([^/?#]+)$/;

/**
 * Format the canonical joplin-resource:// URI for an attachment.
 * @param {string} id Lowercase 32-character Joplin resource ID.
 * @param {string} filename Non-empty attachment filename.
 * @returns {string}
 */
export function attachmentResourceUri(id, filename) {
	if (!isHexId(id)) throw new Error('invalid_attachment_id');
	if (typeof filename !== 'string' || !filename) throw new Error('invalid_attachment_filename');
	return `joplin-resource://${id}/${encodeURIComponent(filename)}`;
}

/**
 * Parse a joplin-resource:// URI into its ID and decoded filename, or return null if invalid.
 * @param {unknown} uri
 * @returns {{id: string, encodedFilename: string, filename: string} | null}
 */
export function parseAttachmentResourceUri(uri) {
	if (typeof uri !== 'string') return null;
	const match = attachmentResourceUriPattern.exec(uri);
	if (!match) return null;
	const [, id, encodedFilename] = match;
	let filename;
	try {
		filename = decodeURIComponent(encodedFilename);
	} catch {
		return null;
	}
	if (!filename) return null;
	return { id, encodedFilename, filename };
}

const BASE64_CHARS_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decode one ASCII base64 character code to its 6-bit value, or -1 if invalid. */
function base64Sextet(code) {
	if (code >= 65 && code <= 90) return code - 65;
	if (code >= 97 && code <= 122) return code - 71;
	if (code >= 48 && code <= 57) return code + 4;
	if (code === 43) return 62;
	if (code === 47) return 63;
	return -1;
}

/**
 * Validate canonical RFC 4648 base64 in O(n) time and O(1) stack space so multi-megabyte
 * payloads never trigger V8 backtracking RegExp RangeError exceptions.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCanonicalBase64(value) {
	if (typeof value !== 'string') return false;
	if (value.length === 0) return true;
	if (value.length % 4 !== 0 || !BASE64_CHARS_RE.test(value)) return false;
	// Require zero trailing padding bits for canonical encodings.
	if (value.endsWith('==')) {
		return (base64Sextet(value.charCodeAt(value.length - 3)) & 0x0f) === 0;
	}
	if (value.endsWith('=')) {
		return (base64Sextet(value.charCodeAt(value.length - 2)) & 0x03) === 0;
	}
	return true;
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

/**
 * Validate tool arguments against the JSON Schema subset used by this catalog.
 * Returns null when valid or a field-specific diagnostic string suitable for invalid_tool_arguments.
 * @param {object} schema JSON Schema object for the tool input or nested object.
 * @param {unknown} args Raw argument payload.
 * @param {string} [path] Dotted field path prefix for nested diagnostics.
 * @returns {string | null}
 */
export function validateArguments(schema, args, path = '') {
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
		return `At least ${schema.minProperties} properties are required on '${path}'.`;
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
	if (Object.hasOwn(rule, 'const') && value !== rule.const) {
		return `Invalid argument '${fieldPath}': must be ${JSON.stringify(rule.const)}.`;
	}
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
		if (rule.format === 'base64' && !isCanonicalBase64(value)) {
			return `Invalid argument '${fieldPath}': must be valid canonical base64.`;
		}
		if (rule.pattern && !new RegExp(rule.pattern).test(value)) {
			if (rule.pattern === idSchema.pattern) {
				return `Invalid argument '${fieldPath}': must be a 32-character lowercase hex id.`;
			}
			if (rule.pattern === fingerprintSchema.pattern) {
				return `Invalid argument '${fieldPath}': must be a v1 note fingerprint ('v1:' followed by 64 lowercase hex characters).`;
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
		if (rule.enum && !rule.enum.includes(value)) {
			return `Invalid argument '${fieldPath}': must be one of ${rule.enum.join(', ')}.`;
		}
		return null;
	}
	if (rule.type === 'number') {
		if (typeof value !== 'number' || !Number.isFinite(value)) return `Invalid argument '${fieldPath}': must be a finite number.`;
		if (rule.minimum !== undefined && value < rule.minimum) return `Invalid argument '${fieldPath}': must be >= ${rule.minimum}.`;
		if (rule.maximum !== undefined && value > rule.maximum) return `Invalid argument '${fieldPath}': must be <= ${rule.maximum}.`;
		if (rule.enum && !rule.enum.includes(value)) {
			return `Invalid argument '${fieldPath}': must be one of ${rule.enum.join(', ')}.`;
		}
		return null;
	}
	if (rule.type === 'boolean') {
		return typeof value === 'boolean' ? null : `Invalid argument '${fieldPath}': must be a boolean.`;
	}
	return `Invalid argument '${fieldPath}'.`;
}
