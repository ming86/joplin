import test from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopClient } from '../src/desktop/client.mjs';
import { ServiceError } from '../src/errors.mjs';
import {
	bodyLineCount,
	bodyMetadata,
	makePreview,
	makeSnippet,
	noteOutline,
	resolveNoteSection,
	searchSection,
	sliceBodyLines,
	sliceUtf16,
} from '../src/domain/markdown.mjs';
import {
	createNotesDomain,
	isEligibleNote,
	noteFingerprint,
} from '../src/domain/notes.mjs';
import { createMockDesktop } from './helpers/mock-desktop.mjs';

const AUTH = { token: 'test-desktop-token' };

function makeNotesFixture(mock) {
	const desktop = createDesktopClient({ baseUrl: mock.url });
	const notes = createNotesDomain(desktop);
	return { desktop, notes };
}

function assertServiceError(error, code, outcomeUnknown = false) {
	assert.ok(error instanceof ServiceError, `expected ServiceError, got ${error}`);
	assert.equal(error.code, code);
	assert.equal(error.outcomeUnknown, outcomeUnknown);
	return true;
}

test('markdown helpers handle line counts, UTF-16 surrogate pairs, line slices, outline, sections, snippets', () => {
	assert.equal(bodyLineCount(''), 1);
	assert.equal(bodyLineCount('a\r\nb\nc\rd\n'), 5);

	const meta = bodyMetadata('hi 🚀\n');
	assert.equal(meta.body_length, 6);
	assert.equal(meta.body_size_bytes, 8);
	assert.equal(meta.body_total_line_count, 2);
	assert.match(meta.body_sha256, /^[a-f0-9]{64}$/);

	// Surrogate pair '🚀' spans offsets 3..5; slicing maxChars=1 at offset 3 must not split it.
	const slice = sliceUtf16('abc🚀def', 3, 1);
	assert.equal(slice.body, '🚀');
	assert.equal(slice.body_offset, 3);
	assert.equal(slice.body_returned_chars, 2);
	assert.equal(slice.has_more, true);
	assert.equal(slice.next_offset, 5);

	// Preview never splits a surrogate pair at the boundary.
	const preview = makePreview('ab🚀cd', 3);
	assert.equal(preview.preview, 'ab');
	assert.equal(preview.bodyTruncated, true);

	// Line slicing preserves CRLF/LF separators and returns null bounds past EOF.
	const linesText = 'l1\r\nl2\nl3';
	assert.deepEqual(sliceBodyLines(linesText, { startLine: 1, endLine: 2 }), {
		body: 'l1\r\nl2\n',
		body_offset: 0,
		body_returned_chars: 7,
		body_start_line: 1,
		body_end_line: 2,
		has_more: true,
		next_offset: 7,
	});
	assert.deepEqual(sliceBodyLines(linesText, { startLine: 9 }), {
		body: '',
		body_offset: linesText.length,
		body_returned_chars: 0,
		body_start_line: null,
		body_end_line: null,
		has_more: false,
		next_offset: null,
	});

	// Outline and section lookup match path or exact heading and report not_found / ambiguous.
	const doc = 'Intro\n# Alpha\nBody A\n## Details\nDeep text\n# Beta\n## Details\nOther\n';
	const outline = noteOutline(doc);
	assert.equal(outline[0].path, '0');
	assert.equal(outline[1].path, '1');
	assert.equal(outline[1].heading, 'Alpha');
	assert.equal(resolveNoteSection(doc, 'alpha').path, '1');
	assert.equal(resolveNoteSection(doc, '2.1').heading, 'Details');
	assert.throws(() => resolveNoteSection(doc, 'Details'), e => assertServiceError(e, 'note_section_ambiguous'));
	assert.throws(() => resolveNoteSection(doc, 'Missing'), e => assertServiceError(e, 'note_section_not_found'));

	assert.deepEqual(searchSection({ body: doc, markup_language: 1 }, 'Deep text'), {
		section: '1.1',
		section_heading: 'Details',
	});
	assert.deepEqual(searchSection({ body: doc, markup_language: 2 }, 'Deep text'), {});
	assert.deepEqual(searchSection({ body: doc, markup_language: 1 }, '-excluded tag:work'), {});
	assert.match(makeSnippet(doc, 'Deep text', 40), /Deep text/);
});

test('listNotes preserves exact page/limit without skipping items and filters folder conflicts', async () => {
	const mock = await createMockDesktop();
	try {
		const { notes } = makeNotesFixture(mock);
		const folder = mock.seedFolder({ title: 'Work' });
		const seededIds = ['00000000000000000000000000000001', '00000000000000000000000000000002', '00000000000000000000000000000003'];
		for (const [i, id] of seededIds.entries()) {
			mock.seedNote({ id, parent_id: folder.id, title: `Note ${i + 1}`, body: `Body ${i + 1}` });
		}
		mock.seedNote({ id: '00000000000000000000000000000004', parent_id: folder.id, title: 'Conflict', is_conflict: 1 });

		const page1 = await notes.listNotes({ notebookId: folder.id, page: 1, limit: 2 }, AUTH);
		const page2 = await notes.listNotes({ notebookId: folder.id, page: 2, limit: 2 }, AUTH);
		assert.deepEqual(page1.notes.map(n => n.id), [seededIds[0], seededIds[1]]);
		assert.equal(page1.hasMore, true);
		assert.deepEqual(page2.notes.map(n => n.id), [seededIds[2]]);
		assert.equal(page2.hasMore, true);
		assert.equal(page1.notes[0].notebook_id, folder.id);
		assert.equal(page1.notes[0].body_truncated, false);

		// Confirm upstream received exact limit=2 rather than limit+1.
		const listRequests = mock.state.requests.filter(r => r.path === `/folders/${folder.id}/notes`);
		assert.equal(listRequests[0].query.limit, '2');
		assert.equal(listRequests[1].query.limit, '2');
		assert.equal(listRequests[0].query.order_by, 'id');
		assert.equal(listRequests[0].query.order_dir, 'ASC');

		const rootNote = mock.seedNote({ title: 'Root Note', parent_id: '' });
		const allPage = await notes.listNotes({ page: 1, limit: 20 }, AUTH);
		const rootRow = allPage.notes.find(n => n.id === rootNote.id);
		assert.equal(rootRow.notebook_id, null);

		const trashedFolder = mock.seedFolder({ title: 'Gone', deleted_time: Date.now() });
		await assert.rejects(
			() => notes.listNotes({ notebookId: trashedFolder.id }, AUTH),
			e => assertServiceError(e, 'notebook_unavailable'),
		);
	} finally {
		await mock.close();
	}
});

test('searchNotes rejects blank query, filters locked/encrypted /query results, and attaches snippets/sections', async () => {
	const mock = await createMockDesktop({ legacy3x: true });
	try {
		const { notes } = makeNotesFixture(mock);
		const folder = mock.seedFolder({ title: 'Docs' });
		const good = mock.seedNote({
			parent_id: folder.id,
			title: 'Architecture',
			body: '# Overview\nIntro\n## Sync\nNeedle appears here in markdown.\n',
			markup_language: 1,
		});
		mock.seedNote({ parent_id: folder.id, title: 'Locked', body: 'Needle secret', is_locked: 1 });
		mock.seedNote({ parent_id: folder.id, title: 'Encrypted', body: 'Needle cipher', encryption_applied: 1 });
		mock.seedNote({ parent_id: folder.id, title: 'Conflict', body: 'Needle dup', is_conflict: 1 });

		await assert.rejects(() => notes.searchNotes({ query: '   ' }, AUTH), e => assertServiceError(e, 'invalid_query'));

		const result = await notes.searchNotes({ query: 'Needle', page: 1, limit: 20 }, AUTH);
		assert.equal(result.results.length, 1);
		assert.equal(result.results[0].id, good.id);
		assert.equal(result.results[0].notebook_id, folder.id);
		assert.equal(result.results[0].section, '1.1');
		assert.equal(result.results[0].section_heading, 'Sync');
		assert.match(result.results[0].snippet, /Needle/);
		assert.equal(result.hasMore, false);
	} finally {
		await mock.close();
	}
});

test('semanticSearchNotes normalizes empty notebook_id to null, filters ineligible notes, and recomputes total', async () => {
	const mock = await createMockDesktop();
	try {
		const { notes } = makeNotesFixture(mock);
		const eligible = mock.seedNote({ title: 'Visible', parent_id: '', body: 'ok' });
		const locked = mock.seedNote({ title: 'Locked', body: 'hidden', is_locked: 1 });
		const trashed = mock.seedNote({ title: 'Trashed', body: 'gone', deleted_time: Date.now() });
		const encrypted = mock.seedNote({ title: 'Encrypted', body: 'cipher', encryption_applied: 1 });
		const conflict = mock.seedNote({ title: 'Conflict', body: 'dup', is_conflict: 1 });
		const missingId = 'ffffffffffffffffffffffffffffffff';

		mock.setMcpState({
			semanticResults: [
				{ note_id: eligible.id, title: 'Visible', notebook_id: '', chunk_index: 0, chunk_text: 'ok', score: 0.92 },
				{ note_id: locked.id, title: 'Locked', notebook_id: '', chunk_index: 0, chunk_text: 'hidden', score: 0.91 },
				{ note_id: trashed.id, title: 'Trashed', notebook_id: '', chunk_index: 0, chunk_text: 'gone', score: 0.9 },
				{ note_id: encrypted.id, title: 'Encrypted', notebook_id: '', chunk_index: 0, chunk_text: 'cipher', score: 0.89 },
				{ note_id: conflict.id, title: 'Conflict', notebook_id: '', chunk_index: 0, chunk_text: 'dup', score: 0.88 },
				{ note_id: missingId, title: 'Missing', notebook_id: '', chunk_index: 0, chunk_text: 'ghost', score: 0.87 },
			],
		});

		await assert.rejects(() => notes.semanticSearchNotes({ query: '' }, AUTH), e => assertServiceError(e, 'invalid_query'));
		await assert.rejects(
			() => notes.semanticSearchNotes({
				query: 'topic',
				notebookId: '11111111111111111111111111111111',
				tagId: '22222222222222222222222222222222',
			}, AUTH),
			e => assertServiceError(e, 'invalid_tool_arguments'),
		);

		const res = await notes.semanticSearchNotes({ query: 'topic' }, AUTH);
		assert.equal(res.total, 1);
		assert.equal(res.results.length, 1);
		assert.equal(res.results[0].note_id, eligible.id);
		assert.equal(res.results[0].notebook_id, null);
	} finally {
		await mock.close();
	}
});

test('readNote returns metadata, readable tags, notebook_title, fingerprint, and rejects ineligible notes', async () => {
	const mock = await createMockDesktop();
	try {
		const { notes } = makeNotesFixture(mock);
		const folder = mock.seedFolder({ title: 'Journal' });
		const note = mock.seedNote({
			parent_id: folder.id,
			title: 'Day 1',
			body: '# Entry\nHello 🌍\n',
			source_url: 'https://example.com',
		});
		const tagOk = mock.seedTag({ title: 'daily' });
		const tagEnc = mock.seedTag({ title: 'secret', encryption_applied: 1 });
		mock.attachTag(tagOk.id, note.id);
		mock.attachTag(tagEnc.id, note.id);

		const result = await notes.readNote({ id: note.id }, AUTH);
		assert.equal(result.notebook_id, folder.id);
		assert.equal(result.notebook_title, 'Journal');
		assert.deepEqual(result.tags, ['daily']);
		assert.equal(result.note_fingerprint, noteFingerprint(note));
		assert.match(result.note_fingerprint, /^v1:[a-f0-9]{64}$/);
		assert.equal(isEligibleNote(result.note), true);

		const locked = mock.seedNote({ parent_id: folder.id, title: 'Locked', is_locked: 1 });
		await assert.rejects(() => notes.readNote({ id: locked.id }, AUTH), e => assertServiceError(e, 'note_unavailable'));
		await assert.rejects(
			() => notes.readNote({ id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, AUTH),
			e => assertServiceError(e, 'note_unavailable'),
		);
	} finally {
		await mock.close();
	}
});

test('createNote uses two-step write (external image untouched), pre-validates NUL, and matches readNote fingerprint on empty body', async () => {
	const mock = await createMockDesktop();
	try {
		const { notes } = makeNotesFixture(mock);
		const folder = mock.seedFolder({ title: 'Inbox' });

		// Pre-validation stops invalid body before creating an orphan empty note.
		await assert.rejects(
			() => notes.createNote({ title: 'Bad Body', notebookId: folder.id, body: 'abc\0def' }, AUTH),
			e => assertServiceError(e, 'validation_error'),
		);
		assert.equal(mock.state.notes.size, 0);

		// External image URL is sent only in step 2 PUT, never in step 1 POST /notes.
		const created = await notes.createNote({
			title: 'With Image 中文',
			notebookId: folder.id,
			body: '![pic](https://example.com/a.png)\n',
		}, AUTH);
		const postReq = mock.state.requests.find(r => r.method === 'POST' && r.path === '/notes');
		const putReq = mock.state.requests.find(r => r.method === 'PUT' && r.path === `/notes/${created.id}`);
		assert.equal(postReq.hasExternalImageUrl, false);
		assert.equal(postReq.body.body, '');
		assert.ok(putReq);
		assert.equal(putReq.body.body, '![pic](https://example.com/a.png)\n');
		assert.equal(created.body_total_line_count, 2);

		// Empty body skips step 2 and produces the exact same fingerprint as readNote.
		const putCountBefore = mock.state.requests.filter(r => r.method === 'PUT').length;
		const emptyCreated = await notes.createNote({
			title: 'Empty',
			notebookId: folder.id,
			body: '',
		}, AUTH);
		const putCountAfter = mock.state.requests.filter(r => r.method === 'PUT').length;
		assert.equal(putCountAfter, putCountBefore);
		const readBack = await notes.readNote({ id: emptyCreated.id }, AUTH);
		assert.equal(emptyCreated.note_fingerprint, readBack.note_fingerprint);

		// Step 2 failure after step 1 commits returns write_outcome_unknown.
		const failingDesktop = createDesktopClient({
			baseUrl: mock.url,
			fetchImpl: async (url, init) => {
				if (init?.method === 'PUT' && String(url).includes('/notes/')) {
					return new Response(JSON.stringify({ error: 'Internal Server Error: Validation error: boom' }), {
						status: 500,
						headers: { 'Content-Type': 'application/json' },
					});
				}
				return fetch(url, init);
			},
		});
		const failingNotes = createNotesDomain(failingDesktop);
		await assert.rejects(
			() => failingNotes.createNote({ title: 'Half Written', notebookId: folder.id, body: 'content' }, AUTH),
			e => assertServiceError(e, 'write_outcome_unknown', true),
		);
	} finally {
		await mock.close();
	}
});

test('updateNote enforces fingerprint conflict, body_patch, replace_text, is_todo reset, share_id propagation, no-op skip, and read-only mapping', async () => {
	const mock = await createMockDesktop();
	try {
		const { notes } = makeNotesFixture(mock);
		const localFolder = mock.seedFolder({ title: 'Local', share_id: '' });
		const sharedFolder = mock.seedFolder({ title: 'Shared', share_id: 'share-123' });
		const readOnlyFolder = mock.seedFolder({ title: 'ReadOnly', readOnly: true });

		const note = mock.seedNote({
			parent_id: localFolder.id,
			title: 'Plan',
			body: 'Line 1\nLine 2\nLine 3\n',
			is_todo: 1,
			todo_due: 1000,
			todo_completed: 2000,
		});
		const initialFp = (await notes.readNote({ id: note.id }, AUTH)).note_fingerprint;

		// Multiple body modes rejected before network I/O.
		await assert.rejects(
			() => notes.updateNote({ id: note.id, baseFingerprint: initialFp, body: 'x', bodyPatch: '@@\n-a\n+b' }, AUTH),
			e => assertServiceError(e, 'note_body_mode_conflict'),
		);

		// Wrong fingerprint -> note_conflict without PUT.
		await assert.rejects(
			() => notes.updateNote({ id: note.id, baseFingerprint: 'v1:' + '0'.repeat(64), title: 'New' }, AUTH),
			e => assertServiceError(e, 'note_conflict'),
		);

		// No-op skips PUT completely.
		const putsBeforeNoop = mock.state.requests.filter(r => r.method === 'PUT' && r.path === `/notes/${note.id}`).length;
		const noopRes = await notes.updateNote({ id: note.id, baseFingerprint: initialFp, title: 'Plan' }, AUTH);
		const putsAfterNoop = mock.state.requests.filter(r => r.method === 'PUT' && r.path === `/notes/${note.id}`).length;
		assert.equal(noopRes.changed, false);
		assert.equal(noopRes.note_fingerprint, initialFp);
		assert.equal(putsAfterNoop, putsBeforeNoop);

		// body_patch updates body and returns measurements.
		const patched = await notes.updateNote({
			id: note.id,
			baseFingerprint: initialFp,
			bodyPatch: '@@\n Line 1\n-Line 2\n+LINE TWO\n',
		}, AUTH);
		assert.equal(patched.changed, true);
		assert.equal(patched.body_total_line_count, 4);
		assert.equal(mock.state.notes.get(note.id).body, 'Line 1\nLINE TWO\nLine 3\n');

		// replace_text enforces not-found / ambiguous and succeeds on unique match.
		await assert.rejects(
			() => notes.updateNote({ id: note.id, baseFingerprint: patched.note_fingerprint, replaceText: { find: 'missing', replace: 'x' } }, AUTH),
			e => assertServiceError(e, 'replace_text_not_found'),
		);
		await assert.rejects(
			() => notes.updateNote({ id: note.id, baseFingerprint: patched.note_fingerprint, replaceText: { find: 'Line', replace: 'x' } }, AUTH),
			e => assertServiceError(e, 'replace_text_ambiguous'),
		);
		const replaced = await notes.updateNote({
			id: note.id,
			baseFingerprint: patched.note_fingerprint,
			replaceText: { find: 'LINE TWO', replace: 'Line Two' },
		}, AUTH);
		assert.equal(replaced.changed, true);

		// is_todo toggle resets todo_due and todo_completed unless explicitly supplied.
		const toggled = await notes.updateNote({
			id: note.id,
			baseFingerprint: replaced.note_fingerprint,
			isTodo: false,
		}, AUTH);
		assert.equal(toggled.changed, true);
		assert.equal(mock.state.notes.get(note.id).is_todo, 0);
		assert.equal(mock.state.notes.get(note.id).todo_due, 0);
		assert.equal(mock.state.notes.get(note.id).todo_completed, 0);

		// Explicit todoDue/todoCompleted override the type-toggle reset.
		const toggledBack = await notes.updateNote({
			id: note.id,
			baseFingerprint: toggled.note_fingerprint,
			isTodo: true,
			todoDue: 5000,
			todoCompleted: true,
		}, AUTH);
		assert.equal(toggledBack.changed, true);
		assert.equal(mock.state.notes.get(note.id).is_todo, 1);
		assert.equal(mock.state.notes.get(note.id).todo_due, 5000);
		assert.ok(mock.state.notes.get(note.id).todo_completed > 0);

		// Moving notebook propagates share_id in PUT payload.
		const moved = await notes.updateNote({
			id: note.id,
			baseFingerprint: toggledBack.note_fingerprint,
			notebookId: sharedFolder.id,
		}, AUTH);
		assert.equal(moved.changed, true);
		const movePut = mock.state.requests.filter(r => r.method === 'PUT' && r.path === `/notes/${note.id}`).at(-1);
		assert.equal(movePut.body.parent_id, sharedFolder.id);
		assert.equal(movePut.body.share_id, 'share-123');

		// Clearing title to "" is allowed on updateNote (matching Desktop /notes PUT).
		const clearedTitle = await notes.updateNote({
			id: note.id,
			baseFingerprint: moved.note_fingerprint,
			title: '',
		}, AUTH);
		assert.equal(clearedTitle.changed, true);
		assert.equal(mock.state.notes.get(note.id).title, '');

		// Read-only share rejection maps to note_read_only with outcomeUnknown: false.
		const roNote = mock.seedNote({ parent_id: readOnlyFolder.id, title: 'Locked Share', share_id: 'ro-share' });
		const roFp = (await notes.readNote({ id: roNote.id }, AUTH)).note_fingerprint;
		await assert.rejects(
			() => notes.updateNote({ id: roNote.id, baseFingerprint: roFp, title: 'Attempt' }, AUTH),
			e => assertServiceError(e, 'note_read_only', false),
		);
	} finally {
		await mock.close();
	}
});
