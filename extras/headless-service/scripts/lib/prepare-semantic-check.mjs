import { ServiceError, requireValue } from '../../src/errors.mjs';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Reconciles current notes with exclusive index ownership and no background scheduler.
 * Persisted readiness describes the previous scan; wait only for recoverable provider pauses.
 */
export async function prepareSemanticCheck(runtime, waitMs) {
	requireValue(Number.isSafeInteger(waitMs) && waitMs > 0 && waitMs <= 3600000, 'invalid_wait_limit');
	requireValue(typeof runtime.engine?.runOnce === 'function', 'semantic_unavailable');
	const signal = AbortSignal.timeout(waitMs);
	const deadline = Date.now() + waitMs;
	let rescan = true;
	while (!signal.aborted) {
		await runtime.engine.runOnce({ rescan, signal });
		rescan = false;
		if (signal.aborted) break;
		const state = runtime.engine.status();
		if (state.state === 'ready') return state;
		if (state.state === 'unavailable') throw new ServiceError('semantic_unavailable');
		if (['embedding_authorization_failed', 'backend_authorization_failed'].includes(state.reason)) throw new ServiceError(state.reason);
		const retryMs = (state.providerRetryAt ?? 0) - Date.now();
		if (state.state === 'degraded' && retryMs <= 0) throw new ServiceError(state.reason ?? 'semantic_indexing_failed');
		try { await delay(Math.min(retryMs > 0 ? retryMs : 250, deadline - Date.now()), undefined, { signal }); } catch { break; }
	}
	throw new ServiceError('index_not_ready_before_deadline');
}
