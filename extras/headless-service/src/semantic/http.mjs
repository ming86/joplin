import { endpoint } from '../joplin.mjs';
import { requireValue, ServiceError } from '../errors.mjs';
import { requestDiagnostics, withDiagnostics } from '../diagnostics.mjs';

/** Maximum buffered provider JSON response, including any provider metadata. */
const MAX_EMBEDDING_RESPONSE_BYTES = 32 * 1024 * 1024;

// No client-side body truncation, redirects, vendor SDK, or cross-model fallback.
// Provider tokenizer/truncation behavior still needs a live endpoint check. The
// indexer owns resumable retries; interactive requests make one bounded attempt.
/**
 * Creates a single-attempt embedding request with safe, private failure context.
 * @param {object} config Validated provider endpoint, model, key, and timeout settings.
 * @param {typeof fetch} [fetchImpl] Fetch-compatible transport, injectable for tests.
 * @returns {(input: string[], purpose: 'document'|'query', signal?: AbortSignal) => Promise<object>}
 */
export function createEmbeddingTransport(config, fetchImpl = fetch) {
	const base = endpoint(config.baseUrl, config.allowInsecureHttp);
	const local = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname);
	requireValue(typeof config.remoteProcessing === 'boolean' && (local || config.remoteProcessing), 'remote_processing_not_allowed');
	requireValue(typeof config.model === 'string' && config.model.length > 0);
	const timeoutMs = config.timeoutMs ?? 30000;
	const maxBatch = config.maxBatch ?? 16;
	for (const [n, maximum] of [[timeoutMs, 120000], [maxBatch, 128]]) requireValue(Number.isSafeInteger(n) && n > 0 && n <= maximum);
	requireValue(config.apiKey === undefined || (typeof config.apiKey === 'string' && config.apiKey.length > 0 && !/[\r\n]/.test(config.apiKey)));
	return async (input, _purpose, signal) => {
		requireValue(Array.isArray(input) && input.length > 0 && input.length <= maxBatch, 'embedding_batch_too_large');
		requireValue(input.every(text => typeof text === 'string' && text.length > 0));
		const started = performance.now();
		let stage = 'fetch';
		let status;
		/** Captures fixed provider request context without URL, payload, or credentials. */
		const diagnostics = () => requestDiagnostics({
			method: 'POST', path: 'embeddings', stage, status,
			elapsedMs: performance.now() - started, timeoutMs,
		});
		if (signal?.aborted) {
			throw new ServiceError('request_cancelled', false, 'request_cancelled', { cause: signal.reason, diagnostics: diagnostics() });
		}
		const combined = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
		try {
			const response = await fetchImpl(new URL('embeddings', base), {
				method: 'POST', redirect: 'error', signal: combined,
				headers: { 'Content-Type': 'application/json', ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}) },
				body: JSON.stringify({ model: config.model, input, encoding_format: 'float' }),
			});
			status = response.status;
			if (!response.ok) {
				stage = 'http_response';
				let cause;
				try { await response.body?.cancel(); } catch (error) { cause = error; }
				const code = [400, 413, 422].includes(response.status) ? 'embedding_input_rejected' : response.status === 429 ? 'embedding_rate_limited' : response.status === 401 || response.status === 403 ? 'embedding_authorization_failed' : 'embedding_provider_unavailable';
				const error = new ServiceError(code, false, code, { cause, diagnostics: diagnostics() });
				const retry = response.headers.get('retry-after');
				const delay = /^\d+$/.test(retry ?? '') ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
				if (Number.isFinite(delay) && delay > 0) {
					/** Provider-directed delay retained for the semantic indexer's bounded retry schedule. */
					error.retryAfterMs = Math.min(delay, 24 * 3600000);
				}
				throw error;
			}
			const parts = []; let responseBytes = 0;
			if (response.body) {
				stage = 'read_response';
				const reader = response.body.getReader();
				try {
					while (true) {
						const { done, value } = await reader.read(); if (done) break;
						responseBytes += value.byteLength;
						if (responseBytes > MAX_EMBEDDING_RESPONSE_BYTES) {
							let cause;
							try { await reader.cancel(); } catch (error) { cause = error; }
							throw new ServiceError('invalid_embedding_response', false, 'invalid_embedding_response', { cause });
						}
						parts.push(Buffer.from(value));
					}
				} finally { reader.releaseLock(); }
			}
			stage = 'parse_response';
			return JSON.parse(Buffer.concat(parts).toString('utf8'));
		} catch (error) {
			if (signal?.aborted) {
				const cancelled = new ServiceError('request_cancelled', false, 'request_cancelled', { cause: signal.reason, diagnostics: diagnostics() });
				throw cancelled;
			}
			if (error instanceof ServiceError) throw withDiagnostics(error, diagnostics());
			throw withDiagnostics(new ServiceError('embedding_provider_unavailable', false, 'embedding_provider_unavailable', { cause: error }), diagnostics());
		}
	};
}
