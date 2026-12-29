/** Non-sensitive structured fields accepted by the proxy's logger. */
export interface LogFields {
	/** HTTP response status. */
	status?: number;
	/** Public OAuth error code. */
	code?: string;
	/** Stable OAuth provider subsystem category. */
	category?: string;
	/** Stable OAuth provider failure reason slug. */
	reason?: string;
	/** OAuth flow that exhausted the daily write budget. */
	route?: 'register' | 'authorize' | 'upstream';
	/** Non-secret configured account slug associated with a forwarding failure. */
	account_id?: string;
	/** Seconds remaining until the daily write budget resets. */
	retryAfterSeconds?: number;
	/** Fixed forwarding operation name. */
	operation?: 'forward_mcp';
	/** Failed forwarding layer. */
	layer?: 'vpc_service_binding' | 'upstream_http';
	/** Elapsed duration in milliseconds. */
	elapsed_ms?: number;
	/** Bounded, sanitized error metadata. */
	error?: Record<string, unknown>;
}

/** Write a fixed event name and selected non-sensitive fields without request payloads. */
function emit(level: 'warn' | 'error', event: string, fields: LogFields): void {
	console[level](JSON.stringify({ event, ...fields }));
}

/** Small structured logger; callers must use fixed event names and sanitized fields. */
export const log = {
	/** Record a rejected request without including raw thrown errors or secrets. */
	warn: (event: string, fields: LogFields = {}): void => emit('warn', event, fields),
	/** Record an internal or upstream failure with bounded diagnostics only. */
	error: (event: string, fields: LogFields = {}): void => emit('error', event, fields),
};
