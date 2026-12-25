import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { ServiceError } from '../errors.mjs';

/** Default total retention cap across the active log and three rotated archives (200 MiB). */
export const DEFAULT_USAGE_LOG_MAX_BYTES = 209_715_200;
/** Minimum accepted retention cap so each of the four rotated files is at least 1 KiB. */
export const MIN_USAGE_LOG_MAX_BYTES = 4096;
/** Hard UTF-8 byte ceiling per serialized JSONL line, including its trailing newline. */
export const MAX_USAGE_LOG_LINE_BYTES = 2 * 1024 * 1024;
/** Maximum queued serialized lines retained in memory before dropping new records. */
const MAX_QUEUE_ENTRIES = 256;
/** Maximum queued serialized UTF-8 bytes retained in memory before dropping new records. */
const MAX_QUEUE_BYTES = 32 * 1024 * 1024;
/** Minimum interval between repeated logger failure warnings on stderr. */
const ERROR_WARN_INTERVAL_MS = 60_000;
/** Number of rotated archive files kept alongside the active JSONL file. */
const ARCHIVE_COUNT = 3;
/** Safe filesystem error codes permitted in stderr diagnostics. */
const SAFE_FS_ERROR_CODES = new Set([
	'ENOSPC', 'EDQUOT', 'EIO', 'EROFS', 'EACCES', 'EPERM',
	'ENOENT', 'EMFILE', 'ENFILE', 'EISDIR', 'ENOTDIR', 'ELOOP',
]);
/** Replacement marker used when a binary argument or blob is recorded in binaryBlocks. */
const OMITTED_MARKER = '[omitted]';
/** Replacement marker appended when an oversized string field is truncated for the line cap. */
const TRUNCATION_SUFFIX = '[...truncated]';
/** Replacement marker returned when a download URL cannot be parsed safely. */
const UNPARSEABLE_URL_MARKER = '[unparseable_url]';
/** Argument fields holding downloadable file references whose URLs must drop credentials and query data. */
const FILE_PARAM_KEYS = ['body_file', 'content_file'];
/** Placeholder when a value is replaced wholesale to stay under the line cap. */
const LINE_LIMIT_PLACEHOLDER = Object.freeze({ _truncated: true, reason: 'line_size_limit' });
/** Node open flags rejecting a symlink at the final path component when supported by the OS. */
const PRIVATE_APPEND_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0);

/** Check whether a value is a plain JSON-like object rather than null or an array. */
function isRecord(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Cap a string by Unicode code points without splitting a surrogate pair. */
function capCodePoints(value, maxCodePoints) {
	let out = '';
	let count = 0;
	for (const char of value) {
		if (count >= maxCodePoints) break;
		out += char;
		count++;
	}
	return out;
}

/** Sanitize printable ASCII header values, returning null when empty. */
function sanitizeAsciiHeader(raw, maxLength) {
	if (typeof raw !== 'string') return null;
	const cleaned = raw.replace(/[^\x20-\x7e]/g, '').trim().slice(0, maxLength);
	return cleaned.length > 0 ? cleaned : null;
}

/** Safely decode a percent-encoded client name header and strip control characters. */
function sanitizeClientNameHeader(raw, maxCodePoints = 128) {
	if (typeof raw !== 'string') return null;
	let decoded = raw;
	try { decoded = decodeURIComponent(raw); } catch { decoded = raw; }
	const cleaned = capCodePoints(decoded.replace(/[\x00-\x1f\x7f]/g, '').trim(), maxCodePoints);
	return cleaned.length > 0 ? cleaned : null;
}

/** Normalize a string field from protocol clientInfo, returning null when absent or empty. */
function sanitizeProtocolField(raw, maxCodePoints) {
	if (typeof raw !== 'string') return null;
	const cleaned = capCodePoints(raw.replace(/[\x00-\x1f\x7f]/g, '').trim(), maxCodePoints);
	return cleaned.length > 0 ? cleaned : null;
}

/** Estimate decoded byte length of a base64 string without allocating a buffer. */
function base64DecodedBytes(value) {
	if (typeof value !== 'string' || value.length === 0) return 0;
	const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
	return Math.max(0, Math.floor((value.length * 3) / 4) - padding);
}

/** Keep only scheme, host, and path on a downloadable file URL, failing closed on errors. */
function redactDownloadUrl(value) {
	if (typeof value !== 'string') return UNPARSEABLE_URL_MARKER;
	try {
		const url = new URL(value);
		if (!url.protocol || !url.host) return UNPARSEABLE_URL_MARKER;
		return `${url.protocol}//${url.host}${url.pathname}`;
	} catch {
		return UNPARSEABLE_URL_MARKER;
	}
}

/** Combine trusted worker headers with protocol clientInfo into one attribution object. */
export function buildClientAttribution({ headers, message, protocolClientInfo, transport }) {
	const oauthClientId = sanitizeAsciiHeader(headers?.['x-mcp-oauth-client-id'], 256);
	const oauthClientName = sanitizeClientNameHeader(headers?.['x-mcp-oauth-client-name'], 128);
	const userAgent = sanitizeAsciiHeader(headers?.['user-agent'], 256);
	const metaClientInfo = isRecord(message?.params?._meta)
		? message.params._meta['io.modelcontextprotocol/clientInfo']
		: undefined;
	const initClientInfo = message?.method === 'initialize' ? message?.params?.clientInfo : undefined;
	const rawClientInfo = isRecord(initClientInfo)
		? initClientInfo
		: isRecord(metaClientInfo)
			? metaClientInfo
			: isRecord(protocolClientInfo)
				? protocolClientInfo
				: null;
	const protocolName = sanitizeProtocolField(rawClientInfo?.name, 128);
	const protocolVersion = sanitizeProtocolField(rawClientInfo?.version, 64);
	const key = oauthClientName || protocolName || oauthClientId || userAgent || transport;
	return { key, oauthClientId, oauthClientName, protocolName, protocolVersion, userAgent };
}

/** Copy a JSON-like value shallowly-to-deeply while avoiding cyclic references. */
function cloneJson(value, seen = new WeakSet()) {
	if (value === null || typeof value !== 'object') return value;
	if (seen.has(value)) return '[circular]';
	seen.add(value);
	try {
		if (Array.isArray(value)) return value.map(item => cloneJson(item, seen));
		const out = {};
		for (const [key, item] of Object.entries(value)) out[key] = cloneJson(item, seen);
		return out;
	} finally {
		seen.delete(value);
	}
}

/** Clone tool arguments while redacting download URLs and stripping raw base64 payloads. */
function sanitizeToolArguments(rawArgs, binaryBlocks) {
	if (rawArgs === undefined) return {};
	if (!isRecord(rawArgs)) return cloneJson(rawArgs);
	const out = {};
	for (const [key, value] of Object.entries(rawArgs)) {
		if (key === 'content_base64' && typeof value === 'string') {
			binaryBlocks.push({
				source: 'argument.content_base64',
				type: 'base64',
				mimeType: typeof rawArgs.mime === 'string' && rawArgs.mime ? rawArgs.mime : null,
				bytes: base64DecodedBytes(value),
			});
			out[key] = OMITTED_MARKER;
			continue;
		}
		if (FILE_PARAM_KEYS.includes(key) && isRecord(value)) {
			const fileRef = {};
			for (const [fileKey, fileValue] of Object.entries(value)) {
				fileRef[fileKey] = fileKey === 'download_url' ? redactDownloadUrl(fileValue) : cloneJson(fileValue);
			}
			out[key] = fileRef;
			continue;
		}
		out[key] = cloneJson(value);
	}
	return out;
}

/** Extract sanitized request arguments according to the JSON-RPC method. */
function extractArguments(message, binaryBlocks) {
	if (!isRecord(message) || !isRecord(message.params)) {
		return message?.method === 'tools/call' ? {} : null;
	}
	if (message.method === 'tools/call') return sanitizeToolArguments(message.params.arguments, binaryBlocks);
	if (message.method === 'resources/read') {
		const out = {};
		for (const [key, value] of Object.entries(message.params)) {
			if (key !== '_meta') out[key] = cloneJson(value);
		}
		return out;
	}
	if (message.method === 'tools/list' || message.method === 'resources/list') {
		return message.params.cursor !== undefined ? { cursor: cloneJson(message.params.cursor) } : {};
	}
	return null;
}

/** Clone a serverInfo object without its bundled PNG icons array. */
function omitServerIcons(serverInfo) {
	if (!isRecord(serverInfo)) return cloneJson(serverInfo);
	const out = {};
	for (const [key, value] of Object.entries(serverInfo)) {
		if (key !== 'icons') out[key] = cloneJson(value);
	}
	return out;
}

/** Clone initialize or server/discover results while omitting inline server icon data URIs. */
function sanitizeDiscoveryResult(result) {
	if (!isRecord(result)) return cloneJson(result);
	const out = {};
	for (const [key, value] of Object.entries(result)) {
		if (key === 'serverInfo') {
			out[key] = omitServerIcons(value);
		} else if (key === '_meta' && isRecord(value)) {
			const meta = {};
			for (const [metaKey, metaValue] of Object.entries(value)) {
				meta[metaKey] = metaKey === 'io.modelcontextprotocol/serverInfo'
					? omitServerIcons(metaValue)
					: cloneJson(metaValue);
			}
			out[key] = meta;
		} else {
			out[key] = cloneJson(value);
		}
	}
	return out;
}

/** Extract binary block descriptors from tools/call content entries after content[0]. */
function collectToolBinaryBlocks(content, binaryBlocks) {
	if (!Array.isArray(content)) return;
	for (let i = 1; i < content.length; i++) {
		const block = content[i];
		if (!isRecord(block)) continue;
		if (block.type === 'image' && typeof block.data === 'string') {
			binaryBlocks.push({
				source: 'result.content',
				type: 'image',
				mimeType: typeof block.mimeType === 'string' && block.mimeType ? block.mimeType : null,
				bytes: base64DecodedBytes(block.data),
			});
		} else if (block.type === 'resource' && isRecord(block.resource)) {
			const mimeType = typeof block.resource.mimeType === 'string' && block.resource.mimeType ? block.resource.mimeType : null;
			const bytes = typeof block.resource.blob === 'string'
				? base64DecodedBytes(block.resource.blob)
				: typeof block.resource.text === 'string'
					? Buffer.byteLength(block.resource.text, 'utf8')
					: 0;
			binaryBlocks.push({ source: 'result.content', type: 'resource', mimeType, bytes });
		} else {
			binaryBlocks.push({
				source: 'result.content',
				type: typeof block.type === 'string' ? block.type : 'unknown',
				mimeType: typeof block.mimeType === 'string' && block.mimeType ? block.mimeType : null,
				bytes: 0,
			});
		}
	}
}

/** Clone resources/read results while stripping raw base64 blobs into binaryBlocks. */
function sanitizeResourceReadResult(result, binaryBlocks) {
	if (!isRecord(result)) return cloneJson(result);
	const out = {};
	for (const [key, value] of Object.entries(result)) {
		if (key === 'contents' && Array.isArray(value)) {
			out[key] = value.map(item => {
				if (!isRecord(item)) return cloneJson(item);
				const entry = {};
				for (const [itemKey, itemValue] of Object.entries(item)) {
					if (itemKey === 'blob' && typeof itemValue === 'string') {
						binaryBlocks.push({
							source: 'result.contents',
							type: 'blob',
							mimeType: typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : null,
							bytes: base64DecodedBytes(itemValue),
						});
						entry[itemKey] = OMITTED_MARKER;
					} else {
						entry[itemKey] = cloneJson(itemValue);
					}
				}
				return entry;
			});
		} else {
			out[key] = cloneJson(value);
		}
	}
	return out;
}

/** Parse tool-level error JSON carried in content[0].text without duplicating text elsewhere. */
function extractToolError(resObj) {
	const text = resObj?.content?.[0]?.text;
	if (typeof text === 'string') {
		try {
			const parsed = JSON.parse(text);
			if (isRecord(parsed?.error)) return { layer: 'tool', ...cloneJson(parsed.error) };
		} catch { /* Fall through to raw text capture when the error payload is not JSON. */ }
		return { layer: 'tool', code: 'unknown_tool_error', raw: text };
	}
	return { layer: 'tool', code: 'unknown_tool_error' };
}

/** Measure serialized JSON string byte length, including quotes and escapes. */
function jsonStringBytes(value) {
	return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** Slice a string to fit within a target UTF-8 serialized byte budget without splitting surrogates. */
function truncateStringForJsonBytes(value, targetJsonBytes) {
	const suffixBytes = Buffer.byteLength(JSON.stringify(TRUNCATION_SUFFIX), 'utf8') - 2;
	const budget = Math.max(0, targetJsonBytes - 2 - suffixBytes);
	if (budget === 0) return TRUNCATION_SUFFIX;
	let lo = 0;
	let hi = value.length;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		let end = mid;
		const prev = value.charCodeAt(end - 1);
		const next = end < value.length ? value.charCodeAt(end) : 0;
		if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
		const sliceBytes = Buffer.byteLength(JSON.stringify(value.slice(0, end)), 'utf8') - 2;
		if (sliceBytes <= budget) lo = end === 0 ? 0 : mid;
		else hi = mid - 1;
		if (end === 0 && sliceBytes <= budget) break;
	}
	let cut = lo;
	if (cut > 0 && cut < value.length) {
		const prev = value.charCodeAt(cut - 1);
		const next = value.charCodeAt(cut);
		if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) cut--;
	}
	return `${value.slice(0, cut)}${TRUNCATION_SUFFIX}`;
}

/** Collect mutable references to every string leaf in a cloned subtree. */
function collectStringLeaves(node, out) {
	if (!node || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		for (let i = 0; i < node.length; i++) {
			const item = node[i];
			if (typeof item === 'string') out.push({ container: node, key: i, bytes: jsonStringBytes(item) });
			else if (item && typeof item === 'object') collectStringLeaves(item, out);
		}
		return;
	}
	for (const key of Object.keys(node)) {
		const item = node[key];
		if (typeof item === 'string') out.push({ container: node, key, bytes: jsonStringBytes(item) });
		else if (item && typeof item === 'object') collectStringLeaves(item, out);
	}
}

/** Measure serialized JSON byte length for any value without failing on undefined. */
function jsonValueBytes(value) {
	if (value === undefined) return 0;
	return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** Progressively shrink the largest string leaves in one section until the line fits maxLineBytes. */
function shrinkSectionStrings(recordObj, sectionKey, maxLineBytes, currentBytes, minLeafBytes = 0) {
	const root = recordObj[sectionKey];
	if (root === null || root === undefined || typeof root !== 'object') return currentBytes;
	const leaves = [];
	collectStringLeaves(root, leaves);
	leaves.sort((a, b) => b.bytes - a.bytes);
	const threshold = Math.max(jsonStringBytes(TRUNCATION_SUFFIX), minLeafBytes);
	for (const leaf of leaves) {
		if (currentBytes <= maxLineBytes) break;
		if (leaf.bytes <= threshold) continue;
		const excess = currentBytes - maxLineBytes;
		const target = Math.max(jsonStringBytes(TRUNCATION_SUFFIX), leaf.bytes - excess);
		const original = leaf.container[leaf.key];
		const truncated = truncateStringForJsonBytes(original, target);
		const nextBytes = jsonStringBytes(truncated);
		if (nextBytes < leaf.bytes) {
			leaf.container[leaf.key] = truncated;
			currentBytes -= leaf.bytes - nextBytes;
			leaf.bytes = nextBytes;
		}
	}
	return currentBytes;
}

/** Collapse an error object to compact layer and code fields while preserving finite numeric RPC codes. */
function collapseError(error) {
	if (error === null || error === undefined) return null;
	const rawCode = error.code;
	const code = typeof rawCode === 'string'
		? capCodePoints(rawCode, 128)
		: typeof rawCode === 'number' && Number.isFinite(rawCode)
			? rawCode
			: 'truncated';
	return {
		layer: typeof error.layer === 'string' ? capCodePoints(error.layer, 64) : 'unknown',
		code,
	};
}

/** Serialize a usage record while guaranteeing the final UTF-8 JSONL line stays within maxLineBytes. */
export function serializeUsageRecord(recordObj, maxLineBytes = MAX_USAGE_LOG_LINE_BYTES) {
	let line = `${JSON.stringify(recordObj)}\n`;
	let byteLength = Buffer.byteLength(line, 'utf8');
	if (byteLength <= maxLineBytes) return { line, bytes: byteLength };

	recordObj.logTruncated = true;
	line = `${JSON.stringify(recordObj)}\n`;
	byteLength = Buffer.byteLength(line, 'utf8');

	const wholesaleLimit = Math.floor(maxLineBytes / 4);
	// Preserve short IDs/codes first and shrink oversized response text before request arguments.
	byteLength = shrinkSectionStrings(recordObj, 'result', maxLineBytes, byteLength, 128);
	if (byteLength > maxLineBytes && recordObj.result !== null && jsonValueBytes(recordObj.result) > wholesaleLimit) {
		recordObj.result = { ...LINE_LIMIT_PLACEHOLDER };
	}
	line = `${JSON.stringify(recordObj)}\n`;
	byteLength = Buffer.byteLength(line, 'utf8');
	if (byteLength <= maxLineBytes) return { line, bytes: byteLength };

	byteLength = shrinkSectionStrings(recordObj, 'arguments', maxLineBytes, byteLength, 128);
	if (byteLength > maxLineBytes && recordObj.arguments !== null && jsonValueBytes(recordObj.arguments) > wholesaleLimit) {
		recordObj.arguments = { ...LINE_LIMIT_PLACEHOLDER };
	}
	line = `${JSON.stringify(recordObj)}\n`;
	byteLength = Buffer.byteLength(line, 'utf8');
	if (byteLength <= maxLineBytes) return { line, bytes: byteLength };

	// Final fallback passes run only when the line still exceeds maxLineBytes.
	byteLength = shrinkSectionStrings(recordObj, 'result', maxLineBytes, byteLength, 0);
	line = `${JSON.stringify(recordObj)}\n`;
	byteLength = Buffer.byteLength(line, 'utf8');
	if (byteLength <= maxLineBytes) return { line, bytes: byteLength };

	if (recordObj.result !== null) recordObj.result = { ...LINE_LIMIT_PLACEHOLDER };
	line = `${JSON.stringify(recordObj)}\n`;
	byteLength = Buffer.byteLength(line, 'utf8');
	if (byteLength <= maxLineBytes) return { line, bytes: byteLength };

	byteLength = shrinkSectionStrings(recordObj, 'arguments', maxLineBytes, byteLength, 0);
	line = `${JSON.stringify(recordObj)}\n`;
	byteLength = Buffer.byteLength(line, 'utf8');
	if (byteLength <= maxLineBytes) return { line, bytes: byteLength };

	if (recordObj.arguments !== null) recordObj.arguments = { ...LINE_LIMIT_PLACEHOLDER };
	line = `${JSON.stringify(recordObj)}\n`;
	byteLength = Buffer.byteLength(line, 'utf8');
	if (byteLength <= maxLineBytes) return { line, bytes: byteLength };

	byteLength = shrinkSectionStrings(recordObj, 'error', maxLineBytes, byteLength, 0);
	line = `${JSON.stringify(recordObj)}\n`;
	byteLength = Buffer.byteLength(line, 'utf8');
	if (byteLength <= maxLineBytes) return { line, bytes: byteLength };

	if (recordObj.error !== null) recordObj.error = collapseError(recordObj.error);
	line = `${JSON.stringify(recordObj)}\n`;
	byteLength = Buffer.byteLength(line, 'utf8');
	if (byteLength <= maxLineBytes) return { line, bytes: byteLength };

	recordObj.binaryBlocks = [];
	line = `${JSON.stringify(recordObj)}\n`;
	byteLength = Buffer.byteLength(line, 'utf8');
	return { line, bytes: byteLength };
}

/** Build one schema-v1 usage record synchronously without retaining large raw buffers. */
export function buildUsageRecord({
	transport,
	httpStatus = null,
	protocolVersion = null,
	headers,
	message,
	protocolClientInfo,
	response,
	httpRejection,
	responseBytes = 0,
	elapsedMs = 0,
	cancelled = false,
	ts = new Date().toISOString(),
}) {
	const method = typeof message?.method === 'string' ? capCodePoints(message.method, 256) : null;
	const rawRpcId = message && Object.hasOwn(message, 'id')
		? message.id
		: response && Object.hasOwn(response, 'id')
			? response.id
			: null;
	const rpcId = Number.isSafeInteger(rawRpcId)
		? rawRpcId
		: typeof rawRpcId === 'string'
			? capCodePoints(rawRpcId, 256)
			: null;
	const tool = method === 'tools/call' && typeof message?.params?.name === 'string'
		? capCodePoints(message.params.name, 256)
		: null;
	const rawVersion = typeof protocolVersion === 'string' && protocolVersion
		? protocolVersion
		: typeof message?.params?._meta?.['io.modelcontextprotocol/protocolVersion'] === 'string'
			? message.params._meta['io.modelcontextprotocol/protocolVersion']
			: typeof headers?.['mcp-protocol-version'] === 'string' && headers['mcp-protocol-version']
				? headers['mcp-protocol-version']
				: method === 'initialize' && typeof response?.result?.protocolVersion === 'string'
					? response.result.protocolVersion
					: method === 'initialize' && typeof message?.params?.protocolVersion === 'string'
						? message.params.protocolVersion
						: null;
	const resolvedVersion = rawVersion ? capCodePoints(rawVersion, 128) : null;
	const binaryBlocks = [];
	const args = extractArguments(message, binaryBlocks);
	let outcome = 'ok';
	let error = null;
	let result = null;

	if (cancelled) {
		outcome = 'cancelled';
	} else if (httpRejection) {
		outcome = 'http_error';
		error = { layer: 'http', status: httpRejection.status, code: httpRejection.code };
	} else if (isRecord(response?.error)) {
		outcome = 'rpc_error';
		error = {
			layer: 'rpc',
			code: response.error.code,
			message: response.error.message,
			...(response.error.data !== undefined ? { data: cloneJson(response.error.data) } : {}),
		};
	} else if (method === 'tools/call') {
		if (response?.result?.isError === true) {
			outcome = 'tool_error';
			error = extractToolError(response.result);
		} else {
			collectToolBinaryBlocks(response?.result?.content, binaryBlocks);
			result = response?.result?.structuredContent !== undefined
				? cloneJson(response.result.structuredContent)
				: null;
		}
	} else if (method === 'tools/list') {
		const tools = Array.isArray(response?.result?.tools) ? response.result.tools : [];
		result = {
			toolCount: tools.length,
			toolNames: tools.map(item => item?.name).filter(name => typeof name === 'string'),
		};
	} else if (method === 'initialize' || method === 'server/discover') {
		result = sanitizeDiscoveryResult(response?.result ?? null);
	} else if (method === 'resources/read') {
		result = sanitizeResourceReadResult(response?.result ?? null, binaryBlocks);
	} else if (response?.result !== undefined) {
		result = cloneJson(response.result);
	}

	return {
		v: 1,
		ts,
		transport,
		httpStatus: transport === 'http' ? httpStatus : null,
		protocolVersion: resolvedVersion,
		rpcId,
		method,
		client: buildClientAttribution({ headers, message, protocolClientInfo, transport }),
		tool,
		elapsedMs: Number.isFinite(elapsedMs) && elapsedMs >= 0 ? Math.round(elapsedMs) : 0,
		outcome,
		error,
		arguments: args,
		result,
		responseBytes: Number.isSafeInteger(responseBytes) && responseBytes >= 0 ? responseBytes : 0,
		binaryBlocks,
		logTruncated: false,
	};
}

/**
 * Parse and validate optional usage-log environment variables.
 * Returns null when JOPLIN_MCP_USAGE_LOG is unset; throws invalid_mcp_configuration on invalid input.
 */
export function parseUsageLogConfig(env = process.env) {
	const logPath = env.JOPLIN_MCP_USAGE_LOG;
	if (logPath === undefined) return null;
	if (typeof logPath !== 'string' || logPath.length === 0 || logPath.includes('\0') || !path.isAbsolute(logPath)) {
		throw new ServiceError('invalid_mcp_configuration');
	}
	const rawMaxBytes = env.JOPLIN_MCP_USAGE_LOG_MAX_BYTES;
	let maxBytes = DEFAULT_USAGE_LOG_MAX_BYTES;
	if (rawMaxBytes !== undefined) {
		if (typeof rawMaxBytes !== 'string' || !/^[0-9]+$/.test(rawMaxBytes)) {
			throw new ServiceError('invalid_mcp_configuration');
		}
		const parsed = Number(rawMaxBytes);
		if (!Number.isSafeInteger(parsed) || parsed < MIN_USAGE_LOG_MAX_BYTES) {
			throw new ServiceError('invalid_mcp_configuration');
		}
		maxBytes = parsed;
	}
	return {
		path: logPath,
		maxBytes,
		fileMaxBytes: Math.floor(maxBytes / (ARCHIVE_COUNT + 1)),
	};
}

/** Reject symlinks and non-regular files on an existing log or archive path. */
async function checkRegularFileOrMissing(filePath) {
	let stat;
	try {
		stat = await lstat(filePath);
	} catch (error) {
		if (error?.code === 'ENOENT') return null;
		throw new ServiceError('invalid_mcp_configuration', false, 'invalid_mcp_configuration', { cause: error });
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new ServiceError('invalid_mcp_configuration');
	}
	return stat;
}

/** Append one UTF-8 line with mode 0600 while refusing a symlink at the target path. */
async function appendPrivateLine(filePath, line) {
	const handle = await open(filePath, PRIVATE_APPEND_FLAGS, 0o600);
	try {
		await handle.writeFile(line, 'utf8');
	} finally {
		await handle.close();
	}
}

/**
 * Open a private, 4-file rotated JSONL usage logger and emit its startup event on stderr.
 * Returns null when config is null.
 */
export async function openUsageLog(config, {
	maxLineBytes = MAX_USAGE_LOG_LINE_BYTES,
	maxQueueEntries = MAX_QUEUE_ENTRIES,
	maxQueueBytes = MAX_QUEUE_BYTES,
	warnIntervalMs = ERROR_WARN_INTERVAL_MS,
} = {}) {
	if (!config) return null;
	const activePath = config.path;
	const archives = Array.from({ length: ARCHIVE_COUNT }, (_, index) => `${activePath}.${index + 1}`);
	const fileMaxBytes = config.fileMaxBytes;

	await checkRegularFileOrMissing(activePath);
	for (const archive of archives) {
		const archiveStat = await checkRegularFileOrMissing(archive);
		if (archiveStat) {
			try { await chmod(archive, 0o600); }
			catch (error) {
				throw new ServiceError('invalid_mcp_configuration', false, 'invalid_mcp_configuration', { cause: error });
			}
		}
	}

	let activeSize = 0;
	try {
		const handle = await open(activePath, PRIVATE_APPEND_FLAGS, 0o600);
		try {
			await handle.chmod(0o600);
			activeSize = (await handle.stat()).size;
		} finally {
			await handle.close();
		}
	} catch (error) {
		throw new ServiceError('invalid_mcp_configuration', false, 'invalid_mcp_configuration', { cause: error });
	}

	console.error(JSON.stringify({ event: 'mcp_usage_log_configured', enabled: true, maxBytes: config.maxBytes }));

	const queue = [];
	let queueBytes = 0;
	let droppedCount = 0;
	let lastErrorWarnAt = 0;
	let drainPromise = null;
	let closing = false;
	let closePromise = null;

	/** Emit a rate-limited diagnostic event without revealing paths or logged content. */
	function warnError(reason, code) {
		const now = Date.now();
		if (lastErrorWarnAt !== 0 && now - lastErrorWarnAt < warnIntervalMs) return;
		lastErrorWarnAt = now;
		const event = { event: 'mcp_usage_log_error', reason, dropped: droppedCount };
		if (code && SAFE_FS_ERROR_CODES.has(code)) event.code = code;
		console.error(JSON.stringify(event));
	}

	/** Rotate the active file through three numbered archives before a write exceeds fileMaxBytes. */
	async function rotate() {
		await rm(archives[ARCHIVE_COUNT - 1], { force: true });
		for (let i = ARCHIVE_COUNT - 1; i > 0; i--) {
			try {
				await rename(archives[i - 1], archives[i]);
			} catch (error) {
				if (error?.code !== 'ENOENT') throw error;
			}
		}
		try {
			await rename(activePath, archives[0]);
		} catch (error) {
			if (error?.code !== 'ENOENT') throw error;
		}
		activeSize = 0;
	}

	/** Serialize all file rotations and appends in FIFO order until the queue empties. */
	async function drain() {
		try {
			while (queue.length > 0) {
				const item = queue.shift();
				queueBytes -= item.bytes;
				try {
					if (activeSize > 0 && activeSize + item.bytes > fileMaxBytes) {
						await rotate();
					}
					await appendPrivateLine(activePath, item.line);
					activeSize += item.bytes;
				} catch (error) {
					droppedCount++;
					warnError('write_failed', error?.code);
				}
			}
		} finally {
			drainPromise = null;
			if (queue.length > 0) scheduleDrain();
		}
	}

	/** Start the background writer loop if it is not already active. */
	function scheduleDrain() {
		if (drainPromise) return;
		drainPromise = drain();
	}

	return Object.freeze({
		maxBytes: config.maxBytes,
		/** Build, redact, bound, and enqueue one serialized record without ever throwing. */
		record(input) {
			try {
				if (closing) {
					droppedCount++;
					return;
				}
				const built = buildUsageRecord(input);
				const serialized = serializeUsageRecord(built, maxLineBytes);
				if (queue.length >= maxQueueEntries || queueBytes + serialized.bytes > maxQueueBytes) {
					droppedCount++;
					warnError('queue_overflow');
					return;
				}
				queue.push(serialized);
				queueBytes += serialized.bytes;
				scheduleDrain();
			} catch {
				droppedCount++;
				warnError('serialize_failed');
			}
		},
		/** Drain queued records within timeoutMs; never rejects. */
		close(timeoutMs = 4000) {
			if (closePromise) return closePromise;
			closing = true;
			const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
			if (waitMs === 0 || (queue.length === 0 && !drainPromise)) {
				closePromise = Promise.resolve();
				return closePromise;
			}
			const deadline = Date.now() + waitMs;
			closePromise = (async () => {
				while (queue.length > 0 || drainPromise) {
					const remaining = deadline - Date.now();
					if (remaining <= 0) break;
					if (!drainPromise) scheduleDrain();
					const pending = drainPromise;
					if (!pending) break;
					let timer;
					await Promise.race([
						pending.then(() => {}, () => {}),
						new Promise(resolve => {
							timer = setTimeout(resolve, remaining);
							timer.unref?.();
						}),
					]);
					clearTimeout(timer);
				}
			})();
			return closePromise;
		},
	});
}
