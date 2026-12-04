import { createHash } from 'node:crypto';
import { ServiceError, requireValue, identifier } from '../errors.mjs';
const hash = value => createHash('sha256').update(value).digest('hex');
const receiptPrefix = 'joplin-headless-clip/v1:';

/** Encodes selected text so Markdown preserves it literally, including indentation. */
export function literalMarkdown(text) {
	// Entities are decoded as text by Markdown, not reparsed as image/HTML syntax.
	return text.replace(/&/g, '&amp;').replace(/[\\`*_{}\[\]()#+\-.!|~<>=]/g, c => `&#${c.codePointAt(0)};`).replace(/^([ \t]+)/gm, indent => indent.replace(/[ \t]/g, c => `&#${c.codePointAt(0)};`));
}
export function clipInput(value) {
	requireValue(value && typeof value === 'object' && !Array.isArray(value), 'invalid_clip');
	requireValue(Object.keys(value).every(k => ['operationId', 'notebookId', 'title', 'text', 'sourceUrl'].includes(k)), 'invalid_clip');
	identifier(value.operationId); identifier(value.notebookId);
	for (const [key, limit] of [['title', 512], ['text', 131072], ['sourceUrl', 4096]]) {
		requireValue(typeof value[key] === 'string' && value[key].trim().length > 0 && Buffer.byteLength(value[key]) <= limit && !value[key].includes('\0') && value[key].isWellFormed(), 'invalid_clip');
	}
	requireValue(!/[\r\n]/.test(value.title), 'invalid_clip');
	let url; try { url = new URL(value.sourceUrl); } catch { throw new ServiceError('invalid_clip_source'); }
	requireValue(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password, 'invalid_clip_source');
	url.hash = ''; // Page anchors are not needed; query strings remain caller-visible for review.
	return { operationId: value.operationId, notebookId: value.notebookId, title: value.title, text: value.text.replace(/\r\n?/g, '\n'), sourceUrl: url.href };
}

// One instance is bound to one configured Joplin account. Authentication selects
// this instance, never a caller-supplied account, upstream URL or arbitrary note ID.
/** Creates account-bound clipping with stable receipts and shared cancellable creates. */
export function createClipService({ accountId, namespace, notebookIds, backend }) {
	requireValue(typeof accountId === 'string' && /^[\w-]{1,64}$/.test(accountId));
	identifier(namespace);
	requireValue(Array.isArray(notebookIds) && notebookIds.length > 0 && notebookIds.length <= 50 && new Set(notebookIds).size === notebookIds.length);
	notebookIds.forEach(identifier); const allowed = new Set(notebookIds); const active = new Map();
	async function existing(id, receipt, notebookId, signal) {
		let record;
		try { record = await backend.getClipRecord(id, signal); } catch (error) { if (error.code === 'not_found') return null; throw error; }
		if (record.source !== receipt || record.parent_id !== notebookId || record.deleted_time || record.is_locked || record.encryption_applied !== 0) throw new ServiceError('clip_operation_conflict');
		return { noteId: id, replayed: true, saved: 'local', synchronization: 'not_confirmed' };
	}
	/** Detaches each caller promptly; only the last departing caller cancels shared work. */
	function waitForJob(job, signal, replayed) {
		return new Promise((resolve, reject) => {
			const finish = (ok, value) => {
				job.waiters.delete(finish);
				signal?.removeEventListener('abort', aborted);
				if (!ok) reject(value); else resolve(replayed ? { ...value, replayed: true } : value);
			};
			const aborted = () => {
				finish(false, signal.reason);
				if (!job.waiters.size) job.controller.abort(signal.reason);
			};
			job.waiters.add(finish);
			signal?.addEventListener('abort', aborted, { once: true });
			if (signal?.aborted) aborted();
		});
	}
	return Object.freeze({
		/** Lists available permitted notebooks, propagating transport failures. */
		async notebooks(signal) {
			const items = [];
			for (const id of allowed) {
				try { items.push(await backend.getNotebook(id, signal)); } catch (error) {
					if (!['not_found', 'clip_notebook_unavailable'].includes(error.code)) throw error;
				}
			}
			return { items };
		},
		/** Creates or replays one clip operation; each caller owns only its wait. */
		async submit(value, signal) {
			signal?.throwIfAborted();
			const input = clipInput(value);
			requireValue(allowed.has(input.notebookId), 'clip_notebook_not_permitted');
			const id = hash(JSON.stringify(['joplin-clip-v1', accountId, namespace, input.operationId])).slice(0, 32);
			const receipt = receiptPrefix + hash(JSON.stringify([input.notebookId, input.title, input.text, input.sourceUrl]));
			if (active.has(id)) {
				const job = active.get(id);
				if (job.receipt !== receipt) throw new ServiceError('clip_operation_conflict');
				job.controller.signal.throwIfAborted();
				return waitForJob(job, signal, true);
			}
			requireValue(active.size < 16, 'clip_busy');
			// Retain the bounded job slot until backend settlement, even if no callers remain.
			const job = { receipt, controller: new AbortController(), waiters: new Set() };
			const sharedSignal = job.controller.signal;
			const promise = (async () => {
				const previous = await existing(id, receipt, input.notebookId, sharedSignal);
				if (previous) return previous;
				sharedSignal.throwIfAborted();
				await backend.getNotebook(input.notebookId, sharedSignal);
				sharedSignal.throwIfAborted();
				const body = `${literalMarkdown(input.text)}\n\nSource: ${literalMarkdown(input.sourceUrl)}\n`;
				try {
					// The Joplin POST path saves explicit IDs with isNew=true. A duplicate
					// is not an update; never issue PUT to reconcile a create.
					await backend.createClipRecord({ id, parent_id: input.notebookId, title: input.title, body, source: receipt, source_url: input.sourceUrl }, sharedSignal);
				} catch (error) {
					if (!sharedSignal.aborted) {
						try {
							const observed = await existing(id, receipt, input.notebookId, sharedSignal);
							if (observed) return observed;
						} catch (verificationError) {
							if (verificationError?.code === 'clip_operation_conflict') throw verificationError;
							// The create may have committed. A failed read cannot establish absence.
						}
					}
					throw new ServiceError('clip_outcome_unknown', true, undefined, { cause: error });
				}
				return { noteId: id, replayed: false, saved: 'local', synchronization: 'not_confirmed' };
			})();
			active.set(id, job);
			// A single settlement handler avoids retaining departed callers on a pending promise.
			const settle = (ok, value) => {
				active.delete(id);
				for (const finish of job.waiters) finish(ok, value);
			};
			promise.then(result => settle(true, result), error => settle(false, error));
			return waitForJob(job, signal, false);
		},
	});
}
