import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDesktopClient } from '../src/desktop/client.mjs';
import { ServiceError } from '../src/errors.mjs';
import { startMcpHttpServer } from '../src/mcp/http.mjs';
import { modernProtocolVersion } from '../src/mcp/session.mjs';
import { validateArguments } from '../src/mcp/primitives.mjs';
import { outputSchemas } from '../src/mcp/schemas.mjs';
import { createMockDesktop } from './helpers/mock-desktop.mjs';

const DESKTOP_TOKEN = 'desktop-e2e-token';
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

async function mcpPost(baseUrl, id, method, params = {}) {
	const headers = {
		'Content-Type': 'application/json',
		Accept: 'application/json',
		Authorization: `Bearer ${DESKTOP_TOKEN}`,
		'MCP-Protocol-Version': modernProtocolVersion,
		'Mcp-Method': method,
	};
	if (method === 'tools/call') headers['Mcp-Name'] = params.name;
	if (method === 'resources/read') headers['Mcp-Name'] = params.uri;

	const res = await fetch(`${baseUrl}/mcp`, {
		method: 'POST',
		headers,
		body: JSON.stringify({
			jsonrpc: '2.0',
			id,
			method,
			params: {
				...params,
				_meta: {
					'io.modelcontextprotocol/protocolVersion': modernProtocolVersion,
					'io.modelcontextprotocol/clientCapabilities': {},
					'io.modelcontextprotocol/clientInfo': { name: 'e2e-test', version: '1.0.0' },
				},
			},
		}),
	});
	return { status: res.status, json: await res.json() };
}

test('end-to-end HTTP MCP execution of all 27 tools strictly validates every structuredContent against outputSchemas', async () => {
	const mock = await createMockDesktop({
		token: DESKTOP_TOKEN,
		mcpEnabled: true,
		semanticToolEnabled: true,
	});
	const desktop = createDesktopClient({ baseUrl: mock.url });

	// Stub file readers so body_file and content_file flows run offline deterministically.
	let bodyFileDownloads = 0;
	let binaryFileDownloads = 0;
	const server = await startMcpHttpServer({
		desktop,
		allowWrites: true,
		allowAttachmentWrites: true,
		listenHost: '127.0.0.1',
		listenPort: 0,
		readBodyFile: async (file, _signal, payloadOwner) => {
			bodyFileDownloads++;
			const text = `# Uploaded ${file.file_id}\nBody from HTTPS file\n`;
			payloadOwner?.reserve(Buffer.byteLength(text, 'utf8'));
			return text;
		},
		readFile: async (file, _signal, payloadOwner) => {
			binaryFileDownloads++;
			const buf = Buffer.from(`binary-from-${file.file_id}`, 'utf8');
			payloadOwner?.reserve(buf.length);
			return buf;
		},
	});

	const validatedTools = new Set();
	let nextId = 1;

	async function callToolSuccess(name, args = {}) {
		const { status, json } = await mcpPost(server.baseUrl, nextId++, 'tools/call', { name, arguments: args });
		assert.equal(status, 200, `${name} HTTP status expected 200, got ${status}: ${JSON.stringify(json)}`);
		assert.equal(json.error, undefined, `${name} RPC error: ${JSON.stringify(json.error)}`);
		const result = json.result;
		assert.equal(result.isError, false, `${name} returned tool error: ${result.content?.[0]?.text}`);
		assert.ok(result.structuredContent && typeof result.structuredContent === 'object', `${name} missing structuredContent`);
		const schemaError = validateArguments(outputSchemas[name], result.structuredContent);
		assert.equal(schemaError, null, `${name} structuredContent failed outputSchema: ${schemaError}\n${JSON.stringify(result.structuredContent, null, 2)}`);
		validatedTools.add(name);
		return result;
	}

	async function callToolError(name, args = {}) {
		const { status, json } = await mcpPost(server.baseUrl, nextId++, 'tools/call', { name, arguments: args });
		assert.equal(status, 200, `${name} tool error should return HTTP 200`);
		assert.equal(json.error, undefined);
		assert.equal(json.result.isError, true, `${name} expected isError=true`);
		assert.equal(json.result.structuredContent, undefined, `${name} error must omit structuredContent`);
		return JSON.parse(json.result.content[0].text);
	}

	try {
		// Verify catalog exposes all 27 tools and _meta['openai/fileParams'] hints
		const listRes = await mcpPost(server.baseUrl, nextId++, 'tools/list');
		assert.equal(listRes.status, 200);
		const definitions = new Map(listRes.json.result.tools.map(t => [t.name, t]));
		assert.equal(definitions.size, 27);
		assert.deepEqual(definitions.get('create_note')._meta, { 'openai/fileParams': ['body_file'] });
		assert.deepEqual(definitions.get('update_note')._meta, { 'openai/fileParams': ['body_file'] });
		assert.deepEqual(definitions.get('create_attachment')._meta, { 'openai/fileParams': ['content_file'] });
		assert.deepEqual(definitions.get('update_attachment')._meta, { 'openai/fileParams': ['content_file'] });

		// 1. get_status
		const statusRes = await callToolSuccess('get_status');
		assert.equal(statusRes.structuredContent.desktop_reachable, true);
		assert.equal(statusRes.structuredContent.allow_writes, true);
		assert.equal(statusRes.structuredContent.allow_attachment_writes, true);
		assert.equal(statusRes.structuredContent.desktop_mcp_enabled, true);
		assert.equal(statusRes.structuredContent.semantic_search_available, true);

		// 2. create_notebook, 3. update_notebook, 4. list_notebooks
		const rootNb = (await callToolSuccess('create_notebook', { title: 'Root NB' })).structuredContent;
		const childNb = (await callToolSuccess('create_notebook', { title: 'Child NB', parent_id: rootNb.id })).structuredContent;
		assert.equal(childNb.parent_id, rootNb.id);
		const renamedNb = (await callToolSuccess('update_notebook', { id: childNb.id, title: 'Child Renamed' })).structuredContent;
		assert.equal(renamedNb.title, 'Child Renamed');
		const notebooks = (await callToolSuccess('list_notebooks')).structuredContent;
		assert.equal(notebooks.notebooks.length, 2);

		// 5. create_note (inline + body_file)
		const mdBody = [
			'Preamble text line',
			'',
			'# Heading One',
			'First paragraph needle alpha',
			'',
			'## Subheading Two',
			'Second paragraph beta',
			'',
		].join('\n');
		const note1 = (await callToolSuccess('create_note', {
			title: 'Markdown Note',
			notebook_id: rootNb.id,
			body: mdBody,
			is_todo: false,
			source_url: 'https://example.com/source',
		})).structuredContent;

		// Mutual exclusion checked BEFORE downloading body_file
		const bodyConflictErr = await callToolError('create_note', {
			title: 'Bad',
			notebook_id: rootNb.id,
			body: 'a',
			body_file: { download_url: 'https://example.com/a.md', file_id: 'f1' },
		});
		assert.equal(bodyConflictErr.error.code, 'note_file_body_conflict');
		assert.equal(bodyFileDownloads, 0);

		const noteFromFile = (await callToolSuccess('create_note', {
			title: 'Uploaded Note',
			notebook_id: rootNb.id,
			body_file: { download_url: 'https://example.com/note.md', file_id: 'f1' },
		})).structuredContent;
		assert.equal(bodyFileDownloads, 1);

		// 6. read_note (inline, line range, outline, section, metadata, file + resources/list + resources/read)
		const inlineRead = (await callToolSuccess('read_note', { id: note1.id })).structuredContent;
		assert.equal(inlineRead.body, mdBody);
		assert.equal(inlineRead.note_fingerprint, note1.note_fingerprint);

		const lineRead = (await callToolSuccess('read_note', { id: note1.id, start_line: 3, end_line: 4 })).structuredContent;
		assert.equal(lineRead.body_start_line, 3);
		assert.equal(lineRead.body_end_line, 4);

		const outlineRead = (await callToolSuccess('read_note', { id: note1.id, outline: true })).structuredContent;
		assert.ok(outlineRead.outline.some(s => s.path === '0') && outlineRead.outline.some(s => s.heading === 'Heading One'));

		const sectionRead = (await callToolSuccess('read_note', { id: note1.id, section: 'Subheading Two' })).structuredContent;
		assert.equal(sectionRead.section_heading, 'Subheading Two');
		assert.ok(sectionRead.body.includes('Second paragraph beta'));

		const metaRead = (await callToolSuccess('read_note', { id: note1.id, output: 'metadata' })).structuredContent;
		assert.equal(metaRead.body, undefined);
		assert.equal(metaRead.body_length, mdBody.length);

		const fileRead = await callToolSuccess('read_note', { id: note1.id, output: 'file' });
		assert.equal(fileRead.content.length, 2);
		assert.equal(fileRead.content[1].type, 'resource');
		const noteFileUri = fileRead.structuredContent.file.uri;

		const resList = await mcpPost(server.baseUrl, nextId++, 'resources/list');
		assert.ok(resList.json.result.resources.some(r => r.uri === noteFileUri));
		const resRead = await mcpPost(server.baseUrl, nextId++, 'resources/read', { uri: noteFileUri });
		assert.equal(Buffer.from(resRead.json.result.contents[0].blob, 'base64').toString('utf8'), mdBody);

		// HTML note rejects outline/section with note_navigation_unsupported
		const htmlNote = mock.seedNote({ title: 'HTML', parent_id: rootNb.id, body: '<h1>Hi</h1>', markup_language: 2 });
		const htmlNavErr = await callToolError('read_note', { id: htmlNote.id, outline: true });
		assert.equal(htmlNavErr.error.code, 'note_navigation_unsupported');

		// read_note selector mutual-exclusion checks
		assert.equal((await callToolError('read_note', { id: note1.id, output: 'file', offset: 1 })).error.code, 'note_file_slice_conflict');
		assert.equal((await callToolError('read_note', { id: note1.id, outline: true, section: '0' })).error.code, 'note_navigation_conflict');
		assert.equal((await callToolError('read_note', { id: note1.id, start_line: 1, offset: 0 })).error.code, 'note_slice_conflict');
		assert.equal((await callToolError('read_note', { id: note1.id, start_line: 5, end_line: 2 })).error.code, 'invalid_note_line_range');

		// 7. update_note (replace_text, body_patch, body_file, mutual exclusion before download)
		const multiBodyErr = await callToolError('update_note', {
			id: note1.id,
			base_fingerprint: note1.note_fingerprint,
			body_patch: '@@\n-a\n+b\n',
			body_file: { download_url: 'https://example.com/u.md', file_id: 'f2' },
		});
		assert.equal(multiBodyErr.error.code, 'note_body_mode_conflict');
		assert.equal(bodyFileDownloads, 1);

		const patched = (await callToolSuccess('update_note', {
			id: note1.id,
			base_fingerprint: note1.note_fingerprint,
			replace_text: { find: 'needle alpha', replace: 'needle ALPHA' },
		})).structuredContent;
		assert.equal(patched.changed, true);

		const patched2 = (await callToolSuccess('update_note', {
			id: note1.id,
			base_fingerprint: patched.note_fingerprint,
			body_patch: '@@\n Second paragraph beta\n+Third line gamma\n',
		})).structuredContent;
		assert.equal(patched2.changed, true);

		await callToolSuccess('update_note', {
			id: noteFromFile.id,
			base_fingerprint: noteFromFile.note_fingerprint,
			body_file: { download_url: 'https://example.com/v2.md', file_id: 'f2' },
		});
		assert.equal(bodyFileDownloads, 2);

		// 8. list_notes, 9. search_notes, 10. semantic_search_notes, 11. grep_notes
		const listedNotes = (await callToolSuccess('list_notes', { notebook_id: rootNb.id })).structuredContent;
		assert.ok(listedNotes.notes.some(n => n.id === note1.id));

		const searched = (await callToolSuccess('search_notes', { query: 'needle' })).structuredContent;
		assert.ok(searched.results.some(r => r.id === note1.id && r.section_heading === 'Heading One'));

		mock.setMcpState({
			semanticResults: [{
				note_id: note1.id,
				title: 'Markdown Note',
				notebook_id: rootNb.id,
				chunk_index: 0,
				chunk_text: 'First paragraph needle ALPHA',
				score: 0.91234,
			}],
		});
		const semRes = (await callToolSuccess('semantic_search_notes', { query: 'needle', notebook_id: rootNb.id })).structuredContent;
		assert.equal(semRes.total, 1);
		assert.equal(semRes.results[0].score, 0.912);

		const grepped = (await callToolSuccess('grep_notes', {
			pattern: 'Third line gamma',
			notebook_ids: [rootNb.id],
			context_before: 1,
		})).structuredContent;
		assert.equal(grepped.matches.length, 1);
		assert.equal(grepped.matches[0].note_fingerprint, patched2.note_fingerprint);

		// 12. create_tag, 13. rename_tag, 14. list_tags, 15. manage_tags
		const tag = (await callToolSuccess('create_tag', { title: 'alpha-tag' })).structuredContent;
		const renamedTag = (await callToolSuccess('rename_tag', { id: tag.id, title: 'beta-tag' })).structuredContent;
		assert.equal(renamedTag.title, 'beta-tag');
		const allTags = (await callToolSuccess('list_tags')).structuredContent;
		assert.ok(allTags.tags.some(t => t.id === tag.id));
		const managed = (await callToolSuccess('manage_tags', { note_id: note1.id, add: ['beta-tag', 'gamma-tag'] })).structuredContent;
		assert.deepEqual([...managed.tags].sort(), ['beta-tag', 'gamma-tag']);

		// 16. list_conflicts, 17. read_conflict (inline, metadata, file + non-inline rejection)
		const conflictNote = mock.seedNote({
			title: 'Conflict Copy',
			parent_id: rootNb.id,
			body: 'Conflict version text',
			is_conflict: 1,
			conflict_original_id: note1.id,
		});
		const conflicts = (await callToolSuccess('list_conflicts')).structuredContent;
		assert.equal(conflicts.conflicts.length, 1);
		assert.equal(conflicts.conflicts[0].id, conflictNote.id);

		const conflictInline = (await callToolSuccess('read_conflict', { id: conflictNote.id })).structuredContent;
		assert.equal(conflictInline.conflict.status, 'available');
		assert.equal(conflictInline.original.status, 'available');
		await callToolSuccess('read_conflict', { id: conflictNote.id, output: 'metadata' });
		const conflictFile = await callToolSuccess('read_conflict', { id: conflictNote.id, output: 'file' });
		assert.equal(conflictFile.content.length, 3); // text + 2 embedded resources
		const conflictSliceErr = await callToolError('read_conflict', { id: conflictNote.id, output: 'file', offset: 1 });
		assert.equal(conflictSliceErr.error.code, 'note_file_slice_conflict');

		// 18. create_attachment (base64 PNG + content_file SVG), 19. update_attachment, 20. read_attachment,
		// 21. list_note_attachments, 22. list_attachment_notes + resources/read(joplin-resource://)
		const pngAtt = (await callToolSuccess('create_attachment', {
			filename: 'pixel.png',
			mime: 'image/png',
			content_base64: PNG_1X1_BASE64,
		})).structuredContent;
		assert.equal(pngAtt.markdown_link, `[pixel.png](:/${pngAtt.id})`);

		const svgAtt = (await callToolSuccess('create_attachment', {
			filename: 'diagram.svg',
			mime: 'image/svg+xml',
			content_file: { download_url: 'https://example.com/diagram.svg', file_id: 'bin1' },
		})).structuredContent;
		assert.equal(binaryFileDownloads, 1);

		const updatedSvg = (await callToolSuccess('update_attachment', {
			id: svgAtt.id,
			title: 'Diagram Updated.svg',
			content_file: { download_url: 'https://example.com/diagram2.svg', file_id: 'bin2' },
		})).structuredContent;
		assert.equal(binaryFileDownloads, 2);
		assert.equal(updatedSvg.title, 'Diagram Updated.svg');

		// Raster PNG returns image content block; SVG returns embedded resource block (NOT image!)
		const pngRead = await callToolSuccess('read_attachment', { id: pngAtt.id });
		assert.equal(pngRead.content[1].type, 'image');
		assert.equal(pngRead.content[1].mimeType, 'image/png');
		assert.equal(pngRead.content[1].data, PNG_1X1_BASE64);

		const svgRead = await callToolSuccess('read_attachment', { id: svgAtt.id });
		assert.equal(svgRead.content[1].type, 'resource');
		assert.equal(svgRead.content[1].resource.uri, svgRead.structuredContent.resource_uri);

		// resources/read for joplin-resource:// verifies canonical filename and returns blob
		const resAttOk = await mcpPost(server.baseUrl, nextId++, 'resources/read', { uri: pngRead.structuredContent.resource_uri });
		assert.equal(resAttOk.status, 200);
		assert.equal(resAttOk.json.result.contents[0].blob, PNG_1X1_BASE64);

		const resAttWrongName = await mcpPost(server.baseUrl, nextId++, 'resources/read', {
			uri: `joplin-resource://${pngAtt.id}/wrong.png`,
		});
		assert.equal(resAttWrongName.json.error.code, -32002);

		mock.attachResource(pngAtt.id, note1.id);
		const noteAtts = (await callToolSuccess('list_note_attachments', { note_id: note1.id })).structuredContent;
		assert.equal(noteAtts.attachments.length, 1);
		assert.equal(noteAtts.attachments[0].encryption_blob_encrypted, 0);

		const attNotes = (await callToolSuccess('list_attachment_notes', { id: pngAtt.id })).structuredContent;
		assert.equal(attNotes.notes.length, 1);
		assert.equal(attNotes.notes[0].id, note1.id);

		// 23. move_note_to_trash, 24. list_trash, 25. restore_note, 26. move_notebook_to_trash, 27. restore_notebook
		await callToolSuccess('move_note_to_trash', { id: noteFromFile.id });
		const trash = (await callToolSuccess('list_trash')).structuredContent;
		assert.ok(trash.items.some(i => i.id === noteFromFile.id && i.is_conflict === 0));
		const restoredNote = (await callToolSuccess('restore_note', { id: noteFromFile.id })).structuredContent;
		assert.equal(restoredNote.parent_id, rootNb.id);

		// Non-empty notebook error includes safe details { active_notes, active_sub_notebooks }
		const nonEmptyErr = await callToolError('move_notebook_to_trash', { id: rootNb.id });
		assert.equal(nonEmptyErr.error.code, 'notebook_not_empty');
		assert.deepEqual(nonEmptyErr.error.details, { active_notes: 3, active_sub_notebooks: 1 });

		const trashedNb = (await callToolSuccess('move_notebook_to_trash', { id: rootNb.id, recursive: true })).structuredContent;
		assert.equal(trashedNb.trashed_notes, 3);
		assert.equal(trashedNb.trashed_notebooks, 2);

		const restoredNb = (await callToolSuccess('restore_notebook', { id: rootNb.id })).structuredContent;
		assert.equal(restoredNb.restored, true);

		// Verify EVERY SINGLE ONE of the 27 tools was executed and strictly validated!
		assert.deepEqual([...validatedTools].sort(), Object.keys(outputSchemas).sort());
	} finally {
		await server.close();
		await mock.close();
	}
});

test('write-flag catalog sizes and safe error mapping never leak raw exceptions or tokens', async () => {
	const mock = await createMockDesktop({ token: DESKTOP_TOKEN, mcpEnabled: false });
	const desktop = createDesktopClient({
		baseUrl: mock.url,
		fetchImpl: async (url, init) => {
			if (new URL(url).pathname === '/tags') {
				throw new Error(`secret-leak token=${DESKTOP_TOKEN} private note text`);
			}
			return globalThis.fetch(url, init);
		},
	});
	// Write-enabled but attachment-writes disabled -> 24 tools (without semantic)
	const server = await startMcpHttpServer({
		desktop,
		allowWrites: true,
		allowAttachmentWrites: false,
		listenHost: '127.0.0.1',
		listenPort: 0,
		readBodyFile: async () => {
			throw new ServiceError('unexpected_unlisted_internal_code', { message: 'raw secret stack info' });
		},
	});
	try {
		const listRes = await mcpPost(server.baseUrl, 1, 'tools/list');
		const names = listRes.json.result.tools.map(t => t.name);
		assert.equal(names.length, 24);
		assert.equal(names.includes('create_attachment'), false);
		assert.equal(names.includes('update_attachment'), false);
		assert.equal(names.includes('semantic_search_notes'), false);

		// get_status reflects allow_writes: true, allow_attachment_writes: false
		const statusRes = await mcpPost(server.baseUrl, 2, 'tools/call', { name: 'get_status', arguments: {} });
		assert.equal(statusRes.json.result.structuredContent.allow_writes, true);
		assert.equal(statusRes.json.result.structuredContent.allow_attachment_writes, false);

		// Raw exception from fetchImpl is sanitized to backend_request_failed without leaking token or message
		const tagErrRes = await mcpPost(server.baseUrl, 3, 'tools/call', { name: 'list_tags', arguments: {} });
		assert.equal(tagErrRes.json.result.isError, true);
		assert.equal(tagErrRes.json.result.structuredContent, undefined);
		const tagErrText = tagErrRes.json.result.content[0].text;
		assert.equal(tagErrText.includes(DESKTOP_TOKEN), false);
		assert.equal(tagErrText.includes('secret-leak'), false);
		assert.equal(JSON.parse(tagErrText).error.code, 'backend_request_failed');

		// Unlisted ServiceError code maps to operation_failed without leaking raw message
		const nb = mock.seedFolder({ title: 'NB' });
		const unlistedErrRes = await mcpPost(server.baseUrl, 4, 'tools/call', {
			name: 'create_note',
			arguments: {
				title: 'X',
				notebook_id: nb.id,
				body_file: { download_url: 'https://example.com/a.md', file_id: 'f1' },
			},
		});
		const unlistedErr = JSON.parse(unlistedErrRes.json.result.content[0].text);
		assert.equal(unlistedErr.error.code, 'operation_failed');
		assert.equal(unlistedErr.error.message.includes('raw secret'), false);

		// Post-commit write failure exposes outcomeUnknown: true without leaking internal details
		const roFolder = mock.seedFolder({ title: 'RO', readOnly: true });
		mock.seedNote({ title: 'Inside', parent_id: roFolder.id });
		const unknownRes = await mcpPost(server.baseUrl, 5, 'tools/call', {
			name: 'move_notebook_to_trash',
			arguments: { id: roFolder.id, recursive: true },
		});
		const unknownErr = JSON.parse(unknownRes.json.result.content[0].text);
		assert.equal(unknownErr.error.code, 'write_outcome_unknown');
		assert.equal(unknownErr.error.outcomeUnknown, true);
	} finally {
		await server.close();
		await mock.close();
	}
});
