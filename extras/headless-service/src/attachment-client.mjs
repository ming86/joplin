import { ServiceError, requireValue, identifier } from './errors.mjs';
import { requestDiagnostics, withDiagnostics } from './diagnostics.mjs';
import { validateHeaderValue } from 'node:http';

/** Bound attachment listings so a backend that never ends pagination cannot loop forever. */
const MAX_PAGES = 10000;

/** Metadata exposed for an attachment, including the fields needed for eligibility checks. */
const attachmentFields = [
	'id', 'title', 'mime', 'file_extension', 'size', 'created_time', 'updated_time',
	'encryption_applied', 'encryption_blob_encrypted', 'is_locked',
].join(',');
/** Leaves five seconds for transport and JSON handling around the native 30-second read wait. */
const attachmentPreparationTimeoutMs = 35_000;

/** Validate the endpoint shape; the account registry already applies the configured HTTP/TLS policy. */
function apiEndpoint(value) {
	let url;
	try { url = new URL(value); } catch { throw new ServiceError('invalid_configuration'); }
	requireValue(url.protocol === 'https:' || url.protocol === 'http:');
	requireValue(!url.username && !url.password && !url.search && !url.hash);
	url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
	return url.href;
}

/** Keep a native resource filename to one path component before exposing it to MCP. */
function safeFilename(value) {
	if (typeof value !== 'string' || !value) return '';
	const filename = value.split(/[\\/]/).filter(Boolean).at(-1) ?? '';
	if (!filename || filename === '.' || filename === '..' || /[\x00-\x1f\x7f]/.test(filename)) return '';
	return filename;
}

/** Keep a stored extension to a simple pathless suffix before appending it to a display name. */
function safeExtension(value) {
	return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value) && !value.endsWith('.')
		? value
		: '';
}

/** Return an MCP-friendly filename without exposing a resource's stored path. */
function displayFilename(resource) {
	const title = safeFilename(resource.title) || resource.id;
	const extension = safeExtension(resource.file_extension);
	if (extension && !title.toLowerCase().endsWith(`.${extension.toLowerCase()}`)) return `${title}.${extension}`;
	const stored = safeFilename(resource.filename);
	return title === resource.id && stored ? stored : title;
}

/** Validate and allowlist fields returned by the private Data API. */
function attachmentResult(data) {
	requireValue(data && typeof data === 'object' && !Array.isArray(data)
		&& typeof data.id === 'string' && /^[a-f0-9]{32}$/.test(data.id), 'invalid_backend_response');
	const textFields = ['title', 'mime', 'file_extension'];
	for (const key of textFields) {
		if (!Object.hasOwn(data, key)) continue;
		requireValue(data[key] === null || typeof data[key] === 'string', 'invalid_backend_response');
	}
	if (Object.hasOwn(data, 'size')) {
		// Joplin defaults resources.size to -1 until autoSetFileSizes backfills legacy or freshly decrypted rows.
		requireValue(Number.isSafeInteger(data.size) && data.size >= -1, 'invalid_backend_response');
	}
	for (const key of ['created_time', 'updated_time']) {
		if (!Object.hasOwn(data, key)) continue;
		requireValue(Number.isSafeInteger(data[key]) && data[key] >= 0, 'invalid_backend_response');
	}
	for (const key of ['encryption_applied', 'encryption_blob_encrypted', 'is_locked']) {
		if (!Object.hasOwn(data, key)) continue;
		requireValue(data[key] === 0 || data[key] === 1, 'invalid_backend_response');
	}

	const result = Object.fromEntries([
		'id', 'title', 'mime', 'file_extension', 'size', 'created_time', 'updated_time',
		'encryption_applied', 'encryption_blob_encrypted', 'is_locked',
	].filter(key => Object.hasOwn(data, key) && !(key === 'size' && data.size === -1)).map(key => [key, data[key]]));
	result.filename = displayFilename(data);
	return result;
}

/** Metadata can be listed before a pending resource blob reaches this client's local store. */
function attachmentMetadataReadable(resource) {
	return resource.encryption_applied === 0 && resource.is_locked === 0;
}

/** A file request is safe only after native code confirms the local blob is decrypted. */
function attachmentBytesReadable(resource) {
	return attachmentMetadataReadable(resource) && resource.encryption_blob_encrypted === 0;
}

/** Validate a pathless filename supplied by a remote caller. */
function requireFilename(value) {
	requireValue(typeof value === 'string' && value.length > 0
		&& !/[\\/\u0000-\u001f\u007f]/.test(value) && value !== '.' && value !== '..', 'invalid_attachment_input');
	return value;
}

/** Map one validated base64 ASCII character to its six-bit value without allocating. */
function base64Value(characterCode) {
	if (characterCode >= 65 && characterCode <= 90) return characterCode - 65;
	if (characterCode >= 97 && characterCode <= 122) return characterCode - 97 + 26;
	if (characterCode >= 48 && characterCode <= 57) return characterCode - 48 + 52;
	return characterCode === 43 ? 62 : 63;
}

/** Validate canonical padded base64 with constant auxiliary memory. */
function requireCanonicalBase64(value) {
	requireValue(typeof value === 'string' && value.length % 4 === 0
		&& /^[A-Za-z0-9+/]*={0,2}$/.test(value), 'invalid_attachment_input');
	if (value.endsWith('==')) {
		requireValue((base64Value(value.charCodeAt(value.length - 3)) & 0x0f) === 0, 'invalid_attachment_input');
	} else if (value.endsWith('=')) {
		requireValue((base64Value(value.charCodeAt(value.length - 2)) & 0x03) === 0, 'invalid_attachment_input');
	}
}

/**
 * Validate caller-provided attachment changes without accepting arbitrary Data API properties.
 * @param {object} input Caller-provided attachment fields.
 * @param {boolean} creating Whether the fields describe a new attachment.
 * @param {{ignoreUndefined?: boolean}} options Preserve service filtering of own fields whose value is `undefined`.
 * @returns {object} The validated input object.
 */
export function validateAttachmentInput(input, creating, { ignoreUndefined = false } = {}) {
	requireValue(input && typeof input === 'object' && !Array.isArray(input), 'invalid_attachment_input');
	const allowed = creating
		? ['filename', 'contentBase64', 'title', 'mime']
		: ['title', 'filename', 'mime', 'contentBase64'];
	requireValue(Object.keys(input).every(key => allowed.includes(key)), 'unsupported_attachment_property');
	if (creating) requireFilename(input.filename);
	else if (Object.hasOwn(input, 'filename') && (!ignoreUndefined || input.filename !== undefined)) requireFilename(input.filename);
	if (Object.hasOwn(input, 'contentBase64') && (!ignoreUndefined || input.contentBase64 !== undefined)) requireCanonicalBase64(input.contentBase64);
	if (creating) requireValue(Object.hasOwn(input, 'contentBase64') && input.contentBase64 !== undefined, 'invalid_attachment_input');
	else requireValue(ignoreUndefined
		? Object.values(input).some(value => value !== undefined)
		: Object.keys(input).length > 0, 'empty_attachment_update');
	if (Object.hasOwn(input, 'title') && (!ignoreUndefined || input.title !== undefined)) requireValue(typeof input.title === 'string', 'invalid_attachment_input');
	if (Object.hasOwn(input, 'mime') && (!ignoreUndefined || input.mime !== undefined)) {
		requireValue(typeof input.mime === 'string', 'invalid_attachment_input');
		// Joplin returns mime as the Content-Type header for resource downloads.
		// Enforce Node's actual header-value boundary while leaving media-type policy to Joplin.
		try { validateHeaderValue('Content-Type', input.mime); }
		catch { throw new ServiceError('invalid_attachment_input'); }
	}
	return input;
}

/** Validate the expected paginated collection shape and every requested continuation. */
function pageResult(data, page) {
	requireValue(data && typeof data === 'object' && Array.isArray(data.items) && typeof data.has_more === 'boolean', 'invalid_backend_response');
	const items = data.items.map(attachmentResult);
	requireValue(!data.has_more || (items.length > 0 && page < MAX_PAGES), 'invalid_backend_response');
	return { items, hasMore: data.has_more };
}

/** Error codes and fixed safe messages returned by native attachment actions. */
const knownCoreErrors = new Map([
	['invalid_attachment_input', 'The attachment request is invalid.'],
	['unsupported_attachment_property', 'The attachment update contains an unsupported property.'],
	['empty_attachment_update', 'The attachment update does not contain any changes.'],
	['attachment_unavailable', 'The attachment is not available.'],
	['validation_error', 'The request did not pass validation.'],
]);

/** Safe read failures returned before native code exposes a plaintext resource path. */
const knownReadErrors = new Map([
	['attachment_unavailable', 'The attachment is not available.'],
	['invalid_attachment_read_input', 'The attachment request is invalid.'],
]);

/** Unwrap native action errors only when the core confirms no write was applied. */
function actionResult(data) {
	if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.hasOwn(data, 'error')) return data;
	const failure = data.error;
	if (failure && typeof failure === 'object' && !Array.isArray(failure)
		&& failure.applied === false && knownCoreErrors.has(failure.code)) {
		throw new ServiceError(failure.code, false, knownCoreErrors.get(failure.code));
	}
	throw new ServiceError('write_outcome_unknown', true);
}

/** Map a failed private Data API response without retaining upstream payloads. */
function responseError(status) {
	if (status === 404) return new ServiceError('not_found');
	if (status === 401 || status === 403) return new ServiceError('backend_authorization_failed');
	return new ServiceError('backend_request_failed');
}

/**
 * Create a narrow resource client over the private Data API and fixed headless attachment actions.
 * JSON metadata and attachment writes use the injected Joplin request helper. Binary file reads use fetch
 * directly because they return raw bytes rather than JSON.
 */
export function createAttachmentClient({ request, baseUrl, token, timeoutMs = 10000 }) {
	requireValue(typeof request === 'function', 'invalid_configuration');
	const base = apiEndpoint(baseUrl);
	requireValue(typeof token === 'string' && token.length > 0);
	requireValue(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 120000);
	const preparationTimeoutMs = Math.max(timeoutMs, attachmentPreparationTimeoutMs);

	function urlFor(route, params = {}) {
		const url = new URL(route, base);
		for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
		url.searchParams.set('token', token);
		return url;
	}

	function requestSignal(signal) {
		if (signal?.aborted) throw new ServiceError('request_cancelled');
		const timeout = AbortSignal.timeout(timeoutMs);
		return signal ? AbortSignal.any([signal, timeout]) : timeout;
	}

	/** Send one fixed native write action and preserve uncertainty after any unusable result. */
	async function writeAction(action, values, signal, expectedId) {
		const startedAt = Date.now();
		const response = await request('services/headless', {}, 'POST', { ...values, action }, signal, { writeOperation: true });
		let data;
		try { data = actionResult(response); }
		catch (error) {
			if (!(error instanceof ServiceError)) throw error;
			throw withDiagnostics(error, requestDiagnostics({
				method: 'POST', path: 'services/headless', operation: action,
				elapsedMs: Date.now() - startedAt, stage: 'validation',
			}));
		}
		try {
			const result = attachmentResult(data);
			requireValue(attachmentFields.split(',').every(key => Object.hasOwn(data, key)), 'invalid_backend_response');
			if (expectedId !== undefined) requireValue(result.id === expectedId, 'invalid_backend_response');
			return result;
		} catch (error) {
			throw new ServiceError('write_outcome_unknown', true, undefined, {
				cause: error,
				diagnostics: requestDiagnostics({
					method: 'POST', path: 'services/headless', operation: action,
					elapsedMs: Date.now() - startedAt, stage: 'validation',
				}),
			});
		}
	}

	/** Read and validate one resource's metadata without exposing a local path or file URL. */
	async function getAttachment(resourceId, signal) {
		const id = identifier(resourceId);
		const startedAt = Date.now();
		const data = await request(`resources/${id}`, { fields: attachmentFields }, 'GET', undefined, signal);
		try {
			const result = attachmentResult(data);
			requireValue(result.id === id, 'invalid_backend_response');
			return result;
		} catch (error) {
			throw withDiagnostics(error, requestDiagnostics({
				method: 'GET', path: 'resources/id', operation: 'getAttachment',
				elapsedMs: Date.now() - startedAt, stage: 'validation',
			}));
		}
	}

	/** Ask native Joplin to fetch and decrypt one resource before its plain file is read. */
	async function prepareAttachmentRead(resourceId, signal) {
		const id = identifier(resourceId);
		const startedAt = Date.now();
		let data;
		try {
			data = await request('services/headless', {}, 'POST', { action: 'prepareAttachmentRead', id }, signal, {
				writeOperation: false,
				timeoutMs: preparationTimeoutMs,
			});
		} catch (error) {
			// Missing attachments return HTTP 200 with an error envelope; 404 here signals core/adapter version skew.
			if (error instanceof ServiceError && error.code === 'not_found') {
				throw new ServiceError('backend_request_failed', false, undefined, {
					cause: error,
					diagnostics: error.diagnostics ?? requestDiagnostics({
						method: 'POST', path: 'services/headless', operation: 'prepareAttachmentRead',
						elapsedMs: Date.now() - startedAt, status: 404, stage: 'http_response', timeoutMs: preparationTimeoutMs,
					}),
				});
			}
			throw error;
		}
		try {
			if (data && typeof data === 'object' && !Array.isArray(data) && Object.hasOwn(data, 'error')) {
				const failure = data.error;
				if (failure && typeof failure === 'object' && !Array.isArray(failure)
					&& failure.applied === false && knownReadErrors.has(failure.code)) {
					throw new ServiceError(failure.code === 'invalid_attachment_read_input' ? 'invalid_attachment_input' : failure.code,
						false, knownReadErrors.get(failure.code));
				}
				throw new ServiceError('invalid_backend_response');
			}
			const result = attachmentResult(data);
			requireValue(attachmentFields.split(',').every(key => Object.hasOwn(data, key)), 'invalid_backend_response');
			requireValue(result.id === id, 'invalid_backend_response');
			if (!attachmentBytesReadable(result)) throw new ServiceError('attachment_unavailable');
			return result;
		} catch (error) {
			throw withDiagnostics(error, requestDiagnostics({
				method: 'POST', path: 'services/headless', operation: 'prepareAttachmentRead',
				elapsedMs: Date.now() - startedAt, stage: 'validation', timeoutMs: preparationTimeoutMs,
			}));
		}
	}

	/** Read bytes only after the resource's encryption and lock state has been checked. */
	async function readBytes(metadata, signal, payloadOwner) {
		if (metadata.encryption_applied !== 0 || metadata.encryption_blob_encrypted !== 0 || metadata.is_locked !== 0) {
			throw new ServiceError('attachment_unavailable');
		}
		const combined = requestSignal(signal);
		const startedAt = Date.now();
		let response;
		try {
			response = await fetch(urlFor(`resources/${metadata.id}/file`), { signal: combined, redirect: 'error' });
		} catch (error) {
			throw new ServiceError(signal?.aborted ? 'request_cancelled' : 'backend_unavailable', false, undefined, {
				cause: error,
				diagnostics: requestDiagnostics({
					method: 'GET', path: 'resources/id/file', operation: 'readAttachment',
					elapsedMs: Date.now() - startedAt, stage: 'request', timeoutMs,
				}),
			});
		}
		if (!response.ok) {
			let cancelError;
			try { await response.body?.cancel(); } catch (error) { cancelError = error; }
			const diagnostics = requestDiagnostics({
				method: 'GET', path: 'resources/id/file', operation: 'readAttachment',
				elapsedMs: Date.now() - startedAt, status: response.status,
				stage: cancelError ? 'response_cleanup' : 'response', timeoutMs,
			});
			const failure = response.status >= 500 ? new ServiceError('attachment_file_unavailable') : responseError(response.status);
			if (cancelError) {
				throw new ServiceError(failure.code, failure.outcomeUnknown, failure.message, { cause: cancelError, diagnostics });
			}
			throw withDiagnostics(failure, diagnostics);
		}
		try {
			const parts = [];
			for await (const chunk of response.body ?? []) {
				payloadOwner?.reserve(chunk.length);
				parts.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
			}
			return Buffer.concat(parts);
		}
		catch (error) {
			if (error instanceof ServiceError && error.code === 'resource_capacity_exceeded') throw error;
			const code = signal?.aborted ? 'request_cancelled' : combined.aborted ? 'backend_unavailable' : 'attachment_file_unavailable';
			throw new ServiceError(code, false, undefined, {
				cause: error,
				diagnostics: requestDiagnostics({
					method: 'GET', path: 'resources/id/file', operation: 'readAttachment',
					elapsedMs: Date.now() - startedAt, status: response.status, stage: 'body', timeoutMs,
				}),
			});
		}
	}

	return Object.freeze({
		/** List all linked attachment metadata, following every page returned by the core API. */
		async listNoteAttachments(noteId, signal) {
			const note = identifier(noteId);
			const items = [];
			for (let page = 1; ; page++) {
				const startedAt = Date.now();
				const data = await request(`notes/${note}/resources`, {
					fields: attachmentFields,
					limit: 100,
					page,
					order_by: 'id',
					order_dir: 'ASC',
				}, 'GET', undefined, signal);
				let result;
				try { result = pageResult(data, page); }
				catch (error) {
					throw withDiagnostics(error, requestDiagnostics({
						method: 'GET', path: 'notes/id/resources', operation: 'listNoteAttachments',
						elapsedMs: Date.now() - startedAt, stage: 'validation',
					}));
				}
				items.push(...result.items);
				if (!result.hasMore) return items;
			}
		},

		/** Read one resource's metadata without exposing its local storage path or file URL. */
		async getAttachment(resourceId, signal) {
			return getAttachment(resourceId, signal);
		},

		/** Fetch exact bytes and reserve binary plus base64 bytes on the optional response owner before encoding. The caller retains the owner through response cleanup. */
		async readAttachment(resourceId, signal, payloadOwner) {
			const id = identifier(resourceId);
			const metadata = await prepareAttachmentRead(id, signal);
			const bytes = await readBytes(metadata, signal, payloadOwner);
			payloadOwner?.reserve(4 * Math.ceil(bytes.length / 3));
			return {
				...metadata,
				filename: metadata.filename || displayFilename(metadata),
				size: bytes.length,
				contentBase64: bytes.toString('base64'),
			};
		},

		/** Upload bytes as a new Joplin resource; note linking remains a separate note-body update. */
		async createAttachment(input, signal) {
			validateAttachmentInput(input, true);
			const filename = requireFilename(input.filename);
			return writeAction('createAttachment', {
				filename,
				contentBase64: input.contentBase64,
				...(input.title === undefined ? {} : { title: input.title }),
				...(input.mime === undefined ? {} : { mime: input.mime }),
			}, signal);
		},

		/** Rename, change MIME, or replace bytes through one native attachment action. */
		async updateAttachment(resourceId, input, signal) {
			const id = identifier(resourceId);
			validateAttachmentInput(input, false);
			return writeAction('updateAttachment', {
				id,
				...(input.filename === undefined ? {} : { filename: input.filename }),
				...(input.contentBase64 === undefined ? {} : { contentBase64: input.contentBase64 }),
				...(input.title === undefined ? {} : { title: input.title }),
				...(input.mime === undefined ? {} : { mime: input.mime }),
			}, signal, id);
		},
	});
}
