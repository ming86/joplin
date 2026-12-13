import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccountResultPresenter } from '../src/mcp/account-identity.mjs';

test('only status reports the bound account and normalizes unavailable profile email', async () => {
	const present = createAccountResultPresenter();
	const accountId = 'local-binding';
	for (const accountEmail of [undefined, null, '', '   ', 'profile@example.com']) {
		const result = await present('get_status', { accountId, accountEmail });
		assert.deepEqual(result, { accountId, accountEmail: accountEmail?.trim() || null });
	}
});

test('presentation strips local identity from result records without changing opaque note data', async () => {
	const present = createAccountResultPresenter();
	const accountId = 'local-binding';
	const metadata = { accountId: 'user data', accountEmail: 'user data' };
	for (const [tool, key] of [['list_notes', 'items'], ['list_note_attachments', 'attachments']]) {
		const row = Object.freeze({ accountId, id: 'row', metadata });
		const source = Object.freeze({ accountId, [key]: Object.freeze([row]), metadata });
		const result = await present(tool, source);
		assert.deepEqual(result, { [key]: [{ id: 'row', metadata }], metadata });
	}
});
