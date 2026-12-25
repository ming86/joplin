import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createDesktopClient, tokenDigest } from '../src/desktop/client.mjs';
import { createGrepDomain } from '../src/domain/grep.mjs';
import { MAX_CONCURRENT_REGEX_WORKERS } from '../src/domain/grep-matching.mjs';
import { ServiceError } from '../src/errors.mjs';
import { createMockDesktop } from './helpers/mock-desktop.mjs';

const TEST_TOKEN = 'test-desktop-token';
const TEST_AUTH = { token: TEST_TOKEN, tokenDigest: tokenDigest(TEST_TOKEN) };

function hexId(label) {
	return label.padStart(32, '0');
}

function noteFingerprint(note) {
	return `v1:${createHash('sha256').update(JSON.stringify([
		note.title ?? '',
		note.body ?? '',
		note.parent_id ?? '',
		note.is_todo ? 1 : 0,
		Number(note.todo_due ?? 0),
		Number(note.todo_completed ?? 0),
		Number(note.markup_language ?? 1),
		note.source_url ?? '',
	]), 'utf8').digest('hex')}`;
}

async function setupGrep(t, { regexTimeoutMs } = {}) {
	const mock = await createMockDesktop({ token: TEST_TOKEN });
	t.after(() => mock.close());
	const desktop = createDesktopClient({ baseUrl: mock.url });
	const grep = createGrepDomain(desktop, { noteFingerprint, regexTimeoutMs });
	return { mock, desktop, grep };
}

test('literal and regex matching with case sensitivity, invalid_grep_pattern, and input validation', async t => {
	const { mock, grep } = await setupGrep(t);
	const folder = mock.seedFolder({ id: hexId('1'), title: 'Work' });
	const note = mock.seedNote({
		id: hexId('a1'),
		parent_id: folder.id,
		title: 'Alpha',
		body: 'First.line\nsecond.LINE\nthird-item-123\nLiteral [bracket]',
	});

	// Literal mode escapes regex metacharacters.
	const literalDots = await grep.grepNotes({ pattern: 'First.line' }, TEST_AUTH);
	assert.equal(literalDots.matches.length, 1);
	assert.equal(literalDots.matches[0].line_number, 1);

	const literalNoMatch = await grep.grepNotes({ pattern: 'FirstXline' }, TEST_AUTH);
	assert.equal(literalNoMatch.matches.length, 0);
	assert.equal(literalNoMatch.hasMore, false);

	const literalBracket = await grep.grepNotes({ pattern: '[bracket]' }, TEST_AUTH);
	assert.equal(literalBracket.matches.length, 1);
	assert.equal(literalBracket.matches[0].line_number, 4);

	// Case-sensitive vs case-insensitive literal.
	const csLiteral = await grep.grepNotes({ pattern: 'line', case_sensitive: true }, TEST_AUTH);
	assert.equal(csLiteral.matches.length, 1);
	assert.equal(csLiteral.matches[0].line_number, 1);

	const ciLiteral = await grep.grepNotes({ pattern: 'line', case_sensitive: false }, TEST_AUTH);
	assert.equal(ciLiteral.matches.length, 2);
	assert.deepEqual(ciLiteral.matches.map(m => m.line_number), [1, 2]);

	// Regex mode (case-sensitive & case-insensitive).
	const csRegex = await grep.grepNotes({ pattern: 'LINE$', mode: 'regex', case_sensitive: true }, TEST_AUTH);
	assert.equal(csRegex.matches.length, 1);
	assert.equal(csRegex.matches[0].line_number, 2);
	assert.equal(csRegex.matches[0].note_fingerprint, noteFingerprint(note));

	const ciRegex = await grep.grepNotes({ pattern: '^.*line$', mode: 'regex', case_sensitive: false }, TEST_AUTH);
	assert.deepEqual(ciRegex.matches.map(m => m.line_number), [1, 2]);

	// Invalid regex pattern fails with invalid_grep_pattern without calling Desktop.
	mock.clearRequests();
	await assert.rejects(
		() => grep.grepNotes({ pattern: '[unclosed', mode: 'regex' }, TEST_AUTH),
		err => err instanceof ServiceError && err.code === 'invalid_grep_pattern',
	);
	assert.equal(mock.getRequests().length, 0);

	// Input validation rejects unknown fields, bad mode, out-of-range context, bad IDs, and oversized pattern.
	await assert.rejects(
		() => grep.grepNotes({ pattern: 'a', extra: 1 }, TEST_AUTH),
		err => err instanceof ServiceError && err.code === 'invalid_grep_input',
	);
	await assert.rejects(
		() => grep.grepNotes({ pattern: 'a', mode: 'fuzzy' }, TEST_AUTH),
		err => err instanceof ServiceError && err.code === 'invalid_grep_input',
	);
	await assert.rejects(
		() => grep.grepNotes({ pattern: 'a', context_before: 101 }, TEST_AUTH),
		err => err instanceof ServiceError && err.code === 'invalid_grep_input',
	);
	await assert.rejects(
		() => grep.grepNotes({ pattern: 'a', note_ids: ['not-hex'] }, TEST_AUTH),
		err => err instanceof ServiceError && err.code === 'invalid_grep_input',
	);
	await assert.rejects(
		() => grep.grepNotes({ pattern: 'x'.repeat(1025) }, TEST_AUTH),
		err => err instanceof ServiceError && err.code === 'invalid_grep_input',
	);
	await assert.rejects(
		() => grep.grepNotes({ pattern: 'a', page: 0 }, TEST_AUTH),
		err => err instanceof ServiceError && err.code === 'invalid_pagination',
	);
});

test('CRLF/LF/CR logical line splitting, empty trailing line, context lines, and surrogate-safe max_line_chars', async t => {
	const { mock, grep } = await setupGrep(t);
	const note = mock.seedNote({
		id: hexId('b1'),
		parent_id: '',
		title: 'Root Note',
		body: 'line1\r\nline2 😀target\rline3\n',
	});

	const res = await grep.grepNotes({
		pattern: 'target',
		context_before: 1,
		context_after: 2,
		max_line_chars: 7,
	}, TEST_AUTH);

	assert.equal(res.hasMore, false);
	assert.equal(res.matches.length, 1);
	const m = res.matches[0];
	assert.equal(m.note_id, note.id);
	assert.equal(m.title, 'Root Note');
	assert.equal(m.notebook_id, null);
	assert.equal(m.note_fingerprint, noteFingerprint(note));
	assert.equal(m.line_number, 2);
	// "line2 " is 6 code units; index 6 is high surrogate of 😀 (6..7), so max_line_chars=7 clips cleanly to 6.
	assert.equal(m.text, 'line2 ');
	assert.equal(m.line_length, 14);
	assert.equal(m.truncated, true);
	assert.deepEqual(m.context_before, [
		{ line_number: 1, text: 'line1', line_length: 5, truncated: false },
	]);
	// Trailing \n produces final empty line 4.
	assert.deepEqual(m.context_after, [
		{ line_number: 3, text: 'line3', line_length: 5, truncated: false },
		{ line_number: 4, text: '', line_length: 0, truncated: false },
	]);

	// Verify empty trailing line and empty body are both matchable in literal and regex modes.
	const emptyNote = mock.seedNote({
		id: hexId('b2'),
		parent_id: '',
		title: 'Empty',
		body: '',
	});
	const emptyMatchLiteral = await grep.grepNotes({ pattern: '^$', mode: 'regex', note_ids: [note.id, emptyNote.id] }, TEST_AUTH);
	assert.deepEqual(emptyMatchLiteral.matches.map(row => [row.note_id, row.line_number]), [
		[note.id, 4],
		[emptyNote.id, 1],
	]);
});

test('pagination across multiple notes and lines in literal and regex modes', async t => {
	const { mock, grep } = await setupGrep(t);
	mock.seedNote({ id: hexId('c1'), title: 'One', body: 'hit-1\nskip\nhit-2' });
	mock.seedNote({ id: hexId('c2'), title: 'Two', body: 'hit-3\nhit-4\nhit-5' });

	for (const mode of ['literal', 'regex']) {
		const p1 = await grep.grepNotes({ pattern: 'hit-', mode, page: 1, limit: 2 }, TEST_AUTH);
		assert.equal(p1.hasMore, true);
		assert.deepEqual(p1.matches.map(m => m.text), ['hit-1', 'hit-2']);

		const p2 = await grep.grepNotes({ pattern: 'hit-', mode, page: 2, limit: 2 }, TEST_AUTH);
		assert.equal(p2.hasMore, true);
		assert.deepEqual(p2.matches.map(m => m.text), ['hit-3', 'hit-4']);

		const p3 = await grep.grepNotes({ pattern: 'hit-', mode, page: 3, limit: 2 }, TEST_AUTH);
		assert.equal(p3.hasMore, false);
		assert.deepEqual(p3.matches.map(m => m.text), ['hit-5']);

		const p4 = await grep.grepNotes({ pattern: 'hit-', mode, page: 4, limit: 2 }, TEST_AUTH);
		assert.equal(p4.hasMore, false);
		assert.deepEqual(p4.matches, []);
	}
});

test('upfront note_ids validation fails with note_unavailable before notebook matches fill page 1', async t => {
	const { mock, grep } = await setupGrep(t);
	const folder = mock.seedFolder({ id: hexId('10'), title: 'Filled' });
	mock.seedNote({ id: hexId('101'), parent_id: folder.id, title: 'Match1', body: 'needle\nneedle' });
	mock.seedNote({ id: hexId('102'), parent_id: folder.id, title: 'Match2', body: 'needle' });
	const encrypted = mock.seedNote({ id: hexId('201'), title: 'Enc', body: 'needle', encryption_applied: 1 });
	const locked = mock.seedNote({ id: hexId('202'), title: 'Locked', body: 'needle', is_locked: 1 });
	const trashed = mock.seedNote({ id: hexId('203'), title: 'Trashed', body: 'needle', deleted_time: Date.now() });
	const conflict = mock.seedNote({ id: hexId('204'), title: 'Conflict', body: 'needle', is_conflict: 1 });

	for (const badId of [hexId('999'), encrypted.id, locked.id, trashed.id, conflict.id]) {
		mock.clearRequests();
		await assert.rejects(
			() => grep.grepNotes({
				pattern: 'needle',
				notebook_ids: [folder.id],
				note_ids: [badId],
				limit: 1,
			}, TEST_AUTH),
			err => err instanceof ServiceError && err.code === 'note_unavailable',
		);
		// Must not scan folder notes when upfront note_ids validation fails.
		const folderNoteReqs = mock.getRequests().filter(r => r.path.endsWith('/notes') && r.path.startsWith('/folders/'));
		assert.equal(folderNoteReqs.length, 0);
	}
});

test('union of notebook_ids (with descendants) and note_ids deduplicates with zero redundant GET /notes/:id refetches', async t => {
	const { mock, grep } = await setupGrep(t);
	const rootFolder = mock.seedFolder({ id: hexId('a001'), title: 'Root' });
	const childFolder = mock.seedFolder({ id: hexId('a002'), parent_id: rootFolder.id, title: 'Child' });
	const grandChild = mock.seedFolder({ id: hexId('a003'), parent_id: childFolder.id, title: 'Grandchild' });
	const otherFolder = mock.seedFolder({ id: hexId('b001'), title: 'Other' });

	const n1 = mock.seedNote({ id: hexId('11'), parent_id: rootFolder.id, title: 'InRoot', body: 'match here' });
	const n2 = mock.seedNote({ id: hexId('12'), parent_id: grandChild.id, title: 'InGrandchild', body: 'match here' });
	const n3 = mock.seedNote({ id: hexId('13'), parent_id: otherFolder.id, title: 'ExplicitOther', body: 'match here' });
	// Conflict note inside rootFolder must be excluded when GET /folders/:id/notes returns it.
	mock.seedNote({ id: hexId('14'), parent_id: rootFolder.id, title: 'ConflictInFolder', body: 'match here', is_conflict: 1 });
	// Encrypted, locked, and trashed notes inside scanned folders must be excluded.
	mock.seedNote({ id: hexId('15'), parent_id: childFolder.id, title: 'EncInFolder', body: 'match here', encryption_applied: 1 });
	mock.seedNote({ id: hexId('16'), parent_id: childFolder.id, title: 'LockedInFolder', body: 'match here', is_locked: 1 });
	mock.seedNote({ id: hexId('17'), parent_id: childFolder.id, title: 'TrashedInFolder', body: 'match here', deleted_time: Date.now() });

	// Pass n1 both via notebook_ids and via note_ids (duplicated), plus n3 only in note_ids.
	mock.clearRequests();
	const res = await grep.grepNotes({
		pattern: 'match here',
		notebook_ids: [rootFolder.id],
		note_ids: [n1.id, n1.id, n3.id],
		include_descendants: true,
	}, TEST_AUTH);

	assert.equal(res.hasMore, false);
	assert.deepEqual(res.matches.map(m => m.note_id), [n1.id, n2.id, n3.id]);
	assert.deepEqual(res.matches.map(m => m.note_fingerprint), [
		noteFingerprint(n1),
		noteFingerprint(n2),
		noteFingerprint(n3),
	]);

	// Verify exact HTTP calls: only 2 upfront GET /notes/:id calls (for deduplicated n1, n3), zero refetches per match!
	const noteByIdRequests = mock.getRequests().filter(r => r.method === 'GET' && /^\/notes\/[a-f0-9]{32}$/.test(r.path));
	assert.equal(noteByIdRequests.length, 2);
	assert.deepEqual(noteByIdRequests.map(r => r.path).sort(), [`/notes/${n1.id}`, `/notes/${n3.id}`]);

	// Verify include_descendants: false excludes grandchild.
	const shallow = await grep.grepNotes({
		pattern: 'match here',
		notebook_ids: [rootFolder.id],
		include_descendants: false,
	}, TEST_AUTH);
	assert.deepEqual(shallow.matches.map(m => m.note_id), [n1.id]);
});

test('encrypted, locked, trashed, and conflict notes excluded in unscoped scans; unavailable notebooks rejected', async t => {
	const { mock, grep } = await setupGrep(t);
	const activeFolder = mock.seedFolder({ id: hexId('d1'), title: 'Active' });
	const encFolder = mock.seedFolder({ id: hexId('d2'), title: 'EncFolder', encryption_applied: 1 });
	const trashedFolder = mock.seedFolder({ id: hexId('d3'), title: 'TrashedFolder', deleted_time: Date.now() });
	// Folder cycle must not hang descendant expansion.
	const cycA = mock.seedFolder({ id: hexId('d4'), parent_id: hexId('d5'), title: 'CycA' });
	const cycB = mock.seedFolder({ id: hexId('d5'), parent_id: cycA.id, title: 'CycB' });

	const good = mock.seedNote({ id: hexId('e1'), parent_id: activeFolder.id, title: 'Good', body: 'secret-word' });
	mock.seedNote({ id: hexId('e2'), parent_id: activeFolder.id, title: 'Enc', body: 'secret-word', encryption_applied: 1 });
	mock.seedNote({ id: hexId('e3'), parent_id: activeFolder.id, title: 'Locked', body: 'secret-word', is_locked: 1 });
	mock.seedNote({ id: hexId('e4'), parent_id: activeFolder.id, title: 'Trashed', body: 'secret-word', deleted_time: Date.now() });
	mock.seedNote({ id: hexId('e5'), parent_id: activeFolder.id, title: 'Conflict', body: 'secret-word', is_conflict: 1 });
	const cycNote = mock.seedNote({ id: hexId('e6'), parent_id: cycB.id, title: 'Cyclic', body: 'secret-word' });

	const unscoped = await grep.grepNotes({ pattern: 'secret-word' }, TEST_AUTH);
	assert.deepEqual(unscoped.matches.map(m => m.note_id), [good.id, cycNote.id]);

	for (const badFolderId of [hexId('d999'), encFolder.id, trashedFolder.id]) {
		await assert.rejects(
			() => grep.grepNotes({ pattern: 'secret-word', notebook_ids: [badFolderId] }, TEST_AUTH),
			err => err instanceof ServiceError && err.code === 'notebook_unavailable',
		);
	}

	const cyclicRes = await grep.grepNotes({ pattern: 'secret-word', notebook_ids: [cycA.id] }, TEST_AUTH);
	assert.deepEqual(cyclicRes.matches.map(m => m.note_id), [cycNote.id]);
});

test('empty explicit arrays return empty matches without scanning', async t => {
	const { mock, grep } = await setupGrep(t);
	mock.seedNote({ id: hexId('f1'), title: 'ShouldNotScan', body: 'match' });
	mock.clearRequests();

	assert.deepEqual(await grep.grepNotes({ pattern: 'match', note_ids: [] }, TEST_AUTH), { matches: [], hasMore: false });
	assert.deepEqual(await grep.grepNotes({ pattern: 'match', notebook_ids: [] }, TEST_AUTH), { matches: [], hasMore: false });
	assert.deepEqual(await grep.grepNotes({ pattern: 'match', note_ids: [], notebook_ids: [] }, TEST_AUTH), { matches: [], hasMore: false });
	assert.equal(mock.getRequests().length, 0);
});

test('regex worker supports AbortSignal cancellation, timeout budget, and concurrency pool', async t => {
	const { mock, grep } = await setupGrep(t, { regexTimeoutMs: 60 });
	mock.seedNote({
		id: hexId('f2'),
		title: 'ReDoS',
		body: `${'a'.repeat(30)}!`,
	});

	// Pre-aborted signal returns request_cancelled.
	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(
		() => grep.grepNotes({ pattern: 'a', mode: 'regex' }, TEST_AUTH, aborted.signal),
		err => err instanceof ServiceError && err.code === 'request_cancelled',
	);

	// Catastrophic backtracking hits regex_timeout and terminates worker cleanly.
	assert.equal(MAX_CONCURRENT_REGEX_WORKERS, 2);
	await assert.rejects(
		() => grep.grepNotes({ pattern: '^(a+)+$', mode: 'regex' }, TEST_AUTH),
		err => err instanceof ServiceError && err.code === 'regex_timeout',
	);

	// Subsequent regex calls still succeed after timeout freed the worker slot.
	mock.seedNote({ id: hexId('f3'), title: 'Normal', body: 'hello world' });
	const ok = await grep.grepNotes({ pattern: 'hello', mode: 'regex', note_ids: [hexId('f3')] }, TEST_AUTH);
	assert.equal(ok.matches.length, 1);
	assert.equal(ok.matches[0].note_id, hexId('f3'));
});
