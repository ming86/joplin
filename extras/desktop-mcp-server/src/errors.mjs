/** Public service failure with optional private cause, diagnostics, and structured details. */
export class ServiceError extends Error {
	/**
	 * @param {string} code Stable machine-readable service error code.
	 * @param {{outcomeUnknown?: boolean, message?: string, cause?: unknown, diagnostics?: object, details?: object}} [options]
	 */
	constructor(code, { outcomeUnknown = false, message = code, cause, diagnostics, details } = {}) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = 'ServiceError';
		/** Stable public error code. */
		this.code = code;
		/** Whether a write may already have committed on Desktop. */
		this.outcomeUnknown = Boolean(outcomeUnknown);
		/** Private request metadata; stderr logging uses an explicit allowlist. */
		if (diagnostics) this.diagnostics = diagnostics;
		/** Optional validated structured details for safe public formatting. */
		if (details !== undefined) this.details = details;
	}
}

/**
 * Assert a condition, throwing a ServiceError with the given code when false.
 * @param {unknown} condition
 * @param {string} [code]
 */
export function requireValue(condition, code = 'invalid_configuration') {
	if (!condition) throw new ServiceError(code);
}

/**
 * Return true when value is a lowercase 32-character Joplin hexadecimal ID.
 * @param {unknown} value
 * @returns {value is string}
 */
export function isHexId(value) {
	return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}

/**
 * Validate pagination bounds without overflowing safe JavaScript integer offsets.
 * @param {{page?: number, limit?: number}} [input]
 * @returns {{page: number, limit: number}}
 */
export function pagination({ page = 1, limit = 50 } = {}) {
	requireValue(
		Number.isSafeInteger(page)
			&& page >= 1
			&& Number.isSafeInteger(limit)
			&& limit >= 1
			&& limit <= 100
			&& Number.isSafeInteger((page - 1) * limit + limit),
		'invalid_pagination',
	);
	return { page, limit };
}

/**
 * Reject non-strings and strings containing NUL bytes before calling Desktop write routes.
 * @param {unknown} value
 * @param {string} [code]
 * @returns {string}
 */
export function assertNoNullBytes(value, code = 'validation_error') {
	if (typeof value !== 'string') {
		throw new ServiceError(code, { outcomeUnknown: false, message: 'Expected string value' });
	}
	if (value.includes('\0')) {
		throw new ServiceError(code, { outcomeUnknown: false, message: 'Value must not contain null bytes' });
	}
	return value;
}

/**
 * Validate an optional or clearable item title (allows "", <= 4096 UTF-16 code units, no NUL).
 * @param {unknown} value
 * @returns {string}
 */
export function assertValidOptionalTitle(value) {
	assertNoNullBytes(value, 'validation_error');
	if (value.length > 4096) {
		throw new ServiceError('validation_error', { outcomeUnknown: false, message: 'Title exceeds 4096 characters' });
	}
	return value;
}

/**
 * Validate Joplin's pre-write item title constraints (non-blank, <= 4096 UTF-16 code units, no NUL).
 * @param {unknown} value
 * @returns {string}
 */
export function assertValidTitle(value) {
	assertValidOptionalTitle(value);
	if (value.trim().length === 0) {
		throw new ServiceError('validation_error', { outcomeUnknown: false, message: 'Title must not be blank' });
	}
	return value;
}

/**
 * Validate a notebook title, rejecting Joplin's reserved "Conflicts" folder name case-insensitively.
 * @param {unknown} value
 * @returns {string}
 */
export function assertValidNotebookTitle(value) {
	assertValidTitle(value);
	if (value.trim().toLowerCase() === 'conflicts') {
		throw new ServiceError('validation_error', { outcomeUnknown: false, message: 'Notebook title cannot be "Conflicts"' });
	}
	return value;
}
