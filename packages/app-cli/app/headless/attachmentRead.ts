import JoplinError from '@joplin/lib/JoplinError';
import Resource from '@joplin/lib/models/Resource';
import type { ResourceEntity } from '@joplin/lib/services/database/types';
import DecryptionWorker from '@joplin/lib/services/DecryptionWorker';
import EncryptionService from '@joplin/lib/services/e2ee/EncryptionService';
import ResourceFetcher from '@joplin/lib/services/ResourceFetcher';
import shim from '@joplin/lib/shim';
import { logHeadlessError, logHeadlessInfo } from './diagnostics';

/** One native resource ID requested by the headless attachment reader. */
interface PrepareAttachmentReadInput {
	/** Existing native resource ID. */
	id: string;
}

/** Configuration for the headless attachment preparation action. */
interface AttachmentReadOptions {
	/** Aborted when the headless core begins shutting down so polling exits immediately. */
	signal?: AbortSignal;
	/** Maximum time spent waiting for one resource's download and decryption. */
	readTimeoutMs?: number;
	/** Delay between local state checks while waiting for download or decryption. */
	pollIntervalMs?: number;
}

/** Safe metadata returned after the local resource blob is ready for a plaintext read. */
type AttachmentReadMetadata = Pick<ResourceEntity,
	'id' | 'title' | 'mime' | 'file_extension' | 'size' | 'created_time' | 'updated_time' |
	'encryption_applied' | 'encryption_blob_encrypted' | 'is_locked'>;

/** Native failure that the adapter can safely map to an unavailable attachment. */
interface AttachmentReadFailure {
	/** Stable public error envelope. */
	error: {
		/** Machine-readable reason for rejecting the request. */
		code: string;
		/** Bounded explanation without stored content or paths. */
		message: string;
		/** The requested file read was not prepared. */
		applied: false;
	};
}

/** Maximum time spent waiting for this resource's download and decryption. */
const defaultReadTimeoutMs = 30_000;
/** Poll the selected resource state without waiting for unrelated queue items. */
const defaultStatusPollIntervalMs = 100;
/** Bound periodic kvStore checks while waiting on DecryptionWorker. */
const defaultDecryptabilityCheckIntervalMs = 1_000;

/** Reject malformed action input before looking up a resource or touching its bytes. */
function validateInput(input: PrepareAttachmentReadInput): asserts input is PrepareAttachmentReadInput {
	if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'id') || typeof input.id !== 'string' || !/^[a-f0-9]{32}$/.test(input.id)) {
		throw new JoplinError('A valid attachment ID is required.', 'invalid_attachment_read_input');
	}
}

/** Return the resource fields the sidecar already exposes through its metadata read. */
function safeMetadata(resource: ResourceEntity, size: number): AttachmentReadMetadata {
	return {
		id: resource.id,
		title: resource.title,
		mime: resource.mime,
		file_extension: resource.file_extension,
		size,
		created_time: resource.created_time,
		updated_time: resource.updated_time,
		encryption_applied: resource.encryption_applied,
		encryption_blob_encrypted: resource.encryption_blob_encrypted,
		is_locked: resource.is_locked,
	};
}

/** Confirm that resource metadata no longer needs E2EE decryption. */
function hasPlaintextMetadata(resource: ResourceEntity): boolean {
	return resource.encryption_applied === 0 && resource.encryption_blob_encrypted === 0 && resource.is_locked === 0;
}

/** Exit immediately when the headless core is draining so shutdown never hits its hard timeout. */
function throwIfStopping(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	logHeadlessInfo('attachment-read', 'aborted-on-shutdown');
	throw new JoplinError('The attachment is unavailable.', 'attachment_unavailable');
}

/** Log a vetted operational preparation failure without raw paths or payloads, then reject safely. */
function failOperational(stage: string, code: string, message: string): never {
	logHeadlessError('attachment-read', stage, new JoplinError(message, code));
	throw new JoplinError('The attachment is unavailable.', 'attachment_unavailable');
}

/** Confirm the plaintext file exists on disk and resolve legacy -1 sizes from the local file. */
async function readyMetadata(resource: ResourceEntity): Promise<AttachmentReadMetadata> {
	const fullPath = Resource.fullPath(resource);
	if (!(await shim.fsDriver().exists(fullPath))) {
		failOperational('missing-decrypted-file', 'attachmentFileMissing', 'The attachment file is missing.');
	}
	let size = resource.size;
	if (!Number.isSafeInteger(size) || size < 0) {
		const stat = await shim.fsDriver().stat(fullPath);
		if (!stat || !Number.isSafeInteger(stat.size) || stat.size < 0) {
			failOperational('missing-decrypted-file', 'attachmentFileMissing', 'The attachment file size could not be read.');
		}
		size = stat.size;
	}
	return safeMetadata(resource, size);
}

/** Fail fast when no master key is loaded or this resource is disabled after repeated decryption failures. */
async function checkDecryptable(id: string): Promise<void> {
	if (EncryptionService.instance().loadedMasterKeysCount() === 0) {
		failOperational('missing-master-key', 'masterKeyNotLoaded', 'Decryption requires a master key that is not loaded.');
	}
	const disabledItems = await DecryptionWorker.instance().decryptionDisabledItems();
	if (disabledItems.some(item => item.id === id)) {
		failOperational('decryption-disabled', 'attachmentDecryptionDisabled', 'The attachment is disabled after repeated decryption failures.');
	}
}

/** Sleep for one poll tick while waking immediately if shutdown aborts the signal. */
function waitForPoll(delayMs: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise(resolve => {
		const finish = () => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', finish);
			resolve();
		};
		const timer = setTimeout(finish, delayMs);
		signal?.addEventListener('abort', finish, { once: true });
	});
}

/** Fetch and decrypt one resource through Joplin's existing workers, with a bounded read wait. */
async function prepareRead(id: string, options: AttachmentReadOptions): Promise<AttachmentReadMetadata> {
	const readTimeoutMs = options.readTimeoutMs ?? defaultReadTimeoutMs;
	const pollIntervalMs = options.pollIntervalMs ?? defaultStatusPollIntervalMs;
	const decryptabilityCheckIntervalMs = Math.min(defaultDecryptabilityCheckIntervalMs, Math.max(pollIntervalMs, pollIntervalMs * 10));
	const signal = options.signal;
	const deadline = Date.now() + readTimeoutMs;
	let stage = 'load-resource';
	try {
		throwIfStopping(signal);
		let resource = await Resource.load(id);
		if (!resource || resource.is_locked !== 0 || resource.encryption_applied !== 0) {
			throw new JoplinError('The attachment is unavailable.', 'attachment_unavailable');
		}
		stage = 'read-local-state';
		let localState = await Resource.localState(resource);
		if (hasPlaintextMetadata(resource) && localState.fetch_status === Resource.FETCH_STATUS_DONE) {
			stage = 'check-resource-file';
			return await readyMetadata(resource);
		}
		if (localState.fetch_status !== Resource.FETCH_STATUS_DONE) {
			throwIfStopping(signal);
			if (localState.fetch_status === Resource.FETCH_STATUS_ERROR) {
				stage = 'reset-fetch-error';
				// Clear only download state. Resource.resetFetchErrorStatus also clears OCR results.
				await Resource.setLocalState(id, {
					...localState,
					fetch_status: Resource.FETCH_STATUS_IDLE,
					fetch_error: '',
				});
			}
			// markForDownload honors manual mode and queues only this ID through the configured fetcher.
			stage = 'queue-download';
			await ResourceFetcher.instance().markForDownload(id);
		}

		let decryptionScheduled = false;
		let lastDecryptabilityCheckAt = 0;
		while (Date.now() < deadline) {
			throwIfStopping(signal);
			stage = 'load-resource';
			resource = await Resource.load(id);
			if (!resource || resource.is_locked !== 0 || resource.encryption_applied !== 0) {
				throw new JoplinError('The attachment is unavailable.', 'attachment_unavailable');
			}
			stage = 'read-local-state';
			localState = await Resource.localState(resource);
			if (localState.fetch_status === Resource.FETCH_STATUS_ERROR) {
				failOperational('download-failed', 'attachmentDownloadFailed', 'The attachment download failed.');
			}
			if (localState.fetch_status === Resource.FETCH_STATUS_DONE) {
				if (resource.encryption_blob_encrypted === 1) {
					const now = Date.now();
					if (!decryptionScheduled || now - lastDecryptabilityCheckAt >= decryptabilityCheckIntervalMs) {
						stage = 'check-decryption-state';
						await checkDecryptable(id);
						lastDecryptabilityCheckAt = now;
					}
					if (!decryptionScheduled) {
						throwIfStopping(signal);
						// scheduleStart coalesces with the background worker; polling waits for this ID, not its whole batch.
						stage = 'schedule-decryption';
						await DecryptionWorker.instance().scheduleStart();
						decryptionScheduled = true;
					}
				} else if (resource.encryption_blob_encrypted === 0) {
					stage = 'check-resource-file';
					return await readyMetadata(resource);
				}
			}
			stage = 'wait-for-resource';
			await waitForPoll(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())), signal);
		}

		throwIfStopping(signal);
		failOperational('preparation-timeout', 'attachmentPreparationTimedOut', 'Waiting for attachment preparation timed out.');
	} catch (error) {
		if (error instanceof JoplinError && error.code === 'attachment_unavailable') throw error;
		logHeadlessError('attachment-read', stage, error);
		// The REST layer serializes thrown messages, so keep this failure content-free.
		throw new Error('Headless attachment read unavailable.');
	}
}

/** Return expected attachment-read failures in the stable headless action envelope. */
async function withKnownErrors(operation: ()=> Promise<AttachmentReadMetadata>): Promise<AttachmentReadMetadata | AttachmentReadFailure> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof JoplinError && error.code === 'invalid_attachment_read_input') {
			return { error: { code: 'invalid_attachment_read_input', message: error.message, applied: false } };
		}
		if (error instanceof JoplinError && error.code === 'attachment_unavailable') {
			return { error: { code: 'attachment_unavailable', message: 'The attachment is unavailable.', applied: false } };
		}
		throw error;
	}
}

/** Register the fixed native action that prepares one resource for a plaintext file read. */
export default function createHeadlessAttachmentReadActions(options: AttachmentReadOptions = {}) {
	/** Coalesce concurrent preparations for the same native resource ID. */
	const pendingReads = new Map<string, Promise<AttachmentReadMetadata>>();
	return Object.assign(Object.create(null), {
		/** Fetch and decrypt one attachment before the adapter reads its file through the Data API. */
		prepareAttachmentRead: (input: PrepareAttachmentReadInput) => withKnownErrors(async () => {
			validateInput(input);
			throwIfStopping(options.signal);
			let pending = pendingReads.get(input.id);
			if (!pending) {
				pending = prepareRead(input.id, options).finally(() => pendingReads.delete(input.id));
				pendingReads.set(input.id, pending);
			}
			return pending;
		}),
	});
}
