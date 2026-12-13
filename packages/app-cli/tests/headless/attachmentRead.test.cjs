const { test } = require('node:test');
const assert = require('node:assert/strict');
const load = require('./loadSource.cjs');

const resourceId = 'a'.repeat(32);

/** Build isolated native dependencies for the attachment preparation action. */
function fixture(options = {}) {
	let resource = {
		id: resourceId, title: 'photo', mime: 'image/jpeg', file_extension: 'jpg', size: 8,
		created_time: 10, updated_time: 20, encryption_applied: options.encryptedMetadata ? 1 : 0, encryption_blob_encrypted: 1,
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
	const diagnostics = [];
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
			fetchStatus = options.fetchError ? 3 : 2;
			localState = { ...localState, fetch_status: fetchStatus, fetch_error: options.fetchError ? 'private fetch failure' : '' };
		},
	};
	const worker = {
		async scheduleStart() {
			decryptionCalls++;
			const finish = () => { resource = { ...resource, encryption_applied: 0, encryption_blob_encrypted: 0 }; };
			if (options.decryptDelayMs) setTimeout(finish, options.decryptDelayMs);
			else finish();
		},
	};
	const actions = load('packages/app-cli/app/headless/attachmentRead.ts', {
		'@joplin/lib/JoplinError': class JoplinError extends Error { constructor(message, code) { super(message); this.code = code; } },
		'@joplin/lib/models/Resource': Resource,
		'@joplin/lib/services/DecryptionWorker': { instance: () => worker },
		'@joplin/lib/services/ResourceFetcher': { instance: () => fetcher },
		'@joplin/lib/shim': { fsDriver: () => ({ exists: async () => true }) },
		'./diagnostics': { logHeadlessError: (...args) => diagnostics.push(args) },
	}).default();
	return {
		actions, Resource, get loadCalls() { return loadCalls; }, get downloadMarks() { return downloadMarks; },
		get decryptionCalls() { return decryptionCalls; }, get diagnostics() { return diagnostics; },
		get resetFetchErrorCalls() { return resetFetchErrorCalls; }, get localStateWrites() { return localStateWrites; },
		get resource() { return { ...resource }; },
	};
}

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

test('prepareAttachmentRead rejects invalid, missing, locked, fetch-failed, and still-encrypted resources safely', async () => {
	const invalid = fixture();
	assert.deepEqual(await invalid.actions.prepareAttachmentRead({ id: 'bad' }), {
		error: { code: 'invalid_attachment_read_input', message: 'A valid attachment ID is required.', applied: false },
	});
	assert.equal(invalid.loadCalls, 0);

	const missing = fixture({ missing: true });
	assert.equal((await missing.actions.prepareAttachmentRead({ id: resourceId })).error.code, 'attachment_unavailable');

	const locked = fixture();
	locked.Resource.load = async () => ({ id: resourceId, is_locked: 1 });
	assert.equal((await locked.actions.prepareAttachmentRead({ id: resourceId })).error.code, 'attachment_unavailable');
	assert.deepEqual(locked.downloadMarks, []);

	const encryptedMetadata = fixture({ encryptedMetadata: true });
	assert.equal((await encryptedMetadata.actions.prepareAttachmentRead({ id: resourceId })).error.code, 'attachment_unavailable');
	assert.deepEqual(encryptedMetadata.downloadMarks, []);

	const fetchFailed = fixture({ fetchError: true });
	assert.equal((await fetchFailed.actions.prepareAttachmentRead({ id: resourceId })).error.code, 'attachment_unavailable');
	assert.equal(fetchFailed.decryptionCalls, 0);
});
