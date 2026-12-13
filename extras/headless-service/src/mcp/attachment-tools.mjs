import { ServiceError } from '../errors.mjs';
import { readBinaryFile } from './note-file-input.mjs';
import { id, exactObject, openWorldCreateAnnotations, openWorldUpdateAnnotations, readAnnotations } from './primitives.mjs';

const base64 = '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$';
const nativeResult = Symbol('attachment_mcp_tool_result');
/** Raster MIME types that MCP clients can render as inline image content. */
const rasterImageMimes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** Identify an MCP result whose file blocks the catalog preserves while projecting metadata. */
export function isMcpToolResult(value) {
	return Boolean(value && typeof value === 'object' && value[nativeResult] === true);
}

/** Mark metadata and the supplied file blocks for pass-through by the tool catalog. */
function nativeContentResult(metadata, fileBlocks) {
	const result = {
		content: [
			{ type: 'text', text: JSON.stringify(metadata) },
			...fileBlocks,
		],
		structuredContent: metadata,
		isError: false,
	};
	Object.defineProperty(result, nativeResult, { value: true });
	return result;
}

/** Build a native MCP result with metadata text followed by embedded resources. */
export function embeddedResourcesResult(metadata, resourcesArray) {
	return nativeContentResult(metadata, resourcesArray.map(resource => ({ type: 'resource', resource })));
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
const contentFile = exactObject({
	download_url: { type: 'string', minLength: 1, description: 'HTTPS download URL.' },
	file_id: { type: 'string', minLength: 1, description: 'Client file id.' },
	mime_type: { type: 'string', description: 'Ignored; use top-level mime.' },
	file_name: { type: 'string', description: 'Ignored; use top-level filename.' },
}, ['download_url', 'file_id'], 'Populated automatically by file-upload hosts; do not supply local paths or invented URLs.');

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
	add('list_note_attachments', 'Given note_id, list decrypted metadata for unlocked attachments linked from that note, including files awaiting local decryption; use list_attachment_notes for reverse lookup.', exactObject({
		note_id: { ...id, description: 'Note id.' },
	}, ['note_id']), async ({ note_id }, signal) => ({
		note_id,
		attachments: await service.listNoteAttachments(note_id, signal),
	}), readAnnotations);

	const attachmentSources = allowWrites ? 'list_note_attachments, create_attachment, or :/id links' : 'list_note_attachments or :/id links';
	add('read_attachment', `Read an attachment by id (from ${attachmentSources}). Joplin prepares pending local decryption before returning bytes. Returns metadata and file bytes as an image block for PNG, JPEG, WebP, or GIF, or as an embedded resource otherwise.`, exactObject({
		id: { ...id, description: 'Attachment id.' },
	}, ['id']), async ({ id }, signal, context = {}) => {
		const { contentBase64, ...attachment } = await service.readAttachment(id, signal, context.responsePayload);
		const metadata = {
			...attachment,
			uri: resourceUri(attachment.id, attachment.filename),
		};
		const mimeType = resourceMime(attachment);
		const normalizedMime = mimeType.split(';', 1)[0].trim().toLowerCase();
		if (rasterImageMimes.has(normalizedMime)) {
			return nativeContentResult(metadata, [{ type: 'image', data: contentBase64, mimeType: normalizedMime }]);
		}
		return embeddedResourceResult(metadata, metadata.uri, mimeType, contentBase64);
	}, readAnnotations);

	if (allowWrites) {
		const createSchema = exactObject({
			filename: { type: 'string', description: 'Pathless filename.', minLength: 1 },
			content_base64: { type: 'string', description: 'Base64-encoded file bytes.', pattern: base64 },
			content_file: contentFile,
			title: { type: 'string', description: 'Display title (overrides filename).' },
			mime: { type: 'string', description: 'MIME type.' },
		}, ['filename']);
		createSchema.anyOf = [{ required: ['content_base64'] }, { required: ['content_file'] }];
		createSchema.not = { required: ['content_base64', 'content_file'] };
		add('create_attachment', 'Upload an attachment via content_base64 or content_file (mutually exclusive). Returns the attachment id and Markdown link.', createSchema, async (args, signal, context = {}) => {
			const contentBase64 = await attachmentContent(args, readFile, signal, context.requestPayload);
			const { filename, title, mime } = args;
			const attachment = await service.createAttachment({ filename, contentBase64, title, mime }, signal);
			return {
				...attachment,
				resource_id: attachment.id,
				filename,
				markdown_link: markdownLink(filename, attachment.id),
			};
		}, openWorldCreateAnnotations, { 'openai/fileParams': ['content_file'] });

		const updateSchema = exactObject({
			id: { ...id, description: 'Attachment id.' },
			title: { type: 'string', description: 'Display title (overrides filename).' },
			filename: { type: 'string', description: 'Pathless filename (updates title and extension unless title is set).', minLength: 1 },
			mime: { type: 'string', description: 'MIME type.' },
			content_base64: { type: 'string', description: 'Replacement base64 file bytes.', pattern: base64 },
			content_file: contentFile,
		}, ['id']);
		updateSchema.minProperties = 2;
		updateSchema.not = { required: ['content_base64', 'content_file'] };
		add('update_attachment', 'Update attachment metadata or replace file bytes via content_base64 or content_file (mutually exclusive; previous bytes are not kept in note history).', updateSchema,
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
			}, openWorldUpdateAnnotations, { 'openai/fileParams': ['content_file'] });
	}
}
