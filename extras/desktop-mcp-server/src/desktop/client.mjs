import { createHash } from 'node:crypto';
import { ServiceError, requireValue } from '../errors.mjs';
import { requestDiagnostics, withDiagnostics } from '../diagnostics.mjs';

const PING_RESPONSE = 'JoplinClipperServer';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const CONNECTION_ERROR_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH']);
const PRE_COMMIT_VALIDATION_PREFIXES = ['Validation error:', 'The tag "', 'Notebooks cannot be named'];
const PRE_COMMIT_READ_ONLY_PREFIXES = [
	'Cannot change or delete a read-only item',
	'Cannot add an item as a child of a read-only item',
];

/**
 * Serialize a value as pure 7-bit ASCII JSON by escaping every code unit in [\u007f-\uffff] as \uXXXX.
 * Prevents multibyte UTF-8 chunk corruption in Joplin Desktop <= 3c7fdfea7 (ClipperServer.ts:266-268).
 * @param {unknown} value
 * @returns {string}
 */
export function serializeAsciiJson(value) {
	const json = JSON.stringify(value);
	if (typeof json !== 'string') {
		throw new TypeError('Value is not JSON-serializable');
	}
	return json.replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * Validate and normalize a Desktop base URL, stripping trailing slashes.
 * Permits https: anywhere, or http: on loopback unless allowInsecureHttp is true.
 * @param {string} value
 * @param {boolean} [allowInsecureHttp]
 * @returns {string} Normalized base URL without a trailing slash (e.g. "http://127.0.0.1:41184").
 */
export function endpoint(value, allowInsecureHttp = false) {
	requireValue(typeof value === 'string' && value.length > 0, 'invalid_configuration');
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new ServiceError('invalid_configuration', { message: 'Invalid Desktop base URL' });
	}
	const loopback = LOOPBACK_HOSTS.has(url.hostname);
	requireValue(url.protocol === 'https:' || (url.protocol === 'http:' && (loopback || allowInsecureHttp === true)));
	requireValue(!url.username && !url.password && !url.search && !url.hash);
	return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * Compute the lowercase SHA-256 hex digest of a UTF-8 token string.
 * @param {string} token
 * @returns {string}
 */
export function tokenDigest(token) {
	requireValue(typeof token === 'string', 'invalid_configuration');
	return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Bounded insertion-order TTL cache; oldest entries are evicted once maxEntries is reached. */
function createBoundedTtlCache(ttlMs, maxEntries) {
	const entries = new Map();
	return {
		get(key) {
			const entry = entries.get(key);
			if (!entry) return undefined;
			if (Date.now() >= entry.expiresAt) {
				entries.delete(key);
				return undefined;
			}
			return entry.value;
		},
		set(key, value) {
			if (maxEntries <= 0 || ttlMs <= 0) return;
			entries.delete(key);
			while (entries.size >= maxEntries) {
				const oldestKey = entries.keys().next().value;
				entries.delete(oldestKey);
			}
			entries.set(key, { value, expiresAt: Date.now() + ttlMs });
		},
		delete(key) {
			entries.delete(key);
		},
		deleteByPrefix(prefix) {
			for (const key of entries.keys()) {
				if (key.startsWith(prefix)) entries.delete(key);
			}
		},
		deleteBySuffix(suffix) {
			for (const key of entries.keys()) {
				if (key.endsWith(suffix)) entries.delete(key);
			}
		},
		clear() {
			entries.clear();
		},
	};
}

/** Extract the effective TCP port from a normalized URL string. */
function portFromBaseUrl(baseUrl) {
	const url = new URL(baseUrl);
	if (url.port) return Number(url.port);
	return url.protocol === 'https:' ? 443 : 80;
}

/** Build an outbound Desktop URL while preserving any subpath on baseUrl and adding query params. */
function buildUrl(baseUrl, pathname, query, token) {
	const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
	const url = new URL(`${baseUrl}${normalizedPath}`);
	if (query) {
		for (const [key, value] of Object.entries(query)) {
			if (value === undefined) continue;
			url.searchParams.set(key, String(value));
		}
	}
	if (token !== undefined) url.searchParams.set('token', token);
	return url;
}

/** Combine an optional caller AbortSignal with a per-request timeout signal. */
function combinedSignal(signal, timeoutMs) {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Normalize dynamic 32-hex IDs out of paths before storing diagnostics. */
function sanitizeDiagnosticPath(pathname) {
	const clean = pathname.split(/[?#]/, 1)[0];
	const normalized = clean.startsWith('/') ? clean : `/${clean}`;
	return normalized.replace(/\b[a-f0-9]{32}\b/g, 'id');
}

/** Extract an auth token and digest pair, computing the digest only if absent. */
function normalizeAuth(auth) {
	requireValue(auth && typeof auth === 'object' && typeof auth.token === 'string' && auth.token.length > 0, 'unauthorized');
	const digest = typeof auth.tokenDigest === 'string' && /^[a-f0-9]{64}$/.test(auth.tokenDigest)
		? auth.tokenDigest
		: tokenDigest(auth.token);
	return { token: auth.token, tokenDigest: digest };
}

/** Inspect nested causes and AggregateError entries for TCP connection failures. */
function isConnectionError(error) {
	const seen = new Set();
	const pending = [error];
	while (pending.length && seen.size < 16) {
		const current = pending.shift();
		if (!current || typeof current !== 'object' || seen.has(current)) continue;
		seen.add(current);
		if (typeof current.code === 'string' && CONNECTION_ERROR_CODES.has(current.code)) return true;
		if (current.cause) pending.push(current.cause);
		if (current instanceof AggregateError) pending.push(...current.errors.slice(0, 8));
	}
	return false;
}

/** Extract the error string from a Joplin JSON error payload or return raw text. */
function extractUpstreamMessage(text) {
	if (!text) return '';
	try {
		const parsed = JSON.parse(text);
		if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string') {
			return parsed.error;
		}
	} catch {
		// Fall back to raw response text when upstream returned plain text.
	}
	return text;
}

/** Return true when a Desktop 403 payload indicates a missing or invalid API token. */
function isTokenAuthError(text) {
	return extractUpstreamMessage(text).toLowerCase().includes('token');
}

/**
 * Create the standalone Joplin Desktop HTTP client supporting port discovery, reconnect on
 * read connection failures, positive-only token caching, ASCII JSON writes, multipart uploads,
 * and Desktop POST /mcp semantic search probing and proxying.
 * @param {object} [options]
 */
export function createDesktopClient(options = {}) {
	const {
		baseUrl: configuredBaseUrlInput,
		allowInsecureHttp = false,
		skipPort = 41191,
		portRange = [41184, 41194],
		pingTimeoutMs = 500,
		mcpProbeTimeoutMs = 3000,
		requestTimeoutMs = 15000,
		mcpCallTimeoutMs = 60000,
		tokenCacheTtlMs = 60000,
		tokenCacheMaxEntries = 64,
		semanticCacheTtlMs = 30000,
		semanticCacheMaxEntries = 64,
		fetchImpl = globalThis.fetch,
	} = options;

	requireValue(typeof fetchImpl === 'function', 'invalid_configuration');
	requireValue(
		Array.isArray(portRange)
			&& portRange.length === 2
			&& Number.isSafeInteger(portRange[0])
			&& Number.isSafeInteger(portRange[1])
			&& portRange[0] >= 1
			&& portRange[1] <= 65535
			&& portRange[0] <= portRange[1],
		'invalid_configuration',
	);
	requireValue(Number.isSafeInteger(skipPort) && skipPort >= 0 && skipPort <= 65535, 'invalid_configuration');
	for (const timeout of [pingTimeoutMs, mcpProbeTimeoutMs, requestTimeoutMs, mcpCallTimeoutMs]) {
		requireValue(Number.isSafeInteger(timeout) && timeout > 0, 'invalid_configuration');
	}
	for (const value of [tokenCacheTtlMs, tokenCacheMaxEntries, semanticCacheTtlMs, semanticCacheMaxEntries]) {
		requireValue(Number.isSafeInteger(value) && value >= 0, 'invalid_configuration');
	}

	const configuredBaseUrl = configuredBaseUrlInput === undefined || configuredBaseUrlInput === null
		? null
		: endpoint(configuredBaseUrlInput, allowInsecureHttp);
	const configuredPort = configuredBaseUrl ? portFromBaseUrl(configuredBaseUrl) : null;

	/** Last discovered { baseUrl, port } when auto-discovery is active. */
	let discovered = null;
	const tokenCache = createBoundedTtlCache(tokenCacheTtlMs, tokenCacheMaxEntries);
	const semanticCache = createBoundedTtlCache(semanticCacheTtlMs, semanticCacheMaxEntries);

	function cacheKey(baseUrl, digest) {
		return `${baseUrl}\0${digest}`;
	}

	function invalidateDiscovered(oldBaseUrl) {
		if (!configuredBaseUrl && discovered?.baseUrl === oldBaseUrl) {
			discovered = null;
		}
		const prefix = `${oldBaseUrl}\0`;
		tokenCache.deleteByPrefix(prefix);
		semanticCache.deleteByPrefix(prefix);
	}

	async function probeBaseUrl(baseUrl, port, signal) {
		if (signal?.aborted) return null;
		try {
			const res = await fetchImpl(`${baseUrl}/ping`, {
				method: 'GET',
				redirect: 'error',
				signal: combinedSignal(signal, pingTimeoutMs),
			});
			if (res.status !== 200) {
				await res.body?.cancel();
				return null;
			}
			const text = await res.text();
			if (text !== PING_RESPONSE) return null;
			return { baseUrl, port };
		} catch {
			return null;
		}
	}

	async function discover(signal) {
		for (let port = portRange[0]; port <= portRange[1]; port++) {
			if (port === skipPort) continue;
			if (signal?.aborted) return null;
			const found = await probeBaseUrl(`http://127.0.0.1:${port}`, port, signal);
			if (found) {
				discovered = found;
				return found;
			}
		}
		return null;
	}

	async function resolveTarget(signal) {
		if (configuredBaseUrl) return { baseUrl: configuredBaseUrl, port: configuredPort };
		if (discovered) return discovered;
		if (signal?.aborted) {
			throw new ServiceError('request_cancelled', { cause: signal.reason });
		}
		const found = await discover(signal);
		if (!found) {
			if (signal?.aborted) throw new ServiceError('request_cancelled', { cause: signal.reason });
			throw new ServiceError('desktop_unavailable', { message: 'Joplin Desktop Web Clipper server was not found' });
		}
		return found;
	}

	/**
	 * Probe Desktop reachability without throwing on unreachable hosts or timeouts.
	 * @param {AbortSignal} [signal]
	 * @returns {Promise<{reachable: boolean, baseUrl: string | null, port: number | null}>}
	 */
	async function ping(signal) {
		if (configuredBaseUrl) {
			const found = await probeBaseUrl(configuredBaseUrl, configuredPort, signal);
			return found
				? { reachable: true, baseUrl: found.baseUrl, port: found.port }
				: { reachable: false, baseUrl: null, port: null };
		}
		if (discovered) {
			const staleBaseUrl = discovered.baseUrl;
			const current = await probeBaseUrl(discovered.baseUrl, discovered.port, signal);
			if (current) {
				return { reachable: true, baseUrl: current.baseUrl, port: current.port };
			}
			// Do not drop cached discovery when the caller cancelled the probe itself.
			if (signal?.aborted) return { reachable: false, baseUrl: null, port: null };
			invalidateDiscovered(staleBaseUrl);
		}
		const found = await discover(signal);
		return found
			? { reachable: true, baseUrl: found.baseUrl, port: found.port }
			: { reachable: false, baseUrl: null, port: null };
	}

	/**
	 * Classify a non-OK HTTP response into a safe ServiceError following Desktop's quirk rules.
	 */
	async function classifyHttpError(response, {
		baseUrl,
		digest,
		writing,
		postCommit,
		allowPreCommitErrorMapping,
		binary,
		diagnostics,
	}) {
		const status = response.status;
		if (status === 403) {
			const text = await response.text().catch(() => '');
			if (isTokenAuthError(text)) {
				tokenCache.delete(cacheKey(baseUrl, digest));
				return new ServiceError('unauthorized', { outcomeUnknown: false, message: 'Invalid Desktop API token', diagnostics });
			}
			return new ServiceError('forbidden', { outcomeUnknown: false, message: 'forbidden', diagnostics });
		}
		if (status === 404) {
			await response.body?.cancel().catch(() => {});
			const code = binary ? 'attachment_not_downloaded' : 'not_found';
			return new ServiceError(code, { outcomeUnknown: false, diagnostics });
		}
		if (status === 400) {
			await response.body?.cancel().catch(() => {});
			if (postCommit) {
				return new ServiceError('write_outcome_unknown', { outcomeUnknown: true, diagnostics });
			}
			return new ServiceError('validation_error', { outcomeUnknown: false, diagnostics });
		}
		if (status >= 500) {
			const text = await response.text().catch(() => '');
			if (!writing) {
				if (binary && text.includes('ENOENT')) {
					return new ServiceError('attachment_not_downloaded', { outcomeUnknown: false, diagnostics });
				}
				return new ServiceError('backend_request_failed', { outcomeUnknown: false, diagnostics });
			}
			if (postCommit || !allowPreCommitErrorMapping) {
				return new ServiceError('write_outcome_unknown', { outcomeUnknown: true, diagnostics });
			}
			const extracted = extractUpstreamMessage(text);
			if (text.includes('Resource is not ready. Status:') || extracted.includes('Resource is not ready. Status:')) {
				return new ServiceError('write_outcome_unknown', { outcomeUnknown: true, diagnostics });
			}
			const normalized = extracted.startsWith('Internal Server Error: ')
				? extracted.slice('Internal Server Error: '.length).trimStart()
				: extracted.trimStart();
			if (PRE_COMMIT_VALIDATION_PREFIXES.some(prefix => normalized.startsWith(prefix))) {
				return new ServiceError('validation_error', { outcomeUnknown: false, diagnostics });
			}
			if (PRE_COMMIT_READ_ONLY_PREFIXES.some(prefix => normalized.startsWith(prefix))) {
				return new ServiceError('read_only_item', { outcomeUnknown: false, diagnostics });
			}
			return new ServiceError('write_outcome_unknown', { outcomeUnknown: true, diagnostics });
		}
		await response.body?.cancel().catch(() => {});
		if (writing && postCommit) {
			return new ServiceError('write_outcome_unknown', { outcomeUnknown: true, diagnostics });
		}
		return new ServiceError('backend_request_failed', { outcomeUnknown: false, diagnostics });
	}

	/**
	 * Execute a single outbound Desktop HTTP call with optional one-shot rediscovery on read connection failures.
	 */
	async function executeWithReconnect({ method, pathname, query, initFactory, writing, timeoutMs, auth, signal, operation, handleResponse }) {
		const normalizedAuth = normalizeAuth(auth);
		const safePath = sanitizeDiagnosticPath(pathname);
		if (signal?.aborted) {
			throw new ServiceError('request_cancelled', {
				outcomeUnknown: false,
				cause: signal.reason,
				diagnostics: requestDiagnostics({ method, path: safePath, operation, stage: 'pre_fetch', timeoutMs }),
			});
		}

		let target = await resolveTarget(signal);
		for (let attempt = 0; attempt < 2; attempt++) {
			const started = performance.now();
			let stage = 'fetch';
			let status;
			const makeDiagnostics = () => requestDiagnostics({
				method,
				path: safePath,
				operation,
				stage,
				status,
				elapsedMs: performance.now() - started,
				timeoutMs,
			});

			try {
				const url = buildUrl(target.baseUrl, pathname, query, normalizedAuth.token);
				const init = initFactory();
				const response = await fetchImpl(url, {
					...init,
					method,
					redirect: 'error',
					signal: combinedSignal(signal, timeoutMs),
				});
				status = response.status;
				return await handleResponse({
					response,
					target,
					auth: normalizedAuth,
					makeDiagnostics,
					setStage: next => { stage = next; },
				});
			} catch (error) {
				if (error instanceof ServiceError) {
					throw withDiagnostics(error, makeDiagnostics());
				}
				const canReconnect = !configuredBaseUrl
					&& !writing
					&& attempt === 0
					&& !signal?.aborted
					&& isConnectionError(error);
				if (canReconnect) {
					invalidateDiscovered(target.baseUrl);
					const rediscovered = await discover(signal);
					if (rediscovered) {
						target = rediscovered;
						continue;
					}
					throw new ServiceError('desktop_unavailable', {
						outcomeUnknown: false,
						cause: error,
						diagnostics: makeDiagnostics(),
					});
				}
				if (writing) {
					throw new ServiceError('write_outcome_unknown', {
						outcomeUnknown: true,
						cause: error,
						diagnostics: makeDiagnostics(),
					});
				}
				if (signal?.aborted) {
					throw new ServiceError('request_cancelled', {
						outcomeUnknown: false,
						cause: signal.reason ?? error,
						diagnostics: makeDiagnostics(),
					});
				}
				throw new ServiceError('backend_request_failed', {
					outcomeUnknown: false,
					cause: error,
					diagnostics: makeDiagnostics(),
				});
			}
		}
	}

	/**
	 * Verify a client token against Desktop and cache positive results per (baseUrl, tokenDigest).
	 * When bypassCache is true, probes Desktop live and evicts any cached entry on failure.
	 * Throws unauthorized on HTTP 403 and desktop_unavailable on unreachable, timeout, or 5xx.
	 * @param {{token: string, tokenDigest?: string}} auth
	 * @param {AbortSignal} [signal]
	 * @param {{bypassCache?: boolean}} [opts]
	 * @returns {Promise<{baseUrl: string, port: number}>}
	 */
	async function verifyToken(auth, signal, { bypassCache = false } = {}) {
		const normalizedAuth = normalizeAuth(auth);
		if (signal?.aborted) {
			throw new ServiceError('request_cancelled', { cause: signal.reason });
		}
		let target = await resolveTarget(signal);
		const initialKey = cacheKey(target.baseUrl, normalizedAuth.tokenDigest);
		if (!bypassCache && tokenCache.get(initialKey) === true) {
			return target;
		}

		for (let attempt = 0; attempt < 2; attempt++) {
			const started = performance.now();
			let stage = 'fetch';
			let status;
			const makeDiagnostics = () => requestDiagnostics({
				method: 'GET',
				path: '/notes',
				operation: 'verify_token',
				stage,
				status,
				elapsedMs: performance.now() - started,
				timeoutMs: requestTimeoutMs,
			});

			try {
				const url = buildUrl(target.baseUrl, '/notes', { fields: 'id', limit: 1 }, normalizedAuth.token);
				const response = await fetchImpl(url, {
					method: 'GET',
					redirect: 'error',
					signal: combinedSignal(signal, requestTimeoutMs),
				});
				status = response.status;
				if (status === 403) {
					stage = 'read_error_response';
					await response.body?.cancel().catch(() => {});
					tokenCache.delete(cacheKey(target.baseUrl, normalizedAuth.tokenDigest));
					throw new ServiceError('unauthorized', {
						outcomeUnknown: false,
						message: 'Invalid Desktop API token',
						diagnostics: makeDiagnostics(),
					});
				}
				if (status !== 200) {
					stage = 'http_response';
					await response.body?.cancel().catch(() => {});
					if (bypassCache) tokenCache.delete(cacheKey(target.baseUrl, normalizedAuth.tokenDigest));
					throw new ServiceError('desktop_unavailable', {
						outcomeUnknown: false,
						message: 'Desktop token verification failed',
						diagnostics: makeDiagnostics(),
					});
				}
				stage = 'parse_response';
				const text = await response.text();
				const parsed = JSON.parse(text);
				if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) {
					if (bypassCache) tokenCache.delete(cacheKey(target.baseUrl, normalizedAuth.tokenDigest));
					throw new ServiceError('desktop_unavailable', {
						outcomeUnknown: false,
						message: 'Unexpected Desktop token verification response',
						diagnostics: makeDiagnostics(),
					});
				}
				tokenCache.set(cacheKey(target.baseUrl, normalizedAuth.tokenDigest), true);
				return target;
			} catch (error) {
				if (error instanceof ServiceError) {
					throw withDiagnostics(error, makeDiagnostics());
				}
				const canReconnect = !configuredBaseUrl
					&& attempt === 0
					&& !signal?.aborted
					&& isConnectionError(error);
				if (canReconnect) {
					invalidateDiscovered(target.baseUrl);
					const rediscovered = await discover(signal);
					if (rediscovered) {
						target = rediscovered;
						continue;
					}
				}
				if (bypassCache) tokenCache.delete(cacheKey(target.baseUrl, normalizedAuth.tokenDigest));
				if (signal?.aborted) {
					throw new ServiceError('request_cancelled', {
						outcomeUnknown: false,
						cause: signal.reason ?? error,
						diagnostics: makeDiagnostics(),
					});
				}
				throw new ServiceError('desktop_unavailable', {
					outcomeUnknown: false,
					cause: error,
					diagnostics: makeDiagnostics(),
				});
			}
		}
	}

	/**
	 * Send a JSON Data API request, serializing request bodies as pure 7-bit ASCII JSON.
	 * @param {string} method
	 * @param {string} pathname
	 * @param {object} [opts]
	 * @returns {Promise<any>} Parsed JSON response or null for empty 200/204 responses.
	 */
	async function requestJson(method, pathname, {
		query,
		body,
		writing = false,
		postCommit = false,
		allowPreCommitErrorMapping = true,
		timeoutMs = requestTimeoutMs,
		auth,
		signal,
	} = {}) {
		return executeWithReconnect({
			method,
			pathname,
			query,
			writing,
			timeoutMs,
			auth,
			signal,
			initFactory: () => (body === undefined
				? {}
				: {
					headers: { 'Content-Type': 'application/json' },
					body: serializeAsciiJson(body),
				}),
			async handleResponse({ response, target, auth: normalizedAuth, makeDiagnostics, setStage }) {
				if (!response.ok) {
					setStage('http_response');
					throw await classifyHttpError(response, {
						baseUrl: target.baseUrl,
						digest: normalizedAuth.tokenDigest,
						writing,
						postCommit,
						allowPreCommitErrorMapping,
						binary: false,
						diagnostics: makeDiagnostics(),
					});
				}
				setStage('read_response');
				const text = await response.text();
				if (text.length === 0) return null;
				setStage('parse_response');
				return JSON.parse(text);
			},
		});
	}

	/**
	 * Fetch a binary Desktop endpoint such as /resources/:id/file.
	 * Streams chunks against payloadOwner when supplied, cancelling on overflow before buffering the full blob.
	 * Maps both HTTP 404 and HTTP 500 containing ENOENT to attachment_not_downloaded.
	 * @param {string} pathname
	 * @param {object} [opts]
	 * @returns {Promise<{ok: true, contentType: string, bytes?: Buffer}>}
	 */
	async function requestBinary(pathname, {
		headersOnly = false,
		payloadOwner,
		timeoutMs = requestTimeoutMs,
		auth,
		signal,
	} = {}) {
		return executeWithReconnect({
			method: 'GET',
			pathname,
			writing: false,
			timeoutMs,
			auth,
			signal,
			initFactory: () => ({}),
			async handleResponse({ response, target, auth: normalizedAuth, makeDiagnostics, setStage }) {
				if (!response.ok) {
					setStage('http_response');
					throw await classifyHttpError(response, {
						baseUrl: target.baseUrl,
						digest: normalizedAuth.tokenDigest,
						writing: false,
						postCommit: false,
						allowPreCommitErrorMapping: false,
						binary: true,
						diagnostics: makeDiagnostics(),
					});
				}
				const contentType = response.headers.get('content-type') ?? '';
				if (headersOnly) {
					setStage('cancel_response');
					await response.body?.cancel().catch(() => {});
					return { ok: true, contentType };
				}
				setStage('read_response');
				if (payloadOwner && response.body && typeof response.body.getReader === 'function') {
					const reader = response.body.getReader();
					const chunks = [];
					try {
						while (true) {
							const { done, value } = await reader.read();
							if (done) break;
							const chunk = Buffer.isBuffer(value)
								? value
								: Buffer.from(value.buffer, value.byteOffset, value.byteLength);
							payloadOwner.reserve(chunk.byteLength);
							chunks.push(chunk);
						}
					} catch (error) {
						await reader.cancel().catch(() => {});
						throw error;
					}
					return { ok: true, contentType, bytes: Buffer.concat(chunks) };
				}
				const bytes = Buffer.from(await response.arrayBuffer());
				if (payloadOwner) payloadOwner.reserve(bytes.byteLength);
				return { ok: true, contentType, bytes };
			},
		});
	}

	/**
	 * Send a multipart/form-data upload using native FormData and Blob.
	 * Always includes a `props` part serialized as pure 7-bit ASCII JSON.
	 * @param {string} method
	 * @param {string} pathname
	 * @param {object} opts
	 * @returns {Promise<any>}
	 */
	async function requestMultipart(method, pathname, {
		filename,
		contentType,
		bytes,
		props,
		writing = true,
		postCommit = false,
		allowPreCommitErrorMapping = true,
		timeoutMs = requestTimeoutMs,
		auth,
		signal,
	} = {}) {
		const asciiProps = serializeAsciiJson(props ?? {});
		return executeWithReconnect({
			method,
			pathname,
			writing,
			timeoutMs,
			auth,
			signal,
			initFactory: () => {
				const form = new FormData();
				form.append('props', asciiProps);
				const blob = contentType ? new Blob([bytes], { type: contentType }) : new Blob([bytes]);
				form.append('data', blob, filename);
				return { body: form };
			},
			async handleResponse({ response, target, auth: normalizedAuth, makeDiagnostics, setStage }) {
				if (!response.ok) {
					setStage('http_response');
					throw await classifyHttpError(response, {
						baseUrl: target.baseUrl,
						digest: normalizedAuth.tokenDigest,
						writing,
						postCommit,
						allowPreCommitErrorMapping,
						binary: false,
						diagnostics: makeDiagnostics(),
					});
				}
				setStage('read_response');
				const text = await response.text();
				if (text.length === 0) return null;
				setStage('parse_response');
				return JSON.parse(text);
			},
		});
	}

	/**
	 * Collect every page from a paginated Desktop endpoint, handling upstream has_more off-by-one.
	 * @param {(page: number) => Promise<{items: Array<any>, has_more: boolean}>} fetchPage
	 * @param {{maxPages?: number, signal?: AbortSignal}} [opts]
	 * @returns {Promise<Array<any>>}
	 */
	async function collectAllPages(fetchPage, { maxPages = 500, signal } = {}) {
		requireValue(Number.isSafeInteger(maxPages) && maxPages >= 1, 'invalid_configuration');
		const collected = [];
		for (let page = 1; page <= maxPages; page++) {
			if (signal?.aborted) {
				throw new ServiceError('request_cancelled', { cause: signal.reason });
			}
			const result = await fetchPage(page);
			requireValue(
				result && typeof result === 'object' && Array.isArray(result.items) && typeof result.has_more === 'boolean',
				'invalid_backend_response',
			);
			collected.push(...result.items);
			if (result.items.length === 0 || !result.has_more) {
				return collected;
			}
		}
		throw new ServiceError('scan_limit_exceeded', { message: 'Pagination scan limit exceeded' });
	}

	/**
	 * Invalidate cached Desktop POST /mcp semantic search capability for auth (or all if omitted).
	 * @param {{token?: string, tokenDigest?: string}} [auth]
	 */
	function invalidateSemanticCache(auth) {
		if (!auth) {
			semanticCache.clear();
			return;
		}
		const digest = typeof auth.tokenDigest === 'string' && /^[a-f0-9]{64}$/.test(auth.tokenDigest)
			? auth.tokenDigest
			: tokenDigest(auth.token);
		const currentBaseUrl = configuredBaseUrl ?? discovered?.baseUrl;
		if (currentBaseUrl) {
			semanticCache.delete(cacheKey(currentBaseUrl, digest));
		} else {
			semanticCache.deleteBySuffix(`\0${digest}`);
		}
	}

	/**
	 * Lazily probe Desktop POST /mcp tools/list with a 30s positive/negative cache.
	 * Never throws on unreachable, timeout, HTTP 403, or disabled-tool responses.
	 * @param {{token: string, tokenDigest?: string}} auth
	 * @param {AbortSignal} [signal]
	 * @param {{force?: boolean}} [opts]
	 * @returns {Promise<{desktopMcpEnabled: boolean, semanticSearchAvailable: boolean}>}
	 */
	async function probeSemanticSearch(auth, signal, { force = false } = {}) {
		const normalizedAuth = normalizeAuth(auth);
		const disabled = { desktopMcpEnabled: false, semanticSearchAvailable: false };
		let target;
		try {
			target = await resolveTarget(signal);
		} catch {
			return disabled;
		}
		for (let attempt = 0; attempt < 2; attempt++) {
			const key = cacheKey(target.baseUrl, normalizedAuth.tokenDigest);
			if (!force && attempt === 0) {
				const cached = semanticCache.get(key);
				if (cached) return cached;
			}
			if (signal?.aborted) return disabled;

			try {
				const url = buildUrl(target.baseUrl, '/mcp', undefined, normalizedAuth.token);
				const response = await fetchImpl(url, {
					method: 'POST',
					redirect: 'error',
					headers: { 'Content-Type': 'application/json' },
					body: serializeAsciiJson({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
					signal: combinedSignal(signal, mcpProbeTimeoutMs),
				});
				if (response.status === 403) {
					const text = await response.text().catch(() => '');
					if (isTokenAuthError(text)) {
						tokenCache.delete(key);
					}
					semanticCache.set(key, disabled);
					return disabled;
				}
				if (response.status !== 200) {
					await response.body?.cancel().catch(() => {});
					semanticCache.set(key, disabled);
					return disabled;
				}
				const payload = await response.json();
				const tools = payload?.result?.tools;
				if (!Array.isArray(tools)) {
					semanticCache.set(key, disabled);
					return disabled;
				}
				const tool = tools.find(item => item && item.name === 'semantic_search_notes');
				const description = typeof tool?.description === 'string' ? tool.description : '';
				const result = {
					desktopMcpEnabled: true,
					semanticSearchAvailable: Boolean(tool && !description.startsWith('(Disabled tool)')),
				};
				semanticCache.set(key, result);
				return result;
			} catch (error) {
				const canReconnect = !configuredBaseUrl
					&& attempt === 0
					&& !signal?.aborted
					&& isConnectionError(error);
				if (canReconnect) {
					invalidateDiscovered(target.baseUrl);
					const rediscovered = await discover(signal);
					if (rediscovered) {
						target = rediscovered;
						continue;
					}
					return disabled;
				}
				// Do not poison the 30s cache when the caller itself cancelled the probe.
				if (!signal?.aborted) semanticCache.set(key, disabled);
				return disabled;
			}
		}
		return disabled;
	}

	/**
	 * Proxy semantic_search_notes to Desktop POST /mcp using ASCII JSON and the 60s call timeout.
	 * Checks JSON-RPC error and result.isError before parsing content[0].text as JSON.
	 * @param {object} args
	 * @param {{token: string, tokenDigest?: string}} auth
	 * @param {AbortSignal} [signal]
	 * @returns {Promise<{results: Array<object>, total: number}>}
	 */
	async function callSemanticSearch(args, auth, signal) {
		const normalizedAuth = normalizeAuth(auth);
		try {
			return await executeWithReconnect({
				method: 'POST',
				pathname: '/mcp',
				operation: 'semantic_search_notes',
				writing: false,
				timeoutMs: mcpCallTimeoutMs,
				auth: normalizedAuth,
				signal,
				initFactory: () => ({
					headers: { 'Content-Type': 'application/json' },
					body: serializeAsciiJson({
						jsonrpc: '2.0',
						id: 1,
						method: 'tools/call',
						params: { name: 'semantic_search_notes', arguments: args },
					}),
				}),
				async handleResponse({ response, target, auth: reqAuth, makeDiagnostics, setStage }) {
					const key = cacheKey(target.baseUrl, reqAuth.tokenDigest);
					if (response.status === 403) {
						setStage('read_error_response');
						const text = await response.text().catch(() => '');
						semanticCache.delete(key);
						if (isTokenAuthError(text)) {
							tokenCache.delete(key);
							throw new ServiceError('unauthorized', {
								outcomeUnknown: false,
								message: 'Invalid Desktop API token',
								diagnostics: makeDiagnostics(),
							});
						}
						throw new ServiceError('semantic_search_unavailable', {
							outcomeUnknown: false,
							message: 'Desktop MCP semantic search is unavailable',
							diagnostics: makeDiagnostics(),
						});
					}
					if (!response.ok) {
						setStage('http_response');
						await response.body?.cancel().catch(() => {});
						throw new ServiceError('semantic_search_unavailable', {
							outcomeUnknown: false,
							message: 'Desktop MCP semantic search failed',
							diagnostics: makeDiagnostics(),
						});
					}
					setStage('parse_response');
					let payload;
					try {
						payload = await response.json();
					} catch (cause) {
						throw new ServiceError('semantic_search_unavailable', {
							outcomeUnknown: false,
							cause,
							diagnostics: makeDiagnostics(),
						});
					}
					if (payload?.error) {
						const message = typeof payload.error.message === 'string' ? payload.error.message : '';
						if (message.includes('(Disabled tool)') || /disabled|unknown tool/i.test(message)) {
							semanticCache.delete(key);
						}
						if (message.includes('Pass either "notebook_id" or "tag_id"')) {
							throw new ServiceError('invalid_tool_arguments', {
								outcomeUnknown: false,
								message: 'Pass either "notebook_id" or "tag_id"',
								diagnostics: makeDiagnostics(),
							});
						}
						throw new ServiceError('semantic_search_unavailable', {
							outcomeUnknown: false,
							diagnostics: makeDiagnostics(),
						});
					}
					const result = payload?.result;
					const text = result?.content?.[0]?.text;
					if (result?.isError) {
						const errorText = typeof text === 'string' ? text : '';
						if (errorText.includes('(Disabled tool)') || /is disabled/i.test(errorText)) {
							semanticCache.delete(key);
						}
						if (errorText.includes('Pass either "notebook_id" or "tag_id"')) {
							throw new ServiceError('invalid_tool_arguments', {
								outcomeUnknown: false,
								message: 'Pass either "notebook_id" or "tag_id"',
								diagnostics: makeDiagnostics(),
							});
						}
						throw new ServiceError('semantic_search_unavailable', {
							outcomeUnknown: false,
							diagnostics: makeDiagnostics(),
						});
					}
					if (typeof text !== 'string') {
						throw new ServiceError('invalid_backend_response', {
							outcomeUnknown: false,
							diagnostics: makeDiagnostics(),
						});
					}
					setStage('validate_response');
					let parsed;
					try {
						parsed = JSON.parse(text);
					} catch (cause) {
						throw new ServiceError('invalid_backend_response', {
							outcomeUnknown: false,
							cause,
							diagnostics: makeDiagnostics(),
						});
					}
					if (
						!parsed
						|| typeof parsed !== 'object'
						|| !Array.isArray(parsed.results)
						|| !Number.isSafeInteger(parsed.total)
						|| parsed.total < 0
					) {
						throw new ServiceError('invalid_backend_response', {
							outcomeUnknown: false,
							diagnostics: makeDiagnostics(),
						});
					}
					return { results: parsed.results, total: parsed.total };
				},
			});
		} catch (error) {
			if (error instanceof ServiceError && error.code === 'backend_request_failed') {
				throw new ServiceError('semantic_search_unavailable', {
					outcomeUnknown: false,
					cause: error.cause ?? error,
					diagnostics: error.diagnostics,
				});
			}
			throw error;
		}
	}

	return Object.freeze({
		ping,
		verifyToken,
		requestJson,
		requestBinary,
		requestMultipart,
		collectAllPages,
		probeSemanticSearch,
		invalidateSemanticCache,
		callSemanticSearch,
	});
}
