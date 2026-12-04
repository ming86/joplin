import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareSemanticCheck } from '../scripts/lib/prepare-semantic-check.mjs';

test('relevance checker reconciles even a persisted ready index and drains new jobs', async () => {
	const calls = []; let state = { state: 'ready', indexedNotes: 25 };
	const runtime = {
		engine: { status: () => state, async runOnce({ rescan }) {
			calls.push(rescan);
			state = calls.length === 1 ? { state: 'indexing', pendingNotes: 4 } : { state: 'ready', indexedNotes: 29 };
		} },
	};
	assert.equal((await prepareSemanticCheck(runtime, 3000)).indexedNotes, 29);
	assert.deepEqual(calls, [true, false]);
});
test('relevance preparation fails closed for unavailable engine and timed-out work', async () => {
	await assert.rejects(prepareSemanticCheck({}, 50), { code: 'semantic_unavailable' });
	await assert.rejects(prepareSemanticCheck({ engine: { status: () => ({ state: 'indexing' }), runOnce: async () => {} } }, 20), { code: 'index_not_ready_before_deadline' });
});
test('relevance preparation waits for the provider retry time instead of polling a paused engine', async () => {
	const retryAt = Date.now() + 600;
	const calls = [];
	const runtime = { engine: {
		status: () => calls.length === 1 ? { state: 'degraded', reason: 'embedding_rate_limited', providerRetryAt: retryAt } : { state: 'ready' },
		async runOnce() { calls.push(Date.now()); },
	} };
	assert.equal((await prepareSemanticCheck(runtime, 2000)).state, 'ready');
	assert.equal(calls.length, 2);
	assert.ok(calls[1] >= retryAt - 5);
});
test('relevance preparation fails immediately for terminal degraded states including paused authorization failures', async () => {
	for (const state of [
		{ state: 'degraded', reason: 'embedding_input_rejected' },
		{ state: 'degraded', reason: 'note_exceeds_chunk_limit' },
		{ state: 'degraded', reason: 'embedding_authorization_failed', providerRetryAt: Date.now() + 60000 },
	]) {
		let calls = 0;
		await assert.rejects(prepareSemanticCheck({ engine: { status: () => state, async runOnce() { calls++; } } }, 2000), { code: state.reason });
		assert.equal(calls, 1);
	}
});

test('relevance preparation waits for recoverable and unknown degradation without a provider pause', async () => {
	for (const reason of ['backend_unavailable', 'semantic_store_error', undefined]) {
		let calls = 0;
		const runtime = { engine: {
			status: () => calls === 1 ? { state: 'degraded', ...(reason ? { reason } : {}) } : { state: 'ready' },
			async runOnce() { calls++; },
		} };
		assert.equal((await prepareSemanticCheck(runtime, 2000)).state, 'ready');
		assert.equal(calls, 2);
	}
});
