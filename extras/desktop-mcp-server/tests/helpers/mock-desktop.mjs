import http from 'node:http';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const EXTERNAL_IMAGE_PATTERN = /!\[[^\]]*\]\(\s*https?:\/\/[^)\s]+/i;

function makeId() {
	return randomBytes(16).toString('hex');
}

function nowMs() {
	return Date.now();
}

function sendJson(res, status, payload) {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		'Content-Type': 'application/json',
		'Content-Length': Buffer.byteLength(body),
	});
	res.end(body);
}

function sendText(res, status, text) {
	res.writeHead(status, {
		'Content-Type': 'text/plain; charset=utf-8',
		'Content-Length': Buffer.byteLength(text),
	});
	res.end(text);
}

function sendEmpty(res, status = 200) {
	res.writeHead(status, { 'Content-Length': '0' });
	res.end();
}

/** Decode a raw body buffer, optionally reproducing Desktop <= 3c7fdfea7 `body += chunk` corruption. */
function decodeRawText(rawBuffer, legacy3x, forceChunkSize) {
	if (!legacy3x) return rawBuffer.toString('utf8');
	const step = forceChunkSize ?? 1;
	let out = '';
	for (let i = 0; i < rawBuffer.length; i += step) {
		// Buffer.toString defaults to UTF-8 per chunk, corrupting split multibyte characters.
		out += rawBuffer.subarray(i, i + step);
	}
	return out;
}

/** Minimal binary-safe multipart/form-data parser for mock /resources uploads. */
function parseMultipart(rawBuffer, contentType, legacy3x, forceChunkSize) {
	const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
	if (!boundaryMatch) return null;
	const boundary = `--${boundaryMatch[1] ?? boundaryMatch[2]}`;
	const delimiter = Buffer.from(boundary);
	const parts = {};
	let offset = rawBuffer.indexOf(delimiter);
	while (offset !== -1) {
		let start = offset + delimiter.length;
		if (rawBuffer.subarray(start, start + 2).toString('latin1') === '--') break;
		if (rawBuffer.subarray(start, start + 2).toString('latin1') === '\r\n') start += 2;
		const headerEnd = rawBuffer.indexOf('\r\n\r\n', start);
		if (headerEnd === -1) break;
		const headersText = rawBuffer.subarray(start, headerEnd).toString('utf8');
		const dataStart = headerEnd + 4;
		const nextBoundary = rawBuffer.indexOf(delimiter, dataStart);
		if (nextBoundary === -1) break;
		let dataEnd = nextBoundary;
		if (rawBuffer.subarray(dataEnd - 2, dataEnd).toString('latin1') === '\r\n') dataEnd -= 2;
		const content = rawBuffer.subarray(dataStart, dataEnd);
		const nameMatch = headersText.match(/name="([^"]+)"/i);
		const filenameMatch = headersText.match(/filename="([^"]*)"/i);
		const typeMatch = headersText.match(/^content-type:\s*([^\r\n]+)/im);
		if (nameMatch) {
			const name = nameMatch[1];
			parts[name] = {
				filename: filenameMatch ? filenameMatch[1] : undefined,
				contentType: typeMatch ? typeMatch[1].trim() : undefined,
				bytes: Buffer.from(content),
				text: name === 'props' ? decodeRawText(content, legacy3x, forceChunkSize) : undefined,
			};
		}
		offset = nextBoundary;
	}
	return parts;
}

/** Pick requested fields while always retaining `id` (matching Joplin REST projection). */
function projectItem(item, fieldsParam, defaultKeys) {
	const keys = fieldsParam
		? [...new Set(['id', ...fieldsParam.split(',').map(k => k.trim()).filter(Boolean)])]
		: defaultKeys;
	const out = {};
	for (const key of keys) {
		if (Object.hasOwn(item, key)) out[key] = item[key];
	}
	return out;
}

function sortItems(items, orderBy, orderDir) {
	if (!orderBy) return items;
	const desc = String(orderDir ?? 'ASC').toUpperCase() === 'DESC';
	return [...items].sort((a, b) => {
		const av = a[orderBy] ?? '';
		const bv = b[orderBy] ?? '';
		if (av < bv) return desc ? 1 : -1;
		if (av > bv) return desc ? -1 : 1;
		return 0;
	});
}

function paginateItems(items, url, fieldsParam, defaultKeys) {
	const rawPage = Number(url.searchParams.get('page') ?? '1');
	const rawLimit = Number(url.searchParams.get('limit') ?? '100');
	const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
	const limit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 100) : 100;
	const sorted = sortItems(items, url.searchParams.get('order_by'), url.searchParams.get('order_dir'));
	const start = (page - 1) * limit;
	const slice = sorted.slice(start, start + limit);
	return {
		items: slice.map(item => projectItem(item, fieldsParam, defaultKeys)),
		// Faithful upstream off-by-one: `>= limit` emits a trailing empty page on exact multiples.
		has_more: slice.length >= limit,
	};
}

const NOTE_DEFAULT_KEYS = [
	'id', 'parent_id', 'title', 'body', 'created_time', 'updated_time', 'user_updated_time',
	'is_todo', 'todo_due', 'todo_completed', 'source', 'source_application', 'source_url',
	'markup_language', 'encryption_applied', 'deleted_time', 'is_locked', 'is_conflict',
	'conflict_original_id', 'share_id',
];
const FOLDER_DEFAULT_KEYS = ['id', 'title', 'parent_id', 'created_time', 'updated_time', 'encryption_applied', 'deleted_time', 'share_id'];
const TAG_DEFAULT_KEYS = ['id', 'title', 'created_time', 'updated_time', 'encryption_applied'];
const RESOURCE_DEFAULT_KEYS = [
	'id', 'title', 'mime', 'filename', 'file_extension', 'size', 'created_time', 'updated_time',
	'encryption_applied', 'encryption_blob_encrypted', 'is_locked',
];

const MOCK_MIME_TO_EXTENSION = new Map([
	['application/octet-stream', 'bin'],
	['image/png', 'png'],
	['image/jpeg', 'jpg'],
	['image/jpg', 'jpg'],
	['image/gif', 'gif'],
	['image/webp', 'webp'],
	['image/svg+xml', 'svg'],
	['image/bmp', 'bmp'],
	['image/tiff', 'tif'],
	['image/x-icon', 'ico'],
	['image/avif', 'avif'],
	['application/pdf', 'pdf'],
	['text/plain', 'txt'],
	['text/markdown', 'md'],
	['text/html', 'htm'],
	['text/css', 'css'],
	['application/javascript', 'js'],
	['application/json', 'json'],
	['application/xml', 'xml'],
	['text/csv', 'csv'],
	['application/rtf', 'rtf'],
	['text/calendar', 'ics'],
	['application/epub+zip', 'epub'],
	['application/zip', 'zip'],
	['application/x-tar', 'tar'],
	['application/x-7z-compressed', '7z'],
	['application/x-rar-compressed', 'rar'],
	['audio/mpeg', 'mp2'],
	['audio/wav', 'wav'],
	['audio/x-wav', 'wav'],
	['audio/ogg', 'oga'],
	['audio/mp4', 'm4a'],
	['audio/webm', 'weba'],
	['video/mp4', 'mp4'],
	['video/webm', 'webm'],
	['video/quicktime', 'mov'],
	['video/ogg', 'ogv'],
	['video/x-msvideo', 'avi'],
	['video/x-matroska', 'mkv'],
	['application/msword', 'doc'],
	['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
	['application/vnd.ms-excel', 'xls'],
	['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
	['application/vnd.ms-powerpoint', 'ppt'],
	['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
]);

/** Replicate Joplin's Resource.resourceFilename disk key (including application/octet-stream -> .bin). */
function mockResourceFilename(resource) {
	let ext = resource.file_extension || '';
	if (!ext && resource.mime) ext = MOCK_MIME_TO_EXTENSION.get(resource.mime.toLowerCase()) ?? '';
	return ext ? `${resource.id}.${ext}` : resource.id;
}

function readRawBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
		req.on('end', () => resolve(Buffer.concat(chunks)));
		req.on('error', reject);
	});
}

function validateModelTitle(title, { isFolder = false } = {}) {
	if (typeof title !== 'string') return null;
	if (title.includes('\0')) return 'Internal Server Error: Validation error: Title cannot contain null bytes';
	if (title.length > 4096) return 'Internal Server Error: Validation error: Title length cannot exceed 4096 characters';
	if (isFolder && title.trim().toLowerCase() === 'conflicts') {
		return 'Internal Server Error: Notebooks cannot be named "Conflicts"';
	}
	return null;
}

/**
 * Create an in-memory HTTP mock replicating stock Joplin Desktop's Data API and POST /mcp quirks.
 * @param {object} [options]
 */
export async function createMockDesktop(options = {}) {
	const config = {
		port: options.port ?? 0,
		token: options.token ?? 'test-desktop-token',
		emptyToken: Boolean(options.emptyToken),
		legacy3x: options.legacy3x ?? true,
		forceChunkSize: options.forceChunkSize ?? null,
		mcpEnabled: options.mcpEnabled ?? true,
		semanticToolEnabled: options.semanticToolEnabled ?? true,
		semanticIsError: options.semanticIsError ?? false,
		semanticErrorMessage: options.semanticErrorMessage ?? null,
		semanticRpcError: options.semanticRpcError ?? null,
		semanticResults: options.semanticResults ?? [],
		semanticCallHandler: options.semanticCallHandler ?? null,
		danglingResourceNotes: Boolean(options.danglingResourceNotes),
	};

	const state = {
		folders: new Map(),
		notes: new Map(),
		tags: new Map(),
		resources: new Map(),
		resourceBlobs: new Map(), // keyed by mockResourceFilename(resource)
		noteTags: new Map(), // tagId -> Set(noteId)
		resourceNotes: new Map(), // resourceId -> Set(noteId)
		requests: [],
	};

	function seedFolder(overrides = {}) {
		const ts = nowMs();
		const folder = {
			id: overrides.id ?? makeId(),
			title: overrides.title ?? 'Notebook',
			parent_id: overrides.parent_id ?? '',
			created_time: overrides.created_time ?? ts,
			updated_time: overrides.updated_time ?? ts,
			encryption_applied: overrides.encryption_applied ?? 0,
			deleted_time: overrides.deleted_time ?? 0,
			share_id: overrides.share_id ?? '',
			readOnly: Boolean(overrides.readOnly),
		};
		state.folders.set(folder.id, folder);
		return folder;
	}

	function seedNote(overrides = {}) {
		const ts = nowMs();
		const note = {
			id: overrides.id ?? makeId(),
			parent_id: overrides.parent_id ?? '',
			title: overrides.title ?? 'Untitled',
			body: overrides.body ?? '',
			created_time: overrides.created_time ?? ts,
			updated_time: overrides.updated_time ?? ts,
			user_updated_time: overrides.user_updated_time ?? ts,
			is_todo: overrides.is_todo ?? 0,
			todo_due: overrides.todo_due ?? 0,
			todo_completed: overrides.todo_completed ?? 0,
			source: overrides.source ?? '',
			source_application: overrides.source_application ?? '',
			source_url: overrides.source_url ?? '',
			markup_language: overrides.markup_language ?? 1,
			encryption_applied: overrides.encryption_applied ?? 0,
			deleted_time: overrides.deleted_time ?? 0,
			is_locked: overrides.is_locked ?? 0,
			is_conflict: overrides.is_conflict ?? 0,
			conflict_original_id: overrides.conflict_original_id ?? '',
			share_id: overrides.share_id ?? '',
			readOnly: Boolean(overrides.readOnly),
		};
		state.notes.set(note.id, note);
		return note;
	}

	function seedTag(overrides = {}) {
		const ts = nowMs();
		const tag = {
			id: overrides.id ?? makeId(),
			title: overrides.title ?? 'tag',
			created_time: overrides.created_time ?? ts,
			updated_time: overrides.updated_time ?? ts,
			encryption_applied: overrides.encryption_applied ?? 0,
		};
		state.tags.set(tag.id, tag);
		return tag;
	}

	function seedResource(overrides = {}) {
		const ts = nowMs();
		const bytes = overrides.bytes !== undefined ? Buffer.from(overrides.bytes) : Buffer.from('mock-blob');
		const resource = {
			id: overrides.id ?? makeId(),
			title: overrides.title ?? 'file.txt',
			mime: overrides.mime ?? 'text/plain',
			filename: overrides.filename ?? '',
			file_extension: overrides.file_extension ?? 'txt',
			size: overrides.size ?? bytes.length,
			created_time: overrides.created_time ?? ts,
			updated_time: overrides.updated_time ?? ts,
			encryption_applied: overrides.encryption_applied ?? 0,
			encryption_blob_encrypted: overrides.encryption_blob_encrypted ?? 0,
			is_locked: overrides.is_locked ?? 0,
			fetchStatus: overrides.fetchStatus ?? 'done',
			hasBlob: overrides.hasBlob ?? true,
			bytes,
			danglingNotes: Boolean(overrides.danglingNotes),
		};
		state.resources.set(resource.id, resource);
		if (resource.hasBlob) {
			state.resourceBlobs.set(mockResourceFilename(resource), Buffer.from(bytes));
		}
		return resource;
	}

	function attachTag(tagId, noteId) {
		if (!state.noteTags.has(tagId)) state.noteTags.set(tagId, new Set());
		state.noteTags.get(tagId).add(noteId);
	}

	function attachResource(resourceId, noteId) {
		if (!state.resourceNotes.has(resourceId)) state.resourceNotes.set(resourceId, new Set());
		state.resourceNotes.get(resourceId).add(noteId);
	}

	function isNoteReadOnly(note) {
		if (note.readOnly) return true;
		if (note.share_id && note.parent_id) {
			const folder = state.folders.get(note.parent_id);
			if (folder?.readOnly) return true;
		}
		return false;
	}

	function hasDuplicateTag(title, excludeId) {
		const needle = title.trim().toLowerCase();
		for (const tag of state.tags.values()) {
			if (tag.id !== excludeId && tag.title.trim().toLowerCase() === needle) return true;
		}
		return false;
	}

	function trashFolderTree(folderId) {
		const ts = nowMs();
		for (const note of state.notes.values()) {
			if (note.parent_id === folderId) {
				note.deleted_time = ts;
			}
		}
		for (const child of state.folders.values()) {
			if (child.parent_id === folderId) {
				trashFolderTree(child.id);
				child.deleted_time = ts;
			}
		}
	}

	function parseJsonBody(rawBuffer) {
		const rawText = decodeRawText(rawBuffer, config.legacy3x, config.forceChunkSize);
		const body = rawText.length ? JSON.parse(rawText) : {};
		return { rawText, body };
	}

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1');
		const pathname = url.pathname;
		const method = req.method ?? 'GET';
		const rawBuffer = await readRawBody(req);
		const record = {
			method,
			path: pathname,
			query: Object.fromEntries(url.searchParams.entries()),
			headers: { ...req.headers },
			rawBody: rawBuffer,
			body: undefined,
			hasExternalImageUrl: false,
			multipart: undefined,
		};
		state.requests.push(record);

		try {
			// GET /ping skips auth check on stock Desktop.
			if (method === 'GET' && pathname === '/ping') {
				return sendText(res, 200, 'JoplinClipperServer');
			}

			// Token check matches Api.ts:267 (empty api.token disables authentication).
			if (!config.emptyToken) {
				const supplied = url.searchParams.get('token');
				if (!supplied) return sendJson(res, 403, { error: 'Missing "token" parameter' });
				if (supplied !== config.token) return sendJson(res, 403, { error: 'Invalid "token" parameter' });
			}

			const fieldsParam = url.searchParams.get('fields');
			const includeDeleted = url.searchParams.get('include_deleted') === '1';
			const includeConflicts = url.searchParams.get('include_conflicts') === '1';

			// POST /mcp
			if (method === 'POST' && pathname === '/mcp') {
				if (!config.mcpEnabled) return sendJson(res, 403, { error: 'MCP server is disabled' });
				const { body } = parseJsonBody(rawBuffer);
				record.body = body;
				const id = body.id ?? null;
				if (body.method === 'tools/list') {
					const description = config.semanticToolEnabled
						? 'Semantic search across indexed Joplin notes.'
						: '(Disabled tool) semantic_search_notes is disabled.';
					return sendJson(res, 200, {
						jsonrpc: '2.0',
						id,
						result: {
							tools: [{
								name: 'semantic_search_notes',
								description,
								inputSchema: { type: 'object' },
							}],
						},
					});
				}
				if (body.method === 'tools/call' && body.params?.name === 'semantic_search_notes') {
					if (config.semanticRpcError) {
						return sendJson(res, 200, { jsonrpc: '2.0', id, error: config.semanticRpcError });
					}
					if (!config.semanticToolEnabled) {
						return sendJson(res, 200, {
							jsonrpc: '2.0',
							id,
							result: {
								isError: true,
								content: [{ type: 'text', text: '(Disabled tool) semantic_search_notes is disabled.' }],
							},
						});
					}
					const args = body.params?.arguments ?? {};
					if (args.notebook_id && args.tag_id) {
						return sendJson(res, 200, {
							jsonrpc: '2.0',
							id,
							result: {
								isError: true,
								content: [{ type: 'text', text: 'Pass either "notebook_id" or "tag_id", not both.' }],
							},
						});
					}
					if (config.semanticIsError) {
						return sendJson(res, 200, {
							jsonrpc: '2.0',
							id,
							result: {
								isError: true,
								content: [{ type: 'text', text: config.semanticErrorMessage ?? 'Semantic search failed' }],
							},
						});
					}
					if (config.semanticCallHandler) {
						const custom = await config.semanticCallHandler(args, body);
						return sendJson(res, 200, custom);
					}
					return sendJson(res, 200, {
						jsonrpc: '2.0',
						id,
						result: {
							content: [{
								type: 'text',
								text: JSON.stringify({
									results: config.semanticResults,
									total: config.semanticResults.length,
								}),
							}],
						},
					});
				}
				return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
			}

			// GET /search
			if (method === 'GET' && pathname === '/search') {
				const query = (url.searchParams.get('query') ?? '').trim().toLowerCase();
				const matches = [...state.notes.values()].filter(note => {
					if (note.deleted_time > 0) return false;
					if (note.is_conflict === 1) return false;
					if (!config.legacy3x && note.is_locked === 1) return false;
					if (!query) return false;
					return note.title.toLowerCase().includes(query) || note.body.toLowerCase().includes(query);
				});
				return sendJson(res, 200, paginateItems(matches, url, fieldsParam, NOTE_DEFAULT_KEYS));
			}

			// /notes
			if (method === 'GET' && pathname === '/notes') {
				const items = [...state.notes.values()].filter(note => {
					if (!includeDeleted && note.deleted_time > 0) return false;
					if (!includeConflicts && note.is_conflict === 1) return false;
					return true;
				});
				return sendJson(res, 200, paginateItems(items, url, fieldsParam, NOTE_DEFAULT_KEYS));
			}

			if (method === 'POST' && pathname === '/notes') {
				const { body } = parseJsonBody(rawBuffer);
				record.body = body;
				if (typeof body.body === 'string' && body.body.length > 0 && EXTERNAL_IMAGE_PATTERN.test(body.body)) {
					record.hasExternalImageUrl = true;
				}
				const titleError = validateModelTitle(body.title ?? '');
				if (titleError) return sendJson(res, 500, { error: titleError });
				if (typeof body.body === 'string' && body.body.includes('\0')) {
					return sendJson(res, 500, { error: 'Internal Server Error: Validation error: Body cannot contain null bytes' });
				}
				if (body.parent_id) {
					const parent = state.folders.get(body.parent_id);
					if (parent?.readOnly) {
						return sendJson(res, 500, { error: 'Internal Server Error: Cannot add an item as a child of a read-only item' });
					}
				}
				const ts = nowMs();
				const note = seedNote({
					...body,
					id: body.id ?? makeId(),
					title: body.title ?? '',
					body: body.body ?? '',
					created_time: ts,
					updated_time: ts,
					user_updated_time: body.user_updated_time ?? ts,
				});
				// Mirror upstream: return fields supplied/core defaults without inventing extra props.
				const response = { id: note.id, title: note.title, created_time: note.created_time, updated_time: note.updated_time };
				for (const key of Object.keys(body)) {
					if (Object.hasOwn(note, key)) response[key] = note[key];
				}
				return sendJson(res, 200, response);
			}

			const noteMatch = pathname.match(/^\/notes\/([a-f0-9]{32})$/);
			if (noteMatch) {
				const note = state.notes.get(noteMatch[1]);
				if (!note) return sendJson(res, 404, { error: 'Not Found' });
				if (method === 'GET') {
					return sendJson(res, 200, projectItem(note, fieldsParam, NOTE_DEFAULT_KEYS));
				}
				if (method === 'PUT') {
					const { body } = parseJsonBody(rawBuffer);
					record.body = body;
					if (note.encryption_applied === 1) {
						return sendJson(res, 500, { error: 'Internal Server Error: Encrypted items cannot be modified' });
					}
					if (Object.hasOwn(body, 'body') && note.is_locked === 1) {
						return sendJson(res, 403, { error: 'Cannot modify a locked note' });
					}
					if (isNoteReadOnly(note)) {
						return sendJson(res, 500, { error: 'Internal Server Error: Cannot change or delete a read-only item' });
					}
					if (Object.hasOwn(body, 'title')) {
						const titleError = validateModelTitle(body.title);
						if (titleError) return sendJson(res, 500, { error: titleError });
					}
					if (typeof body.body === 'string' && body.body.includes('\0')) {
						return sendJson(res, 500, { error: 'Internal Server Error: Validation error: Body cannot contain null bytes' });
					}
					const ts = nowMs();
					for (const [key, value] of Object.entries(body)) {
						if (key === 'id' || key === 'readOnly') continue;
						note[key] = value;
					}
					note.updated_time = ts;
					if (!Object.hasOwn(body, 'user_updated_time')) note.user_updated_time = ts;
					return sendJson(res, 200, projectItem(note, fieldsParam, NOTE_DEFAULT_KEYS));
				}
				if (method === 'DELETE') {
					if (url.searchParams.get('permanent') === '1') {
						state.notes.delete(note.id);
					} else {
						// Reproduces Note.batchDelete bypassing read-only share checks.
						note.deleted_time = nowMs();
					}
					return sendEmpty(res, 200);
				}
			}

			const noteTagsMatch = pathname.match(/^\/notes\/([a-f0-9]{32})\/tags$/);
			if (method === 'GET' && noteTagsMatch) {
				const noteId = noteTagsMatch[1];
				if (!state.notes.has(noteId)) return sendJson(res, 404, { error: 'Not Found' });
				const tags = [];
				for (const [tagId, noteIds] of state.noteTags.entries()) {
					if (noteIds.has(noteId) && state.tags.has(tagId)) tags.push(state.tags.get(tagId));
				}
				return sendJson(res, 200, paginateItems(tags, url, fieldsParam, TAG_DEFAULT_KEYS));
			}

			const noteResourcesMatch = pathname.match(/^\/notes\/([a-f0-9]{32})\/resources$/);
			if (method === 'GET' && noteResourcesMatch) {
				const noteId = noteResourcesMatch[1];
				if (!state.notes.has(noteId)) return sendJson(res, 404, { error: 'Not Found' });
				const resources = [];
				for (const [resourceId, noteIds] of state.resourceNotes.entries()) {
					if (noteIds.has(noteId) && state.resources.has(resourceId)) resources.push(state.resources.get(resourceId));
				}
				return sendJson(res, 200, paginateItems(resources, url, fieldsParam, RESOURCE_DEFAULT_KEYS));
			}

			// /folders
			if (method === 'GET' && pathname === '/folders') {
				const items = [...state.folders.values()].filter(folder => includeDeleted || folder.deleted_time === 0);
				return sendJson(res, 200, paginateItems(items, url, fieldsParam, FOLDER_DEFAULT_KEYS));
			}

			if (method === 'POST' && pathname === '/folders') {
				const { body } = parseJsonBody(rawBuffer);
				record.body = body;
				const titleError = validateModelTitle(body.title ?? '', { isFolder: true });
				if (titleError) return sendJson(res, 500, { error: titleError });
				if (body.parent_id) {
					const parent = state.folders.get(body.parent_id);
					if (parent?.readOnly) {
						return sendJson(res, 500, { error: 'Internal Server Error: Cannot add an item as a child of a read-only item' });
					}
				}
				const folder = seedFolder({ title: body.title, parent_id: body.parent_id ?? '' });
				return sendJson(res, 200, projectItem(folder, fieldsParam, FOLDER_DEFAULT_KEYS));
			}

			const folderMatch = pathname.match(/^\/folders\/([a-f0-9]{32})$/);
			if (folderMatch) {
				const folder = state.folders.get(folderMatch[1]);
				if (!folder) return sendJson(res, 404, { error: 'Not Found' });
				if (method === 'GET') {
					return sendJson(res, 200, projectItem(folder, fieldsParam, FOLDER_DEFAULT_KEYS));
				}
				if (method === 'PUT') {
					const { body } = parseJsonBody(rawBuffer);
					record.body = body;
					if (folder.readOnly) {
						return sendJson(res, 500, { error: 'Internal Server Error: Cannot change or delete a read-only item' });
					}
					if (Object.hasOwn(body, 'title')) {
						const titleError = validateModelTitle(body.title, { isFolder: true });
						if (titleError) return sendJson(res, 500, { error: titleError });
					}
					for (const [key, value] of Object.entries(body)) {
						if (key === 'id' || key === 'readOnly') continue;
						folder[key] = value;
					}
					folder.updated_time = nowMs();
					return sendJson(res, 200, projectItem(folder, fieldsParam, FOLDER_DEFAULT_KEYS));
				}
				if (method === 'DELETE') {
					// Reproduces Folder.batchDelete trashing child notes before checking folder readOnly.
					trashFolderTree(folder.id);
					if (folder.readOnly) {
						return sendJson(res, 500, { error: 'Internal Server Error: Cannot change or delete a read-only item' });
					}
					folder.deleted_time = nowMs();
					return sendEmpty(res, 200);
				}
			}

			const folderNotesMatch = pathname.match(/^\/folders\/([a-f0-9]{32})\/notes$/);
			if (method === 'GET' && folderNotesMatch) {
				const folderId = folderNotesMatch[1];
				if (!state.folders.has(folderId)) return sendJson(res, 404, { error: 'Not Found' });
				// Reproduces upstream GET /folders/:id/notes returning conflict notes unconditionally.
				const items = [...state.notes.values()].filter(note => {
					if (note.parent_id !== folderId) return false;
					if (!includeDeleted && note.deleted_time > 0) return false;
					return true;
				});
				return sendJson(res, 200, paginateItems(items, url, fieldsParam, NOTE_DEFAULT_KEYS));
			}

			// /tags
			if (method === 'GET' && pathname === '/tags') {
				return sendJson(res, 200, paginateItems([...state.tags.values()], url, fieldsParam, TAG_DEFAULT_KEYS));
			}

			if (method === 'POST' && pathname === '/tags') {
				const { body } = parseJsonBody(rawBuffer);
				record.body = body;
				const titleError = validateModelTitle(body.title ?? '');
				if (titleError) return sendJson(res, 500, { error: titleError });
				if (hasDuplicateTag(body.title)) {
					return sendJson(res, 500, { error: `Internal Server Error: The tag "${body.title}" already exists` });
				}
				const tag = seedTag({ title: body.title });
				return sendJson(res, 200, projectItem(tag, fieldsParam, TAG_DEFAULT_KEYS));
			}

			const tagMatch = pathname.match(/^\/tags\/([a-f0-9]{32})$/);
			if (tagMatch) {
				const tag = state.tags.get(tagMatch[1]);
				if (!tag) return sendJson(res, 404, { error: 'Not Found' });
				if (method === 'GET') {
					return sendJson(res, 200, projectItem(tag, fieldsParam, TAG_DEFAULT_KEYS));
				}
				if (method === 'PUT') {
					const { body } = parseJsonBody(rawBuffer);
					record.body = body;
					if (tag.encryption_applied === 1) {
						return sendJson(res, 500, { error: 'Internal Server Error: Encrypted items cannot be modified' });
					}
					if (Object.hasOwn(body, 'title')) {
						const titleError = validateModelTitle(body.title);
						if (titleError) return sendJson(res, 500, { error: titleError });
						if (hasDuplicateTag(body.title, tag.id)) {
							return sendJson(res, 500, { error: `Internal Server Error: The tag "${body.title}" already exists` });
						}
						tag.title = body.title;
					}
					tag.updated_time = nowMs();
					return sendJson(res, 200, projectItem(tag, fieldsParam, TAG_DEFAULT_KEYS));
				}
			}

			const tagNotesMatch = pathname.match(/^\/tags\/([a-f0-9]{32})\/notes$/);
			if (tagNotesMatch) {
				const tagId = tagNotesMatch[1];
				if (!state.tags.has(tagId)) return sendJson(res, 404, { error: 'Not Found' });
				if (method === 'GET') {
					const noteIds = state.noteTags.get(tagId) ?? new Set();
					const notes = [...noteIds].map(id => state.notes.get(id)).filter(Boolean);
					return sendJson(res, 200, paginateItems(notes, url, fieldsParam, NOTE_DEFAULT_KEYS));
				}
				if (method === 'POST') {
					const { body } = parseJsonBody(rawBuffer);
					record.body = body;
					if (!state.notes.has(body.id)) return sendJson(res, 404, { error: 'Not Found' });
					attachTag(tagId, body.id);
					return sendEmpty(res, 200);
				}
			}

			const tagNoteDeleteMatch = pathname.match(/^\/tags\/([a-f0-9]{32})\/notes\/([a-f0-9]{32})$/);
			if (method === 'DELETE' && tagNoteDeleteMatch) {
				const [, tagId, noteId] = tagNoteDeleteMatch;
				state.noteTags.get(tagId)?.delete(noteId);
				return sendEmpty(res, 200);
			}

			// /resources
			if (method === 'GET' && pathname === '/resources') {
				return sendJson(res, 200, paginateItems([...state.resources.values()], url, fieldsParam, RESOURCE_DEFAULT_KEYS));
			}

			if (method === 'POST' && pathname === '/resources') {
				const contentType = req.headers['content-type'] ?? '';
				if (!contentType.includes('multipart/form-data')) {
					return sendJson(res, 400, { error: 'Expected multipart/form-data' });
				}
				const parts = parseMultipart(rawBuffer, contentType, config.legacy3x, config.forceChunkSize);
				record.multipart = parts;
				if (!parts?.props) {
					return sendJson(res, 500, { error: 'Internal Server Error: SyntaxError: Unexpected token u in JSON at position 0' });
				}
				let props;
				try {
					props = JSON.parse(parts.props.text);
				} catch {
					return sendJson(res, 500, { error: 'Internal Server Error: SyntaxError: Invalid JSON in props' });
				}
				const dataPart = parts.data;
				if (!dataPart) return sendJson(res, 400, { error: 'Missing data field' });
				const uploadFilename = dataPart.filename ?? 'upload';
				const ext = path.extname(uploadFilename).replace(/^\./, '').toLowerCase();
				// Reproduces upstream ignoring props.mime and props.filename.
				const resource = seedResource({
					title: props.title ?? uploadFilename,
					mime: dataPart.contentType || 'application/octet-stream',
					filename: '',
					file_extension: ext,
					bytes: dataPart.bytes,
					size: dataPart.bytes.length,
				});
				return sendJson(res, 200, projectItem(resource, fieldsParam, RESOURCE_DEFAULT_KEYS));
			}

			const resourceMatch = pathname.match(/^\/resources\/([a-f0-9]{32})$/);
			if (resourceMatch) {
				const resource = state.resources.get(resourceMatch[1]);
				if (!resource) return sendJson(res, 404, { error: 'Not Found' });
				if (method === 'GET') {
					return sendJson(res, 200, projectItem(resource, fieldsParam, RESOURCE_DEFAULT_KEYS));
				}
				if (method === 'PUT') {
					const contentType = req.headers['content-type'] ?? '';
					if (contentType.includes('multipart/form-data')) {
						const parts = parseMultipart(rawBuffer, contentType, config.legacy3x, config.forceChunkSize);
						record.multipart = parts;
						if (!parts?.props) {
							return sendJson(res, 500, { error: 'Internal Server Error: SyntaxError: Unexpected token u in JSON at position 0' });
						}
						let props;
						try {
							props = JSON.parse(parts.props.text);
						} catch {
							return sendJson(res, 500, { error: 'Internal Server Error: SyntaxError: Invalid JSON in props' });
						}
						const dataPart = parts.data;
						// Reproduces Resource.save running BEFORE updateResourceBlobContent checks fetchStatus.
						if (props.title !== undefined) resource.title = props.title;
						if (dataPart) {
							resource.size = dataPart.bytes.length;
							resource.updated_time = nowMs();
						}
						if (resource.fetchStatus !== 'done') {
							return sendJson(res, 500, { error: 'Internal Server Error: Resource is not ready. Status: notDownloaded' });
						}
						if (dataPart) {
							resource.bytes = Buffer.from(dataPart.bytes);
							resource.hasBlob = true;
							state.resourceBlobs.set(mockResourceFilename(resource), Buffer.from(dataPart.bytes));
						}
						// Reproduces upstream sparse metadata response on multipart PUT.
						return sendJson(res, 200, {
							id: resource.id,
							title: resource.title,
							updated_time: resource.updated_time,
						});
					}
					const { body } = parseJsonBody(rawBuffer);
					record.body = body;
					if (resource.encryption_applied === 1) {
						return sendJson(res, 500, { error: 'Internal Server Error: Encrypted items cannot be modified' });
					}
					for (const [key, value] of Object.entries(body)) {
						if (key === 'id') continue;
						resource[key] = value;
					}
					resource.updated_time = nowMs();
					return sendJson(res, 200, projectItem(resource, fieldsParam, RESOURCE_DEFAULT_KEYS));
				}
			}

			const resourceFileMatch = pathname.match(/^\/resources\/([a-f0-9]{32})\/file$/);
			if (method === 'GET' && resourceFileMatch) {
				const resource = state.resources.get(resourceFileMatch[1]);
				if (!resource) return sendJson(res, 404, { error: 'Not Found' });
				const blobKey = mockResourceFilename(resource);
				const blob = resource.hasBlob ? state.resourceBlobs.get(blobKey) : undefined;
				if (!blob) {
					if (config.legacy3x) {
						return sendJson(res, 500, { error: `Internal Server Error: ENOENT: no such file or directory, open '${blobKey}'` });
					}
					return sendJson(res, 404, { error: 'Resource file not found' });
				}
				res.writeHead(200, {
					'Content-Type': resource.mime || 'application/octet-stream',
					'Content-Length': blob.length,
				});
				return res.end(blob);
			}

			const resourceNotesMatch = pathname.match(/^\/resources\/([a-f0-9]{32})\/notes$/);
			if (method === 'GET' && resourceNotesMatch) {
				const resource = state.resources.get(resourceNotesMatch[1]);
				if (!resource) return sendJson(res, 404, { error: 'Not Found' });
				if (resource.danglingNotes || config.danglingResourceNotes) {
					return sendJson(res, 500, { error: 'Internal Server Error: TypeError: Cannot convert undefined or null to object' });
				}
				const noteIds = state.resourceNotes.get(resource.id) ?? new Set();
				// Reproduces upstream returning locked notes unmasked.
				const notes = [...noteIds].map(id => state.notes.get(id)).filter(Boolean);
				return sendJson(res, 200, paginateItems(notes, url, fieldsParam, NOTE_DEFAULT_KEYS));
			}

			return sendJson(res, 404, { error: 'Not Found' });
		} catch (error) {
			return sendJson(res, 500, { error: `Internal Server Error: ${error.message}` });
		}
	});

	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(config.port, '127.0.0.1', resolve);
	});

	const address = server.address();
	const url = `http://127.0.0.1:${address.port}`;

	return {
		url,
		port: address.port,
		state,
		seedFolder,
		seedNote,
		seedTag,
		seedResource,
		attachTag,
		attachResource,
		getRequests: () => [...state.requests],
		clearRequests: () => { state.requests.length = 0; },
		setMcpState: partial => Object.assign(config, partial),
		setToken: nextToken => { config.token = nextToken; },
		setEmptyToken: flag => { config.emptyToken = Boolean(flag); },
		close: () => new Promise((resolve, reject) => {
			server.closeAllConnections?.();
			server.close(err => (err ? reject(err) : resolve()));
		}),
	};
}
