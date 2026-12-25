import { Worker } from 'node:worker_threads';
import { ServiceError } from '../errors.mjs';
import { logOperationError, withDiagnostics } from '../diagnostics.mjs';

/**
 * @typedef {object} RegexJob
 * @property {'any'|'page'} kind Whether to stop at the first match or select page indices.
 * @property {string} body Complete note body copied into the worker via structured clone.
 * @property {number} [skip] Matching lines to count without returning their indices.
 * @property {number} [take] Maximum returned indices, including the page's lookahead.
 */

/** Cumulative elapsed allowance for one call's regex jobs, including message transfer. */
const regexTimeoutMs = 30_000;
/** Maximum live regex threads across grep calls in this process. */
export const MAX_CONCURRENT_REGEX_WORKERS = 2;
/** Slots remain occupied until their owning thread has terminated. */
let activeWorkers = 0;
/** FIFO calls waiting to create their first regex thread. */
const workerWaiters = [];

/** Acquire one thread slot, removing cancelled calls from the FIFO queue. */
function acquireWorkerSlot(signal) {
	return new Promise((resolve, reject) => {
		/** Grant a slot and return an idempotent release operation. */
		function grant() {
			signal.removeEventListener('abort', onAbort);
			activeWorkers++;
			let released = false;
			resolve(() => {
				if (released) return;
				released = true;
				activeWorkers--;
				workerWaiters.shift()?.grant();
			});
		}
		/** Remove only this waiting call without disturbing FIFO order. */
		function onAbort() {
			const index = workerWaiters.indexOf(waiter);
			if (index >= 0) workerWaiters.splice(index, 1);
			reject(new ServiceError('request_cancelled', { outcomeUnknown: false }));
		}
		const waiter = { grant };
		if (signal.aborted) return onAbort();
		if (activeWorkers < MAX_CONCURRENT_REGEX_WORKERS) grant();
		else {
			workerWaiters.push(waiter);
			signal.addEventListener('abort', onAbort, { once: true });
		}
	});
}

/**
 * Own one lazy worker for a grep call's serial jobs. Backend I/O between jobs
 * and waiting for a thread slot do not spend the allowance. The signal also
 * releases an idle worker while the caller waits for its next backend read.
 *
 * @param {{pattern: string, caseSensitive: boolean, signal?: AbortSignal, timeoutMs?: number}} options
 * Pattern and flags must already pass grep input validation. `timeoutMs` is an internal test seam.
 */
export function createRegexMatcher({ pattern, caseSensitive, signal, timeoutMs = regexTimeoutMs }) {
	let worker;
	let pending;
	let failure;
	let closed = false;
	let elapsedMs = 0;
	let termination = Promise.resolve();
	/** Release this call's process-wide slot after its thread stops. */
	let releaseSlot;
	/** Cancel slot acquisition when the call closes before creating a thread. */
	const slotController = new AbortController();

	/** Release the thread exactly once and detach the call's abort listener. */
	function stop() {
		if (!closed) {
			closed = true;
			signal?.removeEventListener('abort', onAbort);
			slotController.abort();
			pending?.finish('request_cancelled');
			if (worker) termination = worker.terminate().finally(() => releaseSlot());
			else releaseSlot?.();
		}
		return termination;
	}

	/** Attach only sanitized, fixed operation metadata to a worker boundary failure. */
	function boundaryError(code, cause) {
		const error = withDiagnostics(new ServiceError(code, { outcomeUnknown: false, message: code, cause }), {
			operation: 'grep_notes', stage: 'regex_matching', elapsedMs, timeoutMs,
		});
		logOperationError(error, { operation: 'grep_notes' });
		return error;
	}

	/** Reject active or future jobs and terminate even if V8 is stuck in RegExp.test. */
	function fail(code, cause) {
		if (closed) return;
		if (pending) pending.finish(code, undefined, cause);
		else {
			failure ??= code === 'request_cancelled'
				? new ServiceError(code, { outcomeUnknown: false })
				: boundaryError(code, cause);
			stop();
		}
	}

	/** Preserve cancellation without exposing arbitrary abort reason text. */
	function onAbort() {
		fail('request_cancelled');
	}
	signal?.addEventListener('abort', onAbort, { once: true });
	if (signal?.aborted) onAbort();

	return {
		/**
		 * Send one body copy and return a bounded result; jobs must be awaited serially.
		 * @param {RegexJob} job One complete note body and its bounded selection.
		 * @returns {Promise<{matched: boolean}|{indices: number[], matchCount: number}>}
		 */
		async match(job) {
			if (failure) throw failure;
			if (closed) throw new ServiceError('request_cancelled', { outcomeUnknown: false });
			if (pending) throw new Error('concurrent_regex_match');
			return new Promise((resolve, reject) => {
				let started;
				let timer;
				/** Settle once, charge job time, and release per-job closures. */
				const finish = (code, result, cause) => {
					if (!pending) return;
					clearTimeout(timer);
					pending = undefined;
					if (started !== undefined) elapsedMs += performance.now() - started;
					if (!code && elapsedMs >= timeoutMs) code = 'regex_timeout';
					if (code) {
						failure = code === 'request_cancelled'
							? new ServiceError(code, { outcomeUnknown: false })
							: boundaryError(code, cause);
						stop();
						reject(failure);
					} else {
						resolve(result);
					}
				};
				pending = { finish };
				/** Start the timed job only after a thread slot becomes available. */
				const run = () => {
					started = performance.now();
					timer = setTimeout(() => fail('regex_timeout'), Math.max(1, Math.ceil(timeoutMs - elapsedMs)));
					try {
						if (!worker) {
							worker = new Worker(new URL('./grep-worker.mjs', import.meta.url), {
								workerData: { pattern, caseSensitive },
							});
							worker.on('message', result => pending?.finish(undefined, result));
							worker.on('error', cause => fail('regex_worker_failed', cause));
							worker.on('exit', () => {
								if (!closed) fail('regex_worker_failed');
							});
						}
						// Structured clone creates one transient worker-owned body string.
						worker.postMessage(job);
					} catch (cause) {
						fail('regex_worker_failed', cause);
					}
				};
				if (worker) run();
				else {
					acquireWorkerSlot(slotController.signal).then(release => {
						if (closed) return release();
						releaseSlot = release;
						run();
					}).catch(cause => {
						fail(cause?.code === 'request_cancelled' ? 'request_cancelled' : 'regex_worker_failed', cause);
					});
				}
			});
		},
		/** Wait for thread cleanup on normal completion, cancellation, or failure. */
		close: stop,
	};
}
