import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ServiceError, createAccountRegistry } from '../index.mjs';
import { createWebService, noteVersion, MAX_BODY_BYTES } from '../src/web/service.mjs';
import { Draft } from '../web/draft.mjs';
import { webFixture, newWrite, namespace, realRender } from './web-fixtures.mjs';
import { account, note, noteId, folderId, server, readJson } from './fixtures.mjs';
import { createJoplinClient } from '../src/joplin.mjs';
const code = value => e => e.code === value;
const update = (base, body = 'changed') => ({ kind: 'update', operationId: 'e'.repeat(32), noteId, baseVersion: base.version, title: 'Updated', body });

test('web reads metadata without bodies and preserves exact supported Markdown on save', async () => {
	const f = webFixture(), loaded = await f.service.get(noteId);
	assert.equal((await f.service.notes()).items[0].body, undefined);
	const body = '# 日本語\r\n\r\n![x](file:///etc/hostname)\r\n<img src="http://localhost/x">\r\n\n```js\nconst x = "&<>";\n```\n';
	const saved = await f.service.write(update(loaded, body));
	assert.equal(saved.note.body, body); assert.equal(saved.saved, 'local'); assert.equal(saved.synchronization, 'not_observed');
	assert.equal(f.writes.length, 1); assert.equal(f.writes[0].method, 'PUT');
});
test('web status uses the core summary without an extra reachability request and propagates status failures', async () => {
	const f = webFixture(); let noteListRequests = 0;
	f.backend.listNoteSummaries = async () => { noteListRequests++; throw new ServiceError('backend_request_failed'); };
	f.backend.status = async () => ({ accountEmail: 'alice@example.test', observedAt: 1000, serviceStartedAt: 900, sync: { running: true, pending: true, kind: 'poll', lastPeriodicFullSync: null, report: null }, decryption: { state: 'started', batch: { itemIndex: 0, itemCount: 2 }, missingMasterKey: false, disabledItemCount: 0 } });
	const status = await f.service.status();
	assert.equal(status.core, 'reachable'); assert.equal(Object.hasOwn(status, 'synchronization'), false);
	assert.equal(status.sync.running, true); assert.equal(status.sync.pending, true); assert.equal(status.decryption.state, 'started');
	assert.equal(noteListRequests, 0);
	f.backend.status = async () => { throw new ServiceError('backend_request_failed'); };
	await assert.rejects(f.service.status(), code('backend_request_failed'));
});
test('new Markdown is never sent to POST; blank receipt survives restart and lost reply', async () => {
	const f = webFixture(), input = newWrite('![x](http://127.0.0.1:1/secret)');
	f.hooks.afterPlaceholder = async () => { throw new ServiceError('write_outcome_unknown', true); };
	await assert.rejects(f.service.write(input), code('write_outcome_unknown'));
	assert.equal(f.notes.size, 2); assert.equal(f.writes.length, 1);
	assert.ok(!JSON.stringify(f.writes[0]).includes(input.body));
	f.hooks.afterPlaceholder = null;
	const next = f.restart(), saved = await next.write(input);
	assert.equal(saved.note.body, input.body); assert.equal(f.notes.size, 2);
	const count = f.writes.length, replay = await f.restart().write(input);
	assert.equal(replay.note.id, saved.note.id); assert.equal(replay.reconciled, true); assert.equal(f.writes.length, count);
	await assert.rejects(next.write({ ...input, body: 'different retry' }), code('web_creation_conflict'));
	f.notes.get(saved.note.id).deleted_time = 1;
	await assert.rejects(next.write(input), code('web_creation_conflict'));

	// Before canonical receipts, the browser serialized notebookId after title/body.
	const legacy = webFixture();
	const browserInput = { kind: input.kind, operationId: input.operationId, title: input.title, body: input.body, notebookId: input.notebookId };
	const source = `joplin-headless-web/v1:${createHash('sha256').update(JSON.stringify(browserInput)).digest('hex')}`;
	legacy.hooks.afterPlaceholder = async n => { n.source = source; throw new ServiceError('write_outcome_unknown', true); };
	await assert.rejects(legacy.service.write(browserInput), code('write_outcome_unknown'));
	legacy.hooks.afterPlaceholder = null;
	const resumed = await legacy.restart().write(input);
	assert.equal(resumed.note.body, input.body); assert.equal(legacy.notes.get(resumed.note.id).source, source);
	const legacyWrites = legacy.writes.length;
	const replayed = await legacy.restart().write(Object.fromEntries(Object.entries(input).reverse()));
	assert.equal(replayed.reconciled, true); assert.equal(legacy.writes.length, legacyWrites);
	await assert.rejects(legacy.restart().write({ ...input, body: 'different legacy retry' }), code('web_creation_conflict'));
});
test('edited placeholders are not overwritten by retries; missing notebook rejected before write', async () => {
	const f = webFixture(); f.hooks.afterPlaceholder = async n => { n.body = 'Another client changed this'; throw new ServiceError('write_outcome_unknown', true); };
	await assert.rejects(f.service.write(newWrite()));
	await assert.rejects(f.restart().write(newWrite()), code('web_creation_conflict'));
	assert.equal(f.writes.filter(w => w.method === 'PUT').length, 0);
	const g = webFixture(); await assert.rejects(g.service.write({ ...newWrite(), notebookId: 'f'.repeat(32) }), code('not_found')); assert.equal(g.writes.length, 0);
});
test('lost update response reconciles readable content without a second write', async () => {
	const f = webFixture(), loaded = await f.service.get(noteId), input = update(loaded);
	f.hooks.afterUpdate = async () => { throw new ServiceError('write_outcome_unknown', true); };
	await assert.rejects(f.service.write(input), code('write_outcome_unknown'));
	const result = await f.restart().write(input);
	assert.equal(result.reconciled, true); assert.equal(f.writes.length, 1);
});
test('stale preflight rejects an observed stock-style edit and retains server content', async () => {
	const f = webFixture(), loaded = await f.service.get(noteId);
	f.notes.get(noteId).body = 'Stock edit'; f.notes.get(noteId).updated_time++;
	await assert.rejects(f.service.write(update(loaded)), code('stale_note'));
	assert.equal(f.notes.get(noteId).body, 'Stock edit'); assert.equal(f.writes.length, 0);
});
test('native revision guard rejects a stock-style edit after the web preflight', async () => {
	const f = webFixture(), input = update(await f.service.get(noteId));
	f.hooks.beforeUpdate = async () => { f.notes.get(noteId).body = 'Racing stock edit'; };
	await assert.rejects(f.service.write(input), code('stale_note'));
	assert.equal(f.notes.get(noteId).body, 'Racing stock edit'); assert.equal(f.writes.length, 0);
});
test('native revision read conflicts map to stale_note before the update', async () => {
	const f = webFixture(), input = update(await f.service.get(noteId));
	f.backend.readNoteWithRevision = async () => { throw new ServiceError('note_conflict'); };
	await assert.rejects(f.service.write(input), code('stale_note'));
	assert.equal(f.writes.length, 0);
});

test('web create receipts reconcile equivalent inputs with reordered object keys', async () => {
	const f = webFixture(), input = newWrite();
	const saved = await f.service.write(input), writes = f.writes.length;
	const reordered = Object.fromEntries(Object.entries(input).reverse());
	const retried = await f.restart().write(reordered);
	assert.equal(retried.note.id, saved.note.id); assert.equal(retried.reconciled, true); assert.equal(f.writes.length, writes);
});
test('gateway serializes simultaneous edits of one note; second stale write fails', async () => {
	const f = webFixture(), loaded = await f.service.get(noteId);
	const result = await Promise.allSettled([f.service.write(update(loaded, 'first')), f.service.write(update(loaded, 'second'))]);
	assert.equal(result[0].status, 'fulfilled'); assert.equal(result[1].reason.code, 'stale_note'); assert.equal(f.writes.length, 1);
});
test('locked, encrypted, deleted, HTML and oversize notes cannot be silently overwritten', async () => {
	for (const props of [{ is_locked: 1 }, { encryption_applied: 1 }, { deleted_time: 1 }]) {
		const f = webFixture({ records: [{ ...note, ...props }] });
		await assert.rejects(f.service.get(noteId), code('note_unavailable'));
		assert.equal((await f.service.notes()).items.length, 0);
	}
	for (const props of [{ markup_language: 2 }, { body: 'x'.repeat(MAX_BODY_BYTES + 1) }]) {
		const f = webFixture({ records: [{ ...note, ...props }] }), read = await f.service.get(noteId);
		assert.equal(read.editable, false); await assert.rejects(f.service.write(update(read)), code('unsupported_note_format')); assert.equal(f.writes.length, 0);
	}
});
test('read-only principal blocks web-only operations before invoking the backend', async () => {
	const f = webFixture({ allowWrites: false });
	await assert.rejects(f.service.write(newWrite()), code('operation_not_permitted'));
	await assert.rejects(f.account.createWebPlaceholder({}), code('operation_not_permitted'));
	await assert.rejects(f.account.getWebCreationRecord(noteId), code('operation_not_permitted'));
	assert.equal(f.writes.length, 0);
});
test('different account bindings with identical IDs never select one another from request fields', async () => {
	const a = webFixture(), b = webFixture({ records: [{ ...note, body: 'Bob' }] });
	const ac = account(), bc = account('bob');
	const registry = createAccountRegistry([ac, bc], { makeBackend: c => c.id === 'alice' ? a.backend : b.backend });
	const sa = createWebService({ account: registry.forPrincipal('alice', 'alice'), namespace, allowWrites: true, render: x => x });
	const sb = createWebService({ account: registry.forPrincipal('bob', 'bob'), namespace, allowWrites: true, render: x => x });
	assert.notEqual((await sa.get(noteId)).note.body, (await sb.get(noteId)).note.body);
	await assert.rejects(sa.write({ ...newWrite(), accountId: 'bob' }), code('invalid_web_write'));
	assert.throws(() => registry.forPrincipal('alice', 'bob'), code('account_not_available'));
});
test('renderer reuses real markdown-it: raw HTML escaped, images inert, safe links inert, tables preserved', () => {
	const render = realRender();
	const html = render('# Heading\n\n<script>alert(1)</script>\n\n![photo](file:///etc/passwd)\n\n![photo](https://example.test/x)\n\n[go](https://example.test)\n\n|a|b|\n|-|-|\n|1|2|');
	assert.ok(html.includes('<h1>Heading</h1>')); assert.ok(html.includes('&lt;script&gt;'));
	assert.ok(!/<script|<img|href=|<a\b|<iframe/i.test(html)); assert.ok(html.includes('<table>'));
	assert.ok(render('<img src="x" onerror="alert(1)">', 2).includes('&lt;img'));
	assert.ok(!render('[x](javascript:alert(1))').includes('href='));
});
test('draft pending request is immutable, exact-retryable, and failed saves do not discard text', () => {
	const d = new Draft(); d.load({ note: { ...note, body: 'a\r\nb' }, version: noteVersion(note), editable: true });
	d.edit('Different title', d.value.body);
	assert.equal(d.value.body, 'a\r\nb'); const original = d.submit(); d.edit('bad', 'bad');
	const returned = d.submit(); returned.body = 'mutated'; assert.deepEqual(d.submit(), original);
	assert.equal(d.dirty, true); d.rejectKnown(); d.edit('merge', 'preserved');
	d.rebase({ note: { ...note, body: 'new base' }, version: 'f'.repeat(64), editable: true });
	assert.equal(d.value.body, 'preserved'); assert.equal(d.submit().baseVersion, 'f'.repeat(64));
	d.load({ note, version: noteVersion(note), editable: true }); assert.equal(d.dirty, false);
});
test('actual Data API adapter uses metadata-only routes and blank POST followed by direct PUT', async t => {
	const calls = []; const base = await server(t, async (req, res) => {
		const u = new URL(req.url, 'http://localhost'); const body = req.method === 'GET' ? undefined : await readJson(req);
		calls.push({ u, method: req.method, body });
		res.end(JSON.stringify(req.method === 'GET' ? { items: [], has_more: false } : { ...note, ...body }));
	});
	const client = createJoplinClient({ baseUrl: base, token: 'test-api-token' });
	await client.listNoteSummaries({ notebookId: folderId, page: 2 });
	assert.equal(calls[0].u.pathname, `/folders/${folderId}/notes`); assert.ok(!calls[0].u.searchParams.get('fields').split(',').includes('body'));
	await client.createWebPlaceholder({ id: noteId, parentId: folderId, receipt: 'joplin-headless-web/v1:' + 'a'.repeat(64) });
	assert.equal(calls[1].body.body, '');
	const markdown = '![private](file:///etc/passwd)'; await client.updateNote(noteId, { body: markdown });
	assert.equal(calls[2].method, 'PUT'); assert.equal(calls[2].body.body, markdown);
});
