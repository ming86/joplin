import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ServiceError } from '../errors.mjs';
import { logOperationError } from '../diagnostics.mjs';
import { tokenDigest } from '../desktop/client.mjs';
import { createPayloadCapacity } from './payload-capacity.mjs';
import { createNoteFileResources } from './files.mjs';
import { createDesktopDomains, createDesktopToolCatalogs } from './tools.mjs';
import {
	createMcpSession,
	modernProtocolVersion,
	protocolVersions,
	rpcError,
	unsupportedProtocolVersion,
} from './session.mjs';

/** Operational concurrency cap for active /mcp POST dispatches. */
const maxDispatches = 8;
/** Maximum graceful shutdown drain window in milliseconds. */
const shutdownMs = 5000;

/** Recognize plain JSON objects without accepting arrays or null. */
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Accept bounded string ids and safe integer ids. */
const validId = value => (typeof value === 'string' && value.length <= 256) || Number.isSafeInteger(value);

/**
 * Accept exact browser origins (http/https scheme + host + optional port) without credentials or paths.
 * @param {unknown} value
 * @returns {boolean}
 */
export function validOrigin(value) {
	if (typeof value !== 'string') return false;
	try {
		const url = new URL(value);
		return ['http:', 'https:'].includes(url.protocol) && url.origin === value && !url.username && !url.password;
	} catch {
		return false;
	}
}

/** Hash credentials to fixed 32-byte digests for constant-time comparison without leaking length. */
function digestBuffer(value) {
	return createHash('sha256').update(value, 'utf8').digest();
}

/** Validate an operator-configured non-empty token containing no whitespace. */
function isValidTokenString(value) {
	return typeof value === 'string' && value.length > 0 && !/\s/.test(value);
}

/** Honor the most specific JSON media range in Accept, including explicit q=0 exclusion. */
function acceptsJson(value) {
	if (value === undefined) return true;
	let best = -1;
	let quality = 0;
	for (const range of value.split(',')) {
		const [type, ...parameters] = range.trim().toLowerCase().split(';');
		const specificity = type.trim() === 'application/json'
			? 2
			: type.trim() === 'application/*'
				? 1
				: type.trim() === '*/*'
					? 0
					: -1;
		if (specificity < 0) continue;
		const q = parameters.find(parameter => parameter.trim().startsWith('q='));
		const weight = q === undefined ? 1 : Number(q.trim().slice(2));
		const acceptedWeight = Number.isFinite(weight) && weight >= 0 && weight <= 1 ? weight : 0;
		if (specificity > best) {
			best = specificity;
			quality = acceptedWeight;
		} else if (specificity === best) {
			quality = Math.max(quality, acceptedWeight);
		}
	}
	return quality > 0;
}

/** Validate the JSON-RPC 2.0 transport envelope before session dispatch. */
function envelopeKind(message) {
	if (!record(message) || message.jsonrpc !== '2.0') return null;
	if (Object.hasOwn(message, 'method')) {
		if (
			typeof message.method !== 'string'
			|| (Object.hasOwn(message, 'id') && !validId(message.id))
			|| (message.params !== undefined && !record(message.params))
			|| Object.hasOwn(message, 'result')
			|| Object.hasOwn(message, 'error')
		) {
			return null;
		}
		return Object.hasOwn(message, 'id') ? 'request' : 'notification';
	}
	if (!Object.hasOwn(message, 'id') || !(message.id === null || validId(message.id))) return null;
	const hasResult = Object.hasOwn(message, 'result');
	const hasError = Object.hasOwn(message, 'error');
	if (hasResult === hasError || Object.hasOwn(message, 'params')) return null;
	if (hasError && (!record(message.error) || !Number.isInteger(message.error.code) || typeof message.error.message !== 'string')) {
		return null;
	}
	return 'response';
}

/** Decode optional RFC-style base64 Mcp-Name sentinel before comparing tool name or resource URI. */
function nameHeaderMatches(value, source) {
	if (typeof value !== 'string' || typeof source !== 'string') return false;
	if (value.startsWith('=?base64?') && value.endsWith('?=')) {
		const encoded = value.slice(9, -2);
		if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return false;
		try {
			const bytes = Buffer.from(encoded, 'base64');
			return bytes.toString('base64') === encoded && new TextDecoder('utf-8', { fatal: true }).decode(bytes) === source;
		} catch {
			return false;
		}
	}
	return /^[\x09\x20-\x7e]*$/.test(value) && value.trim() === value && value === source;
}

/** Verify modern 2026-07-28 routing headers match the parsed JSON-RPC body. */
function modernHeadersMatch(headers, message) {
	const metadata = message.params?._meta;
	const bodyVersion = record(metadata) ? metadata['io.modelcontextprotocol/protocolVersion'] : undefined;
	const nameField = message.method === 'resources/read'
		? 'uri'
		: ['tools/call', 'prompts/get'].includes(message.method)
			? 'name'
			: undefined;
	return headers['mcp-protocol-version'] === modernProtocolVersion
		&& (typeof bodyVersion !== 'string' || bodyVersion === headers['mcp-protocol-version'])
		&& headers['mcp-method'] === message.method
		&& (nameField !== undefined
			? nameHeaderMatches(headers['mcp-name'], message.params?.[nameField])
			: headers['mcp-name'] === undefined);
}

/** Read and strictly UTF-8 decode a JSON request body while reserving chunks against requestPayload. */
function readBody(req, requestPayload, signal) {
	return new Promise((resolve, reject) => {
		let parts = [];
		let settled = false;
		function clean() {
			req.removeListener('data', data);
			req.removeListener('end', end);
			req.removeListener('aborted', aborted);
			signal.removeEventListener('abort', aborted);
		}
		function fail(error) {
			if (settled) return;
			settled = true;
			parts = [];
			clean();
			req.pause();
			reject(error);
		}
		function data(part) {
			try {
				requestPayload.reserve(part.length);
				parts.push(part);
			} catch (error) {
				fail(error);
			}
		}
		function aborted() {
			fail(new Error('invalid_body'));
		}
		function end() {
			if (settled) return;
			try {
				const message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)));
				settled = true;
				parts = [];
				clean();
				resolve(message);
			} catch (error) {
				fail(error);
			}
		}
		req.on('data', data);
		req.on('error', aborted);
		req.once('aborted', aborted);
		req.once('end', end);
		signal.addEventListener('abort', aborted, { once: true });
		if (signal.aborted) aborted();
	});
}

/** Build the stable capacity JSON-RPC error without leaking internal buffers. */
function capacityError(id, error) {
	return rpcError(id, -32000, error.message, { code: error.code });
}

/**
 * Extract and validate ?token= and Authorization: Bearer credentials for POST /mcp.
 * Rejects unknown, duplicate, or empty query params (400) and malformed/mismatched/missing auth (401).
 */
function extractMcpCredential(req, url) {
	for (const key of url.searchParams.keys()) {
		if (key !== 'token') return { status: 400, error: 'invalid_query_parameter' };
	}
	const tokenParams = url.searchParams.getAll('token');
	if (tokenParams.length > 1) return { status: 400, error: 'invalid_query_parameter' };
	if (tokenParams.length === 1 && tokenParams[0] === '') return { status: 400, error: 'invalid_query_parameter' };
	const queryToken = tokenParams.length === 1 ? tokenParams[0] : undefined;

	const authHeader = req.headers.authorization;
	let headerToken;
	if (authHeader !== undefined) {
		if (typeof authHeader !== 'string') return { status: 401, error: 'unauthorized' };
		const match = /^Bearer (\S+)$/i.exec(authHeader);
		if (!match) return { status: 401, error: 'unauthorized' };
		headerToken = match[1];
	}

	if (queryToken === undefined && headerToken === undefined) {
		return { status: 401, error: 'unauthorized' };
	}
	if (queryToken !== undefined && headerToken !== undefined) {
		if (!timingSafeEqual(digestBuffer(queryToken), digestBuffer(headerToken))) {
			return { status: 401, error: 'unauthorized' };
		}
	}
	const token = headerToken ?? queryToken;
	const digestBuf = digestBuffer(token);
	return { ok: true, token, digestBuf, tokenDigest: digestBuf.toString('hex') };
}

/**
 * Start the standalone stateless HTTP MCP server for Joplin Desktop.
 * Supports zero-config pass-through authentication (verified against Desktop) or configured token mode.
 * @param {object} options
 * @returns {Promise<{baseUrl: string, port: number, close: () => Promise<void>}>}
 */
export async function startMcpHttpServer({
	desktop,
	domains,
	allowWrites = false,
	allowAttachmentWrites = true,
	joplinToken,
	bearerToken,
	listenHost = '127.0.0.1',
	listenPort = 41191,
	allowedOrigins = [],
	payloadCapacity = createPayloadCapacity(),
	noteFileResources: injectedNoteFileResources,
	readBodyFile,
	readFile,
} = {}) {
	if (!desktop || typeof desktop.ping !== 'function' || typeof desktop.verifyToken !== 'function') {
		throw new Error('invalid_desktop_client');
	}
	if (typeof allowWrites !== 'boolean' || typeof allowAttachmentWrites !== 'boolean') {
		throw new Error('invalid_mcp_write_flags');
	}
	if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
		throw new Error('invalid_mcp_http_port');
	}
	if (typeof listenHost !== 'string' || !listenHost.trim()) {
		throw new Error('invalid_mcp_http_host');
	}
	if (!Array.isArray(allowedOrigins) || !allowedOrigins.every(validOrigin)) {
		throw new Error('invalid_mcp_http_origins');
	}
	if (joplinToken !== undefined && !isValidTokenString(joplinToken)) {
		throw new Error('invalid_joplin_token');
	}
	if (bearerToken !== undefined) {
		if (!isValidTokenString(bearerToken)) throw new Error('invalid_mcp_http_token');
		if (joplinToken === undefined) throw new Error('bearer_token_requires_joplin_token');
	}

	const configuredMode = joplinToken !== undefined;
	const expectedIncomingDigest = configuredMode ? digestBuffer(bearerToken ?? joplinToken) : null;
	const forwardedAuth = configuredMode
		? Object.freeze({ token: joplinToken, tokenDigest: tokenDigest(joplinToken) })
		: null;

	const origins = new Set(allowedOrigins);
	const hosts = new Set();

	const ownsNoteFileResources = injectedNoteFileResources === undefined;
	const noteFileResources = ownsNoteFileResources
		? createNoteFileResources({ payloadCapacity })
		: injectedNoteFileResources;
	const resolvedDomains = domains ?? createDesktopDomains(desktop);
	const catalogs = createDesktopToolCatalogs({
		desktop,
		domains: resolvedDomains,
		allowWrites,
		allowAttachmentWrites,
		noteFileResources,
		payloadCapacity,
		...(readBodyFile ? { readBodyFile } : {}),
		...(readFile ? { readFile } : {}),
	});

	const sessions = new Set();
	const collectors = new Set();
	const probes = new Set();
	const pending = new Set();
	let admissions = 0;
	let readyzProbe;
	let closing = false;
	let closePromise;

	/** Send a JSON response with Cache-Control: no-store without writing to closed sockets. */
	function respond(res, status, value, headers = {}) {
		if (res.destroyed || res.writableEnded) return;
		res.writeHead(status, {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
			...headers,
		});
		res.end(value === undefined ? undefined : typeof value === 'string' ? value : JSON.stringify(value));
	}

	/** Route /healthz, /readyz, and /mcp with strict Host, Origin, query, and pre-dispatch auth gates. */
	async function handle(req, res) {
		if (closing) return respond(res, 503, { error: 'server_closing' });
		if (typeof req.headers.host !== 'string' || !hosts.has(req.headers.host.toLowerCase())) {
			return respond(res, 403, { error: 'host_not_allowed' });
		}

		let url;
		try {
			url = new URL(req.url ?? '/', 'http://localhost');
		} catch {
			return respond(res, 400, { error: 'invalid_url' });
		}

		if (!['/healthz', '/readyz', '/mcp'].includes(url.pathname)) {
			return respond(res, 404, { error: 'not_found' });
		}
		if (req.headers.origin !== undefined && !origins.has(req.headers.origin)) {
			return respond(res, 403, { error: 'origin_not_allowed' });
		}

		// ---- Unauthenticated liveness & readiness probes ----
		if (url.pathname !== '/mcp') {
			if ((req.url ?? '').includes('?') || url.search.length > 0) {
				return respond(res, 400, { error: 'query_not_allowed' });
			}
			if (req.method !== 'GET') {
				return respond(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' });
			}
			if (url.pathname === '/healthz') return respond(res, 200, { ok: true });
			if (!readyzProbe) {
				const controller = new AbortController();
				probes.add(controller);
				readyzProbe = (async () => {
					try {
						if (configuredMode) {
							await desktop.verifyToken(forwardedAuth, controller.signal, { bypassCache: true });
							return true;
						}
						const ping = await desktop.ping(controller.signal);
						return ping.reachable;
					} catch (error) {
						logOperationError(error, { operation: 'readyz' });
						return false;
					} finally {
						probes.delete(controller);
					}
				})().finally(() => {
					readyzProbe = undefined;
				});
			}
			const ready = await readyzProbe;
			return respond(res, ready ? 200 : 503, { ready });
		}

		// ---- Uniform pre-dispatch auth gate for /mcp ----
		const extracted = extractMcpCredential(req, url);
		if (!extracted.ok) {
			if (extracted.status === 401) {
				return respond(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
			}
			return respond(res, extracted.status, { error: extracted.error });
		}

		let requestAuth;
		if (configuredMode) {
			if (!timingSafeEqual(expectedIncomingDigest, extracted.digestBuf)) {
				return respond(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
			}
			requestAuth = forwardedAuth;
		} else {
			const candidateAuth = Object.freeze({ token: extracted.token, tokenDigest: extracted.tokenDigest });
			const controller = new AbortController();
			probes.add(controller);
			try {
				await desktop.verifyToken(candidateAuth, controller.signal);
				requestAuth = candidateAuth;
			} catch (error) {
				if (error instanceof ServiceError && error.code === 'unauthorized') {
					return respond(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
				}
				if (closing || (error instanceof ServiceError && error.code === 'request_cancelled')) {
					return respond(res, 503, { error: 'server_closing' });
				}
				logOperationError(error, { operation: 'mcp_auth_verify' });
				return respond(res, 503, { error: 'desktop_unavailable' });
			} finally {
				probes.delete(controller);
			}
			if (closing) return respond(res, 503, { error: 'server_closing' });
		}

		// ---- HTTP transport contract checks ----
		if (req.method !== 'POST') {
			return respond(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
		}
		if (
			!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(req.headers['content-type'] ?? '')
			|| (req.headers['content-encoding'] !== undefined && req.headers['content-encoding'].toLowerCase() !== 'identity')
		) {
			return respond(res, 415, { error: 'json_required' });
		}
		if (!acceptsJson(req.headers.accept)) {
			return respond(res, 406, { error: 'json_response_required' });
		}
		if (admissions >= maxDispatches) {
			return respond(res, 503, { error: 'too_many_requests' });
		}

		admissions++;
		const requestPayload = payloadCapacity.createOwner({ operation: 'http_mcp', stage: 'request_body' });
		const responsePayload = payloadCapacity.createOwner({ operation: 'http_mcp', stage: 'response' });
		const collector = new AbortController();
		collectors.add(collector);
		const responseDone = new Promise(resolve => {
			if (res.destroyed || res.writableFinished) return resolve();
			res.once('finish', resolve);
			res.once('close', resolve);
		});

		try {
			const version = req.headers['mcp-protocol-version'];
			let message;
			try {
				message = await readBody(req, requestPayload, collector.signal);
			} catch (error) {
				res.once('finish', () => req.socket?.destroy());
				const headers = { Connection: 'close' };
				if (error instanceof ServiceError && error.code === 'resource_capacity_exceeded') {
					return respond(res, 503, capacityError(null, error), headers);
				}
				if (closing) {
					return respond(res, 503, { error: 'server_closing' }, headers);
				}
				return respond(res, 400, rpcError(null, -32700, 'Parse error'), headers);
			} finally {
				collectors.delete(collector);
			}

			const kind = envelopeKind(message);
			if (!kind) return respond(res, 400, rpcError(null, -32600, 'Invalid Request'));
			if (version !== undefined && !protocolVersions.includes(version)) {
				return respond(res, 400, unsupportedProtocolVersion(message.id ?? null, version));
			}
			const modern = version === modernProtocolVersion
				|| message.params?._meta?.['io.modelcontextprotocol/protocolVersion'] === modernProtocolVersion;
			if (modern && kind !== 'request') {
				return respond(res, 400, rpcError(message.id ?? null, -32600, 'Invalid Request'));
			}
			if (version === modernProtocolVersion) {
				const metadata = message.params?._meta;
				if (
					!record(metadata)
					|| typeof metadata['io.modelcontextprotocol/protocolVersion'] !== 'string'
					|| !record(metadata['io.modelcontextprotocol/clientCapabilities'])
				) {
					return respond(res, 400, rpcError(message.id ?? null, -32602, 'Invalid request metadata'));
				}
			}
			if (modern && !modernHeadersMatch(req.headers, message)) {
				return respond(res, 400, rpcError(message.id ?? null, -32020, 'Header mismatch'));
			}
			if (version === undefined && message.method !== 'initialize') {
				return respond(res, 400, { error: 'protocol_version_required' });
			}
			if (kind === 'response') return respond(res, 202);
			if (closing) return respond(res, 503, { error: 'server_closing' });

			const session = createMcpSession({
				desktop,
				domains: resolvedDomains,
				catalogs,
				allowWrites,
				allowAttachmentWrites,
				stateless: true,
				noteFileResources,
				payloadCapacity,
			});
			sessions.add(session);
			try {
				const response = await session.handle(message, {
					auth: requestAuth,
					requestPayload,
					responsePayload,
				});
				if (kind === 'notification') return respond(res, 202);
				const json = JSON.stringify(response);
				const errorCode = response?.error?.code;
				const status = errorCode === -32022
					? 400
					: modern && errorCode === -32601
						? 404
						: modern && errorCode === -32602
							? 400
							: 200;
				respond(res, status, json);
			} catch (error) {
				logOperationError(error, { operation: 'http_mcp' });
				const errorResponse = error instanceof ServiceError && error.code === 'resource_capacity_exceeded'
					? capacityError(message.id ?? null, error)
					: rpcError(message.id ?? null, -32603, 'Internal error');
				respond(res, 200, JSON.stringify(errorResponse));
			} finally {
				session.close();
				sessions.delete(session);
			}
		} finally {
			collectors.delete(collector);
			await responseDone;
			requestPayload.release();
			responsePayload.release();
			admissions--;
		}
	}

	const server = http.createServer((req, res) => {
		const operation = handle(req, res).catch(error => {
			logOperationError(error, { operation: 'http_request' });
			respond(res, 500, { error: 'internal_error' });
		});
		pending.add(operation);
		void operation.finally(() => pending.delete(operation));
	});
	server.requestTimeout = 15000;
	server.headersTimeout = 10000;
	server.keepAliveTimeout = 5000;
	server.timeout = 130_000;
	server.maxConnections = 64;
	server.maxRequestsPerSocket = 100;

	await new Promise((resolve, reject) => {
		function listening() {
			server.removeListener('error', reject);
			resolve();
		}
		server.once('error', reject);
		server.listen(listenPort, listenHost, listening);
	});

	const port = server.address().port;
	const urlHost = listenHost.includes(':') ? `[${listenHost}]` : listenHost;
	for (const host of ['localhost', '127.0.0.1', '[::1]']) hosts.add(`${host}:${port}`);
	if (!['0.0.0.0', '::'].includes(listenHost)) hosts.add(`${urlHost.toLowerCase()}:${port}`);
	if (port === 80 || port === 443) {
		for (const host of ['localhost', '127.0.0.1', '[::1]']) hosts.add(host);
	}

	return {
		baseUrl: `http://${urlHost}:${port}`,
		port,
		/** Stop admission, abort in-flight work, and drain connections within 5 seconds. */
		close() {
			if (closePromise) return closePromise;
			closing = true;
			for (const collector of collectors) collector.abort();
			for (const session of sessions) session.close();
			for (const controller of probes) controller.abort();
			closePromise = new Promise(resolve => {
				let finalized = false;
				const finalize = () => {
					if (finalized) return;
					finalized = true;
					clearTimeout(timer);
					if (ownsNoteFileResources) noteFileResources.close();
					resolve();
				};
				const timer = setTimeout(() => {
					server.closeAllConnections();
					finalize();
				}, shutdownMs);
				const stopped = new Promise(done => server.close(done));
				server.closeIdleConnections();
				void Promise.allSettled([stopped, ...pending]).then(finalize);
			});
			return closePromise;
		},
	};
}
