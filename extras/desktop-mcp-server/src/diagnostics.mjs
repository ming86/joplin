import { ServiceError } from './errors.mjs';

/** Errors already reported at an inner operation boundary. */
const loggedErrors = new WeakSet();
/** Infrastructure failures that always warrant redacted stderr diagnostics. */
const diagnosticCodes = new Set([
	'desktop_unavailable',
	'backend_request_failed',
	'invalid_backend_response',
	'write_outcome_unknown',
	'operation_failed',
	'internal_error',
	'note_file_download_failed',
	'invalid_attachment_response',
	'attachment_file_unavailable',
	'resource_capacity_exceeded',
	'regex_timeout',
	'regex_worker_failed',
	'scan_limit_exceeded',
]);
/** Fixed runtime messages that contain no credentials, query strings, or note content. */
const runtimeMessages = new Set([
	'fetch failed',
	'terminated',
	'The operation was aborted.',
	'This operation was aborted',
	'The operation was aborted due to timeout',
	'The operation was aborted',
]);
const allowedMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** Returns safe internal identifiers, excluding caller- or backend-supplied free text. */
function fixedName(value) {
	return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,119}$/.test(value) ? value : undefined;
}

/**
 * Copy only allowlisted request metadata, excluding query strings, tokens, bodies, and patterns.
 * @param {object} [input]
 * @returns {object}
 */
export function requestDiagnostics(input = {}) {
	const result = {};
	if (allowedMethods.has(input.method)) result.method = input.method;
	if (typeof input.path === 'string' && /^\/?[A-Za-z0-9_:/-]+$/.test(input.path) && !input.path.includes('://')) {
		result.path = input.path;
	}
	for (const key of ['operation', 'stage']) {
		const name = fixedName(input[key]);
		if (name) result[key] = name;
	}
	for (const key of ['elapsedMs', 'timeoutMs']) {
		if (Number.isFinite(input[key]) && input[key] >= 0) result[key] = Math.round(input[key]);
	}
	for (const key of ['usedBytes', 'requestedBytes', 'limitBytes', 'activeCount']) {
		if (Number.isSafeInteger(input[key]) && input[key] >= 0) result[key] = input[key];
	}
	if (Number.isInteger(input.status) && input.status >= 100 && input.status <= 599) result.status = input.status;
	return result;
}

/**
 * Attach allowlisted request diagnostics to an Error while preserving identity and cause.
 * @template T
 * @param {T} error
 * @param {object} diagnostics
 * @returns {T}
 */
export function withDiagnostics(error, diagnostics) {
	if (error instanceof Error) {
		error.diagnostics = requestDiagnostics({ ...error.diagnostics, ...diagnostics });
	}
	return error;
}

/**
 * Write a structured startup record containing only safe non-secret configuration fields.
 * @param {object} [settings]
 */
export function logStartup(settings = {}) {
	const record = { event: 'mcp_startup' };
	if (typeof settings.host === 'string' && /^[A-Za-z0-9.:[\]-]{1,120}$/.test(settings.host)) {
		record.host = settings.host;
	}
	if (Number.isSafeInteger(settings.port) && settings.port >= 0 && settings.port <= 65535) {
		record.port = settings.port;
	}
	for (const key of ['allowWrites', 'allowAttachmentWrites', 'desktopBaseUrlConfigured', 'allowInsecureHttp', 'bearerOverrideConfigured']) {
		if (typeof settings[key] === 'boolean') record[key] = settings[key];
	}
	if (settings.authMode === 'passthrough' || settings.authMode === 'configured') {
		record.authMode = settings.authMode;
	}
	if (Number.isSafeInteger(settings.allowedOriginCount) && settings.allowedOriginCount >= 0) {
		record.allowedOriginCount = settings.allowedOriginCount;
	}
	console.error(JSON.stringify(record));
}

/** Walk native causes and AggregateError entries with strict bounds. */
function errorChain(error) {
	const chain = [];
	const seen = new Set();
	const pending = [error];
	while (pending.length && chain.length < 8) {
		const current = pending.shift();
		if (!(current instanceof Error) || seen.has(current)) continue;
		seen.add(current);
		chain.push(current);
		pending.push(current.cause);
		if (current instanceof AggregateError) {
			pending.push(...current.errors.filter(item => item instanceof Error).slice(0, 8));
		}
	}
	return chain;
}

/** Extract source locations only; stack headlines may contain note text or query parameters. */
function stackFrames(error) {
	if (typeof error.stack !== 'string') return [];
	return error.stack.split('\n').slice(1).flatMap(line => {
		if (!/^\s+at /.test(line)) return [];
		const match = line.match(/(?:\(|\s)((?:file:\/\/\/|node:|\/)[^\s()]+:\d+:\d+)\)?$/);
		if (!match) return [];
		const location = match[1];
		if (/[?#@]/.test(location)) return [];
		return [location];
	}).slice(0, 8);
}

/** Serialize safe error fields without raw upstream or arbitrary exception messages. */
function diagnosticError(error) {
	const result = { name: fixedName(error.name) ?? 'Error' };
	const code = fixedName(error.code);
	if (code) result.code = code;
	if (typeof error.errno === 'number' && Number.isFinite(error.errno)) result.errno = error.errno;
	const syscall = fixedName(error.syscall);
	if (syscall) result.syscall = syscall;
	if (error instanceof SyntaxError) result.message = 'Invalid JSON response';
	else if (error instanceof ServiceError) result.message = fixedName(error.code) ?? 'service_error';
	else if (runtimeMessages.has(error.message)) result.message = error.message;
	const frames = stackFrames(error);
	if (frames.length) result.stack = frames;
	return result;
}

/**
 * Emit a single redacted JSON diagnostic line to stderr for unexpected failures.
 * Expected client/domain errors stay quiet unless paired with a 5xx status or non-ServiceError cause.
 * @param {unknown} error
 * @param {{tool?: string, operation?: string}} [context]
 * @returns {boolean} True when a record was written.
 */
export function logOperationError(error, { tool, operation } = {}) {
	const chain = errorChain(error);
	if (chain.some(item => loggedErrors.has(item))) return false;
	if (error instanceof ServiceError && error.code === 'request_cancelled') return false;
	const requestError = chain.find(item => item.diagnostics);
	const diagnostics = requestDiagnostics(requestError?.diagnostics);
	if (error instanceof ServiceError) {
		if (['not_found', 'validation_error'].includes(error.code) && (!diagnostics.status || [400, 404].includes(diagnostics.status))) {
			return false;
		}
		const unexpected = chain.some(item => diagnosticCodes.has(item.code) || !(item instanceof ServiceError))
			|| diagnostics.status >= 500;
		const expected = /^(invalid_|unsupported_|empty_)/.test(error.code)
			|| /(_conflict|_read_only|_unavailable|_not_found)$/.test(error.code)
			|| [
				'unauthorized',
				'forbidden',
				'not_found',
				'validation_error',
				'read_only_item',
				'attachment_not_downloaded',
				'attachment_not_decrypted',
				'attachment_extension_change_requires_content',
				'notebook_not_empty',
				'notebook_contains_protected_items',
				'notebook_trashed_branch_active',
			].includes(error.code);
		if (expected && !unexpected) return false;
		if (!unexpected && !Object.keys(diagnostics).length) return false;
	}
	const record = { event: 'operation_error' };
	const safeTool = fixedName(tool);
	const safeOperation = fixedName(operation);
	if (safeTool) record.tool = safeTool;
	if (safeOperation) record.operation = safeOperation;
	Object.assign(record, diagnostics);
	record.errors = chain.length ? chain.map(diagnosticError) : [{ name: 'Error', message: 'Non-error exception' }];
	console.error(JSON.stringify(record));
	for (const item of chain) loggedErrors.add(item);
	return true;
}
