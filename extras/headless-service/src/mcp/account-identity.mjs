import { logOperationError } from '../diagnostics.mjs';

/** Successful profile emails and pending lookups shared by all MCP sessions for a service. */
const identities = new WeakMap();

/** Known result records that carry the bound account's identity at their root. */
const rootIdentityTools = new Set([
	'list_notes', 'search_notes', 'read_note', 'get_note', 'grep_notes',
	'list_revisions', 'list_note_revisions', 'read_note_revision', 'compare_note_revisions',
	'list_conflicts', 'read_conflict', 'update_notebook', 'delete_notebook',
	'create_tag', 'rename_tag', 'read_attachment', 'create_attachment', 'update_attachment',
	'list_trash', 'restore_note', 'restore_notebook', 'list_attachment_notes',
]);

/** Nested result rows that carry account identity; other dictionaries remain opaque. */
const identityRows = new Map([
	['list_notes', 'items'],
	['list_note_revisions', 'items'],
	['list_note_attachments', 'attachments'],
]);

/** Read a usable authenticated profile email without inventing a fallback identity. */
function profileEmail(status) {
	return typeof status?.accountEmail === 'string' && status.accountEmail.trim() ? status.accountEmail : null;
}

/** Replace only an existing service identity, leaving native fields and nested metadata untouched. */
function presentRecord(value, accountEmail) {
	if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'accountId')) return value;
	const { accountId: _accountId, ...record } = value;
	return { ...record, accountEmail };
}

/** Default short cache duration when the backend explicitly reports no profile email. */
const defaultNullCacheTtlMs = 5_000;

/** Wait for a shared lookup while letting one caller exit early if its signal aborts. */
function awaitWithSignal(promise, signal) {
	if (!signal) return promise;
	if (signal.aborted) return Promise.resolve(null);
	return new Promise((resolve, reject) => {
		const onAbort = () => resolve(null);
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			value => { signal.removeEventListener('abort', onAbort); resolve(value); },
			error => { signal.removeEventListener('abort', onAbort); reject(error); },
		);
	});
}

/**
 * Present public MCP account identities using the authenticated Joplin profile email.
 * Missing status support, unavailable email, and failed auxiliary lookups yield null;
 * they never turn a successful operation into a failure. Successful emails are cached
 * for the bound service lifetime, explicit null responses are cached briefly to avoid
 * repeating status calls on every tool request, and concurrent lookups share one status request.
 * Call this on result metadata before serializing text or building resource results.
 */
export function createAccountResultPresenter(service, { nullCacheTtlMs = defaultNullCacheTtlMs, now = Date.now } = {}) {
	let identity = identities.get(service);
	if (!identity) {
		identity = { email: null, nullUntil: 0, pending: null };
		identities.set(service, identity);
	}

	/** Resolve auxiliary identity once per concurrent group, retaining successful emails and explicit null TTLs. */
	async function resolveEmail(signal) {
		if (identity.email !== null) return identity.email;
		if (identity.nullUntil > now()) return null;
		if (typeof service.status !== 'function') return null;
		if (signal?.aborted) return null;
		if (!identity.pending) {
			// Detach the shared lookup from individual caller abort signals so one cancelled call cannot poison concurrent callers.
			identity.pending = Promise.resolve().then(() => service.status())
				.then(status => {
					const email = profileEmail(status);
					if (email !== null) {
						identity.email = email;
						identity.nullUntil = 0;
					} else if (status && typeof status === 'object' && status.accountEmail === null && nullCacheTtlMs > 0) {
						identity.nullUntil = now() + nullCacheTtlMs;
					}
					return identity.email;
				}, error => {
					// Status only supplies optional identity, so report its failure and keep the operation usable.
					logOperationError(error, { operation: 'account_identity' });
					return identity.email;
				})
				.finally(() => { identity.pending = null; });
		}
		return awaitWithSignal(identity.pending, signal);
	}

	/** Project only catalog-defined account records; status retains its diagnostic binding ID. */
	return async function present(toolName, value, signal) {
		if (!value || typeof value !== 'object' || Object.hasOwn(value, 'error')) return value;
		if (toolName === 'get_status') {
			const email = profileEmail(value);
			if (email !== null) {
				identity.email = email;
				identity.nullUntil = 0;
			} else if (value.accountEmail === null && nullCacheTtlMs > 0) {
				identity.nullUntil = now() + nullCacheTtlMs;
			}
			return { ...value, accountEmail: email };
		}
		const rowKey = identityRows.get(toolName);
		const rows = rowKey && Array.isArray(value[rowKey]) ? value[rowKey] : [];
		const hasRoot = rootIdentityTools.has(toolName) && Object.hasOwn(value, 'accountId');
		if (!hasRoot && !rows.some(row => row && Object.hasOwn(row, 'accountId'))) return value;
		const email = await resolveEmail(signal);
		const result = hasRoot ? presentRecord(value, email) : { ...value };
		if (rowKey && Array.isArray(value[rowKey])) result[rowKey] = rows.map(row => presentRecord(row, email));
		return result;
	};
}
