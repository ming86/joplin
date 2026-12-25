import { createHash, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { ServiceError, isHexId } from '../errors.mjs';
import { requestDiagnostics, withDiagnostics } from '../diagnostics.mjs';
import { createPayloadCapacity, defaultActivePayloadBytes, defaultRetainedExportBytes } from './payload-capacity.mjs';
import { fingerprintSchema } from './primitives.mjs';

/** Default lifetime an exported snapshot remains readable through its URI. */
const defaultLifetimeMs = 15 * 60 * 1000;
/** Maximum title portion of a generated filename, leaving room for its id and extension. */
const maxTitleLength = 100;
/** Timeout for outbound HTTPS client-file downloads. */
const fileDownloadTimeoutMs = 10000;
const fingerprintPattern = new RegExp(fingerprintSchema.pattern);

/** Normalize a note title into a readable filename component without path separators. */
function safeTitle(value) {
	if (typeof value !== 'string') return 'note';
	const title = value.normalize('NFKC')
		.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/^\.+/, '')
		.replace(/[. ]+$/g, '');
	const truncated = Array.from(title).slice(0, maxTitleLength).join('').trim();
	return truncated || 'note';
}

/** Require a non-empty string owner token digest used to isolate exports across credentials. */
function requireOwnerTokenDigest(value) {
	if (typeof value !== 'string' || !value) throw new ServiceError('invalid_owner_token_digest');
	return value;
}

/**
 * Create an immutable, token-isolated UTF-8 export store with TTL expiry and retained-byte accounting.
 * Every export is bound to ownerTokenDigest; list and read hide cross-token entries completely.
 * Supplied capacity controls retained export bytes; payloadCapacity controls active response encoding bytes.
 * @param {{lifetimeMs?: number, capacity?: ReturnType<typeof createPayloadCapacity>, storedCapacity?: ReturnType<typeof createPayloadCapacity>, payloadCapacity?: ReturnType<typeof createPayloadCapacity>, now?: () => number}} [options]
 */
export function createNoteFileResources({
	lifetimeMs = defaultLifetimeMs,
	capacity,
	storedCapacity,
	payloadCapacity = createPayloadCapacity({ limitBytes: defaultActivePayloadBytes }),
	now = Date.now,
} = {}) {
	if (typeof now !== 'function') throw new Error('invalid_note_file_clock');
	if (!Number.isFinite(lifetimeMs) || lifetimeMs <= 0) throw new Error('invalid_note_file_lifetime');
	const retainedCapacity = capacity ?? storedCapacity ?? createPayloadCapacity({ limitBytes: defaultRetainedExportBytes });

	/** Exported bytes and metadata keyed by their opaque resource URI. */
	const entries = new Map();
	/** One timer serves the earliest expiry, regardless of how many files are stored. */
	let cleanupTimer;
	/** Once closed, the store releases every exported byte and refuses new exports. */
	let closed = false;

	/** Read the injected clock and reject values that cannot form a valid expiry date. */
	function currentTime() {
		const value = now();
		if (!Number.isFinite(value) || Math.abs(value) > 8.64e15) throw new Error('invalid_note_file_clock');
		return value;
	}

	/** Remove expired snapshots using the caller's clock value. */
	function pruneExpired(time) {
		for (const [uri, entry] of entries) {
			if (entry.expiresAt <= time) {
				entry.owner.release();
				entries.delete(uri);
			}
		}
	}

	/** Schedule one unreferenced cleanup timer for the earliest remaining expiry. */
	function scheduleCleanup(time) {
		if (cleanupTimer) clearTimeout(cleanupTimer);
		cleanupTimer = undefined;
		if (closed || entries.size === 0) return;

		let earliestExpiry = Infinity;
		for (const entry of entries.values()) earliestExpiry = Math.min(earliestExpiry, entry.expiresAt);
		const delay = Math.max(1, Math.min(earliestExpiry - time, 2_147_483_647));
		cleanupTimer = setTimeout(() => {
			cleanupTimer = undefined;
			const timeNow = currentTime();
			pruneExpired(timeNow);
			scheduleCleanup(timeNow);
		}, delay);
		cleanupTimer.unref?.();
	}

	/** Build the public, metadata-only listing descriptor for one stored file. */
	function listDescriptor(entry) {
		return { name: entry.filename, mimeType: entry.mimeType, size: entry.size, uri: entry.uri };
	}

	/** Encode stored bytes only after reserving their base64 response representation. */
	function encodeResource(entry, responsePayload) {
		responsePayload.reserve(4 * Math.ceil(entry.size / 3));
		return { uri: entry.uri, mimeType: entry.mimeType, blob: entry.bytes.toString('base64') };
	}

	/** Validate one text export item before reserving capacity. */
	function requireTextInput(input) {
		if (!input || typeof input !== 'object' || Array.isArray(input)
			|| typeof input.text !== 'string' || typeof input.filename !== 'string' || !input.filename
			|| typeof input.mimeType !== 'string' || !input.mimeType) {
			throw new ServiceError('invalid_text_export_input');
		}
	}

	/** Reserve every export and response atomically before publishing; failures leave existing entries intact. */
	function storeTexts(ownerTokenDigest, inputs, responsePayload) {
		requireOwnerTokenDigest(ownerTokenDigest);
		if (closed) throw new ServiceError('note_file_unavailable');
		const ownResponse = !responsePayload;
		responsePayload ??= payloadCapacity.createOwner({ operation: 'export_note_file', stage: 'response' });
		const prepared = [];
		try {
			const time = currentTime();
			pruneExpired(time);
			const expiresAt = time + lifetimeMs;
			if (!Number.isFinite(expiresAt) || Math.abs(expiresAt) > 8.64e15) throw new Error('invalid_note_file_lifetime');
			for (const { text, filename, mimeType, noteFingerprint } of inputs) {
				const owner = retainedCapacity.createOwner({ operation: 'export_note_file', stage: 'retained_export' });
				// Measure UTF-8 before allocating its retained buffer; never evict unexpired exports.
				const size = Buffer.byteLength(text, 'utf8');
				const pending = { owner };
				prepared.push(pending);
				owner.reserve(size);
				const bytes = Buffer.from(text, 'utf8');
				const sha256 = createHash('sha256').update(bytes).digest('hex');
				let uri;
				do { uri = `joplin-note-file://${randomUUID()}/${encodeURIComponent(filename)}`; } while (entries.has(uri));
				const entry = Object.freeze({
					uri,
					filename,
					mimeType,
					bytes,
					size,
					sha256,
					expiresAt,
					ownerTokenDigest,
					noteFingerprint,
					owner,
				});
				pending.entry = entry;
				pending.result = {
					descriptor: {
						uri,
						filename,
						mime_type: mimeType,
						size,
						sha256,
						expires_at: new Date(expiresAt).toISOString(),
						...(noteFingerprint === undefined ? {} : { note_fingerprint: noteFingerprint }),
					},
					resource: encodeResource(entry, responsePayload),
				};
			}
			for (const { entry } of prepared) entries.set(entry.uri, entry);
			scheduleCleanup(time);
			return prepared.map(({ result }) => result);
		} catch (error) {
			for (const { owner } of prepared) owner.release();
			throw error;
		} finally {
			if (ownResponse) responsePayload.release();
		}
	}

	return Object.freeze({
		/**
		 * Store a note snapshot as immutable UTF-8 bytes keyed to noteFingerprint and ownerTokenDigest.
		 * @param {{ownerTokenDigest: string, note: {id: string, title?: string, body: string, markup_language?: number}, noteFingerprint: string}} input
		 * @param {object} [responsePayload] Optional active-payload owner retained by caller through response cleanup.
		 * @returns {{descriptor: {uri: string, filename: string, mime_type: string, size: number, sha256: string, expires_at: string, note_fingerprint: string}, resource: {uri: string, mimeType: string, blob: string}}}
		 */
		exportNote(input, responsePayload) {
			if (!input || typeof input !== 'object' || Array.isArray(input)) {
				throw new ServiceError('invalid_note_input');
			}
			const { ownerTokenDigest, note, noteFingerprint } = input;
			requireOwnerTokenDigest(ownerTokenDigest);
			if (closed) throw new ServiceError('note_file_unavailable');
			if (!note || typeof note !== 'object' || Array.isArray(note)
				|| !isHexId(note.id)
				|| typeof note.body !== 'string'
				|| typeof noteFingerprint !== 'string' || !fingerprintPattern.test(noteFingerprint)) {
				throw new ServiceError('invalid_note_input');
			}

			const filename = `${safeTitle(note.title)}-${note.id.slice(-8)}.${note.markup_language === 2 ? 'html' : 'md'}`;
			const mimeType = note.markup_language === 2 ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8';
			return storeTexts(ownerTokenDigest, [{ text: note.body, filename, mimeType, noteFingerprint }], responsePayload)[0];
		},

		/**
		 * Store caller-provided text as an immutable UTF-8 export scoped to ownerTokenDigest.
		 * @param {{ownerTokenDigest: string, filename: string, mimeType: string, text: string}} input
		 * @param {object} [responsePayload] Optional active-payload owner retained by caller through response cleanup.
		 * @returns {{descriptor: {uri: string, filename: string, mime_type: string, size: number, sha256: string, expires_at: string}, resource: {uri: string, mimeType: string, blob: string}}}
		 */
		exportText(input, responsePayload) {
			if (!input || typeof input !== 'object' || Array.isArray(input)) {
				throw new ServiceError('invalid_text_export_input');
			}
			const { ownerTokenDigest, filename, mimeType, text } = input;
			requireOwnerTokenDigest(ownerTokenDigest);
			if (closed) throw new ServiceError('note_file_unavailable');
			requireTextInput({ filename, mimeType, text });
			return storeTexts(ownerTokenDigest, [{ filename, mimeType, text }], responsePayload)[0];
		},

		/**
		 * Store related text exports atomically; any failure retains none of the batch's entries.
		 * @param {{ownerTokenDigest: string, items: Array<{filename: string, mimeType: string, text: string}>}} input
		 * @param {object} [responsePayload] Optional active-payload owner retained by caller through response cleanup.
		 * @returns {Array<{descriptor: {uri: string, filename: string, mime_type: string, size: number, sha256: string, expires_at: string}, resource: {uri: string, mimeType: string, blob: string}}>}
		 */
		exportTexts(input, responsePayload) {
			if (!input || typeof input !== 'object' || Array.isArray(input) || !Array.isArray(input.items)) {
				throw new ServiceError('invalid_text_export_input');
			}
			const { ownerTokenDigest, items } = input;
			requireOwnerTokenDigest(ownerTokenDigest);
			if (closed) throw new ServiceError('note_file_unavailable');
			for (const item of items) requireTextInput(item);
			return storeTexts(ownerTokenDigest, items, responsePayload);
		},

		/**
		 * List non-expired exports owned by ownerTokenDigest without including their bytes.
		 * @param {string} ownerTokenDigest SHA-256 hex digest of the caller's token.
		 * @returns {Array<{name: string, mimeType: string, size: number, uri: string}>}
		 */
		list(ownerTokenDigest) {
			requireOwnerTokenDigest(ownerTokenDigest);
			if (closed) return [];
			const time = currentTime();
			pruneExpired(time);
			scheduleCleanup(time);
			const result = [];
			for (const entry of entries.values()) {
				if (entry.ownerTokenDigest === ownerTokenDigest) result.push(listDescriptor(entry));
			}
			return result;
		},

		/**
		 * Read one active export if non-expired and owned by ownerTokenDigest.
		 * Throws resource_not_found on missing, expired, closed, or cross-token URIs so probing reveals nothing.
		 * @param {string} uri Resource URI returned by exportNote, exportText, or exportTexts.
		 * @param {string} ownerTokenDigest SHA-256 hex digest of the caller's token.
		 * @param {object} [responsePayload] Optional active-payload owner retained by caller through response cleanup.
		 * @returns {{contents: Array<{uri: string, mimeType: string, blob: string}>}}
		 */
		read(uri, ownerTokenDigest, responsePayload) {
			requireOwnerTokenDigest(ownerTokenDigest);
			if (closed || typeof uri !== 'string') throw new ServiceError('resource_not_found');
			const time = currentTime();
			pruneExpired(time);
			const entry = entries.get(uri);
			scheduleCleanup(time);
			if (!entry || entry.ownerTokenDigest !== ownerTokenDigest) throw new ServiceError('resource_not_found');
			const ownResponse = !responsePayload;
			responsePayload ??= payloadCapacity.createOwner({ operation: 'read_note_file', stage: 'response' });
			try { return { contents: [encodeResource(entry, responsePayload)] }; }
			finally { if (ownResponse) responsePayload.release(); }
		},

		/** Release all stored bytes and stop the shared expiry timer. */
		close() {
			if (cleanupTimer) clearTimeout(cleanupTimer);
			cleanupTimer = undefined;
			for (const entry of entries.values()) entry.owner.release();
			entries.clear();
			closed = true;
		},
	});
}

/** Build fixed file-download diagnostics without retaining the caller's URL or file metadata. */
function fileDiagnostics(startedAt, stage, status) {
	return requestDiagnostics({
		method: 'GET', path: 'client-file', operation: 'download_client_file',
		elapsedMs: Date.now() - startedAt, ...(status === undefined ? {} : { status }),
		stage, timeoutMs: fileDownloadTimeoutMs,
	});
}

/** Return whether an IPv4 address is outside local, private, and reserved ranges. */
function publicIpv4(address) {
	const [a, b, c] = address.split('.').map(Number);
	return a !== 0 && a !== 10 && a !== 127 && a < 224
		&& !(a === 100 && b >= 64 && b <= 127)
		&& !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
		&& !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
		&& !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
		&& !(a === 203 && b === 0 && c === 113);
}

/** Accept global IPv6 unicast, excluding special-purpose and documentation allocations. */
function publicIpv6(address) {
	// Embedded IPv4 and zone identifiers cannot provide a separate route around IPv4 checks.
	if (address.includes('.') || address.includes('%')) return false;
	const [left, right] = address.toLowerCase().split('::');
	const start = left ? left.split(':') : [];
	const end = right ? right.split(':') : [];
	const groups = right === undefined ? start : [...start, ...Array(8 - start.length - end.length).fill('0'), ...end];
	const [a, b] = groups.map(part => Number.parseInt(part, 16));
	return a >= 0x2000 && a <= 0x3fff
		&& !(a === 0x2001 && b < 0x200) // IETF special-purpose addresses (including transition mechanisms).
		&& !(a === 0x2001 && b === 0xdb8)
		&& a !== 0x2002 // 6to4 embeds an IPv4 destination.
		&& !(a === 0x3fff && b < 0x1000);
}

/** Require a globally routable destination, including when DNS supplies an IP literal. */
function requirePublicAddress(address) {
	const family = isIP(address);
	if (!(family === 4 ? publicIpv4(address) : family === 6 && publicIpv6(address))) {
		throw new ServiceError('note_file_unsafe_url');
	}
}

/** Validate the client file reference without including its signed URL in errors. */
function fileUrl(file) {
	if (!file || typeof file !== 'object' || Array.isArray(file)
		|| typeof file.download_url !== 'string' || typeof file.file_id !== 'string' || !file.file_id
		|| (file.mime_type !== undefined && typeof file.mime_type !== 'string')
		|| (file.file_name !== undefined && typeof file.file_name !== 'string')) {
		throw new ServiceError('invalid_note_file_input');
	}
	let url;
	try { url = new URL(file.download_url); } catch { throw new ServiceError('note_file_invalid_url'); }
	if (url.protocol !== 'https:' || url.username || url.password || (url.port !== '' && url.port !== '443')) {
		throw new ServiceError('note_file_invalid_url');
	}
	const host = url.hostname.replace(/^\[|\]$/g, '');
	if (isIP(host)) requirePublicAddress(host);
	return url;
}

/**
 * Create an SSRF-hardened HTTPS downloader with injectable DNS lookup and request transports for tests.
 * Validates URLs (HTTPS, port 443/default, no credentials, public IP literals), pins checked DNS results
 * directly to the socket connection, never follows redirects, enforces a 10s timeout, and charges incoming
 * chunks to the optional payload owner.
 * @param {{lookup?: typeof dnsLookup, request?: typeof httpsRequest}} [options]
 */
export function createFileDownloader({ lookup = dnsLookup, request = httpsRequest } = {}) {
	/** Download exact bytes, charging chunks to the optional owner retained by the caller. */
	return async function downloadFile(file, signal, payloadOwner) {
		const url = fileUrl(file);
		if (signal?.aborted) throw new ServiceError('request_cancelled');
		const startedAt = Date.now();
		const combined = signal
			? AbortSignal.any([signal, AbortSignal.timeout(fileDownloadTimeoutMs)])
			: AbortSignal.timeout(fileDownloadTimeoutMs);
		/** Resolve all addresses once and pin the connection to that validated result. */
		function publicLookup(hostname, options, callback) {
			lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
				if (error) {
					callback(new ServiceError('note_file_download_failed', {
						outcomeUnknown: false,
						cause: error,
						diagnostics: fileDiagnostics(startedAt, 'dns'),
					}));
					return;
				}
				try {
					if (!addresses?.length) throw new ServiceError('note_file_download_failed');
					for (const entry of addresses) requirePublicAddress(entry.address);
					if (options.all) callback(null, addresses);
					else callback(null, addresses[0].address, addresses[0].family);
				} catch (failure) {
					const diagnosed = failure instanceof ServiceError
						? withDiagnostics(failure, fileDiagnostics(startedAt, 'dns'))
						: failure;
					callback(diagnosed);
				}
			});
		}
		let req;
		let response;
		try {
			// node:https never follows redirects; non-2xx responses (including 3xx) are rejected below.
			response = await new Promise((resolve, reject) => {
				req = request(url, { lookup: publicLookup, agent: false, signal: combined, headers: { 'Accept-Encoding': 'identity' } }, resolve);
				req.once('error', reject);
				req.end();
			});
			if (response.statusCode < 200 || response.statusCode >= 300) {
				throw new ServiceError('note_file_download_failed', {
					outcomeUnknown: false,
					diagnostics: fileDiagnostics(startedAt, 'response', response.statusCode),
				});
			}
			const enc = response.headers['content-encoding'];
			if (enc !== undefined && enc.trim().toLowerCase() !== 'identity') {
				throw new ServiceError('note_file_download_failed', {
					outcomeUnknown: false,
					diagnostics: fileDiagnostics(startedAt, 'response', response.statusCode),
				});
			}
			const parts = [];
			for await (const chunk of response) {
				payloadOwner?.reserve(chunk.length);
				parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			}
			return Buffer.concat(parts);
		} catch (error) {
			const stage = response ? 'body' : 'request';
			const diagnostics = fileDiagnostics(startedAt, stage, response?.statusCode);
			if (signal?.aborted) {
				throw new ServiceError('request_cancelled', { outcomeUnknown: false, cause: error, diagnostics });
			}
			if (error instanceof ServiceError) {
				if (error.diagnostics) throw error;
				throw withDiagnostics(error, diagnostics);
			}
			throw new ServiceError('note_file_download_failed', { outcomeUnknown: false, cause: error, diagnostics });
		} finally {
			response?.destroy();
			req?.destroy();
		}
	};
}

/**
 * Create a client file reader returning exact raw bytes as a Buffer.
 * @param {{lookup?: typeof dnsLookup, request?: typeof httpsRequest}} [options]
 */
export function createBinaryFileReader(options = {}) {
	return createFileDownloader(options);
}

/** Read an HTTPS client file reference as a raw Buffer; failures precede any save. */
export const readBinaryFile = createBinaryFileReader();

/**
 * Create a strict UTF-8 note-body reader that preserves BOMs and rejects invalid sequences.
 * @param {{lookup?: typeof dnsLookup, request?: typeof httpsRequest}} [options]
 */
export function createNoteBodyFileReader(options = {}) {
	const downloadFile = createFileDownloader(options);
	return async function readNoteBodyFile(file, signal, payloadOwner) {
		const bytes = await downloadFile(file, signal, payloadOwner);
		try {
			return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
		} catch {
			throw new ServiceError('note_file_invalid_utf8');
		}
	};
}

/** Read an HTTPS client file reference as strict UTF-8 text; failures precede any save. */
export const readNoteBodyFile = createNoteBodyFileReader();
