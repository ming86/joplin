import { validateHeaderValue } from 'node:http';
import {
	ServiceError,
	assertValidOptionalTitle,
	isHexId,
	pagination,
	requireValue,
} from '../errors.mjs';

/** Metadata columns requested for attachment reads, listings, and post-write reloads. */
export const ATTACHMENT_FIELDS = [
	'id',
	'title',
	'mime',
	'file_extension',
	'size',
	'created_time',
	'updated_time',
	'encryption_applied',
	'encryption_blob_encrypted',
	'is_locked',
].join(',');

const NOTE_ELIGIBILITY_FIELDS = 'id,encryption_applied,deleted_time,is_locked,is_conflict';
const ATTACHMENT_NOTE_FIELDS = [
	'id',
	'title',
	'parent_id',
	'created_time',
	'updated_time',
	'deleted_time',
	'is_conflict',
	'encryption_applied',
	'is_locked',
].join(',');

/**
 * Self-contained MIME-to-extension map aligned strictly with Joplin's packages/lib/mime-utils-types.ts
 * and mimeUtils.toFileExtension (first 3-char extension where present, including application/octet-stream -> bin).
 */
const MIME_TO_EXTENSION = new Map([
	// Generic binary
	['application/octet-stream', 'bin'],
	// Images
	['image/png', 'png'],
	['image/jpeg', 'jpg'],
	['image/jpg', 'jpg'],
	['image/gif', 'gif'],
	['image/webp', 'webp'],
	['image/svg+xml', 'svg'],
	['image/bmp', 'bmp'],
	['image/tiff', 'tif'],
	['image/x-icon', 'ico'],
	['image/avif', 'avif'],
	// Documents and text
	['application/pdf', 'pdf'],
	['text/plain', 'txt'],
	['text/markdown', 'md'],
	['text/html', 'htm'],
	['text/css', 'css'],
	['application/javascript', 'js'],
	['application/json', 'json'],
	['application/xml', 'xml'],
	['text/csv', 'csv'],
	['application/rtf', 'rtf'],
	['text/calendar', 'ics'],
	['application/epub+zip', 'epub'],
	// Archives
	['application/zip', 'zip'],
	['application/x-tar', 'tar'],
	['application/x-7z-compressed', '7z'],
	['application/x-rar-compressed', 'rar'],
	// Audio
	['audio/mpeg', 'mp2'],
	['audio/wav', 'wav'],
	['audio/x-wav', 'wav'],
	['audio/ogg', 'oga'],
	['audio/mp4', 'm4a'],
	['audio/webm', 'weba'],
	// Video
	['video/mp4', 'mp4'],
	['video/webm', 'webm'],
	['video/quicktime', 'mov'],
	['video/ogg', 'ogv'],
	['video/x-msvideo', 'avi'],
	['video/x-matroska', 'mkv'],
	// Office
	['application/msword', 'doc'],
	['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
	['application/vnd.ms-excel', 'xls'],
	['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
	['application/vnd.ms-powerpoint', 'ppt'],
	['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
]);

const MIME_TOKEN = '[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*';
const MIME_TYPE_RE = new RegExp(`^${MIME_TOKEN}/${MIME_TOKEN}$`);
const MIME_PARAM_RE = /^[A-Za-z0-9!#$&^_.+-]+=(?:[A-Za-z0-9!#$&^_.+-]+|"(?:[^"\\\x00-\x1f\x7f]|\\[\x20-\x7e])*")$/;

/**
 * Map a MIME type to Joplin's file extension without leading dot.
 * Matches mimeUtils.toFileExtension's exact lowercase comparison (parameters are not stripped)
 * and maps application/octet-stream to 'bin', returning '' for unlisted MIME types.
 * @param {unknown} mime
 * @returns {string}
 */
export function mimeToFileExtension(mime) {
	if (typeof mime !== 'string' || mime.length === 0) return '';
	return MIME_TO_EXTENSION.get(mime.toLowerCase()) ?? '';
}

/** Extract a normalized lowercase extension without leading dot; leading-dot names return ''. */
function extensionFromFilename(filename) {
	if (typeof filename !== 'string' || filename.length === 0) return '';
	const dot = filename.lastIndexOf('.');
	if (dot <= 0 || dot === filename.length - 1) return '';
	return filename.slice(dot + 1).toLowerCase();
}

/**
 * Compute the lowercase disk extension Joplin resolves for a resource file
 * (matching packages/lib/models/utils/resourceUtils.ts:8-12).
 * @param {object} resource
 * @returns {string}
 */
export function effectiveDiskExtension(resource) {
	if (!resource || typeof resource !== 'object') return '';
	const ext = typeof resource.file_extension === 'string' && resource.file_extension.length > 0
		? resource.file_extension
		: (typeof resource.mime === 'string' && resource.mime.length > 0 ? mimeToFileExtension(resource.mime) : '');
	return ext.toLowerCase();
}

/** Keep a stored filename or title to one safe path component before exposing it to MCP. */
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

/**
 * Return an MCP-friendly display filename without exposing a resource's stored path.
 * @param {object} resource
 * @returns {string}
 */
export function displayFilename(resource) {
	const title = safeFilename(resource.title) || resource.id;
	const extension = safeExtension(resource.file_extension);
	if (extension && !title.toLowerCase().endsWith(`.${extension.toLowerCase()}`)) return `${title}.${extension}`;
	const stored = safeFilename(resource.filename);
	return title === resource.id && stored ? stored : title;
}

/** Reject empty, overlong, path-bearing, relative, or control-character filenames. */
function validatePathlessFilename(filename) {
	requireValue(
		typeof filename === 'string'
			&& filename.length > 0
			&& filename.length <= 255
			&& filename !== '.'
			&& filename !== '..'
			&& !/[\\/\x00-\x1f\x7f]/.test(filename),
		'invalid_attachment_input',
	);
	return filename;
}

/** Validate an RFC media type (type/subtype with optional well-formed header-safe parameters). */
function validateMime(mime) {
	if (typeof mime !== 'string' || mime.length === 0 || /[\x00-\x1f\x7f]/.test(mime)) {
		throw new ServiceError('invalid_attachment_input');
	}
	try {
		validateHeaderValue('Content-Type', mime);
	} catch {
		throw new ServiceError('invalid_attachment_input');
	}
	const parts = mime.split(';');
	if (parts[0] !== parts[0].trimStart() || !MIME_TYPE_RE.test(parts[0].trimEnd())) {
		throw new ServiceError('invalid_attachment_input');
	}
	for (let i = 1; i < parts.length; i++) {
		if (!MIME_PARAM_RE.test(parts[i].trim())) {
			throw new ServiceError('invalid_attachment_input');
		}
	}
	return mime;
}

/** Accept Buffer or Uint8Array inputs and return a Buffer view without copying when possible. */
function validateBytes(bytes) {
	if (Buffer.isBuffer(bytes)) return bytes;
	if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	throw new ServiceError('invalid_attachment_input');
}

/** Validate backend resource metadata shapes before gating encryption or lock eligibility. */
function validateResourceMetadata(data, expectedId) {
	requireValue(data && typeof data === 'object' && !Array.isArray(data) && isHexId(data.id), 'invalid_backend_response');
	if (expectedId !== undefined) requireValue(data.id === expectedId, 'invalid_backend_response');
	for (const key of ['title', 'mime', 'file_extension']) {
		if (!Object.hasOwn(data, key)) continue;
		requireValue(data[key] === null || typeof data[key] === 'string', 'invalid_backend_response');
	}
	if (Object.hasOwn(data, 'size')) {
		// Joplin defaults resources.size to -1 until autoSetFileSizes backfills legacy or decrypted rows.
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
	return data;
}

/** Project validated resource metadata to the public attachment contract, stripping size: -1. */
function normalizeAttachment(resource) {
	return {
		id: resource.id,
		title: resource.title ?? '',
		filename: displayFilename(resource),
		mime: resource.mime || 'application/octet-stream',
		file_extension: resource.file_extension || '',
		...(typeof resource.size === 'number' && resource.size >= 0 ? { size: resource.size } : {}),
		created_time: resource.created_time,
		updated_time: resource.updated_time,
		encryption_blob_encrypted: Boolean(resource.encryption_blob_encrypted),
	};
}

/** Escape a filename for a Joplin Markdown resource link label. */
function markdownLink(filename, resourceId) {
	const label = filename.replace(/[\\\[\]\r\n]/g, character => {
		if (character === '\r' || character === '\n') return ' ';
		return `\\${character}`;
	});
	return `[${label}](:/${resourceId})`;
}

/** Map backend 404 responses to attachment_unavailable on resource-targeted operations. */
async function missingAsUnavailable(operation, code = 'attachment_unavailable') {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof ServiceError && error.code === 'not_found') {
			throw new ServiceError(code, { outcomeUnknown: false, cause: error, diagnostics: error.diagnostics });
		}
		throw error;
	}
}

/**
 * Create the attachment domain service backed by an unmodified Joplin Desktop API client.
 * @param {ReturnType<import('../desktop/client.mjs').createDesktopClient>} desktop
 */
export function createAttachmentsDomain(desktop) {
	/** Load and validate a resource, enforcing decrypted and unlocked metadata access. */
	async function loadEligibleResource(id, auth, signal) {
		const raw = await missingAsUnavailable(() => desktop.requestJson('GET', `/resources/${id}`, {
			query: { fields: ATTACHMENT_FIELDS },
			auth,
			signal,
		}));
		const resource = validateResourceMetadata(raw, id);
		if (resource.encryption_applied !== 0 || resource.is_locked !== 0) {
			throw new ServiceError('attachment_unavailable');
		}
		return resource;
	}

	/** Reload full resource metadata after a mutation; any failure leaves the write outcome unknown. */
	async function reloadAfterCommit(id, auth, signal) {
		try {
			const raw = await desktop.requestJson('GET', `/resources/${id}`, {
				query: { fields: ATTACHMENT_FIELDS },
				writing: true,
				postCommit: true,
				auth,
				signal,
			});
			return validateResourceMetadata(raw, id);
		} catch (error) {
			if (error instanceof ServiceError && error.code === 'write_outcome_unknown') throw error;
			throw new ServiceError('write_outcome_unknown', {
				outcomeUnknown: true,
				cause: error,
				diagnostics: error instanceof ServiceError ? error.diagnostics : undefined,
			});
		}
	}

	/** Persist an explicit MIME via JSON PUT after a multipart upload has already committed. */
	async function putMimePostCommit(id, mime, auth, signal) {
		try {
			await desktop.requestJson('PUT', `/resources/${id}`, {
				body: { mime },
				writing: true,
				postCommit: true,
				auth,
				signal,
			});
		} catch (error) {
			if (error instanceof ServiceError && error.code === 'write_outcome_unknown') throw error;
			throw new ServiceError('write_outcome_unknown', {
				outcomeUnknown: true,
				cause: error,
				diagnostics: error instanceof ServiceError ? error.diagnostics : undefined,
			});
		}
	}

	/** Only override MIME post-upload when file_extension is non-empty so Resource.fullPath ignores mime. */
	function canSafelyOverrideMime(resource) {
		return typeof resource.file_extension === 'string' && resource.file_extension.length > 0;
	}

	return {
		/** List decrypted, unlocked attachment metadata linked from an eligible note. */
		async listNoteAttachments({ noteId }, auth, signal) {
			requireValue(isHexId(noteId), 'invalid_note_id');
			const note = await missingAsUnavailable(() => desktop.requestJson('GET', `/notes/${noteId}`, {
				query: { fields: NOTE_ELIGIBILITY_FIELDS },
				auth,
				signal,
			}), 'note_unavailable');
			if (!note || note.encryption_applied !== 0 || note.deleted_time || note.is_locked !== 0 || note.is_conflict !== 0) {
				throw new ServiceError('note_unavailable');
			}
			const rawItems = await desktop.collectAllPages(
				page => desktop.requestJson('GET', `/notes/${noteId}/resources`, {
					query: {
						order_by: 'id',
						order_dir: 'ASC',
						limit: 100,
						page,
						fields: ATTACHMENT_FIELDS,
					},
					auth,
					signal,
				}),
				{ signal },
			);
			const attachments = rawItems
				.map(item => validateResourceMetadata(item))
				.filter(item => item.encryption_applied === 0 && item.is_locked === 0)
				.map(normalizeAttachment);
			return { note_id: noteId, attachments };
		},

		/** List decrypted, unlocked notes referencing an attachment using full client-side slicing. */
		async listAttachmentNotes({ id, page = 1, limit = 20 }, auth, signal) {
			requireValue(isHexId(id), 'invalid_attachment_id');
			const { page: safePage, limit: safeLimit } = pagination({ page, limit });
			const rawNotes = await desktop.collectAllPages(
				pageNumber => desktop.requestJson('GET', `/resources/${id}/notes`, {
					query: {
						limit: 100,
						page: pageNumber,
						fields: ATTACHMENT_NOTE_FIELDS,
					},
					auth,
					signal,
				}),
				{ signal },
			);
			const byId = new Map();
			for (const note of rawNotes) {
				if (!note || note.encryption_applied !== 0 || note.is_locked !== 0) continue;
				if (!isHexId(note.id)) throw new ServiceError('invalid_backend_response');
				if (!byId.has(note.id)) byId.set(note.id, note);
			}
			const sorted = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
			const offset = (safePage - 1) * safeLimit;
			const slice = sorted.slice(offset, offset + safeLimit);
			return {
				attachment_id: id,
				notes: slice.map(note => ({
					id: note.id,
					title: note.title ?? '',
					parent_id: note.parent_id || null,
					created_time: note.created_time,
					updated_time: note.updated_time,
					deleted_time: note.deleted_time ?? 0,
					is_conflict: note.is_conflict ? 1 : 0,
				})),
				hasMore: offset + slice.length < sorted.length,
			};
		},

		/** Fetch decrypted, unlocked metadata for one attachment without requiring a local blob. */
		async getAttachment({ id }, auth, signal) {
			requireValue(isHexId(id), 'invalid_attachment_id');
			const resource = await loadEligibleResource(id, auth, signal);
			return normalizeAttachment(resource);
		},

		/** Read plaintext attachment bytes after verifying encryption, local decryption, and payload capacity. */
		async readAttachment({ id }, auth, signal, { payloadOwner } = {}) {
			requireValue(isHexId(id), 'invalid_attachment_id');
			const resource = await loadEligibleResource(id, auth, signal);
			if (resource.encryption_blob_encrypted !== 0) {
				throw new ServiceError('attachment_not_decrypted');
			}
			// Fail fast before opening the stream when known size already exceeds remaining raw + base64 budget.
			if (payloadOwner && typeof resource.size === 'number' && resource.size >= 0) {
				const totalEstimate = resource.size + 4 * Math.ceil(resource.size / 3);
				const remaining = payloadOwner.capacity.limitBytes - payloadOwner.capacity.usedBytes;
				if (totalEstimate > remaining) {
					throw new ServiceError('resource_capacity_exceeded', {
						outcomeUnknown: false,
						message: payloadOwner.usedBytes + totalEstimate > payloadOwner.capacity.limitBytes
							? 'read_attachment exceeds the payload byte capacity.'
							: 'read_attachment cannot complete while payload byte capacity is occupied.',
						diagnostics: {
							operation: 'read_attachment',
							stage: 'preflight',
							usedBytes: payloadOwner.capacity.usedBytes,
							requestedBytes: totalEstimate,
							limitBytes: payloadOwner.capacity.limitBytes,
						},
					});
				}
			}
			const { bytes } = await desktop.requestBinary(`/resources/${id}/file`, { auth, signal, payloadOwner });
			const base64Length = 4 * Math.ceil(bytes.length / 3);
			if (payloadOwner) payloadOwner.reserve(base64Length);
			return {
				attachment: normalizeAttachment(resource),
				bytes,
				base64: bytes.toString('base64'),
			};
		},

		/** Create a new standalone attachment via multipart POST, optional MIME fixup, and full reload. */
		async createAttachment({ filename, bytes, title, mime }, auth, signal) {
			validatePathlessFilename(filename);
			if (title !== undefined) assertValidOptionalTitle(title);
			if (mime !== undefined) validateMime(mime);
			const payload = validateBytes(bytes);

			// Encode the intended extension into the multipart filename because Desktop ignores props.filename/mime.
			const nameExt = extensionFromFilename(filename);
			const ext = nameExt || (mime ? mimeToFileExtension(mime) : '');
			const uploadFilename = nameExt ? filename : (ext ? `${filename}.${ext}` : filename);

			const created = await desktop.requestMultipart('POST', '/resources', {
				filename: uploadFilename,
				contentType: mime || 'application/octet-stream',
				bytes: payload,
				props: { title: title ?? filename },
				writing: true,
				auth,
				signal,
			});
			if (!created || typeof created !== 'object' || Array.isArray(created) || !isHexId(created.id)) {
				throw new ServiceError('write_outcome_unknown', { outcomeUnknown: true });
			}

			if (mime !== undefined && created.mime !== mime && canSafelyOverrideMime(created)) {
				await putMimePostCommit(created.id, mime, auth, signal);
			}
			const reloaded = await reloadAfterCommit(created.id, auth, signal);
			return {
				attachment: normalizeAttachment(reloaded),
				markdown_link: markdownLink(filename, reloaded.id),
			};
		},

		/** Update attachment metadata safely or replace its local blob bytes with preflight checks. */
		async updateAttachment({ id, filename, title, mime, bytes }, auth, signal) {
			requireValue(isHexId(id), 'invalid_attachment_id');
			if (filename === undefined && title === undefined && mime === undefined && bytes === undefined) {
				throw new ServiceError('attachment_update_required');
			}
			if (filename !== undefined) validatePathlessFilename(filename);
			if (title !== undefined) assertValidOptionalTitle(title);
			if (mime !== undefined) validateMime(mime);
			const payload = bytes !== undefined ? validateBytes(bytes) : undefined;

			const current = await loadEligibleResource(id, auth, signal);
			if (current.encryption_blob_encrypted !== 0) {
				throw new ServiceError('attachment_not_decrypted');
			}

			const currentDiskExt = effectiveDiskExtension(current);
			const nextTitle = title !== undefined ? title : (filename !== undefined ? filename : undefined);

			// Branch A: metadata-only JSON PUT, rejecting any effective disk extension change.
			if (payload === undefined) {
				const hasFileExtension = typeof current.file_extension === 'string' && current.file_extension.length > 0;
				if (hasFileExtension) {
					const storedExt = current.file_extension.toLowerCase();
					if (filename !== undefined && extensionFromFilename(filename) !== storedExt) {
						throw new ServiceError('attachment_extension_change_requires_content');
					}
					// Non-empty file_extension overrides mime in Resource.fullPath, so mime updates stay path-safe.
				} else {
					const currentMimeKey = (current.mime || '').toLowerCase();
					const currentMappedExt = MIME_TO_EXTENSION.get(currentMimeKey);
					if (filename !== undefined) {
						if (currentMappedExt === undefined || extensionFromFilename(filename) !== currentMappedExt) {
							throw new ServiceError('attachment_extension_change_requires_content');
						}
					}
					if (mime !== undefined) {
						const nextMimeKey = mime.toLowerCase();
						const preservesMappedExt = currentMappedExt !== undefined
							&& MIME_TO_EXTENSION.get(nextMimeKey) === currentMappedExt;
						if (nextMimeKey !== currentMimeKey && !preservesMappedExt) {
							throw new ServiceError('attachment_extension_change_requires_content');
						}
					}
				}
				const patch = {
					...(nextTitle !== undefined ? { title: nextTitle } : {}),
					...(mime !== undefined ? { mime } : {}),
				};
				if (Object.keys(patch).length > 0) {
					try {
						await desktop.requestJson('PUT', `/resources/${id}`, {
							body: patch,
							writing: true,
							auth,
							signal,
						});
					} catch (error) {
						if (error instanceof ServiceError && error.code === 'read_only_item') {
							throw new ServiceError('attachment_read_only', {
								outcomeUnknown: false,
								cause: error,
								diagnostics: error.diagnostics,
							});
						}
						if (error instanceof ServiceError && error.code === 'not_found') {
							throw new ServiceError('attachment_unavailable', {
								outcomeUnknown: false,
								cause: error,
								diagnostics: error.diagnostics,
							});
						}
						throw error;
					}
				}
				const reloaded = await reloadAfterCommit(id, auth, signal);
				return { attachment: normalizeAttachment(reloaded) };
			}

			// Branch B: byte replacement; preflight local blob presence before mutating.
			await desktop.requestBinary(`/resources/${id}/file`, { headersOnly: true, auth, signal });

			const filenameExt = filename !== undefined ? extensionFromFilename(filename) : '';
			const mimeExt = mime !== undefined ? mimeToFileExtension(mime) : '';
			const ext = filenameExt || mimeExt || currentDiskExt;
			const uploadFilename = filename !== undefined && filenameExt
				? filename
				: `${filename ?? 'upload'}${ext ? `.${ext}` : ''}`;
			// Always send props (even {}) so Desktop's multipart handler does not throw SyntaxError.
			const props = nextTitle !== undefined ? { title: nextTitle } : {};

			let updated;
			try {
				updated = await desktop.requestMultipart('PUT', `/resources/${id}`, {
					filename: uploadFilename,
					contentType: mime || current.mime || 'application/octet-stream',
					bytes: payload,
					props,
					writing: true,
					auth,
					signal,
				});
			} catch (error) {
				if (error instanceof ServiceError && error.code === 'read_only_item') {
					throw new ServiceError('attachment_read_only', {
						outcomeUnknown: false,
						cause: error,
						diagnostics: error.diagnostics,
					});
				}
				if (error instanceof ServiceError && error.code === 'not_found') {
					throw new ServiceError('attachment_unavailable', {
						outcomeUnknown: false,
						cause: error,
						diagnostics: error.diagnostics,
					});
				}
				throw error;
			}
			if (!updated || typeof updated !== 'object' || Array.isArray(updated) || updated.id !== id) {
				throw new ServiceError('write_outcome_unknown', { outcomeUnknown: true });
			}

			// Multipart PUT returns sparse metadata on Desktop, so reload before deciding MIME fixup.
			let reloaded;
			if (mime !== undefined) {
				const hasMimeAndExt = typeof updated.mime === 'string' && Object.hasOwn(updated, 'file_extension');
				const state = hasMimeAndExt ? updated : await reloadAfterCommit(id, auth, signal);
				if (state.mime !== mime && canSafelyOverrideMime(state)) {
					await putMimePostCommit(id, mime, auth, signal);
					reloaded = await reloadAfterCommit(id, auth, signal);
				} else {
					reloaded = hasMimeAndExt ? await reloadAfterCommit(id, auth, signal) : state;
				}
			} else {
				reloaded = await reloadAfterCommit(id, auth, signal);
			}
			return { attachment: normalizeAttachment(reloaded) };
		},
	};
}
