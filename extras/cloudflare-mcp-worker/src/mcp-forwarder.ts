import { log } from './logger';

/** MCP and client-agent headers the sidecar needs to validate, process, and attribute a stateless request. */
const REQUEST_HEADERS = [
	'accept',
	'content-encoding',
	'content-type',
	'mcp-method',
	'mcp-name',
	'mcp-protocol-version',
	'origin',
	'user-agent',
] as const;

/** Maximum length for forwarded printable-ASCII attribution headers (`user-agent`, `x-mcp-oauth-client-id`). */
const MAX_ASCII_HEADER_LENGTH = 256;

/** Maximum Unicode code points retained in `x-mcp-oauth-client-name` before percent-encoding. */
const MAX_CLIENT_NAME_CODE_POINTS = 128;

/** Private sidecar destination and credential resolved for one authorized account. */
export interface McpUpstreamTarget {
	/** Non-secret configured account slug emitted on forwarding failure logs. */
	accountId: string;
	/** Cloudflare VPC Service fetcher reaching this account's sidecar. */
	binding: Fetcher;
	/** Sidecar URL matching its loopback host/port allowlist (e.g. `http://localhost:41191/mcp`). */
	endpoint: string;
	/** Bearer token expected by this account's sidecar. */
	bearerToken: string;
}

/** Route match and upstream destination required to forward one MCP request. */
export interface McpForwarderTarget {
	/** Exact public pathname expected for this request (`/mcp` or `/mcp/<id>`). */
	expectedPathname: string;
	/** Resolved private sidecar target for the authorized account. */
	upstream: McpUpstreamTarget;
}

/** Trusted OAuth client attribution forwarded authoritatively to the sidecar. */
export interface McpClientAttribution {
	/** OAuth client identifier from `ctx.auth.clientId`. */
	clientId?: string;
	/** DCR client name captured at authorization time or resolved for a legacy grant. */
	clientName?: string | null;
}

/** Strip non-printable ASCII, trim whitespace, and cap length; return null when empty. */
function sanitizeAsciiHeader(value: string | null | undefined, maxLength = MAX_ASCII_HEADER_LENGTH): string | null {
	if (typeof value !== 'string') return null;
	const cleaned = value.replace(/[^\x20-\x7e]/g, '').trim().slice(0, maxLength);
	return cleaned.length > 0 ? cleaned : null;
}

/**
 * Strip ASCII control characters, trim, cap at 128 Unicode code points, and UTF-8 percent-encode
 * so non-Latin1 RFC 7591 client names never throw TypeError in `Headers.set()`.
 */
function encodeClientNameHeader(value: string | null | undefined): string | null {
	if (typeof value !== 'string') return null;
	const cleaned = value.replace(/[\x00-\x1f\x7f]/g, '').trim();
	if (cleaned.length === 0) return null;
	// Drop lone UTF-16 surrogates so encodeURIComponent never throws URIError on malformed client names.
	const wellFormed = Array.from(cleaned)
		.filter(char => {
			const cp = char.codePointAt(0)!;
			return cp < 0xd800 || cp > 0xdfff;
		})
		.slice(0, MAX_CLIENT_NAME_CODE_POINTS)
		.join('');
	return wellFormed.length > 0 ? encodeURIComponent(wellFormed) : null;
}

/** Sidecar response headers that describe its body or stateless MCP transport behavior. */
const RESPONSE_HEADERS = [
	'allow',
	'content-type',
	'mcp-protocol-version',
	'retry-after',
] as const;

/** Return bounded machine-readable error fields without retaining arbitrary message text. */
function safeErrorDetails(error: unknown, depth = 0, seen = new Set<Error>()): Record<string, unknown> | undefined {
	if (!(error instanceof Error) || depth >= 8 || seen.has(error)) return undefined;
	seen.add(error);
	const read = (key: string): unknown => {
		try {
			return (error as unknown as Record<string, unknown>)[key];
		} catch {
			return undefined;
		}
	};
	const details: Record<string, unknown> = { name: safeDiagnosticName(read('name')) ?? 'Error' };
	const code = safeDiagnosticName(read('code'));
	if (code) details.code = code;
	const errno = read('errno');
	if (typeof errno === 'number' && Number.isFinite(errno)) details.errno = errno;
	const syscall = safeDiagnosticName(read('syscall'));
	if (syscall) details.syscall = syscall;
	const message = read('message');
	if (typeof message === 'string' && SAFE_RUNTIME_MESSAGES.has(message)) details.message = message;
	const stack = read('stack');
	const frames = stackFrames(stack);
	if (frames.length) details.stack = frames;
	const cause = safeErrorDetails(read('cause'), depth + 1, seen);
	if (cause) details.cause = cause;
	return details;
}

/** Match the sidecar's fixed machine-name and generic runtime-message allowlists. */
function safeDiagnosticName(value: unknown): string | undefined {
	return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,119}$/.test(value) ? value : undefined;
}

const SAFE_RUNTIME_MESSAGES = new Set([
	'fetch failed',
	'terminated',
	'The operation was aborted.',
	'This operation was aborted',
	'The operation was aborted due to timeout',
	'The operation was aborted',
	'Network connection lost.',
	'The connection was reset.',
	'Subrequest failed.',
	'internal error',
]);

/** Extract Node and workerd stack locations while dropping headlines, query strings, and arbitrary text. */
function stackFrames(stack: unknown): string[] {
	if (typeof stack !== 'string') return [];
	return stack.split('\n').slice(1).flatMap(line => {
		if (!/^\s+at /.test(line)) return [];
		const match = line.match(/(?:\(|\s)((?:(?:file:\/\/\/|node:|cloudflare-internal:|\/)[^\s()]+|[A-Za-z0-9._/-]+\.(?:[cm]?js|ts)):\d+:\d+)\)?$/);
		if (!match) return [];
		const location = match[1];
		return /[?#@]/.test(location) ? [] : [location];
	}).slice(0, 8);
}

/** Emit one structured diagnostic for a forwarding failure without including request data or secrets. */
function logForwardingFailure(input: {
	operation: 'forward_mcp';
	layer: 'vpc_service_binding' | 'upstream_http';
	accountId: string;
	startedAt: number;
	status?: number;
	error?: unknown;
}): void {
	const errorDetails = input.error === undefined ? undefined : safeErrorDetails(input.error);
	log.error('mcp_forwarding_failure', {
		operation: input.operation,
		layer: input.layer,
		account_id: input.accountId,
		elapsed_ms: Date.now() - input.startedAt,
		...(input.status === undefined ? {} : { status: input.status }),
		...(errorDetails === undefined ? {} : { error: errorDetails }),
	});
}

/** Return a JSON error with the same cache policy used for MCP responses. */
function errorResponse(status: number, message: string, headers?: HeadersInit): Response {
	const responseHeaders = new Headers(headers);
	responseHeaders.set('Cache-Control', 'no-store');
	responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
	responseHeaders.set('X-Content-Type-Options', 'nosniff');
	return new Response(JSON.stringify({ error: message }), { status, headers: responseHeaders });
}

/** Copy only the MCP response metadata that is useful to its OAuth client. */
function forwardedResponse(upstream: Response): Response {
	const headers = new Headers();
	for (const name of RESPONSE_HEADERS) {
		const value = upstream.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	headers.set('Cache-Control', 'no-store');
	headers.set('X-Content-Type-Options', 'nosniff');
	return new Response(upstream.body, {
		status: upstream.status,
		statusText: upstream.statusText,
		headers,
	});
}

/** Forward authenticated MCP POSTs to the authorized account's private Joplin sidecar. */
export async function mcpForwarder(
	request: Request,
	target: McpForwarderTarget,
	attribution?: McpClientAttribution,
): Promise<Response> {
	const incomingUrl = new URL(request.url);
	if (incomingUrl.pathname !== target.expectedPathname) return errorResponse(404, 'not_found');
	if (request.method !== 'POST') return errorResponse(405, 'method_not_allowed', { Allow: 'POST' });

	const headers = new Headers();
	for (const name of REQUEST_HEADERS) {
		const value = request.headers.get(name);
		if (value === null) continue;
		if (name === 'user-agent') {
			const sanitized = sanitizeAsciiHeader(value);
			if (sanitized !== null) headers.set(name, sanitized);
		} else {
			headers.set(name, value);
		}
	}
	const clientId = sanitizeAsciiHeader(attribution?.clientId);
	if (clientId !== null) headers.set('x-mcp-oauth-client-id', clientId);
	const clientName = encodeClientNameHeader(attribution?.clientName);
	if (clientName !== null) headers.set('x-mcp-oauth-client-name', clientName);
	// OAuth credentials belong to the client-facing worker; each sidecar has its own bearer token.
	headers.set('Authorization', `Bearer ${target.upstream.bearerToken}`);

	const upstreamStartedAt = Date.now();
	try {
		const upstream = await target.upstream.binding.fetch(target.upstream.endpoint, {
			method: 'POST',
			headers,
			body: request.body,
			// Keep the private sidecar destination fixed even if it sends a redirect.
			redirect: 'manual',
		});
		if (upstream.status === 401 || upstream.status === 403 || upstream.status >= 500) {
			logForwardingFailure({
				operation: 'forward_mcp',
				layer: 'upstream_http',
				accountId: target.upstream.accountId,
				startedAt: upstreamStartedAt,
				status: upstream.status,
			});
		}
		if (upstream.status === 401) {
			// Sidecar bearer drift is a gateway failure, not an OAuth client token failure.
			await upstream.body?.cancel().catch(() => {});
			return errorResponse(502, 'upstream_unavailable');
		}
		return forwardedResponse(upstream);
	} catch (error) {
		// Do not retry: a sidecar write may have completed before the transport failed.
		logForwardingFailure({
			operation: 'forward_mcp',
			layer: 'vpc_service_binding',
			accountId: target.upstream.accountId,
			startedAt: upstreamStartedAt,
			error,
		});
		return errorResponse(502, 'upstream_unavailable');
	}
}
