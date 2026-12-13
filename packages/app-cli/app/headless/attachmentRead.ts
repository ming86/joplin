import JoplinError from '@joplin/lib/JoplinError';
import Resource from '@joplin/lib/models/Resource';
import type { ResourceEntity } from '@joplin/lib/services/database/types';
import DecryptionWorker from '@joplin/lib/services/DecryptionWorker';
import ResourceFetcher from '@joplin/lib/services/ResourceFetcher';
import shim from '@joplin/lib/shim';
import { logHeadlessError } from './diagnostics';

/** One native resource ID requested by the headless attachment reader. */
interface PrepareAttachmentReadInput {
	/** Existing native resource ID. */
	id: string;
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
const readTimeoutMs = 30_000;
/** Poll the selected resource state without waiting for unrelated queue items. */
const statusPollIntervalMs = 100;
/** Coalesce concurrent preparations for the same native resource ID. */
const pendingReads = new Map<string, Promise<AttachmentReadMetadata>>();

/** Reject malformed action input before looking up a resource or touching its bytes. */
function validateInput(input: PrepareAttachmentReadInput): asserts input is PrepareAttachmentReadInput {
	if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'id') || typeof input.id !== 'string' || !/^[a-f0-9]{32}$/.test(input.id)) {
		throw new JoplinError('A valid attachment ID is required.', 'invalid_attachment_read_input');
	}
}

/** Return the resource fields the sidecar already exposes through its metadata read. */
function safeMetadata(resource: ResourceEntity): AttachmentReadMetadata {
	return {
		id: resource.id,
		title: resource.title,
		mime: resource.mime,
		file_extension: resource.file_extension,
		size: resource.size,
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

/** Fetch and decrypt one resource through Joplin's existing workers, with a bounded read wait. */
async function prepareRead(id: string): Promise<AttachmentReadMetadata> {
	const deadline = Date.now() + readTimeoutMs;
	let stage = 'load-resource';
	try {
		let resource = await Resource.load(id);
		if (!resource || resource.is_locked !== 0 || resource.encryption_applied !== 0) {
			throw new JoplinError('The attachment is unavailable.', 'attachment_unavailable');
		}
		stage = 'read-local-state';
		let localState = await Resource.localState(resource);
		if (hasPlaintextMetadata(resource) && localState.fetch_status === Resource.FETCH_STATUS_DONE) {
			stage = 'check-resource-file';
			if (await shim.fsDriver().exists(Resource.fullPath(resource))) return safeMetadata(resource);
		}
		if (localState.fetch_status !== Resource.FETCH_STATUS_DONE) {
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
		while (Date.now() < deadline) {
			stage = 'load-resource';
			resource = await Resource.load(id);
			if (!resource || resource.is_locked !== 0 || resource.encryption_applied !== 0) {
				throw new JoplinError('The attachment is unavailable.', 'attachment_unavailable');
			}
			stage = 'read-local-state';
			localState = await Resource.localState(resource);
			if (localState.fetch_status === Resource.FETCH_STATUS_ERROR) throw new JoplinError('The attachment is unavailable.', 'attachment_unavailable');
			if (localState.fetch_status === Resource.FETCH_STATUS_DONE) {
				if (resource.encryption_blob_encrypted === 1 && !decryptionScheduled) {
					// scheduleStart coalesces with the background worker; polling waits for this ID, not its whole batch.
					stage = 'schedule-decryption';
					await DecryptionWorker.instance().scheduleStart();
					decryptionScheduled = true;
				} else if (resource.encryption_blob_encrypted === 0) {
					stage = 'check-resource-file';
					if (await shim.fsDriver().exists(Resource.fullPath(resource))) return safeMetadata(resource);
					throw new JoplinError('The attachment is unavailable.', 'attachment_unavailable');
				}
			}
			stage = 'wait-for-resource';
			await new Promise(resolve => setTimeout(resolve, Math.min(statusPollIntervalMs, Math.max(1, deadline - Date.now()))));
		}

		throw new JoplinError('The attachment is unavailable.', 'attachment_unavailable');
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
export default function createHeadlessAttachmentReadActions() {
	return Object.assign(Object.create(null), {
		/** Fetch and decrypt one attachment before the adapter reads its file through the Data API. */
		prepareAttachmentRead: (input: PrepareAttachmentReadInput) => withKnownErrors(async () => {
			validateInput(input);
			let pending = pendingReads.get(input.id);
			if (!pending) {
				pending = prepareRead(input.id).finally(() => pendingReads.delete(input.id));
				pendingReads.set(input.id, pending);
			}
			return pending;
		}),
	});
}
