import { ServiceError, requireValue, identifier, pagination } from '../errors.mjs';
import { noteFingerprint } from '../embeddings.mjs';
import { logOperationError } from '../diagnostics.mjs';
import { chunkSettings, chunkNote, isIndexable, fuseRanks } from './chunks.mjs';

/**
 * Model-dependent cosine floors calibrated for Granite 384-dimensional embeddings
 * on a small public synthetic case set (2026-10-24); scores are not probabilities.
 * Result caps match Desktop.
 */
const chunkRelevance = Object.freeze({ strict: { limit: 5, minScore: 0.88 }, normal: { limit: 10, minScore: 0.85 }, loose: { limit: 20, minScore: 0.80 } });

/** Creates an index worker that scans initially and then follows persisted Joplin events. */
export function createSemanticEngine({ accountId, backend, provider, store, chunks, pollMs = 5000, batchSize = 16, now = Date.now }) {
	requireValue(accountId === store.accountId && provider.space, 'semantic_account_mismatch');
	for (const [n, min, max] of [[pollMs, 100, 60000], [batchSize, 1, 128]]) requireValue(Number.isSafeInteger(n) && n >= min && n <= max);
	const settings = chunkSettings(chunks); const fingerprint = note => noteFingerprint(note, provider.space.preprocessingVersion);
	const controller = new AbortController(); let timer; let inFlight; let stopping = false;
	// Searches own the store until they settle; shutdown cancels them before closing it.
	const searches = new Set(); let closePromise;
	let queuedRescan; let rescanInFlight = false;
	let cycleError = null; let hasMoreChanges = false;
	let status = { state: 'indexing', embeddingSpaceId: provider.space.id, generation: store.generation, initialScanComplete: false, pendingNotes: 0, indexedNotes: 0, failedNotes: 0 };
	let failures = 0;
	/** Refresh persisted counts without erasing the last failed background cycle. */
	async function refresh() {
		const info = await store.info(); const counts = Object.fromEntries(info.counts.map(row => [row.state, row.count]));
		let checkpoint = {}; try { checkpoint = JSON.parse(info.rescan_checkpoint ?? '{}') ?? {}; } catch { /* incomplete scan will restart */ }
		// Preserve cycle/provider reasons; otherwise expose a persisted terminal note failure.
		const reason = cycleError ?? info.runtime.last_error ?? info.counts.find(row => row.state === 'error')?.terminal_error_code;
		status = {
			state: cycleError || (counts.error ?? 0) > 0 || info.runtime.retry_after > now() ? 'degraded' : !checkpoint.completedAt || counts.pending || hasMoreChanges ? 'indexing' : 'ready',
			...(reason ? { reason } : {}),
			embeddingSpaceId: provider.space.id, generation: store.generation, initialScanComplete: !!checkpoint.completedAt,
			pendingNotes: counts.pending ?? 0, indexedNotes: counts.indexed ?? 0, failedNotes: counts.error ?? 0,
			lastReconciledAt: checkpoint.completedAt ?? null, providerRetryAt: info.runtime.retry_after || null,
			usage: { inputTokens: info.usage.input_tokens, preparedBytes: info.usage.prepared_bytes, successfulRequests: info.usage.requests },
		};
		return info;
	}
	const aborted = signal => { if (signal?.aborted) throw new ServiceError('request_cancelled'); };
	/** Combine request and engine cancellation while keeping each active search visible to close(). */
	function searchWork(signal, work) {
		if (stopping) return Promise.reject(new ServiceError('semantic_closed'));
		const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
		const pending = Promise.resolve().then(() => work(combined)).catch(error => {
			if (combined.aborted && error?.code !== 'request_cancelled') throw new ServiceError('request_cancelled', false, 'request_cancelled', { cause: combined.reason });
			throw error;
		}).finally(() => searches.delete(pending));
		searches.add(pending); return pending;
	}
	/** Fetch the private conflict flag used only to decide semantic eligibility. */
	async function current(id, signal) {
		try { return await backend.getNote(id, signal, { includeConflict: true }); } catch (error) { if (error.code === 'not_found') return null; throw error; }
	}
	async function reconcile(signal) {
		const seen = new Set(); let page = 1;
		while (true) {
			aborted(signal);
			const result = await (backend.listIndexNotes ?? backend.listNotes).call(backend, { page, limit: 50 }, signal);
			for (const item of result.items) {
				identifier(item.id); seen.add(item.id);
				const note = Object.hasOwn(item, 'body') ? item : await current(item.id, signal);
				if (!note) { await store.remove(item.id); continue; }
				if (isIndexable(note)) await store.observe(note, fingerprint(note)); else await store.remove(note.id);
			}
			await store.checkpoint({ page, inProgress: true });
			if (!result.hasMore) break;
			requireValue(result.items.length > 0 && page < 100000, 'invalid_backend_pagination'); page++;
		}
		// An ID missed by offset pagination may still exist. Confirm absence or
		// ineligibility, never infer deletion merely from not appearing in a page.
		for (const id of await store.ids()) {
			if (seen.has(id)) continue;
			aborted(signal); const note = await current(id, signal);
			if (isIndexable(note)) await store.observe(note, fingerprint(note)); else await store.remove(id);
		}
		await store.checkpoint({ completedAt: now() });
	}
	/** Report the attempted hash before chunking or embedding can fail, without another source read. */
	async function processNote(job, signal, observed) {
		const note = await current(job.note_id, signal);
		if (!isIndexable(note)) { await store.remove(job.note_id); return; }
		const hash = fingerprint(note); observed(hash);
		let values = null;
		if (hash !== job.source_fingerprint) {
			values = chunkNote(note, settings);
			for (let start = 0; start < values.length; start += batchSize) {
				aborted(signal); const batch = values.slice(start, start + batchSize);
				const result = await provider.embed(batch.map(chunk => chunk.text), 'document', signal);
				requireValue(result.spaceFingerprint === store.spaceFingerprint, 'embedding_space_mismatch');
				await store.usage(result.inputTokens, batch.reduce((n, c) => n + Buffer.byteLength(provider.space.documentPrefix + c.text), 0));
				for (let i = 0; i < batch.length; i++) batch[i].vector = result.vectors[i];
			}
		}
		const latest = await current(job.note_id, signal); aborted(signal);
		if (!isIndexable(latest)) { await store.remove(job.note_id); return; }
		if (fingerprint(latest) !== hash) { await store.observe(latest, fingerprint(latest)); return; }
		await store.publish(latest, job.revision, hash, values);
	}
	/** Drains events and queued work; full scans run for initialization, cursor resets, or explicit repair. */
	async function cycle(signal, forceRescan) {
		try {
			let info = await refresh();
			const head = await backend.changes(undefined, signal);
			let cursor = info.event_cursor;
			if (cursor === null || BigInt(cursor) > BigInt(head.cursor)) {
				await store.resetCursor(head.cursor); cursor = head.cursor; forceRescan = true;
			}
			let checkpoint = {}; try { checkpoint = JSON.parse(info.rescan_checkpoint ?? '{}') ?? {}; } catch { /* rescan */ }
			// A completed scan has no expiry; normal maintenance follows Joplin events.
			if (forceRescan || !checkpoint.completedAt) await reconcile(signal);
			// Bounded change draining; the cursor and queued IDs commit together.
			for (let i = 0; i < 10; i++) {
				aborted(signal); const changes = await backend.changes(cursor, signal);
				// Events arrive in cursor order. A later change can recreate a deleted note with the same ID.
				const latestTypes = new Map();
				for (const item of changes.items) {
					if (item.itemType === undefined || item.itemType === 1) latestTypes.set(identifier(item.itemId), item.type);
				}
				const ids = [], removedIds = [];
				for (const [id, type] of latestTypes) (type === 3 ? removedIds : ids).push(id);
				requireValue(!changes.hasMore || changes.cursor !== cursor, 'invalid_backend_cursor');
				await store.enqueue(ids, changes.cursor, removedIds); cursor = changes.cursor;
				hasMoreChanges = changes.hasMore;
				if (!changes.hasMore) break;
			}
			info = await store.info();
			if (info.runtime.retry_after > now()) {
				// Provider backoff must not retain content that Joplin has made unreadable.
				for (const job of await store.due(now())) {
					aborted(signal);
					if (!isIndexable(await current(job.note_id, signal))) await store.remove(job.note_id);
				}
				cycleError = null; await refresh(); return;
			}
			if (info.runtime.retry_after > 0) await store.pause(0, null);
			for (const job of await store.due(now())) {
				let attemptedHash = null;
				try {
					await processNote(job, signal, hash => { attemptedHash = hash; }); failures = 0; await store.pause(0, null);
				} catch (error) {
					aborted(signal);
					logOperationError(error, { operation: 'semantic_index_note' });
					const code = error instanceof ServiceError ? error.code : 'semantic_indexing_failed';
					if (['embedding_input_rejected', 'note_exceeds_chunk_limit'].includes(code)) {
						await store.fail(job.note_id, job.revision, code, null, attemptedHash); continue;
					}
					failures = Math.min(failures + 1, 8);
					const retryAt = now() + Math.max(Math.min(error.retryAfterMs ?? 0, 86400000), Math.min(300000, 1000 * 2 ** failures));
					await store.fail(job.note_id, job.revision, code, retryAt);
					if (['backend_unavailable', 'backend_authorization_failed', 'semantic_store_error'].includes(code)) break;
					if (['embedding_rate_limited', 'embedding_provider_unavailable', 'embedding_authorization_failed', 'invalid_embedding_response'].includes(code)) { await store.pause(retryAt, code); break; }
				}
			}
			cycleError = null; await refresh();
		} catch (error) {
			if (signal?.aborted) return;
			logOperationError(error, { operation: 'semantic_index_cycle' });
			cycleError = error instanceof ServiceError ? error.code : 'semantic_indexing_failed';
			await refresh().catch(error => { logOperationError(error, { operation: 'semantic_index_status' }); status = { ...status, state: 'unavailable', reason: 'semantic_store_unavailable' }; });
			throw error;
		}
	}
	/** Coalesce concurrent ticks, preserving an explicit rescan requested during an ordinary tick. */
	function runOnce({ signal, rescan = false } = {}) {
		if (stopping) return Promise.reject(new ServiceError('semantic_closed'));
		if (queuedRescan) return rescan ? queuedRescan : inFlight ?? queuedRescan;
		if (inFlight) {
			if (!rescan || rescanInFlight) return inFlight;
			// Give the rescan its own completion and cancellation after the ordinary tick settles.
			const startRescan = async () => {
				if (stopping) return;
				aborted(signal);
				const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
				await cycle(combined, true);
				aborted(signal);
			};
			queuedRescan = inFlight.then(startRescan, startRescan).finally(() => { queuedRescan = undefined; });
			return queuedRescan;
		}
		const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
		rescanInFlight = rescan;
		inFlight = cycle(combined, rescan).finally(() => { inFlight = undefined; rescanInFlight = false; });
		return inFlight;
	}
	/** Run note search with engine and request cancellation combined. */
	function search(input, signal) {
		return searchWork(signal, combined => searchNotes(input, combined));
	}
	/** Return semantic or hybrid note results from one active request. */
	async function searchNotes({ query, mode = 'semantic', page = 1, limit = 20, notebookId }, signal) {
		pagination({ page, limit }); requireValue(page === 1, 'semantic_pagination_not_supported');
		requireValue(typeof query === 'string' && query.trim().length > 0, 'invalid_query');
		// Do not ignore Joplin filters/negations and leak out-of-scope matches.
		requireValue(!/(?:^|\s)(?:-\S|\w+:|\/)/u.test(query), 'semantic_query_syntax_not_supported');
		if (notebookId) identifier(notebookId);
		aborted(signal); const info = await refresh(); aborted(signal);
		let lexical = [];
		if (mode === 'hybrid') {
			const result = await backend.search(query, { page: 1, limit: 100 }, signal); aborted(signal);
			lexical = result.items.filter(n => n.encryption_applied === 0 && !n.deleted_time && !n.is_locked && !n.is_conflict && (!notebookId || n.parent_id === notebookId));
		}
		let semantic = [], failure;
		try {
			if (info.runtime.retry_after > now()) throw new ServiceError(info.runtime.last_error);
			const result = await provider.embed([query], 'query', signal); aborted(signal);
			requireValue(result.spaceFingerprint === store.spaceFingerprint, 'embedding_space_mismatch');
			await store.usage(result.inputTokens, Buffer.byteLength(provider.space.queryPrefix + query)); aborted(signal);
			const candidates = await store.rank(result.vectors[0], 100, notebookId, signal); aborted(signal);
			for (const candidate of candidates) {
				aborted(signal); const note = await current(candidate.id, signal); aborted(signal);
				if (!isIndexable(note)) { await store.remove(candidate.id); continue; }
				if (fingerprint(note) !== candidate.hash || (notebookId && note.parent_id !== notebookId)) {
					await store.observe(note, fingerprint(note)); continue;
				}
				semantic.push({ ...note, score: candidate.score, semanticExcerpt: candidate.excerpt, chunk: candidate.chunk, provenance: 'semantic' });
				if (mode === 'semantic' && semantic.length > limit) break;
			}
		} catch (error) {
			aborted(signal);
			logOperationError(error, { operation: 'semantic_note_search' });
			failure = error instanceof ServiceError ? error.code : 'semantic_unavailable';
		}
		aborted(signal);
		const all = mode === 'hybrid' && !failure ? fuseRanks(lexical, semantic, 100) : mode === 'hybrid' ? lexical.map(n => ({ ...n, provenance: 'keyword' })) : semantic;
		return { accountId, requestedMode: mode, executedMode: failure ? mode === 'hybrid' ? 'keyword' : null : mode,
			semantic: failure ? { ...engine.status(), state: 'degraded', reason: failure } : engine.status(),
			items: all.slice(0, limit).map(({ is_conflict, ...note }) => ({ ...note, accountId })), hasMore: false,
			candidateWindow: 100, truncated: all.length > limit, ...(notebookId ? { notebookId } : {}),
		};
	}
	/** Run chunk search with engine and request cancellation combined. */
	function searchChunks(input, signal) {
		return searchWork(signal, combined => searchChunkNotes(input, combined));
	}
	/** Returns current matching chunks, preserving multiple matches from each note. */
	async function searchChunkNotes({ query, notebookId, tagId, relevance = 'normal' }, signal) {
		requireValue(typeof query === 'string' && query.trim().length > 0, 'invalid_query');
		requireValue(Object.hasOwn(chunkRelevance, relevance), 'invalid_relevance');
		requireValue(notebookId === undefined || tagId === undefined, 'semantic_scope_conflict');
		if (notebookId !== undefined) identifier(notebookId);
		if (tagId !== undefined) identifier(tagId);
		const policy = chunkRelevance[relevance];
		try {
			aborted(signal); const info = await refresh(); aborted(signal);
			if (info.runtime.retry_after > now()) throw new ServiceError(info.runtime.last_error);
			// Resolve scopes before ranking so unrelated chunks cannot consume the window.
			const noteIds = tagId === undefined ? undefined : new Set(await backend.getTagNoteIds(tagId, signal)); aborted(signal);
			const result = await provider.embed([query], 'query', signal); aborted(signal);
			requireValue(result.spaceFingerprint === store.spaceFingerprint, 'embedding_space_mismatch');
			await store.usage(result.inputTokens, Buffer.byteLength(provider.space.queryPrefix + query)); aborted(signal);
			const candidates = await store.rankChunks(result.vectors[0], { limit: 100, notebookId, noteIds, minScore: policy.minScore, signal }); aborted(signal);
			// A request uses one coherent current source snapshot and chunk reconstruction per note.
			const snapshots = new Map(); const items = [];
			for (const candidate of candidates) {
				aborted(signal);
				if (!snapshots.has(candidate.id)) {
					const note = await current(candidate.id, signal); aborted(signal);
					let snapshot = null;
					if (!isIndexable(note)) { await store.remove(candidate.id); }
					else {
						const hash = fingerprint(note);
						if (hash !== candidate.hash || (notebookId !== undefined && note.parent_id !== notebookId)) {
							await store.observe(note, hash);
						} else {
							const hasTag = tagId === undefined || (await backend.getNoteTags(note.id, signal)).some(tag => tag.id === tagId);
							aborted(signal);
							if (hasTag) snapshot = { note, hash, chunks: chunkNote(note, settings) };
						}
					}
					snapshots.set(candidate.id, snapshot);
				}
				const snapshot = snapshots.get(candidate.id);
				if (!snapshot || snapshot.hash !== candidate.hash) continue;
				const chunk = snapshot.chunks[candidate.chunk.ordinal];
				if (!chunk || candidate.chunk.offsetUnit !== 'utf8-byte' || chunk.start !== candidate.chunk.start || chunk.end !== candidate.chunk.end || chunk.hash !== candidate.contentHash) {
					await store.invalidate(candidate.id); snapshots.set(candidate.id, null); continue;
				}
				const note = snapshot.note;
				items.push({ noteId: note.id, title: note.title, notebookId: note.parent_id, chunkIndex: chunk.ordinal, chunkText: chunk.text, score: candidate.score });
				if (items.length === policy.limit) break;
			}
			aborted(signal);
			return { items, total: items.length };
		} catch (error) {
			aborted(signal);
			const failure = error instanceof ServiceError ? error : new ServiceError('semantic_unavailable', false, 'semantic_unavailable', { cause: error });
			logOperationError(failure, { operation: 'semantic_chunk_search' });
			throw failure;
		}
	}
	const engine = {
		accountId,
		initialize: () => refresh(),
		status: () => structuredClone(status),
		runOnce,
		start() {
			if (timer || stopping) return;
			const next = async () => { await runOnce().catch(() => {}); if (!stopping) timer = setTimeout(next, pollMs); };
			timer = setTimeout(next, 0);
		},
		search,
		searchChunks,
		/** Share shutdown completion after all background and interactive work releases the store. */
		close() {
			if (closePromise) return closePromise;
			stopping = true; clearTimeout(timer);
			closePromise = Promise.resolve().then(async () => {
				controller.abort();
				await Promise.allSettled([inFlight, queuedRescan, ...searches]);
				await store.close();
			});
			return closePromise;
		},
	};
	return Object.freeze(engine);
}
