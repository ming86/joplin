#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { createTools } from '../src/mcp/tools.mjs';

/** List/search/grep/history/trash/conflict tools whose primary collection is `items` or `results`. */
const ITEMS_OR_RESULTS_TOOLS = new Set([
	'list_notes', 'search_notes', 'semantic_search_notes', 'grep_notes',
	'list_revisions', 'list_trash', 'list_conflicts', 'list_attachment_notes',
]);
/** Tools whose `args.id` identifies a note rather than a notebook, tag, attachment, or conflict. */
const NOTE_ID_ARG_TOOLS = new Set(['read_note', 'update_note', 'move_note_to_trash', 'restore_note']);
/** Tools whose `args.note_id` identifies a note. */
const NOTE_ID_SNAKE_TOOLS = new Set([
	'manage_tags', 'read_note_revision', 'compare_note_revisions', 'list_note_attachments',
]);
/** Paginated discovery tools checked for multi-page loops. */
const PAGINATED_TOOLS = new Set([
	'list_notes', 'search_notes', 'grep_notes', 'list_revisions',
	'list_trash', 'list_conflicts', 'list_attachment_notes',
]);
/** Search tools checked for zero-result fallbacks. */
const SEARCH_MISS_TOOLS = new Set(['search_notes', 'semantic_search_notes']);
/** Fallback tools considered after a zero-result search call. */
const SEARCH_FALLBACK_TOOLS = new Set(['grep_notes', 'search_notes', 'semantic_search_notes', 'list_notes']);
/** Numbered archive suffixes ordered chronologically oldest-to-newest before the active file. */
const ARCHIVE_SUFFIXES = ['.3', '.2', '.1', ''];

/** Check whether a value is a plain JSON object rather than null or an array. */
function isRecord(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Print concise CLI usage instructions. */
function usage() {
	console.log(`Usage: analyze-mcp-usage.mjs [options] <usage-log.jsonl> [more-logs...]

Options:
  --client <key-or-id>   Filter by client key, oauthClientId, name, or disambiguated label
  --tool <name>          Filter by MCP tool name
  --since <iso|duration> Filter records since an ISO timestamp or duration (e.g. 30m, 24h, 7d)
  --gap-sec <seconds>    Idle gap separating episodes (default: 60)
  --episodes             Include transcripts for friction episodes
  --all-episodes         Include transcripts for all episodes
  --json                 Emit machine-readable JSON
  -h, --help             Show this help message`);
}

/** Parse an ISO timestamp or relative duration (Ns, Nm, Nh, Nd, Nw) into epoch ms. */
function parseSince(raw, nowMs = Date.now()) {
	const duration = /^([0-9]+)([smhdw])$/.exec(raw);
	if (duration) {
		const amount = Number(duration[1]);
		const unitMs = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[duration[2]];
		return nowMs - amount * unitMs;
	}
	const parsed = Date.parse(raw);
	if (!Number.isFinite(parsed)) throw new Error(`Invalid --since value: ${raw}`);
	return parsed;
}

/** Parse CLI flags and positional log paths. */
function parseArgs(argv) {
	const options = {
		client: null,
		tool: null,
		sinceMs: null,
		gapSec: 60,
		episodes: false,
		allEpisodes: false,
		json: false,
		help: false,
		files: [],
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '-h' || arg === '--help') {
			options.help = true;
		} else if (arg === '--episodes') {
			options.episodes = true;
		} else if (arg === '--all-episodes') {
			options.allEpisodes = true;
		} else if (arg === '--json') {
			options.json = true;
		} else if (arg === '--client' || arg === '--tool' || arg === '--since' || arg === '--gap-sec') {
			const value = argv[++i];
			if (value === undefined) throw new Error(`Missing value for ${arg}`);
			if (arg === '--client') options.client = value;
			else if (arg === '--tool') options.tool = value;
			else if (arg === '--since') options.sinceMs = parseSince(value);
			else {
				const gap = Number(value);
				if (!Number.isFinite(gap) || gap <= 0) throw new Error(`Invalid --gap-sec value: ${value}`);
				options.gapSec = gap;
			}
		} else if (arg.startsWith('-')) {
			throw new Error(`Unknown option: ${arg}`);
		} else {
			options.files.push(arg);
		}
	}
	return options;
}

/** Expand active log paths into existing rotated archives in chronological order. */
function expandLogFiles(inputs) {
	const seen = new Set();
	const resolved = [];
	for (const input of inputs) {
		const candidates = /\.[123]$/.test(input)
			? [input]
			: ARCHIVE_SUFFIXES.map(suffix => `${input}${suffix}`);
		let foundAny = false;
		for (const candidate of candidates) {
			if (seen.has(candidate)) {
				foundAny = true;
				continue;
			}
			if (fs.existsSync(candidate)) {
				seen.add(candidate);
				resolved.push(candidate);
				foundAny = true;
			}
		}
		if (!foundAny) throw new Error(`No log files found for path: ${input}`);
	}
	return resolved;
}

/** Return the full runtime tool catalog as fallback when no tools/list record is present. */
function fallbackCatalogToolNames() {
	const catalog = createTools({}, { allowWrites: true, allowAttachmentWrites: true, semanticEnabled: true });
	return catalog.list().map(tool => tool.name);
}

/** Derive collection size, pagination flags, truncation state, and target note ID offline. */
export function deriveRecordMetrics(record) {
	const res = isRecord(record.result) ? record.result : null;
	const args = isRecord(record.arguments) ? record.arguments : null;

	let resultCount = null;
	if (res) {
		if (record.tool === 'read_note') resultCount = Array.isArray(res.outline) ? res.outline.length : null;
		else if (record.tool === 'list_tags') resultCount = Array.isArray(res.tags) ? res.tags.length : null;
		else if (record.tool === 'list_notebooks') resultCount = Array.isArray(res.notebooks) ? res.notebooks.length : null;
		else if (record.tool === 'list_note_attachments') resultCount = Array.isArray(res.attachments) ? res.attachments.length : null;
		else if (record.tool === 'get_storage_summary') resultCount = null;
		else if (ITEMS_OR_RESULTS_TOOLS.has(record.tool)) {
			if (Array.isArray(res.items)) resultCount = res.items.length;
			else if (Array.isArray(res.results)) resultCount = res.results.length;
		}
	}

	let hasMore = null;
	if (res) {
		if (typeof res.hasMore === 'boolean') hasMore = res.hasMore;
		else if (typeof res.has_more === 'boolean') hasMore = res.has_more;
		else if (record.tool === 'read_conflict') {
			const conflictHasMore = res.conflict?.note?.has_more;
			const originalHasMore = res.original?.note?.has_more;
			if (typeof conflictHasMore === 'boolean' || typeof originalHasMore === 'boolean') {
				hasMore = conflictHasMore === true || originalHasMore === true;
			}
		}
	}

	const resultTruncated = res?.truncated === true;

	let noteId = null;
	if (NOTE_ID_ARG_TOOLS.has(record.tool) && typeof args?.id === 'string') {
		noteId = args.id;
	} else if (NOTE_ID_SNAKE_TOOLS.has(record.tool) && typeof args?.note_id === 'string') {
		noteId = args.note_id;
	} else if (record.tool === 'list_revisions' && Array.isArray(args?.note_ids) && args.note_ids.length === 1 && typeof args.note_ids[0] === 'string') {
		noteId = args.note_ids[0];
	} else if (record.tool === 'create_note' && typeof res?.id === 'string') {
		noteId = res.id;
	}

	return { resultCount, hasMore, resultTruncated, noteId };
}

/** Compute nearest-rank percentile on a numeric array. */
function percentile(values, p) {
	if (!values.length) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const index = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
	return sorted[index];
}

/** Shorten long values when rendering compact previews in reports. */
function previewValue(value, maxChars = 140) {
	let text;
	try { text = typeof value === 'string' ? value : JSON.stringify(value); }
	catch { text = String(value); }
	if (text === undefined) return 'undefined';
	return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/** Build a stable canonical string for argument equality checks. */
function canonical(value) {
	try { return JSON.stringify(value); } catch { return String(value); }
}

/** Diff two argument objects and return changed keys with compact old/new previews. */
function diffArguments(prevArgs, nextArgs) {
	const a = isRecord(prevArgs) ? prevArgs : {};
	const b = isRecord(nextArgs) ? nextArgs : {};
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	const changedKeys = [];
	const changedValues = {};
	for (const key of keys) {
		const hasA = Object.hasOwn(a, key);
		const hasB = Object.hasOwn(b, key);
		if (hasA !== hasB || canonical(a[key]) !== canonical(b[key])) {
			changedKeys.push(key);
			changedValues[key] = {
				from: hasA ? previewValue(a[key], 80) : undefined,
				to: hasB ? previewValue(b[key], 80) : undefined,
			};
		}
	}
	return { changedKeys, changedValues };
}

/** Return the highest-priority attribution label available on one record. */
function clientLabelCandidate(rec) {
	const client = rec.client;
	if (client?.oauthClientName) return { priority: 5, value: client.oauthClientName };
	if (client?.protocolName) return { priority: 4, value: client.protocolName };
	if (client?.oauthClientId) return { priority: 3, value: client.oauthClientId };
	if (client?.userAgent) return { priority: 2, value: client.userAgent };
	return { priority: 1, value: client?.key ?? rec.transport ?? 'unknown' };
}

/** Resolve one canonical label per client ID and disambiguate colliding display names. */
function buildClientLabels(records) {
	const bestByEpisodeId = new Map();
	for (const rec of records) {
		const baseKey = rec.client?.key ?? rec.transport ?? 'unknown';
		const episodeId = rec.client?.oauthClientId || baseKey;
		const candidate = clientLabelCandidate(rec);
		const current = bestByEpisodeId.get(episodeId);
		if (!current || candidate.priority > current.priority) {
			bestByEpisodeId.set(episodeId, candidate);
		}
	}
	const groupByKey = new Map();
	for (const [episodeId, { value: baseKey }] of bestByEpisodeId) {
		if (!groupByKey.has(baseKey)) groupByKey.set(baseKey, new Set());
		groupByKey.get(baseKey).add(episodeId);
	}
	const labelByEpisodeId = new Map();
	for (const [baseKey, ids] of groupByKey) {
		if (ids.size === 1) {
			const [onlyId] = ids;
			labelByEpisodeId.set(onlyId, baseKey);
			continue;
		}
		// Grow the ID suffix length until every colliding client label is unique.
		let width = 6;
		while (width <= 64) {
			const candidateLabels = new Set();
			for (const id of ids) candidateLabels.add(`${baseKey}#${id.slice(0, width)}`);
			if (candidateLabels.size === ids.size) break;
			width += 2;
		}
		for (const id of ids) {
			labelByEpisodeId.set(id, `${baseKey}#${id.slice(0, width)}`);
		}
	}
	return labelByEpisodeId;
}

/** Check whether an error code belongs to update_note edit-recovery patterns. */
function isEditRecoveryError(code) {
	return typeof code === 'string' && (
		code === 'note_conflict'
		|| code === 'validation_error'
		|| code.startsWith('note_patch_')
		|| code.startsWith('replace_text_')
	);
}

/** Detect retries, edit-recovery loops, search-miss fallbacks, slicing, and pagination within one episode. */
function detectEpisodeFriction(calls) {
	const retries = [];
	const editRecoveries = [];
	const searchMissFallbacks = [];
	const slicingLoops = [];
	const paginationLoops = [];

	// Direct retries: failed tool call followed by the next call to the same tool.
	for (let i = 0; i < calls.length; i++) {
		const current = calls[i];
		if (!current.tool || (current.outcome !== 'tool_error' && current.outcome !== 'rpc_error')) continue;
		for (let j = i + 1; j < calls.length; j++) {
			if (calls[j].tool !== current.tool) continue;
			const { changedKeys, changedValues } = diffArguments(current.arguments, calls[j].arguments);
			retries.push({
				tool: current.tool,
				errorCode: current.error?.code ?? null,
				indices: [i, j],
				changedKeys,
				changedValues,
				succeeded: calls[j].outcome === 'ok',
			});
			break;
		}
	}

	// Edit recovery loops: failed update_note -> read_note -> update_note on the same noteId.
	for (let i = 0; i < calls.length; i++) {
		const fail = calls[i];
		if (fail.tool !== 'update_note' || fail.outcome !== 'tool_error' || !fail.derived.noteId) continue;
		if (!isEditRecoveryError(fail.error?.code)) continue;
		const targetId = fail.derived.noteId;
		let readIdx = -1;
		for (let j = i + 1; j < calls.length; j++) {
			if (calls[j].tool === 'update_note' && calls[j].derived.noteId === targetId) break;
			if (calls[j].tool === 'read_note' && calls[j].derived.noteId === targetId) {
				readIdx = j;
				break;
			}
		}
		if (readIdx < 0) continue;
		for (let k = readIdx + 1; k < calls.length; k++) {
			if (calls[k].tool === 'update_note' && calls[k].derived.noteId === targetId) {
				editRecoveries.push({
					noteId: targetId,
					errorCode: fail.error.code,
					indices: [i, readIdx, k],
					succeeded: calls[k].outcome === 'ok',
				});
				break;
			}
		}
	}

	// Search-miss fallbacks: 0-result search_notes or semantic_search_notes -> grep_notes / search / list_notes.
	for (let i = 0; i < calls.length; i++) {
		const miss = calls[i];
		if (!SEARCH_MISS_TOOLS.has(miss.tool) || miss.outcome !== 'ok' || miss.derived.resultCount !== 0) continue;
		for (let j = i + 1; j < calls.length; j++) {
			const next = calls[j];
			if (!SEARCH_FALLBACK_TOOLS.has(next.tool)) continue;
			searchMissFallbacks.push({
				fromTool: miss.tool,
				fromQuery: isRecord(miss.arguments) ? miss.arguments.query ?? null : null,
				toTool: next.tool,
				toQuery: isRecord(next.arguments) ? (next.arguments.query ?? next.arguments.pattern ?? null) : null,
				indices: [i, j],
				nextResultCount: next.derived.resultCount,
			});
			break;
		}
	}

	// Slicing loops: repeated read_note calls on the same note with advancing offset or line range.
	const readsByNote = new Map();
	for (let i = 0; i < calls.length; i++) {
		const call = calls[i];
		if (call.tool !== 'read_note' || !call.derived.noteId) continue;
		const args = isRecord(call.arguments) ? call.arguments : {};
		if (args.outline === true || args.output === 'metadata' || args.output === 'file') continue;
		if (!readsByNote.has(call.derived.noteId)) readsByNote.set(call.derived.noteId, []);
		readsByNote.get(call.derived.noteId).push({ idx: i, args, hasMore: call.derived.hasMore });
	}
	for (const [noteId, entries] of readsByNote) {
		if (entries.length < 2) continue;
		const offsetEntries = entries.filter(e => e.args.start_line === undefined && e.args.end_line === undefined && e.args.section === undefined);
		let offsetAdvances = false;
		for (let i = 1; i < offsetEntries.length; i++) {
			const prev = typeof offsetEntries[i - 1].args.offset === 'number' ? offsetEntries[i - 1].args.offset : 0;
			const curr = typeof offsetEntries[i].args.offset === 'number' ? offsetEntries[i].args.offset : 0;
			if (curr > prev) {
				offsetAdvances = true;
				break;
			}
		}
		const lineEntries = entries.filter(e => typeof e.args.start_line === 'number' || typeof e.args.end_line === 'number');
		let lineAdvances = false;
		for (let i = 1; i < lineEntries.length; i++) {
			const prevStart = typeof lineEntries[i - 1].args.start_line === 'number' ? lineEntries[i - 1].args.start_line : 1;
			const currStart = typeof lineEntries[i].args.start_line === 'number' ? lineEntries[i].args.start_line : 1;
			const prevEnd = typeof lineEntries[i - 1].args.end_line === 'number' ? lineEntries[i - 1].args.end_line : null;
			const currEnd = typeof lineEntries[i].args.end_line === 'number' ? lineEntries[i].args.end_line : null;
			if (currStart > prevStart || (prevEnd !== null && currEnd !== null && currEnd > prevEnd)) {
				lineAdvances = true;
				break;
			}
		}
		if (offsetAdvances || lineAdvances) {
			slicingLoops.push({
				kind: 'read_note_slice',
				noteId,
				callCount: entries.length,
				indices: entries.map(e => e.idx),
				selectors: entries.map(e => ({
					...(e.args.offset !== undefined ? { offset: e.args.offset } : {}),
					...(e.args.max_chars !== undefined ? { max_chars: e.args.max_chars } : {}),
					...(e.args.start_line !== undefined ? { start_line: e.args.start_line } : {}),
					...(e.args.end_line !== undefined ? { end_line: e.args.end_line } : {}),
				})),
			});
		}
	}

	// Pagination loops: multi-page sequences across paginated discovery tools.
	const pagesByTool = new Map();
	for (let i = 0; i < calls.length; i++) {
		const call = calls[i];
		if (!PAGINATED_TOOLS.has(call.tool)) continue;
		const args = isRecord(call.arguments) ? call.arguments : {};
		const pageNum = Number.isInteger(args.page) && args.page >= 1 ? args.page : 1;
		if (!pagesByTool.has(call.tool)) pagesByTool.set(call.tool, []);
		pagesByTool.get(call.tool).push({ idx: i, page: pageNum, hasMore: call.derived.hasMore });
	}
	for (const [tool, entries] of pagesByTool) {
		if (entries.length < 2) continue;
		let advances = false;
		for (let i = 1; i < entries.length; i++) {
			if (entries[i].page > entries[i - 1].page || (entries[i - 1].hasMore === true && entries[i].page >= 2)) {
				advances = true;
				break;
			}
		}
		if (advances) {
			paginationLoops.push({
				kind: 'pagination',
				tool,
				callCount: entries.length,
				pages: entries.map(e => e.page),
				indices: entries.map(e => e.idx),
			});
		}
	}

	return { retries, editRecoveries, searchMissFallbacks, slicingLoops, paginationLoops };
}

/** Aggregate call latency, size, and error stats for a group of records. */
function summarizeGroup(records) {
	const errors = records.filter(r => r.outcome !== 'ok').length;
	const elapsed = records.map(r => r.elapsedMs).filter(v => typeof v === 'number' && Number.isFinite(v));
	const bytes = records.map(r => r.responseBytes).filter(v => typeof v === 'number' && Number.isFinite(v));
	return {
		calls: records.length,
		errors,
		errorRate: records.length ? Number((errors / records.length).toFixed(4)) : 0,
		elapsedMsP50: percentile(elapsed, 50),
		elapsedMsP95: percentile(elapsed, 95),
		responseBytesP50: percentile(bytes, 50),
		responseBytesP95: percentile(bytes, 95),
		resultTruncatedCount: records.filter(r => r.derived.resultTruncated).length,
		logTruncatedCount: records.filter(r => r.logTruncated === true).length,
	};
}

/** Stream JSONL records, filtering by sinceMs and dropping full non-catalog result bodies. */
export async function readRecords(files, { sinceMs = null } = {}) {
	const records = [];
	let malformedLines = 0;
	for (const file of files) {
		const stream = fs.createReadStream(file, { encoding: 'utf8' });
		const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
		for await (const line of rl) {
			if (!line.trim()) continue;
			try {
				const parsed = JSON.parse(line);
				if (!isRecord(parsed)) {
					malformedLines++;
					continue;
				}
				const tsMs = typeof parsed.ts === 'string' ? Date.parse(parsed.ts) : NaN;
				if (sinceMs !== null && (!Number.isFinite(tsMs) || tsMs < sinceMs)) continue;
				const derived = deriveRecordMetrics(parsed);
				const compactResult = parsed.method === 'tools/list' && parsed.outcome === 'ok' && Array.isArray(parsed.result?.toolNames)
					? { toolNames: parsed.result.toolNames.filter(name => typeof name === 'string') }
					: null;
				records.push({ ...parsed, result: compactResult, derived });
			} catch {
				malformedLines++;
			}
		}
	}
	return { records, malformedLines };
}

/** Analyze parsed records into rollups, hotspots, unused tools, and friction episodes. */
export function analyzeRecords(rawRecords, options = {}, { filesRead = [], malformedLines = 0 } = {}) {
	const sinceMs = options.sinceMs ?? null;
	const gapMs = (options.gapSec ?? 60) * 1000;

	const withinWindow = [];
	let latestCatalog = null;
	let latestCatalogTs = -Infinity;
	for (const record of rawRecords) {
		const tsMs = typeof record.ts === 'string' ? Date.parse(record.ts) : NaN;
		if (sinceMs !== null && (!Number.isFinite(tsMs) || tsMs < sinceMs)) continue;
		withinWindow.push({ ...record, _tsMs: Number.isFinite(tsMs) ? tsMs : 0 });
		if (
			record.method === 'tools/list'
			&& record.outcome === 'ok'
			&& Array.isArray(record.result?.toolNames)
			&& (!Number.isFinite(tsMs) || tsMs >= latestCatalogTs)
		) {
			latestCatalog = record.result.toolNames.filter(name => typeof name === 'string');
			latestCatalogTs = Number.isFinite(tsMs) ? tsMs : latestCatalogTs;
		}
	}

	const labelByEpisodeId = buildClientLabels(withinWindow);
	const annotated = withinWindow.map(record => {
		const baseKey = record.client?.key ?? record.transport ?? 'unknown';
		const episodeClientId = record.client?.oauthClientId || baseKey;
		const displayClient = labelByEpisodeId.get(episodeClientId) ?? baseKey;
		return {
			...record,
			displayClient,
			episodeClientId,
			derived: record.derived ?? deriveRecordMetrics(record),
		};
	});

	const filtered = annotated.filter(record => {
		if (options.client) {
			const target = options.client;
			const matchesClient = record.client?.oauthClientId === target
				|| record.client?.key === target
				|| record.client?.oauthClientName === target
				|| record.client?.protocolName === target
				|| record.displayClient === target;
			if (!matchesClient) return false;
		}
		if (options.tool && record.tool !== options.tool) return false;
		return true;
	});

	const catalogSource = latestCatalog ? 'tools/list' : 'runtime_catalog';
	const activeCatalog = latestCatalog ?? fallbackCatalogToolNames();
	const toolCalls = filtered.filter(record => record.method === 'tools/call');
	const calledToolNames = new Set(toolCalls.map(record => record.tool).filter(Boolean));
	const unusedTools = activeCatalog.filter(name => !calledToolNames.has(name)).sort();

	// Roll up client, tool, and (client, tool) matrices.
	const byClient = new Map();
	const byTool = new Map();
	const byClientTool = new Map();
	for (const rec of toolCalls) {
		const cKey = rec.displayClient;
		const tKey = rec.tool ?? '(none)';
		const ctKey = `${cKey}\0${tKey}`;
		if (!byClient.has(cKey)) byClient.set(cKey, []);
		if (!byTool.has(tKey)) byTool.set(tKey, []);
		if (!byClientTool.has(ctKey)) byClientTool.set(ctKey, { client: cKey, tool: tKey, items: [] });
		byClient.get(cKey).push(rec);
		byTool.get(tKey).push(rec);
		byClientTool.get(ctKey).items.push(rec);
	}

	const clientSummary = [...byClient.entries()]
		.map(([client, items]) => ({ client, distinctTools: new Set(items.map(i => i.tool).filter(Boolean)).size, ...summarizeGroup(items) }))
		.sort((a, b) => b.calls - a.calls);
	const toolSummary = [...byTool.entries()]
		.map(([tool, items]) => ({ tool, ...summarizeGroup(items) }))
		.sort((a, b) => b.calls - a.calls);
	const clientToolMatrix = [...byClientTool.values()]
		.map(({ client, tool, items }) => ({ client, tool, ...summarizeGroup(items) }))
		.sort((a, b) => b.calls - a.calls);

	// Failure & unknown-tool hotspots across all filtered records (including pre-session rejections).
	const hotspotMap = new Map();
	for (const rec of filtered) {
		if (rec.outcome === 'ok') continue;
		const layer = rec.outcome === 'cancelled' ? 'transport' : (rec.error?.layer ?? 'unknown');
		const code = rec.outcome === 'cancelled' ? 'cancelled' : (rec.error?.code ?? 'unknown');
		const message = rec.error?.message ?? (rec.outcome === 'cancelled' ? 'Cancelled' : null);
		const tool = rec.tool ?? '(none)';
		const key = `${rec.displayClient}\0${tool}\0${layer}\0${code}\0${message ?? ''}`;
		if (!hotspotMap.has(key)) {
			hotspotMap.set(key, {
				client: rec.displayClient,
				tool: rec.tool ?? null,
				layer,
				code,
				message,
				unknownTool: layer === 'rpc' && code === -32602 && message === 'Unknown or disabled tool',
				count: 0,
				sampleArgs: rec.arguments ?? null,
			});
		}
		hotspotMap.get(key).count++;
	}
	const hotspots = [...hotspotMap.values()].sort((a, b) => b.count - a.count);

	// Build episodes grouped strictly by oauthClientId || client.key so duplicate names stay separate.
	const callsByClientId = new Map();
	for (const rec of [...toolCalls].sort((a, b) => a._tsMs - b._tsMs)) {
		if (!callsByClientId.has(rec.episodeClientId)) callsByClientId.set(rec.episodeClientId, []);
		callsByClientId.get(rec.episodeClientId).push(rec);
	}

	const episodes = [];
	for (const [episodeClientId, clientCalls] of callsByClientId) {
		let bucket = [];
		const flushBucket = () => {
			if (!bucket.length) return;
			const friction = detectEpisodeFriction(bucket);
			const frictionCount = friction.retries.length
				+ friction.editRecoveries.length
				+ friction.searchMissFallbacks.length
				+ friction.slicingLoops.length
				+ friction.paginationLoops.length;
			const hasError = bucket.some(call => call.outcome !== 'ok');
			episodes.push({
				client: bucket[0].displayClient,
				episodeClientId,
				startTs: bucket[0].ts ?? null,
				endTs: bucket[bucket.length - 1].ts ?? null,
				callCount: bucket.length,
				hasFriction: frictionCount > 0 || hasError,
				friction,
				calls: bucket.map((call, index) => ({
					index,
					ts: call.ts ?? null,
					tool: call.tool ?? null,
					outcome: call.outcome,
					elapsedMs: call.elapsedMs ?? null,
					responseBytes: call.responseBytes ?? null,
					resultCount: call.derived.resultCount,
					hasMore: call.derived.hasMore,
					resultTruncated: call.derived.resultTruncated,
					logTruncated: call.logTruncated === true,
					noteId: call.derived.noteId,
					arguments: call.arguments ?? null,
					error: call.error ?? null,
				})),
			});
			bucket = [];
		};
		for (const call of clientCalls) {
			if (bucket.length && call._tsMs - bucket[bucket.length - 1]._tsMs > gapMs) {
				flushBucket();
			}
			bucket.push(call);
		}
		flushBucket();
	}
	episodes.sort((a, b) => Date.parse(a.startTs ?? 0) - Date.parse(b.startTs ?? 0));

	const frictionTotals = {
		episodes: episodes.length,
		frictionEpisodes: episodes.filter(e => e.hasFriction).length,
		directRetries: episodes.reduce((sum, e) => sum + e.friction.retries.length, 0),
		editRecoveryLoops: episodes.reduce((sum, e) => sum + e.friction.editRecoveries.length, 0),
		searchMissFallbacks: episodes.reduce((sum, e) => sum + e.friction.searchMissFallbacks.length, 0),
		slicingLoops: episodes.reduce((sum, e) => sum + e.friction.slicingLoops.length, 0),
		paginationLoops: episodes.reduce((sum, e) => sum + e.friction.paginationLoops.length, 0),
	};

	const timestamps = filtered.map(r => r._tsMs).filter(t => t > 0).sort((a, b) => a - b);
	return {
		summary: {
			filesRead,
			totalRecords: filtered.length,
			toolCalls: toolCalls.length,
			malformedLines,
			logTruncatedCount: filtered.filter(r => r.logTruncated === true).length,
			resultTruncatedCount: toolCalls.filter(r => r.derived.resultTruncated).length,
			timeRange: {
				firstTs: timestamps.length ? new Date(timestamps[0]).toISOString() : null,
				lastTs: timestamps.length ? new Date(timestamps[timestamps.length - 1]).toISOString() : null,
			},
			catalogSource,
			activeCatalogCount: activeCatalog.length,
			unusedTools,
		},
		clientSummary,
		toolSummary,
		clientToolMatrix,
		hotspots,
		frictionTotals,
		episodes: options.allEpisodes ? episodes : episodes.filter(e => e.hasFriction),
	};
}

/** Format the analysis report as readable plain text tables and optional episode transcripts. */
function formatTextReport(report, { includeEpisodes }) {
	const lines = [];
	const { summary, clientSummary, toolSummary, hotspots, frictionTotals, episodes } = report;
	lines.push('MCP Usage Summary');
	lines.push(`  Files: ${summary.filesRead.join(', ')}`);
	lines.push(`  Records: ${summary.totalRecords} (tool calls: ${summary.toolCalls}, malformed lines: ${summary.malformedLines})`);
	lines.push(`  Window: ${summary.timeRange.firstTs ?? '-'} .. ${summary.timeRange.lastTs ?? '-'}`);
	lines.push(`  Truncated: result=${summary.resultTruncatedCount}, log=${summary.logTruncatedCount}`);
	lines.push(`  Catalog (${summary.catalogSource}): ${summary.activeCatalogCount} active, ${summary.unusedTools.length} unused`);
	if (summary.unusedTools.length) lines.push(`  Unused tools: ${summary.unusedTools.join(', ')}`);

	lines.push('\nBy Client');
	if (!clientSummary.length) lines.push('  (no tool calls)');
	for (const row of clientSummary) {
		lines.push(`  ${row.client}: calls=${row.calls} errors=${row.errors} (${(row.errorRate * 100).toFixed(1)}%) tools=${row.distinctTools} elapsed_p50=${row.elapsedMsP50 ?? '-'}ms p95=${row.elapsedMsP95 ?? '-'}ms bytes_p50=${row.responseBytesP50 ?? '-'} p95=${row.responseBytesP95 ?? '-'}`);
	}

	lines.push('\nBy Tool');
	if (!toolSummary.length) lines.push('  (no tool calls)');
	for (const row of toolSummary) {
		lines.push(`  ${row.tool}: calls=${row.calls} errors=${row.errors} (${(row.errorRate * 100).toFixed(1)}%) elapsed_p50=${row.elapsedMsP50 ?? '-'}ms p95=${row.elapsedMsP95 ?? '-'}ms bytes_p50=${row.responseBytesP50 ?? '-'} p95=${row.responseBytesP95 ?? '-'}`);
	}

	lines.push('\nFailure & Unknown-Tool Hotspots');
	if (!hotspots.length) lines.push('  (none)');
	for (const row of hotspots.slice(0, 25)) {
		const tag = row.unknownTool ? ' [unknown_tool]' : '';
		lines.push(`  ${row.count}x ${row.client} | ${row.tool ?? '(none)'} | ${row.layer}:${row.code}${tag} ${row.message ?? ''}`.trimEnd());
		if (row.sampleArgs !== null) lines.push(`      sampleArgs: ${previewValue(row.sampleArgs, 160)}`);
	}

	lines.push('\nFriction Summary');
	lines.push(`  Episodes: ${frictionTotals.episodes} (${frictionTotals.frictionEpisodes} with friction)`);
	lines.push(`  Direct retries: ${frictionTotals.directRetries}`);
	lines.push(`  Edit recovery loops: ${frictionTotals.editRecoveryLoops}`);
	lines.push(`  Search-miss fallbacks: ${frictionTotals.searchMissFallbacks}`);
	lines.push(`  Slicing loops: ${frictionTotals.slicingLoops}`);
	lines.push(`  Pagination loops: ${frictionTotals.paginationLoops}`);

	if (includeEpisodes && episodes.length) {
		lines.push('\nEpisode Transcripts');
		for (const ep of episodes) {
			lines.push(`  [${ep.client}] ${ep.startTs} .. ${ep.endTs} (${ep.callCount} calls${ep.hasFriction ? ', friction' : ''})`);
			for (const call of ep.calls) {
				const extras = [];
				if (call.resultCount !== null) extras.push(`count=${call.resultCount}`);
				if (call.hasMore !== null) extras.push(`hasMore=${call.hasMore}`);
				if (call.resultTruncated) extras.push('resultTruncated');
				if (call.logTruncated) extras.push('logTruncated');
				const meta = extras.length ? ` {${extras.join(' ')}}` : '';
				lines.push(`    #${call.index} ${call.tool} -> ${call.outcome} (${call.elapsedMs ?? '-'}ms, ${call.responseBytes ?? '-'}B)${meta}`);
				lines.push(`       args: ${previewValue(call.arguments, 240)}`);
				if (call.error) lines.push(`       err:  ${previewValue(call.error, 240)}`);
			}
			for (const r of ep.friction.retries) {
				lines.push(`    * retry ${r.tool} [${r.indices.join('->')}] changed=[${r.changedKeys.join(', ')}] succeeded=${r.succeeded}`);
			}
			for (const e of ep.friction.editRecoveries) {
				lines.push(`    * edit_recovery note=${e.noteId} code=${e.errorCode} [${e.indices.join('->')}] succeeded=${e.succeeded}`);
			}
			for (const s of ep.friction.searchMissFallbacks) {
				lines.push(`    * search_miss ${s.fromTool}(${previewValue(s.fromQuery, 60)}) -> ${s.toTool}(${previewValue(s.toQuery, 60)}) [${s.indices.join('->')}] nextCount=${s.nextResultCount ?? '-'}`);
			}
			for (const l of ep.friction.slicingLoops) {
				lines.push(`    * slicing note=${l.noteId} calls=${l.callCount} [${l.indices.join(',')}]`);
			}
			for (const p of ep.friction.paginationLoops) {
				lines.push(`    * pagination tool=${p.tool} pages=[${p.pages.join(',')}] [${p.indices.join(',')}]`);
			}
		}
	}
	return `${lines.join('\n')}\n`;
}

/** Run the CLI entrypoint. */
async function main() {
	let options;
	try {
		options = parseArgs(process.argv.slice(2));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 2;
		return;
	}
	if (options.help) {
		usage();
		return;
	}
	if (!options.files.length) {
		usage();
		process.exitCode = 2;
		return;
	}
	let files;
	try {
		files = expandLogFiles(options.files);
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
		return;
	}
	const { records, malformedLines } = await readRecords(files, { sinceMs: options.sinceMs });
	const report = analyzeRecords(records, options, { filesRead: files, malformedLines });
	if (options.json) {
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	} else {
		process.stdout.write(formatTextReport(report, { includeEpisodes: options.episodes || options.allEpisodes }));
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	void main();
}
