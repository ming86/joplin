import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { analyzeRecords, deriveRecordMetrics, readRecords } from '../scripts/analyze-mcp-usage.mjs';

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL('../scripts/analyze-mcp-usage.mjs', import.meta.url));
const noteA = 'a'.repeat(32);
const noteB = 'b'.repeat(32);
const notebookId = 'c'.repeat(32);
const attachmentId = 'd'.repeat(32);

function makeTempDir(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'analyze-mcp-usage-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function rec(overrides = {}) {
	return {
		v: 1,
		ts: '2026-12-25T00:00:00.000Z',
		transport: 'http',
		httpStatus: 200,
		protocolVersion: '2025-11-25',
		rpcId: 1,
		method: 'tools/call',
		client: {
			key: 'Claude',
			oauthClientId: 'client-aaa111',
			oauthClientName: 'Claude',
			protocolName: null,
			protocolVersion: null,
			userAgent: 'Claude-User/1.0',
		},
		tool: 'read_note',
		elapsedMs: 50,
		outcome: 'ok',
		error: null,
		arguments: { id: noteA },
		result: { id: noteA, body: 'hi', has_more: false },
		responseBytes: 100,
		binaryBlocks: [],
		logTruncated: false,
		...overrides,
	};
}

test('deriveRecordMetrics handles all 6 collection keys, nested read_conflict has_more, truncation, and noteId scoping', () => {
	assert.deepEqual(deriveRecordMetrics(rec({ tool: 'list_notes', arguments: { notebook_id: notebookId }, result: { items: [{}, {}], hasMore: true } })), {
		resultCount: 2, hasMore: true, resultTruncated: false, noteId: null,
	});
	assert.deepEqual(deriveRecordMetrics(rec({ tool: 'search_notes', arguments: { query: 'x' }, result: { results: [{}], hasMore: false, truncated: true } })), {
		resultCount: 1, hasMore: false, resultTruncated: true, noteId: null,
	});
	assert.deepEqual(deriveRecordMetrics(rec({ tool: 'list_notebooks', arguments: {}, result: { notebooks: [{}, {}, {}] } })), {
		resultCount: 3, hasMore: null, resultTruncated: false, noteId: null,
	});
	assert.deepEqual(deriveRecordMetrics(rec({ tool: 'list_tags', arguments: {}, result: { tags: [{}] } })), {
		resultCount: 1, hasMore: null, resultTruncated: false, noteId: null,
	});
	assert.deepEqual(deriveRecordMetrics(rec({ tool: 'list_note_attachments', arguments: { note_id: noteA }, result: { attachments: [{}, {}] } })), {
		resultCount: 2, hasMore: null, resultTruncated: false, noteId: noteA,
	});
	assert.deepEqual(deriveRecordMetrics(rec({ tool: 'read_note', arguments: { id: noteA, outline: true }, result: { tags: ['work'], outline: [{}, {}, {}, {}] } })), {
		resultCount: 4, hasMore: null, resultTruncated: false, noteId: noteA,
	});
	assert.deepEqual(deriveRecordMetrics(rec({ tool: 'read_note', arguments: { id: noteA }, result: { id: noteA, body: 'hi', tags: ['work'], has_more: false } })), {
		resultCount: null, hasMore: false, resultTruncated: false, noteId: noteA,
	});
	assert.equal(deriveRecordMetrics(rec({ tool: 'get_storage_summary', arguments: {}, result: { notebooks: [{}] } })).resultCount, null);
	assert.equal(deriveRecordMetrics(rec({ tool: 'list_revisions', arguments: { note_ids: [noteA] }, result: { items: [{}] } })).noteId, noteA);
	assert.equal(deriveRecordMetrics(rec({ tool: 'list_revisions', arguments: { note_ids: [noteA, noteB] }, result: { items: [{}] } })).noteId, null);
	assert.deepEqual(deriveRecordMetrics(rec({
		tool: 'read_conflict',
		arguments: { id: noteB },
		result: {
			conflict: { id: noteB, status: 'available', note: { has_more: false } },
			original: { id: noteA, status: 'available', note: { has_more: true } },
		},
	})), {
		resultCount: null, hasMore: true, resultTruncated: false, noteId: null,
	});
	assert.equal(deriveRecordMetrics(rec({ tool: 'update_notebook', arguments: { id: notebookId, title: 'x' }, result: { id: notebookId } })).noteId, null);
	assert.equal(deriveRecordMetrics(rec({ tool: 'rename_tag', arguments: { id: notebookId, title: 'y' }, result: { id: notebookId } })).noteId, null);
	assert.equal(deriveRecordMetrics(rec({ tool: 'read_attachment', arguments: { id: attachmentId }, result: { id: attachmentId } })).noteId, null);
	assert.equal(deriveRecordMetrics(rec({ tool: 'create_note', arguments: { title: 'New', notebook_id: notebookId }, result: { id: noteA } })).noteId, noteA);
});

test('analyzeRecords detects collisions, unused tools, hotspots, retries, edit recovery, search-miss fallbacks, slicing, and pagination', () => {
	const clientOne = { key: 'Claude', oauthClientId: 'aaa111-first', oauthClientName: 'Claude', protocolName: null, protocolVersion: null, userAgent: null };
	const clientTwo = { key: 'Claude', oauthClientId: 'bbb222-second', oauthClientName: 'Claude', protocolName: null, protocolVersion: null, userAgent: null };

	const records = [
		rec({ ts: '2026-12-25T00:00:00Z', method: 'tools/list', tool: null, client: clientOne, arguments: {}, result: { toolCount: 5, toolNames: ['search_notes', 'grep_notes', 'read_note', 'update_note', 'list_trash'] } }),
		// Client 1: edit recovery loop (note_conflict -> read_note -> update_note) + slicing loop + pagination + search miss -> grep.
		rec({ ts: '2026-12-25T00:00:05Z', client: clientOne, tool: 'update_note', outcome: 'tool_error', error: { layer: 'tool', code: 'note_conflict', message: 'Conflict' }, arguments: { id: noteA, base_revision_id: '1'.repeat(32), body: 'v1' }, result: null, elapsedMs: 100, responseBytes: 150 }),
		rec({ ts: '2026-12-25T00:00:10Z', client: clientOne, tool: 'read_note', arguments: { id: noteA, max_chars: 100 }, result: { id: noteA, has_more: true }, elapsedMs: 40, responseBytes: 400 }),
		rec({ ts: '2026-12-25T00:00:12Z', client: clientOne, tool: 'read_note', arguments: { id: noteA, offset: 100, max_chars: 100 }, result: { id: noteA, has_more: false }, elapsedMs: 45, responseBytes: 380 }),
		rec({ ts: '2026-12-25T00:00:15Z', client: clientOne, tool: 'update_note', outcome: 'ok', arguments: { id: noteA, base_revision_id: '2'.repeat(32), body: 'v2' }, result: { id: noteA }, elapsedMs: 80, responseBytes: 200 }),
		rec({ ts: '2026-12-25T00:00:20Z', client: clientOne, tool: 'search_notes', arguments: { query: 'missing term' }, result: { results: [], hasMore: true }, elapsedMs: 30, responseBytes: 120 }),
		rec({ ts: '2026-12-25T00:00:25Z', client: clientOne, tool: 'search_notes', arguments: { query: 'missing term', page: 2 }, result: { results: [], hasMore: false }, elapsedMs: 35, responseBytes: 120 }),
		rec({ ts: '2026-12-25T00:00:28Z', client: clientOne, tool: 'grep_notes', arguments: { pattern: 'missing' }, result: { items: [{}], hasMore: false }, elapsedMs: 60, responseBytes: 250 }),
		// Client 2 shares display name "Claude" but has a distinct oauthClientId; calls an unknown tool.
		rec({ ts: '2026-12-25T00:00:08Z', client: clientTwo, tool: 'phantom_tool', outcome: 'rpc_error', error: { layer: 'rpc', code: -32602, message: 'Unknown or disabled tool' }, arguments: {}, result: null, elapsedMs: 5, responseBytes: 90 }),
		// Client 1 after >60s gap starts a new episode (logTruncated flagged separately from resultTruncated).
		rec({ ts: '2026-12-25T00:02:00Z', client: clientOne, tool: 'read_note', arguments: { id: noteB }, result: { id: noteB }, logTruncated: true, elapsedMs: 55, responseBytes: 900 }),
	];

	const report = analyzeRecords(records, { gapSec: 60, episodes: true });
	assert.equal(report.summary.catalogSource, 'tools/list');
	assert.deepEqual(report.summary.unusedTools, ['list_trash']);
	assert.equal(report.summary.logTruncatedCount, 1);
	assert.equal(report.summary.resultTruncatedCount, 0);

	// Colliding "Claude" names get disambiguated suffixes and stay in separate episodes.
	const labels = report.clientSummary.map(row => row.client);
	assert.ok(labels.some(l => l.startsWith('Claude#aaa111')));
	assert.ok(labels.some(l => l.startsWith('Claude#bbb222')));
	assert.equal(report.frictionTotals.episodes, 3);
	assert.equal(report.frictionTotals.directRetries, 1);
	assert.equal(report.frictionTotals.editRecoveryLoops, 1);
	assert.equal(report.frictionTotals.searchMissFallbacks, 2);
	assert.equal(report.frictionTotals.slicingLoops, 1);
	assert.equal(report.frictionTotals.paginationLoops, 1);

	const unknownHotspot = report.hotspots.find(h => h.unknownTool);
	assert.equal(unknownHotspot.tool, 'phantom_tool');
	assert.equal(unknownHotspot.count, 1);

	const firstClientEp = report.episodes.find(e => e.episodeClientId === 'aaa111-first' && e.callCount === 7);
	assert.deepEqual(firstClientEp.friction.retries[0].changedKeys.sort(), ['base_revision_id', 'body']);
	assert.equal(firstClientEp.friction.retries[0].succeeded, true);
	assert.equal(firstClientEp.friction.editRecoveries[0].noteId, noteA);
});

test('analyze-mcp-usage CLI reads rotated archives chronologically, skips corrupt trailing lines, and supports filters', async t => {
	const dir = makeTempDir(t);
	const base = path.join(dir, 'mcp-usage.jsonl');
	fs.writeFileSync(`${base}.2`, `${JSON.stringify(rec({ ts: '2026-12-24T00:00:00Z', tool: 'list_notes', arguments: {}, result: { items: [{}], hasMore: false } }))}\n`);
	fs.writeFileSync(`${base}.1`, `${JSON.stringify(rec({ ts: '2026-12-25T00:00:00Z', tool: 'read_note', arguments: { id: noteA, start_line: 1, end_line: 10 } }))}\n`);
	fs.writeFileSync(base, [
		JSON.stringify(rec({ ts: '2026-12-25T00:00:05Z', tool: 'read_note', arguments: { id: noteA, start_line: 11, end_line: 20 } })),
		'{corrupt trailing line',
		'',
	].join('\n'));

	const { stdout: jsonOut } = await execFileAsync(process.execPath, [scriptPath, '--json', '--episodes', '--since', '2026-12-24T12:00:00Z', base]);
	const report = JSON.parse(jsonOut);
	assert.equal(report.summary.filesRead.length, 3);
	assert.ok(report.summary.filesRead[0].endsWith('.2'));
	assert.ok(report.summary.filesRead[2].endsWith('mcp-usage.jsonl'));
	assert.equal(report.summary.malformedLines, 1);
	assert.equal(report.summary.totalRecords, 2);
	assert.equal(report.summary.catalogSource, 'runtime_catalog');
	assert.equal(report.frictionTotals.slicingLoops, 1);

	const { stdout: textOut } = await execFileAsync(process.execPath, [scriptPath, '--tool', 'read_note', '--episodes', base]);
	assert.match(textOut, /MCP Usage Summary/);
	assert.match(textOut, /slicing note=/);
	assert.match(textOut, /Episode Transcripts/);
});

test('readRecords filters by sinceMs and drops non-catalog result bodies while preserving derived metrics', async t => {
	const dir = makeTempDir(t);
	const logFile = path.join(dir, 'stream.jsonl');
	fs.writeFileSync(logFile, [
		JSON.stringify(rec({ ts: '2026-12-20T00:00:00Z', tool: 'read_note', result: { id: noteA, body: 'old-body', tags: ['t'] } })),
		JSON.stringify(rec({ ts: '2026-12-25T00:00:00Z', method: 'tools/list', tool: null, result: { toolCount: 2, toolNames: ['read_note', 'list_notes'] } })),
		JSON.stringify(rec({ ts: '2026-12-25T00:00:05Z', tool: 'read_note', arguments: { id: noteA, outline: true }, result: { body: 'x'.repeat(2000), tags: ['work'], outline: [{}, {}] } })),
		'',
	].join('\n'));

	const { records, malformedLines } = await readRecords([logFile], { sinceMs: Date.parse('2026-12-24T00:00:00Z') });
	assert.equal(malformedLines, 0);
	assert.equal(records.length, 2);
	assert.deepEqual(records[0].result, { toolNames: ['read_note', 'list_notes'] });
	assert.equal(records[1].result, null);
	assert.deepEqual(records[1].derived, { resultCount: 2, hasMore: null, resultTruncated: false, noteId: noteA });
});

test('buildClientLabels is order-independent for nameless legacy OAuth clients and editRecoveries stops on intervening update_note', () => {
	const legacyCallFirst = rec({
		ts: '2026-12-25T00:00:01Z',
		client: { key: 'oauth-legacy', oauthClientId: 'oauth-legacy', oauthClientName: null, protocolName: null, protocolVersion: null, userAgent: null },
		tool: 'update_note',
		outcome: 'tool_error',
		error: { layer: 'tool', code: 'note_conflict', message: 'Conflict' },
		arguments: { id: noteA, base_revision_id: '1'.repeat(32), body: 'v1' },
		result: null,
	});
	const interveningUpdate = rec({
		ts: '2026-12-25T00:00:02Z',
		client: { key: 'oauth-legacy', oauthClientId: 'oauth-legacy', oauthClientName: null, protocolName: null, protocolVersion: null, userAgent: null },
		tool: 'update_note',
		outcome: 'ok',
		arguments: { id: noteA, base_revision_id: '2'.repeat(32), body: 'v2' },
		result: { id: noteA },
	});
	const laterRead = rec({
		ts: '2026-12-25T00:00:03Z',
		client: { key: 'oauth-legacy', oauthClientId: 'oauth-legacy', oauthClientName: null, protocolName: null, protocolVersion: null, userAgent: null },
		tool: 'read_note',
		arguments: { id: noteA },
		result: { id: noteA },
	});
	const laterUpdate = rec({
		ts: '2026-12-25T00:00:04Z',
		client: { key: 'oauth-legacy', oauthClientId: 'oauth-legacy', oauthClientName: null, protocolName: null, protocolVersion: null, userAgent: null },
		tool: 'update_note',
		arguments: { id: noteA, base_revision_id: '3'.repeat(32), body: 'v3' },
		result: { id: noteA },
	});
	const legacyInit = rec({
		ts: '2026-12-25T00:00:05Z',
		method: 'initialize',
		tool: null,
		client: { key: 'Claude', oauthClientId: 'oauth-legacy', oauthClientName: null, protocolName: 'Claude', protocolVersion: '1.0', userAgent: null },
		arguments: null,
		result: { protocolVersion: '2025-11-25' },
	});
	const cleanCall = rec({
		ts: '2026-12-25T00:05:00Z',
		client: { key: 'oauth-legacy', oauthClientId: 'oauth-legacy', oauthClientName: null, protocolName: null, protocolVersion: null, userAgent: null },
		tool: 'read_note',
		arguments: { id: noteB },
		result: { id: noteB },
	});

	const frictionOnly = analyzeRecords([legacyCallFirst, interveningUpdate, laterRead, laterUpdate, legacyInit, cleanCall], { gapSec: 60, episodes: true });
	assert.equal(frictionOnly.clientSummary[0].client, 'Claude');
	assert.equal(frictionOnly.frictionTotals.editRecoveryLoops, 0);
	assert.equal(frictionOnly.episodes.length, 1, '--episodes returns only friction episodes');

	const allEps = analyzeRecords([legacyCallFirst, interveningUpdate, laterRead, laterUpdate, legacyInit, cleanCall], { gapSec: 60, allEpisodes: true });
	assert.equal(allEps.episodes.length, 2, '--all-episodes returns both friction and clean episodes');
});
