const { test } = require('node:test');
const assert = require('node:assert/strict');
const load = require('./loadSource.cjs');

const resourceId = 'a'.repeat(32);

/** Build isolated native dependencies for the attachment preparation action. */
function fixture(options = {}) {
	let resource = {
		id: resourceId, title: 'photo', mime: 'image/jpeg', file_extension: 'jpg', size: options.size ?? 8,
		created_time: 10, updated_time: 20, encryption_applied: options.encryptedMetadata ? 1 : 0,
		encryption_blob_encrypted: options.blobEncrypted ?? 1,
		is_locked: 0, encryption_cipher_text: 'must-not-escape', file_extension_path: '/private/path',
		ocr_status: 3, ocr_text: 'recognized text', ocr_error: 'previous OCR error',
	};
	let fetchStatus = options.fetchStatus ?? 0;
	let localState = { id: 7, resource_id: resourceId, type_: 1, fetch_status: fetchStatus, fetch_error: options.fetchStatus === 3 ? 'private download detail' : '' };
	let loadCalls = 0;
	let downloadMarks = [];
	let resetFetchErrorCalls = 0;
	const localStateWrites = [];
	let decryptionCalls = 0;
	let statCalls = 0;
	const diagnostics = [];
	const infoLogs = [];
	let fileExists = options.fileExists ?? true;
	let fileStat = options.fileStat;
	let loadedMasterKeysCount = options.loadedMasterKeysCount ?? 1;
	let disabledItems = options.disabledItems ?? [];
	let decryptOnSchedule = options.decryptOnSchedule ?? true;

	const Resource = {
		FETCH_STATUS_IDLE: 0, FETCH_STATUS_STARTED: 1, FETCH_STATUS_DONE: 2, FETCH_STATUS_ERROR: 3,
		async load(id) {
			loadCalls++;
			assert.equal(id, resourceId);
			if (options.loadError) throw options.loadError;
			return options.missing ? null : { ...resource };
		},
		async localState() { return { ...localState }; },
		async setLocalState(id, nextState) {
			localState = { ...nextState, resource_id: id };
			fetchStatus = localState.fetch_status;
			localStateWrites.push({ ...localState });
		},
		fullPath(value) { return `/resource-dir/${value.id}.jpg`; },
		async resetFetchErrorStatus() {
			resetFetchErrorCalls++;
			fetchStatus = 0;
			resource = { ...resource, ocr_status: 0, ocr_text: '', ocr_error: '' };
		},
	};
	const fetcher = {
		async markForDownload(id) {
			downloadMarks.push(id);
			if (options.keepPendingFetch) return;
			fetchStatus = options.fetchError ? 3 : 2;
			localState = { ...localState, fetch_status: fetchStatus, fetch_error: options.fetchError ? 'private fetch failure' : '' };
		},
	};
	const worker = {
		async scheduleStart() {
			decryptionCalls++;
			if (!decryptOnSchedule) return;
			const finish = () => { resource = { ...resource, encryption_applied: 0, encryption_blob_encrypted: 0 }; };
			if (options.decryptDelayMs) setTimeout(finish, options.decryptDelayMs);
			else finish();
		},
		async decryptionDisabledItems() {
			return [...disabledItems];
		},
	};
	const actions = load('packages/app-cli/app/headless/attachmentRead.ts', {
		'@joplin/lib/JoplinError': class JoplinError extends Error { constructor(message, code) { super(message); this.code = code; } },
		'@joplin/lib/models/Resource': Resource,
		'@joplin/lib/services/DecryptionWorker': { instance: () => worker },
		'@joplin/lib/services/e2ee/EncryptionService': { instance: () => ({ loadedMasterKeysCount: () => loadedMasterKeysCount }) },
		'@joplin/lib/services/ResourceFetcher': { instance: () => fetcher },
		'@joplin/lib/shim': {
			fsDriver: () => ({
				exists: async () => fileExists,
				stat: async () => {
					statCalls++;
					return fileStat === undefined ? { size: resource.size } : fileStat;
				},
			}),
		},
		'./diagnostics': {
			logHeadlessError: (...args) => diagnostics.push(args),
			logHeadlessInfo: (...args) => infoLogs.push(args),
		},
	}).default(options.actionOptions);
	return {
		actions, Resource,
		get loadCalls() { return loadCalls; },
		get downloadMarks() { return downloadMarks; },
		get decryptionCalls() { return decryptionCalls; },
		get statCalls() { return statCalls; },
		get diagnostics() { return diagnostics; },
		get infoLogs() { return infoLogs; },
		get resetFetchErrorCalls() { return resetFetchErrorCalls; },
		get localStateWrites() { return localStateWrites; },
		get resource() { return { ...resource }; },
		setFileExists(value) { fileExists = value; },
		setDecryptOnSchedule(value) { decryptOnSchedule = value; },
		setDisabledItems(value) { disabledItems = value; },
		setLoadedMasterKeysCount(value) { loadedMasterKeysCount = value; },
	};
}

test('prepareAttachmentRead returns immediately on the already-ready plaintext fast path without scheduling workers', async () => {
	const f = fixture({ fetchStatus: 2, blobEncrypted: 0, size: 42 });
	const result = await f.actions.prepareAttachmentRead({ id: resourceId });
	assert.equal(result.id, resourceId);
	assert.equal(result.size, 42);
	assert.deepEqual(f.downloadMarks, []);
	assert.equal(f.decryptionCalls, 0);
	assert.equal(f.statCalls, 0);
	assert.equal(f.diagnostics.length, 0);
});

test('prepareAttachmentRead backfills legacy -1 resource sizes from the decrypted local file', async () => {
	const f = fixture({ fetchStatus: 2, blobEncrypted: 0, size: -1, fileStat: { size: 1234 } });
	const result = await f.actions.prepareAttachmentRead({ id: resourceId });
	assert.equal(result.size, 1234);
	assert.equal(f.statCalls, 1);

	const postDecrypt = fixture({ size: -1, fileStat: { size: 567 } });
	const prepared = await postDecrypt.actions.prepareAttachmentRead({ id: resourceId });
	assert.equal(prepared.size, 567);
	assert.equal(postDecrypt.statCalls, 1);
});

test('prepareAttachmentRead fetches the requested resource and waits for plaintext metadata', async () => {
	const f = fixture({ decryptDelayMs: 20 });
	const result = await f.actions.prepareAttachmentRead({ id: resourceId });
	assert.deepEqual(f.downloadMarks, [resourceId]);
	assert.equal(f.decryptionCalls, 1);
	assert.deepEqual(result, {
		id: resourceId, title: 'photo', mime: 'image/jpeg', file_extension: 'jpg', size: 8,
		created_time: 10, updated_time: 20, encryption_applied: 0, encryption_blob_encrypted: 0, is_locked: 0,
	});
	assert.ok(!JSON.stringify(result).includes('private'));
	assert.ok(!JSON.stringify(result).includes('cipher'));
});

test('prepareAttachmentRead coalesces concurrent requests for one resource', async () => {
	const f = fixture();
	const results = await Promise.all([
		f.actions.prepareAttachmentRead({ id: resourceId }),
		f.actions.prepareAttachmentRead({ id: resourceId }),
	]);
	assert.deepEqual(results[0], results[1]);
	assert.equal(f.downloadMarks.length, 1);
	assert.equal(f.decryptionCalls, 1);
});

test('prepareAttachmentRead retries a failed download through local state and preserves OCR results', async () => {
	const f = fixture({ fetchStatus: 3 });
	const result = await f.actions.prepareAttachmentRead({ id: resourceId });
	assert.equal(result.id, resourceId);
	assert.equal(f.resetFetchErrorCalls, 0);
	assert.deepEqual(f.localStateWrites, [{
		id: 7, resource_id: resourceId, type_: 1, fetch_status: 0, fetch_error: '',
	}]);
	assert.deepEqual({ ocr_status: f.resource.ocr_status, ocr_text: f.resource.ocr_text, ocr_error: f.resource.ocr_error }, {
		ocr_status: 3, ocr_text: 'recognized text', ocr_error: 'previous OCR error',
	});
});

test('prepareAttachmentRead logs unexpected failures by stage and throws a safe backend error', async () => {
	const privateFailure = Object.assign(new Error('private resource path and server detail'), { code: 'private-fetch-code' });
	const f = fixture({ loadError: privateFailure });
	await assert.rejects(f.actions.prepareAttachmentRead({ id: resourceId }), error => {
		assert.equal(error.message, 'Headless attachment read unavailable.');
		assert.ok(!error.message.includes('private'));
		return true;
	});
	assert.equal(f.diagnostics.length, 1);
	assert.equal(f.diagnostics[0][0], 'attachment-read');
	assert.equal(f.diagnostics[0][1], 'load-resource');
	assert.equal(f.diagnostics[0][2], privateFailure);
});

test('prepareAttachmentRead rejects invalid, missing, locked, encrypted-metadata, missing-file, and fetch-failed resources safely', async () => {
	const invalid = fixture();
	assert.deepEqual(await invalid.actions.prepareAttachmentRead({ id: 'bad' }), {
		error: { code: 'invalid_attachment_read_input', message: 'A valid attachment ID is required.', applied: false },
	});
	assert.equal(invalid.loadCalls, 0);

	const missing = fixture({ missing: true });
	assert.equal((await missing.actions.prepareAttachmentRead({ id: resourceId })).error.code, 'attachment_unavailable');
	assert.equal(missing.diagnostics.length, 0);

	const locked = fixture();
	locked.Resource.load = async () => ({ id: resourceId, is_locked: 1 });
	assert.equal((await locked.actions.prepareAttachmentRead({ id: resourceId })).error.code, 'attachment_unavailable');
	assert.deepEqual(locked.downloadMarks, []);
	assert.equal(locked.diagnostics.length, 0);

	const encryptedMetadata = fixture({ encryptedMetadata: true });
	assert.equal((await encryptedMetadata.actions.prepareAttachmentRead({ id: resourceId })).error.code, 'attachment_unavailable');
	assert.deepEqual(encryptedMetadata.downloadMarks, []);
	assert.equal(encryptedMetadata.diagnostics.length, 0);

	const missingFile = fixture({ fetchStatus: 2, blobEncrypted: 0, fileExists: false });
	assert.equal((await missingFile.actions.prepareAttachmentRead({ id: resourceId })).error.code, 'attachment_unavailable');
	assert.equal(missingFile.diagnostics.length, 1);
	assert.equal(missingFile.diagnostics[0][1], 'missing-decrypted-file');
	assert.equal(missingFile.diagnostics[0][2].code, 'attachmentFileMissing');

	const fetchFailed = fixture({ fetchError: true });
	assert.equal((await fetchFailed.actions.prepareAttachmentRead({ id: resourceId })).error.code, 'attachment_unavailable');
	assert.equal(fetchFailed.decryptionCalls, 0);
	assert.equal(fetchFailed.diagnostics.length, 1);
	assert.equal(fetchFailed.diagnostics[0][1], 'download-failed');
	assert.equal(fetchFailed.diagnostics[0][2].code, 'attachmentDownloadFailed');
	assert.ok(!JSON.stringify(fetchFailed.diagnostics).includes('private'));
});

test('prepareAttachmentRead times out when a blob stays encrypted and evicts pendingReads so retries execute fresh', async () => {
	const f = fixture({
		decryptOnSchedule: false,
		actionOptions: { readTimeoutMs: 25, pollIntervalMs: 5 },
	});
	const timedOut = await f.actions.prepareAttachmentRead({ id: resourceId });
	assert.equal(timedOut.error.code, 'attachment_unavailable');
	assert.equal(f.decryptionCalls, 1);
	assert.equal(f.diagnostics.length, 1);
	assert.equal(f.diagnostics[0][1], 'preparation-timeout');
	assert.equal(f.diagnostics[0][2].code, 'attachmentPreparationTimedOut');

	f.setDecryptOnSchedule(true);
	const recovered = await f.actions.prepareAttachmentRead({ id: resourceId });
	assert.equal(recovered.id, resourceId);
	assert.equal(recovered.encryption_blob_encrypted, 0);
	assert.equal(f.decryptionCalls, 2);
});

test('prepareAttachmentRead fails fast on missing master keys or disabled decryption items without burning the timeout', async () => {
	const noMasterKey = fixture({
		loadedMasterKeysCount: 0,
		actionOptions: { readTimeoutMs: 5000, pollIntervalMs: 50 },
	});
	const startedNoKey = Date.now();
	assert.equal((await noMasterKey.actions.prepareAttachmentRead({ id: resourceId })).error.code, 'attachment_unavailable');
	assert.ok(Date.now() - startedNoKey < 500);
	assert.equal(noMasterKey.decryptionCalls, 0);
	assert.equal(noMasterKey.diagnostics.length, 1);
	assert.equal(noMasterKey.diagnostics[0][1], 'missing-master-key');
	assert.equal(noMasterKey.diagnostics[0][2].code, 'masterKeyNotLoaded');

	const disabled = fixture({
		disabledItems: [{ type_: 4, id: resourceId, reason: 'bad ciphertext' }],
		actionOptions: { readTimeoutMs: 5000, pollIntervalMs: 50 },
	});
	const startedDisabled = Date.now();
	assert.equal((await disabled.actions.prepareAttachmentRead({ id: resourceId })).error.code, 'attachment_unavailable');
	assert.ok(Date.now() - startedDisabled < 500);
	assert.equal(disabled.decryptionCalls, 0);
	assert.equal(disabled.diagnostics.length, 1);
	assert.equal(disabled.diagnostics[0][1], 'decryption-disabled');
	assert.equal(disabled.diagnostics[0][2].code, 'attachmentDecryptionDisabled');
	assert.ok(!JSON.stringify(disabled.diagnostics).includes('bad ciphertext'));
});

test('prepareAttachmentRead aborts immediately when core shutdown signals while polling', async () => {
	const controller = new AbortController();
	const f = fixture({
		keepPendingFetch: true,
		actionOptions: { signal: controller.signal, readTimeoutMs: 5000, pollIntervalMs: 1000 },
	});
	const started = Date.now();
	const pending = f.actions.prepareAttachmentRead({ id: resourceId });
	setTimeout(() => controller.abort(), 15);
	const result = await pending;
	assert.equal(result.error.code, 'attachment_unavailable');
	assert.ok(Date.now() - started < 500);
	assert.deepEqual(f.infoLogs, [['attachment-read', 'aborted-on-shutdown']]);
	assert.equal(f.diagnostics.length, 0);
});
