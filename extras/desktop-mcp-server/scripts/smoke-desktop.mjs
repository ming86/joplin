#!/usr/bin/env node
/**
 * Disposable live smoke test against a real running, unmodified Joplin Desktop instance.
 *
 * Refuses to execute unless --confirm-live and a Desktop Web Clipper token (--token or
 * JOPLIN_API_TOKEN) are explicitly provided. Creates one synthetic temporary notebook plus
 * synthetic notes, tags, and attachments, exercises the full HTTP MCP stack, validates every
 * tool response against outputSchemas, and permanently deletes every synthetic item in finally.
 */
import assert from 'node:assert/strict';
import { createDesktopClient } from '../src/desktop/client.mjs';
import { startMcpHttpServer } from '../src/mcp/http.mjs';
import { modernProtocolVersion } from '../src/mcp/session.mjs';
import { validateArguments } from '../src/mcp/primitives.mjs';
import { outputSchemas } from '../src/mcp/schemas.mjs';

function parseSmokeArgs(argv, env = process.env) {
	let confirmLive = false;
	let token = env.JOPLIN_API_TOKEN;
	let joplinUrl = env.JOPLIN_BASE_URL;
	let allowInsecureHttp = env.JOPLIN_ALLOW_INSECURE_HTTP === 'true';

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--confirm-live') {
			confirmLive = true;
		} else if (arg === '--allow-insecure-http') {
			allowInsecureHttp = true;
		} else if (arg === '--token') {
			token = argv[++i];
		} else if (arg.startsWith('--token=')) {
			token = arg.slice('--token='.length);
		} else if (arg === '--joplin-url') {
			joplinUrl = argv[++i];
		} else if (arg.startsWith('--joplin-url=')) {
			joplinUrl = arg.slice('--joplin-url='.length);
		} else if (arg === '-h' || arg === '--help') {
			process.stdout.write(
				'Usage: node scripts/smoke-desktop.mjs --confirm-live --token <desktop-token> [--joplin-url <url>]\n',
			);
			process.exit(0);
		} else {
			throw new Error(`Unknown flag: ${arg}`);
		}
	}

	if (!confirmLive) {
		throw new Error('Refusing to mutate a live Joplin Desktop vault without --confirm-live');
	}
	if (!token || /\s/.test(token)) {
		throw new Error('Provide a valid Desktop Web Clipper token via --token or JOPLIN_API_TOKEN');
	}
	return { token, joplinUrl, allowInsecureHttp };
}

async function callMcp(baseUrl, token, id, method, params = {}) {
	const headers = {
		'Content-Type': 'application/json',
		Accept: 'application/json',
		Authorization: `Bearer ${token}`,
		'MCP-Protocol-Version': modernProtocolVersion,
		'Mcp-Method': method,
	};
	if (method === 'tools/call') headers['Mcp-Name'] = params.name;
	if (method === 'resources/read') headers['Mcp-Name'] = params.uri;

	const body = {
		jsonrpc: '2.0',
		id,
		method,
		params: {
			...params,
			_meta: {
				'io.modelcontextprotocol/protocolVersion': modernProtocolVersion,
				'io.modelcontextprotocol/clientCapabilities': {},
				'io.modelcontextprotocol/clientInfo': { name: 'smoke-desktop', version: '0.1.0' },
			},
		},
	};
	const res = await fetch(`${baseUrl}/mcp`, {
		method: 'POST',
		headers,
		body: JSON.stringify(body),
	});
	const json = await res.json();
	return { status: res.status, json };
}

async function callTool(baseUrl, token, id, name, args = {}, { expectError = false } = {}) {
	const { status, json } = await callMcp(baseUrl, token, id, 'tools/call', { name, arguments: args });
	assert.equal(status, 200, `${name} HTTP status should be 200: ${JSON.stringify(json)}`);
	assert.equal(json.error, undefined, `${name} JSON-RPC error: ${JSON.stringify(json.error)}`);
	const result = json.result;
	if (expectError) {
		assert.equal(result.isError, true, `${name} expected isError=true`);
		assert.equal(result.structuredContent, undefined, `${name} error must omit structuredContent`);
		return JSON.parse(result.content[0].text);
	}
	assert.equal(result.isError, false, `${name} failed unexpectedly: ${result.content?.[0]?.text}`);
	const validationError = validateArguments(outputSchemas[name], result.structuredContent);
	assert.equal(validationError, null, `${name} structuredContent failed outputSchema: ${validationError}`);
	return result;
}

async function main() {
	const { token, joplinUrl, allowInsecureHttp } = parseSmokeArgs(process.argv.slice(2));
	const desktop = createDesktopClient({
		baseUrl: joplinUrl,
		allowInsecureHttp,
		skipPort: 0,
	});
	const server = await startMcpHttpServer({
		desktop,
		allowWrites: true,
		allowAttachmentWrites: true,
		listenHost: '127.0.0.1',
		listenPort: 0,
	});

	const createdNotes = [];
	const createdNotebooks = [];
	const createdTags = [];
	const createdAttachments = [];
	const auth = { token };
	let rpcId = 1;
	const stamp = Date.now();

	try {
		const health = await fetch(`${server.baseUrl}/healthz`).then(r => r.json());
		assert.deepEqual(health, { ok: true });
		const ready = await fetch(`${server.baseUrl}/readyz`);
		assert.equal(ready.status, 200, 'Joplin Desktop Web Clipper is not reachable via /readyz');

		const statusRes = await callTool(server.baseUrl, token, rpcId++, 'get_status');
		const status = statusRes.structuredContent;
		assert.equal(status.desktop_reachable, true);
		console.log(`Connected to Joplin Desktop on port ${status.desktop_port} (semantic=${status.semantic_search_available})`);

		// 1. Create synthetic notebook
		const nbRes = await callTool(server.baseUrl, token, rpcId++, 'create_notebook', {
			title: `[smoke-desktop-mcp-${stamp}]`,
		});
		const notebookId = nbRes.structuredContent.id;
		createdNotebooks.push(notebookId);

		// 2. Create note with multibyte CJK + emoji + external image URL
		const externalImgUrl = 'https://example.invalid/smoke-untouched.png';
		const initialBody = [
			'# Intro 日本語 🚀',
			'',
			`External image stays untouched: ![ext](${externalImgUrl})`,
			'',
			'## Details',
			'Line one alpha',
			'Line two beta',
			'',
		].join('\n');

		const createRes = await callTool(server.baseUrl, token, rpcId++, 'create_note', {
			title: `Smoke Note 日本語 ${stamp}`,
			notebook_id: notebookId,
			body: initialBody,
		});
		const noteId = createRes.structuredContent.id;
		createdNotes.push(noteId);
		const fp1 = createRes.structuredContent.note_fingerprint;

		// Verify read_note parity & untouched external image URL
		const readRes = await callTool(server.baseUrl, token, rpcId++, 'read_note', { id: noteId });
		assert.equal(readRes.structuredContent.body, initialBody);
		assert.equal(readRes.structuredContent.note_fingerprint, fp1);
		assert.ok(readRes.structuredContent.body.includes(externalImgUrl));

		// 3. Stale base_fingerprint conflict rejection
		const conflictErr = await callTool(
			server.baseUrl,
			token,
			rpcId++,
			'update_note',
			{ id: noteId, base_fingerprint: `v1:${'0'.repeat(64)}`, title: 'Should Fail' },
			{ expectError: true },
		);
		assert.equal(conflictErr.error.code, 'note_conflict');

		// 4. replace_text & body_patch updates
		const repRes = await callTool(server.baseUrl, token, rpcId++, 'update_note', {
			id: noteId,
			base_fingerprint: fp1,
			replace_text: { find: 'Line one alpha', replace: 'Line one ALPHA 🌟' },
		});
		assert.equal(repRes.structuredContent.changed, true);
		const fp2 = repRes.structuredContent.note_fingerprint;

		const patchRes = await callTool(server.baseUrl, token, rpcId++, 'update_note', {
			id: noteId,
			base_fingerprint: fp2,
			body_patch: '@@\n Line one ALPHA 🌟\n-Line two beta\n+Line two BETA 漢字\n',
		});
		assert.equal(patchRes.structuredContent.changed, true);
		const fp3 = patchRes.structuredContent.note_fingerprint;

		// 5. Outline, section, line range, metadata, file export + resources/read
		const outlineRes = await callTool(server.baseUrl, token, rpcId++, 'read_note', { id: noteId, outline: true });
		assert.ok(outlineRes.structuredContent.outline.length >= 2);
		const sectionRes = await callTool(server.baseUrl, token, rpcId++, 'read_note', { id: noteId, section: 'Details' });
		assert.ok(sectionRes.structuredContent.body.includes('Line two BETA 漢字'));
		const fileRes = await callTool(server.baseUrl, token, rpcId++, 'read_note', { id: noteId, output: 'file' });
		const exportUri = fileRes.structuredContent.file.uri;
		const readExport = await callMcp(server.baseUrl, token, rpcId++, 'resources/read', { uri: exportUri });
		assert.equal(readExport.status, 200);
		assert.ok(Buffer.from(readExport.json.result.contents[0].blob, 'base64').toString('utf8').includes('BETA 漢字'));

		// 6. search_notes (immediate basic /query + wait briefly for Desktop async FTS indexing) & grep_notes
		const basicSearchRes = await callTool(server.baseUrl, token, rpcId++, 'search_notes', {
			query: `/${stamp}`,
		});
		assert.ok(basicSearchRes.structuredContent.results.some(row => row.id === noteId), 'basic /query search_notes did not find synthetic note');

		let ftsFound = false;
		const ftsDeadline = Date.now() + 15_000;
		while (Date.now() < ftsDeadline) {
			const searchRes = await callTool(server.baseUrl, token, rpcId++, 'search_notes', {
				query: String(stamp),
			});
			if (searchRes.structuredContent.results.some(row => row.id === noteId)) {
				ftsFound = true;
				break;
			}
			await new Promise(resolve => setTimeout(resolve, 500));
		}
		assert.ok(ftsFound, 'FTS search_notes did not find synthetic note within 15s');

		const grepRes = await callTool(server.baseUrl, token, rpcId++, 'grep_notes', {
			pattern: 'BETA 漢字',
			notebook_ids: [notebookId],
		});
		assert.equal(grepRes.structuredContent.matches.length, 1);
		assert.equal(grepRes.structuredContent.matches[0].note_fingerprint, fp3);

		// 7. Tags
		const tagRes = await callTool(server.baseUrl, token, rpcId++, 'create_tag', { title: `smoke-tag-${stamp}` });
		createdTags.push(tagRes.structuredContent.id);
		const manageRes = await callTool(server.baseUrl, token, rpcId++, 'manage_tags', {
			note_id: noteId,
			add: [`smoke-tag-${stamp}`],
		});
		assert.ok(manageRes.structuredContent.tags.includes(`smoke-tag-${stamp}`));

		// 8. Trash & Restore (note preserving user_updated_time, and notebook)
		const beforeTrash = await desktop.requestJson('GET', `/notes/${noteId}`, {
			query: { fields: 'id,user_updated_time' },
			auth,
		});
		await callTool(server.baseUrl, token, rpcId++, 'move_note_to_trash', { id: noteId });
		const trashRes = await callTool(server.baseUrl, token, rpcId++, 'list_trash', { limit: 100 });
		assert.ok(trashRes.structuredContent.items.some(item => item.id === noteId));
		const restoredNote = await callTool(server.baseUrl, token, rpcId++, 'restore_note', { id: noteId });
		assert.equal(restoredNote.structuredContent.parent_id, notebookId);
		const afterRestore = await desktop.requestJson('GET', `/notes/${noteId}`, {
			query: { fields: 'id,user_updated_time' },
			auth,
		});
		assert.equal(afterRestore.user_updated_time, beforeTrash.user_updated_time, 'restore_note must preserve user_updated_time');

		await callTool(server.baseUrl, token, rpcId++, 'move_notebook_to_trash', { id: notebookId, recursive: true });
		const restoredNb = await callTool(server.baseUrl, token, rpcId++, 'restore_notebook', { id: notebookId });
		assert.equal(restoredNb.structuredContent.restored, true);

		// 9. Attachment create / read / update roundtrip
		const payloadV1 = Buffer.from('hello desktop attachment v1', 'utf8');
		const attCreate = await callTool(server.baseUrl, token, rpcId++, 'create_attachment', {
			filename: `smoke-${stamp}.txt`,
			mime: 'text/plain',
			content_base64: payloadV1.toString('base64'),
		});
		const attId = attCreate.structuredContent.id;
		createdAttachments.push(attId);

		const attRead = await callTool(server.baseUrl, token, rpcId++, 'read_attachment', { id: attId });
		assert.equal(Buffer.from(attRead.content[1].resource.blob, 'base64').toString('utf8'), payloadV1.toString('utf8'));

		const payloadV2 = Buffer.from('updated desktop attachment v2', 'utf8');
		await callTool(server.baseUrl, token, rpcId++, 'update_attachment', {
			id: attId,
			title: `smoke-updated-${stamp}.txt`,
			content_base64: payloadV2.toString('base64'),
		});
		const attRead2 = await callTool(server.baseUrl, token, rpcId++, 'read_attachment', { id: attId });
		assert.equal(Buffer.from(attRead2.content[1].resource.blob, 'base64').toString('utf8'), payloadV2.toString('utf8'));

		// 10. Optional semantic_search_notes check if Desktop MCP exposed it
		if (status.semantic_search_available) {
			await callTool(server.baseUrl, token, rpcId++, 'semantic_search_notes', { query: 'smoke test' });
		}

		console.log('Live Joplin Desktop smoke test passed completely!');
	} finally {
		// Clean up only synthetic items created during this run.
		for (const id of createdNotes) {
			await desktop.requestJson('DELETE', `/notes/${id}`, { query: { permanent: 1 }, writing: true, auth }).catch(() => {});
		}
		for (const id of createdAttachments) {
			await desktop.requestJson('DELETE', `/resources/${id}`, { query: { permanent: 1 }, writing: true, auth }).catch(() => {});
		}
		for (const id of createdTags) {
			await desktop.requestJson('DELETE', `/tags/${id}`, { writing: true, auth }).catch(() => {});
		}
		for (const id of createdNotebooks) {
			await desktop.requestJson('DELETE', `/folders/${id}`, { query: { permanent: 1 }, writing: true, auth }).catch(() => {});
		}
		await server.close();
	}
}

main().catch(error => {
	console.error(error?.stack || String(error));
	process.exitCode = 1;
});
