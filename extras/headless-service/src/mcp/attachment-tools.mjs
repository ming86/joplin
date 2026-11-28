import { ServiceError } from '../errors.mjs';
import { readBinaryFile } from './note-file-input.mjs';

const attachmentId = { type: 'string', pattern: '^[a-f0-9]{32}$' };
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const createAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const updateAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const base64 = '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$';
const nativeResult = Symbol('attachment_mcp_tool_result');

/** Identify an MCP result that already has content blocks and must pass through unchanged. */
export function isMcpToolResult(value) {
	return Boolean(value && typeof value === 'object' && value[nativeResult] === true);
}

/** Build a native MCP result with metadata text followed by embedded resources. */
export function embeddedResourcesResult(metadata, resourcesArray) {
	const result = {
		content: [
			{ type: 'text', text: JSON.stringify(metadata) },
			...resourcesArray.map(resource => ({ type: 'resource', resource })),
		],
		structuredContent: metadata,
		isError: false,
	};
	Object.defineProperty(result, nativeResult, { value: true });
	return result;
}

/** Build a native MCP result with metadata text and one embedded resource. */
export function embeddedResourceResult(metadata, uri, mimeType, blob) {
	return embeddedResourcesResult(metadata, [{ uri, mimeType, blob }]);
}

/** Escape a filename for a Joplin Markdown link label. */
function markdownLink(filename, resourceId) {
	const label = filename.replace(/[\\\[\]\r\n]/g, character => {
		if (character === '\r' || character === '\n') return ' ';
		return `\\${character}`;
	});
	return `[${label}](:/${resourceId})`;
}

/** Give the returned blob a stable, filename-aware Joplin resource URI. */
function resourceUri(resourceId, filename) {
	return `joplin-resource://${resourceId}/${encodeURIComponent(filename)}`;
}

/** Use the stored MIME type, falling back when the backend has none. */
function resourceMime(attachment) {
	return typeof attachment.mime === 'string' && attachment.mime ? attachment.mime : 'application/octet-stream';
}

/** Describe the downloadable binary file reference supplied by the client. */
const contentFile = {
	...object({
		download_url: { type: 'string', minLength: 1, description: 'Public HTTPS download URL.' },
		file_id: { type: 'string', minLength: 1, description: 'Client file id.' },
		mime_type: { type: 'string', description: 'Optional host metadata (ignored; use top-level mime).' },
		file_name: { type: 'string', description: 'Optional host metadata (ignored; use top-level filename).' },
	}, ['download_url', 'file_id']),
	description: 'Binary file upload via content_file for binary or large files (for hosts that supply public HTTPS file URLs; standard clients should use content_base64). Cannot combine with content_base64; top-level filename and mime override content_file.file_name and mime_type.',
};

/** Require one source and reserve its base64 representation before encoding or starting a native write. */
async function attachmentContent(args, readFile, signal, requestPayload) {
	const hasBase64 = Object.hasOwn(args, 'content_base64');
	const hasFile = Object.hasOwn(args, 'content_file');
	if (hasBase64 && hasFile) throw new ServiceError('attachment_content_conflict');
	if (!hasBase64 && !hasFile) throw new ServiceError('attachment_content_required');
	if (hasBase64) return args.content_base64;
	const bytes = await readFile(args.content_file, signal, requestPayload);
	requestPayload?.reserve(4 * Math.ceil(bytes.length / 3));
	return bytes.toString('base64');
}

/** Add attachment tools to the caller's fixed catalog, reusing its argument validation and error handling. */
export function registerAttachmentTools(add, service, { allowWrites = false, readFile = readBinaryFile } = {}) {
	add('list_note_attachments', 'List attachment metadata linked to a readable note (returns attachment ids for read_attachment or update_attachment). Encrypted or locked notes are unavailable.', object({
		note_id: { ...attachmentId, description: 'Readable note id.' },
	}, ['note_id']), async ({ note_id }, signal) => ({
		note_id,
		attachments: await service.listNoteAttachments(note_id, signal),
	}), readAnnotations);

	add('read_attachment', 'Read a readable, unlocked attachment by attachment id (from list_note_attachments, create_attachment, or note body :/id links). Returns metadata and file bytes as an embedded MCP resource.', object({
		id: { ...attachmentId, description: 'Attachment id (32-char hex).' },
	}, ['id']), async ({ id }, signal, context = {}) => {
		const attachment = await service.readAttachment(id, signal, context.responsePayload);
		const metadata = {
			...attachment,
			uri: resourceUri(attachment.id, attachment.filename),
		};
		delete metadata.contentBase64;
		return embeddedResourceResult(metadata, metadata.uri, resourceMime(attachment), attachment.contentBase64);
	}, readAnnotations);

	if (allowWrites) {
		const createSchema = object({
			filename: { type: 'string', description: 'Pathless filename to store for the attachment (used even when content_file.file_name is set).', minLength: 1 },
			content_base64: { type: 'string', description: 'Complete file bytes encoded as standard base64.', pattern: base64 },
			content_file: contentFile,
			title: { type: 'string', description: 'Optional display title (overrides filename for display title).' },
			mime: { type: 'string', description: 'Optional MIME type (takes precedence over content_file.mime_type).' },
		}, ['filename']);
		createSchema.anyOf = [{ required: ['content_base64'] }, { required: ['content_file'] }];
		createSchema.not = { required: ['content_base64', 'content_file'] };
		add('create_attachment', 'Upload a standalone attachment using content_file for binary or large files (when the host supplies public HTTPS file URLs) or content_base64 (mutually exclusive). Returns the attachment id and Markdown link to insert into a note with update_note.', createSchema, async (args, signal, context = {}) => {
			const contentBase64 = await attachmentContent(args, readFile, signal, context.requestPayload);
			const { filename, title, mime } = args;
			const attachment = await service.createAttachment({ filename, contentBase64, title, mime }, signal);
			return {
				...attachment,
				resource_id: attachment.id,
				filename,
				markdown_link: markdownLink(filename, attachment.id),
			};
		}, createAnnotations, { 'openai/fileParams': ['content_file'] });

		const updateSchema = object({
			id: { ...attachmentId, description: 'Attachment id (from list_note_attachments or create_attachment).' },
			title: { type: 'string', description: 'New display title (overrides filename for the display title when both are supplied).' },
			filename: { type: 'string', description: 'New pathless filename; updates title and file extension unless title is also supplied.', minLength: 1 },
			mime: { type: 'string', description: 'New MIME type.' },
			content_base64: { type: 'string', description: 'Replacement file bytes as standard base64.', pattern: base64 },
			content_file: contentFile,
		}, ['id']);
		updateSchema.minProperties = 2;
		updateSchema.not = { required: ['content_base64', 'content_file'] };
		add('update_attachment', 'Rename or replace a readable, unlocked attachment using content_file for binary or large replacements (when the host supplies public HTTPS file URLs) or content_base64 (mutually exclusive). Joplin note history does not preserve the previous binary contents.', updateSchema,
			async (args, signal, context = {}) => {
				const hasBase64 = Object.hasOwn(args, 'content_base64');
				const hasFile = Object.hasOwn(args, 'content_file');
				if (hasBase64 && hasFile) throw new ServiceError('attachment_content_conflict');
				const { id, title, filename, mime } = args;
				const contentBase64 = hasFile ? await attachmentContent(args, readFile, signal, context.requestPayload) : args.content_base64;
				return service.updateAttachment(id, {
					...(title === undefined ? {} : { title }),
					...(filename === undefined ? {} : { filename }),
					...(mime === undefined ? {} : { mime }),
					...(contentBase64 === undefined ? {} : { contentBase64 }),
				}, signal);
			}, updateAnnotations, { 'openai/fileParams': ['content_file'] });
	}
}
