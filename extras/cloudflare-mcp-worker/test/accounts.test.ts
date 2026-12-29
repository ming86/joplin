import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountConfigError, parseAccountRegistry, resolveAuthorizedAccount } from '../src/accounts.js';

const PUBLIC_URL = 'https://joplin-mcp.example.com';

/** Create a minimal synthetic Fetcher binding for registry unit tests. */
function makeFetcher(tag: string): Fetcher {
	return {
		fetch: async () => new Response(tag),
		connect: () => { throw new Error('Unexpected TCP connection'); },
	};
}

/** Capture the thrown AccountConfigError reason and assert it leaks no supplied secrets. */
function assertConfigError(fn: () => unknown, expectedReason: string, forbidden: string[] = []): void {
	let caught: unknown;
	try {
		fn();
	} catch (error) {
		caught = error;
	}
	assert.ok(caught instanceof AccountConfigError, `Expected AccountConfigError(${expectedReason}), got ${String(caught)}`);
	assert.equal(caught.reason, expectedReason);
	for (const secret of forbidden) {
		assert.equal(caught.message.includes(secret), false, `Error message leaked sensitive value`);
		assert.equal(caught.reason.includes(secret), false, `Error reason leaked sensitive value`);
	}
}

test('parses native JSON array MCP_ACCOUNTS and builds complete routing tables', () => {
	const personalFetcher = makeFetcher('personal');
	const workFetcher = makeFetcher('work');
	const registry = parseAccountRegistry({
		MCP_ACCOUNTS: [
			{ id: 'personal', email: '  Alice@Example.COM ', binding: 'JOPLIN_MCP', port: 41191 },
			{ id: 'work-2', email: 'BOB@example.com', binding: 'JOPLIN_MCP_WORK', port: 41192 },
		],
		JOPLIN_MCP_BEARER_TOKENS: JSON.stringify({
			personal: 'tok-personal-111',
			'work-2': 'tok-work-222',
		}),
		JOPLIN_MCP: personalFetcher,
		JOPLIN_MCP_WORK: workFetcher,
	}, PUBLIC_URL);

	assert.equal(registry.genericResource, `${PUBLIC_URL}/mcp`);
	assert.deepEqual(registry.resources, [
		`${PUBLIC_URL}/mcp`,
		`${PUBLIC_URL}/mcp/personal`,
		`${PUBLIC_URL}/mcp/work-2`,
	]);
	assert.equal(registry.accounts.length, 2);

	const personal = registry.byId.get('personal');
	assert.ok(personal);
	assert.equal(personal.email, 'alice@example.com');
	assert.equal(personal.bindingName, 'JOPLIN_MCP');
	assert.equal(personal.binding, personalFetcher);
	assert.equal(personal.port, 41191);
	assert.equal(personal.bearerToken, 'tok-personal-111');
	assert.equal(personal.resource, `${PUBLIC_URL}/mcp/personal`);
	assert.equal(personal.pathname, '/mcp/personal');
	assert.equal(personal.metadataPathname, '/.well-known/oauth-protected-resource/mcp/personal');

	assert.equal(registry.byEmail.get('bob@example.com')?.id, 'work-2');
	assert.equal(registry.byResource.get(`${PUBLIC_URL}/mcp/work-2`)?.binding, workFetcher);
	assert.equal(registry.byPathname.get('/mcp/work-2')?.port, 41192);
	assert.equal(registry.byMetadataPathname.get('/.well-known/oauth-protected-resource/mcp/work-2')?.bearerToken, 'tok-work-222');
});

test('accepts JSON string MCP_ACCOUNTS and prototype-getter Fetcher bindings', () => {
	const fetcher = makeFetcher('proto-getter');
	const env = Object.create({
		get JOPLIN_MCP() {
			return fetcher;
		},
	});
	env.MCP_ACCOUNTS = JSON.stringify([
		{ id: 'personal', email: 'alice@example.com', binding: 'JOPLIN_MCP', port: 41191 },
	]);
	env.JOPLIN_MCP_BEARER_TOKENS = JSON.stringify({ personal: 'tok-personal' });

	const registry = parseAccountRegistry(env, PUBLIC_URL);
	assert.equal(registry.accounts.length, 1);
	assert.equal(registry.accounts[0]?.binding, fetcher);
});

test('rejects invalid MCP_ACCOUNTS shapes, counts, fields, slugs, emails, bindings, and ports without leaking values', () => {
	const baseEnv = {
		JOPLIN_MCP: makeFetcher('p'),
		JOPLIN_MCP_WORK: makeFetcher('w'),
		JOPLIN_MCP_BEARER_TOKENS: JSON.stringify({ personal: 'secret-token-a', work: 'secret-token-b' }),
	};

	assertConfigError(() => parseAccountRegistry({ ...baseEnv, MCP_ACCOUNTS: undefined }, PUBLIC_URL), 'invalid_accounts_type');
	assertConfigError(() => parseAccountRegistry({ ...baseEnv, MCP_ACCOUNTS: {} }, PUBLIC_URL), 'invalid_accounts_type');
	assertConfigError(() => parseAccountRegistry({ ...baseEnv, MCP_ACCOUNTS: '{not-json' }, PUBLIC_URL), 'invalid_accounts_json');
	assertConfigError(() => parseAccountRegistry({ ...baseEnv, MCP_ACCOUNTS: '{}' }, PUBLIC_URL), 'invalid_accounts_type');
	assertConfigError(() => parseAccountRegistry({ ...baseEnv, MCP_ACCOUNTS: [] }, PUBLIC_URL), 'invalid_accounts_count');

	const tooMany = Array.from({ length: 33 }, (_, i) => ({
		id: `acct-${i}`,
		email: `u${i}@example.com`,
		binding: `BIND_${i}`,
		port: 41000 + i,
	}));
	assertConfigError(() => parseAccountRegistry({ ...baseEnv, MCP_ACCOUNTS: tooMany }, PUBLIC_URL), 'invalid_accounts_count');

	assertConfigError(() => parseAccountRegistry({ ...baseEnv, MCP_ACCOUNTS: [null] }, PUBLIC_URL), 'invalid_account_entry');
	assertConfigError(() => parseAccountRegistry({ ...baseEnv, MCP_ACCOUNTS: [['personal']] }, PUBLIC_URL), 'invalid_account_entry');
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		MCP_ACCOUNTS: [{ id: 'personal', email: 'alice@example.com', binding: 'JOPLIN_MCP' }],
	}, PUBLIC_URL), 'invalid_account_fields', ['alice@example.com']);
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		MCP_ACCOUNTS: JSON.parse('[{"id":"personal","email":"alice@example.com","binding":"JOPLIN_MCP","port":41191,"__proto__":{}}]'),
	}, PUBLIC_URL), 'invalid_account_fields', ['alice@example.com']);

	for (const badId of ['Personal', '-personal', 'personal_1', 'a'.repeat(33), '']) {
		assertConfigError(() => parseAccountRegistry({
			...baseEnv,
			MCP_ACCOUNTS: [{ id: badId, email: 'alice@example.com', binding: 'JOPLIN_MCP', port: 41191 }],
		}, PUBLIC_URL), 'invalid_account_id', ['alice@example.com']);
	}
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		MCP_ACCOUNTS: [
			{ id: 'personal', email: 'alice@example.com', binding: 'JOPLIN_MCP', port: 41191 },
			{ id: 'personal', email: 'bob@example.com', binding: 'JOPLIN_MCP_WORK', port: 41192 },
		],
	}, PUBLIC_URL), 'duplicate_account_id', ['alice@example.com', 'bob@example.com']);

	for (const badEmail of ['', '   ', 'no-at-sign', '@example.com', 'alice@', 'a@@example.com', 'alice bob@example.com', 42]) {
		assertConfigError(() => parseAccountRegistry({
			...baseEnv,
			MCP_ACCOUNTS: [{ id: 'personal', email: badEmail, binding: 'JOPLIN_MCP', port: 41191 }],
		}, PUBLIC_URL), 'invalid_account_email', [typeof badEmail === 'string' && badEmail.trim() ? badEmail.trim() : 'secret-token-a']);
	}
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		MCP_ACCOUNTS: [
			{ id: 'personal', email: 'alice@example.com', binding: 'JOPLIN_MCP', port: 41191 },
			{ id: 'work', email: '  ALICE@example.com ', binding: 'JOPLIN_MCP_WORK', port: 41192 },
		],
	}, PUBLIC_URL), 'duplicate_account_email', ['alice@example.com', 'ALICE@example.com']);

	for (const badBinding of ['', '123BIND', 'JOPLIN-MCP', '__proto__', 'constructor', 'prototype']) {
		assertConfigError(() => parseAccountRegistry({
			...baseEnv,
			MCP_ACCOUNTS: [{ id: 'personal', email: 'alice@example.com', binding: badBinding, port: 41191 }],
		}, PUBLIC_URL), 'invalid_account_binding');
	}
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		MCP_ACCOUNTS: [
			{ id: 'personal', email: 'alice@example.com', binding: 'JOPLIN_MCP', port: 41191 },
			{ id: 'work', email: 'bob@example.com', binding: 'JOPLIN_MCP', port: 41192 },
		],
	}, PUBLIC_URL), 'duplicate_account_binding');
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		MCP_ACCOUNTS: [{ id: 'personal', email: 'alice@example.com', binding: 'MISSING_BINDING', port: 41191 }],
	}, PUBLIC_URL), 'missing_account_binding');
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		JOPLIN_MCP: { fetch: 'not-a-function' },
		MCP_ACCOUNTS: [{ id: 'personal', email: 'alice@example.com', binding: 'JOPLIN_MCP', port: 41191 }],
	}, PUBLIC_URL), 'missing_account_binding');

	for (const badPort of [0, -1, 65536, 41191.5, '41191', NaN]) {
		assertConfigError(() => parseAccountRegistry({
			...baseEnv,
			MCP_ACCOUNTS: [{ id: 'personal', email: 'alice@example.com', binding: 'JOPLIN_MCP', port: badPort }],
		}, PUBLIC_URL), 'invalid_account_port');
	}
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		MCP_ACCOUNTS: [
			{ id: 'personal', email: 'alice@example.com', binding: 'JOPLIN_MCP', port: 41191 },
			{ id: 'work', email: 'bob@example.com', binding: 'JOPLIN_MCP_WORK', port: 41191 },
		],
	}, PUBLIC_URL), 'duplicate_account_port');
});

test('rejects invalid, missing, unknown, and duplicate JOPLIN_MCP_BEARER_TOKENS without leaking secrets', () => {
	const accounts = [
		{ id: 'personal', email: 'alice@example.com', binding: 'JOPLIN_MCP', port: 41191 },
		{ id: 'work', email: 'bob@example.com', binding: 'JOPLIN_MCP_WORK', port: 41192 },
	];
	const baseEnv = {
		MCP_ACCOUNTS: accounts,
		JOPLIN_MCP: makeFetcher('p'),
		JOPLIN_MCP_WORK: makeFetcher('w'),
	};

	assertConfigError(() => parseAccountRegistry({ ...baseEnv, JOPLIN_MCP_BEARER_TOKENS: '   ' }, PUBLIC_URL), 'missing_bearer_tokens');
	assertConfigError(() => parseAccountRegistry({ ...baseEnv, JOPLIN_MCP_BEARER_TOKENS: '{bad' }, PUBLIC_URL), 'invalid_bearer_tokens_json');
	assertConfigError(() => parseAccountRegistry({ ...baseEnv, JOPLIN_MCP_BEARER_TOKENS: '["tok-a"]' }, PUBLIC_URL), 'invalid_bearer_tokens_type', ['tok-a']);
	assertConfigError(() => parseAccountRegistry({ ...baseEnv, JOPLIN_MCP_BEARER_TOKENS: 'null' }, PUBLIC_URL), 'invalid_bearer_tokens_type');
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		JOPLIN_MCP_BEARER_TOKENS: JSON.stringify({ personal: 'secret-a', work: 'secret-b', extra: 'secret-c' }),
	}, PUBLIC_URL), 'unknown_bearer_token_key', ['secret-a', 'secret-b', 'secret-c']);
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		JOPLIN_MCP_BEARER_TOKENS: '{"personal":"secret-a","work":"secret-b","__proto__":"secret-c"}',
	}, PUBLIC_URL), 'unknown_bearer_token_key', ['secret-a', 'secret-b', 'secret-c']);
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		JOPLIN_MCP_BEARER_TOKENS: JSON.stringify({ personal: 'secret-a' }),
	}, PUBLIC_URL), 'missing_bearer_token', ['secret-a']);
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		JOPLIN_MCP_BEARER_TOKENS: JSON.stringify({ personal: 'secret-a', work: 'has whitespace' }),
	}, PUBLIC_URL), 'invalid_bearer_token', ['secret-a', 'has whitespace']);
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		JOPLIN_MCP_BEARER_TOKENS: JSON.stringify({ personal: '', work: 'secret-b' }),
	}, PUBLIC_URL), 'invalid_bearer_token', ['secret-b']);
	assertConfigError(() => parseAccountRegistry({
		...baseEnv,
		JOPLIN_MCP_BEARER_TOKENS: JSON.stringify({ personal: 'same-secret-value', work: 'same-secret-value' }),
	}, PUBLIC_URL), 'duplicate_bearer_token', ['same-secret-value']);
});

test('resolves authorized accounts for generic /mcp, specific /mcp/<id>, and malformed emails', () => {
	const registry = parseAccountRegistry({
		MCP_ACCOUNTS: [
			{ id: 'personal', email: 'alice@example.com', binding: 'JOPLIN_MCP', port: 41191 },
			{ id: 'work', email: 'bob@example.com', binding: 'JOPLIN_MCP_WORK', port: 41192 },
		],
		JOPLIN_MCP_BEARER_TOKENS: JSON.stringify({ personal: 'tok-p', work: 'tok-w' }),
		JOPLIN_MCP: makeFetcher('p'),
		JOPLIN_MCP_WORK: makeFetcher('w'),
	}, PUBLIC_URL);

	assert.equal(resolveAuthorizedAccount(registry, `${PUBLIC_URL}/mcp`, '  ALICE@example.com ')?.id, 'personal');
	assert.equal(resolveAuthorizedAccount(registry, `${PUBLIC_URL}/mcp`, 'bob@example.com')?.id, 'work');
	assert.equal(resolveAuthorizedAccount(registry, `${PUBLIC_URL}/mcp`, 'eve@example.com'), null);

	assert.equal(resolveAuthorizedAccount(registry, `${PUBLIC_URL}/mcp/personal`, 'alice@example.com')?.id, 'personal');
	assert.equal(resolveAuthorizedAccount(registry, `${PUBLIC_URL}/mcp/personal`, 'bob@example.com'), null);
	assert.equal(resolveAuthorizedAccount(registry, `${PUBLIC_URL}/mcp/work`, 'BOB@EXAMPLE.COM')?.id, 'work');
	assert.equal(resolveAuthorizedAccount(registry, `${PUBLIC_URL}/mcp/work`, 'alice@example.com'), null);
	assert.equal(resolveAuthorizedAccount(registry, `${PUBLIC_URL}/mcp/unknown`, 'alice@example.com'), null);

	for (const badEmail of [undefined, null, 123, {}, '', '   ']) {
		assert.equal(resolveAuthorizedAccount(registry, `${PUBLIC_URL}/mcp`, badEmail), null);
		assert.equal(resolveAuthorizedAccount(registry, `${PUBLIC_URL}/mcp/work`, badEmail), null);
	}
});
