/** Maximum number of configured accounts permitted in a single Worker deployment. */
const MAX_ACCOUNTS = 32;

/** Lowercase URL-safe account slug used in `/mcp/<id>` routes and logs. */
const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Valid JavaScript identifier matching a Wrangler VPC Service binding name. */
const BINDING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Object prototype property names rejected as binding identifiers. */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Exact required keys on each `MCP_ACCOUNTS` entry. */
const REQUIRED_ACCOUNT_FIELDS = ['id', 'email', 'binding', 'port'] as const;

/** Validated routing and credential configuration for one Joplin account. */
export interface AccountRoute {
	/** Non-secret lowercase slug used in `/mcp/<id>` and structured logs. */
	id: string;
	/** Normalized lowercase Google account email authorized for this route. */
	email: string;
	/** Wrangler binding name configured for this account's VPC Service. */
	bindingName: string;
	/** Cloudflare VPC Service fetcher targeting this account's private sidecar. */
	binding: Fetcher;
	/** Loopback HTTP port served by this account's private sidecar. */
	port: number;
	/** Bearer token sent exclusively to this account's private sidecar. */
	bearerToken: string;
	/** Canonical RFC 9728 resource URI (`${publicUrl}/mcp/${id}`). */
	resource: string;
	/** Exact HTTP pathname for this account (`/mcp/${id}`). */
	pathname: string;
	/** Exact RFC 9728 metadata pathname (`/.well-known/oauth-protected-resource/mcp/${id}`). */
	metadataPathname: string;
}

/** Pre-indexed lookup tables for multi-account OAuth and MCP routing. */
export interface AccountRegistry {
	/** All validated accounts in configuration order. */
	accounts: readonly AccountRoute[];
	/** Account lookup by slug ID. */
	byId: ReadonlyMap<string, AccountRoute>;
	/** Account lookup by normalized lowercase Google email. */
	byEmail: ReadonlyMap<string, AccountRoute>;
	/** Account lookup by canonical `/mcp/<id>` resource URI. */
	byResource: ReadonlyMap<string, AccountRoute>;
	/** Account lookup by exact `/mcp/<id>` pathname. */
	byPathname: ReadonlyMap<string, AccountRoute>;
	/** Account lookup by exact RFC 9728 metadata pathname. */
	byMetadataPathname: ReadonlyMap<string, AccountRoute>;
	/** Canonical generic resource URI (`${publicUrl}/mcp`) that auto-routes by email. */
	genericResource: string;
	/** Complete list of protected resource URIs registered with the authorization server. */
	resources: readonly string[];
}

/** Raised when account routing or bearer-token configuration fails startup validation. */
export class AccountConfigError extends Error {
	/** Fixed non-secret reason slug suitable for server-side structured logs. */
	readonly reason: string;

	constructor(reason: string) {
		super(reason);
		this.name = 'AccountConfigError';
		this.reason = reason;
	}
}

/** Return true only for plain JSON objects, excluding arrays, null, and built-in instances. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/** Parse `env.MCP_ACCOUNTS` from either Wrangler's native JSON array or a CLI `--var` JSON string. */
function parseRawAccounts(raw: unknown): unknown[] {
	if (Array.isArray(raw)) return raw;
	if (typeof raw === 'string') {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new AccountConfigError('invalid_accounts_json');
		}
		if (Array.isArray(parsed)) return parsed;
	}
	throw new AccountConfigError('invalid_accounts_type');
}

/** Parse and validate `JOPLIN_MCP_BEARER_TOKENS` as a unique secret map matching account IDs. */
function parseBearerTokens(raw: unknown, accountIds: ReadonlySet<string>): Map<string, string> {
	if (typeof raw !== 'string' || raw.trim().length === 0) {
		throw new AccountConfigError('missing_bearer_tokens');
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new AccountConfigError('invalid_bearer_tokens_json');
	}
	if (!isPlainObject(parsed)) {
		throw new AccountConfigError('invalid_bearer_tokens_type');
	}
	for (const key of Object.keys(parsed)) {
		if (!accountIds.has(key)) throw new AccountConfigError('unknown_bearer_token_key');
	}
	const tokens = new Map<string, string>();
	const seenTokens = new Set<string>();
	for (const id of accountIds) {
		if (!Object.hasOwn(parsed, id)) throw new AccountConfigError('missing_bearer_token');
		const token = parsed[id];
		if (typeof token !== 'string' || token.length === 0 || /\s/.test(token)) {
			throw new AccountConfigError('invalid_bearer_token');
		}
		if (seenTokens.has(token)) throw new AccountConfigError('duplicate_bearer_token');
		seenTokens.add(token);
		tokens.set(id, token);
	}
	return tokens;
}

/** Check whether a normalized email contains a single `@` with non-empty local and domain parts. */
function isValidNormalizedEmail(email: string): boolean {
	if (email.length === 0 || /\s/.test(email)) return false;
	const at = email.indexOf('@');
	return at > 0 && at === email.lastIndexOf('@') && at < email.length - 1;
}

/**
 * Parse and validate multi-account routing configuration and per-account bearer tokens.
 * Thrown {@link AccountConfigError} instances expose fixed non-secret reason slugs only.
 */
export function parseAccountRegistry(env: object, publicUrl: string): AccountRegistry {
	const envRecord = env as Record<string, unknown>;
	const rawAccounts = parseRawAccounts(envRecord.MCP_ACCOUNTS);
	if (rawAccounts.length < 1 || rawAccounts.length > MAX_ACCOUNTS) {
		throw new AccountConfigError('invalid_accounts_count');
	}

	const entries: Array<{ id: string; email: string; bindingName: string; binding: Fetcher; port: number }> = [];
	const seenIds = new Set<string>();
	const seenEmails = new Set<string>();
	const seenBindings = new Set<string>();
	const seenPorts = new Set<number>();

	for (const rawEntry of rawAccounts) {
		if (!isPlainObject(rawEntry)) throw new AccountConfigError('invalid_account_entry');
		const keys = Object.keys(rawEntry);
		if (keys.length !== REQUIRED_ACCOUNT_FIELDS.length || !REQUIRED_ACCOUNT_FIELDS.every(field => Object.hasOwn(rawEntry, field))) {
			throw new AccountConfigError('invalid_account_fields');
		}

		const id = rawEntry.id;
		if (typeof id !== 'string' || !ACCOUNT_ID_RE.test(id)) {
			throw new AccountConfigError('invalid_account_id');
		}
		if (seenIds.has(id)) throw new AccountConfigError('duplicate_account_id');
		seenIds.add(id);

		const rawEmail = rawEntry.email;
		if (typeof rawEmail !== 'string') throw new AccountConfigError('invalid_account_email');
		const email = rawEmail.trim().toLowerCase();
		if (!isValidNormalizedEmail(email)) throw new AccountConfigError('invalid_account_email');
		if (seenEmails.has(email)) throw new AccountConfigError('duplicate_account_email');
		seenEmails.add(email);

		const bindingName = rawEntry.binding;
		if (typeof bindingName !== 'string' || !BINDING_NAME_RE.test(bindingName) || PROTOTYPE_KEYS.has(bindingName)) {
			throw new AccountConfigError('invalid_account_binding');
		}
		if (seenBindings.has(bindingName)) throw new AccountConfigError('duplicate_account_binding');
		seenBindings.add(bindingName);

		// Avoid Object.hasOwn(env, binding) because workerd may expose bindings via prototype getters.
		const candidate = envRecord[bindingName];
		if (typeof candidate !== 'object' || candidate === null || typeof (candidate as { fetch?: unknown }).fetch !== 'function') {
			throw new AccountConfigError('missing_account_binding');
		}

		const port = rawEntry.port;
		if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
			throw new AccountConfigError('invalid_account_port');
		}
		if (seenPorts.has(port)) throw new AccountConfigError('duplicate_account_port');
		seenPorts.add(port);

		entries.push({ id, email, bindingName, binding: candidate as Fetcher, port });
	}

	const bearerTokens = parseBearerTokens(envRecord.JOPLIN_MCP_BEARER_TOKENS, seenIds);
	const accounts: AccountRoute[] = [];
	const byId = new Map<string, AccountRoute>();
	const byEmail = new Map<string, AccountRoute>();
	const byResource = new Map<string, AccountRoute>();
	const byPathname = new Map<string, AccountRoute>();
	const byMetadataPathname = new Map<string, AccountRoute>();

	for (const entry of entries) {
		const pathname = `/mcp/${entry.id}`;
		const route: AccountRoute = {
			...entry,
			bearerToken: bearerTokens.get(entry.id)!,
			resource: `${publicUrl}${pathname}`,
			pathname,
			metadataPathname: `/.well-known/oauth-protected-resource${pathname}`,
		};
		accounts.push(route);
		byId.set(route.id, route);
		byEmail.set(route.email, route);
		byResource.set(route.resource, route);
		byPathname.set(route.pathname, route);
		byMetadataPathname.set(route.metadataPathname, route);
	}

	const genericResource = `${publicUrl}/mcp`;
	return {
		accounts,
		byId,
		byEmail,
		byResource,
		byPathname,
		byMetadataPathname,
		genericResource,
		resources: [genericResource, ...accounts.map(route => route.resource)],
	};
}

/**
 * Resolve the single account authorized for `resource` and verified Google `email`.
 * The generic `/mcp` resource routes by email; `/mcp/<id>` requires an exact email match.
 */
export function resolveAuthorizedAccount(
	registry: AccountRegistry,
	resource: string,
	email: unknown,
): AccountRoute | null {
	if (typeof email !== 'string') return null;
	const normalized = email.trim().toLowerCase();
	if (normalized.length === 0) return null;
	if (resource === registry.genericResource) {
		return registry.byEmail.get(normalized) ?? null;
	}
	const target = registry.byResource.get(resource);
	return target && target.email === normalized ? target : null;
}
