import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ServiceError } from '../index.mjs';
import { createMcpSession, modernProtocolVersion } from '../src/mcp/session.mjs';
import { createOutputSchemaTestSession, callOutputSchemaSamples } from './output-schema-fixtures.mjs';

const noteId = 'a'.repeat(32);
const notebookId = 'b'.repeat(32);
const revisionId = 'c'.repeat(32);
const resourceId = 'e'.repeat(32);

const modernMeta = {
	'io.modelcontextprotocol/protocolVersion': modernProtocolVersion,
	'io.modelcontextprotocol/clientCapabilities': {},
};

/** Recursive zero-dependency JSON Schema validator covering every keyword emitted by the MCP catalog. */
function validateJsonSchema(schema, value, path = '$') {
	const errors = [];
	if (!schema || typeof schema !== 'object') return errors;

	if (Object.hasOwn(schema, 'const')) {
		if (value !== schema.const) errors.push(`${path}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
	}
	if (schema.enum && !schema.enum.includes(value)) {
		errors.push(`${path}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`);
	}
	if (schema.type !== undefined) {
		const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
		const actual = value === null ? 'null'
			: Array.isArray(value) ? 'array'
				: typeof value === 'number' && Number.isInteger(value) ? 'integer'
					: typeof value;
		const matchesType = allowed.some(expected => expected === actual || (expected === 'number' && actual === 'integer'));
		if (!matchesType) {
			errors.push(`${path}: expected type ${JSON.stringify(schema.type)}, got ${actual}`);
			return errors;
		}
	}
	if (typeof value === 'string') {
		const codePoints = [...value].length;
		if (schema.minLength !== undefined && codePoints < schema.minLength) errors.push(`${path}: length ${codePoints} < minLength ${schema.minLength}`);
		if (schema.maxLength !== undefined && codePoints > schema.maxLength) errors.push(`${path}: length ${codePoints} > maxLength ${schema.maxLength}`);
		if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
		if (schema.format === 'date-time' && Number.isNaN(Date.parse(value))) errors.push(`${path}: invalid date-time ${JSON.stringify(value)}`);
	}
	if (typeof value === 'number') {
		if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
		if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
	}
	if (Array.isArray(value)) {
		if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: length ${value.length} < minItems ${schema.minItems}`);
		if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: length ${value.length} > maxItems ${schema.maxItems}`);
		if (schema.items) {
			for (let i = 0; i < value.length; i++) {
				errors.push(...validateJsonSchema(schema.items, value[i], `${path}[${i}]`));
			}
		}
	}
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		for (const key of schema.required ?? []) {
			if (!Object.hasOwn(value, key)) errors.push(`${path}: missing required key '${key}'`);
		}
		if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties) {
			errors.push(`${path}: key count ${Object.keys(value).length} < minProperties ${schema.minProperties}`);
		}
		const props = schema.properties ?? {};
		for (const [key, val] of Object.entries(value)) {
			if (Object.hasOwn(props, key)) {
				errors.push(...validateJsonSchema(props[key], val, `${path}.${key}`));
			} else if (schema.additionalProperties === false) {
				errors.push(`${path}: unexpected additional property '${key}'`);
			} else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
				errors.push(...validateJsonSchema(schema.additionalProperties, val, `${path}.${key}`));
			}
		}
	}
	if (schema.not) {
		const notErrors = validateJsonSchema(schema.not, value, path);
		if (notErrors.length === 0) errors.push(`${path}: matched forbidden 'not' schema`);
	}
	if (Array.isArray(schema.anyOf)) {
		const branchErrors = schema.anyOf.map(branch => validateJsonSchema(branch, value, path));
		if (!branchErrors.some(list => list.length === 0)) {
			errors.push(`${path}: failed all ${schema.anyOf.length} anyOf branches`);
		}
	}
	if (Array.isArray(schema.oneOf)) {
		const matches = schema.oneOf.filter(branch => validateJsonSchema(branch, value, path).length === 0).length;
		if (matches !== 1) errors.push(`${path}: expected exactly 1 oneOf match, got ${matches}`);
	}
	return errors;
}

/** Recursively check JSON Schema normalization invariants across every subschema. */
function assertNormalizedSchema(schema, path) {
	if (!schema || typeof schema !== 'object') return;
	if (Object.hasOwn(schema, 'const')) {
		assert.ok(schema.type !== undefined, `${path}: const must declare an explicit type`);
	}
	if (Array.isArray(schema.anyOf) && schema.anyOf.length === 2
		&& schema.anyOf.some(branch => branch.type === 'null')
		&& schema.anyOf.some(branch => typeof branch.type === 'string' && !['null', 'object', 'array'].includes(branch.type))) {
		assert.fail(`${path}: scalar nullable field should use type: [T, 'null'] instead of anyOf`);
	}
	for (const [key, child] of Object.entries(schema.properties ?? {})) {
		assertNormalizedSchema(child, `${path}.properties.${key}`);
	}
	if (schema.items) assertNormalizedSchema(schema.items, `${path}.items`);
	for (const keyword of ['anyOf', 'oneOf']) {
		if (Array.isArray(schema[keyword])) {
			schema[keyword].forEach((branch, index) => assertNormalizedSchema(branch, `${path}.${keyword}[${index}]`));
		}
	}
}

test('all 32 tools publish titles, annotations, normalized flat outputSchemas, and pass recursive conformance on real outputs', async () => {
	const session = createOutputSchemaTestSession({ allowWrites: true });
	try {
		const { tools, results, errorSamples } = await callOutputSchemaSamples(session);
		assert.equal(tools.length, 32);

		for (const tool of tools) {
			assert.equal(typeof tool.title, 'string', `${tool.name} title`);
			assert.ok(tool.title.length > 0, `${tool.name} non-empty title`);
			assert.equal(typeof tool.description, 'string', `${tool.name} description`);
			assert.ok(tool.description.length > 0, `${tool.name} non-empty description`);
			assert.ok(tool.annotations && typeof tool.annotations === 'object', `${tool.name} annotations`);
			for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
				assert.equal(typeof tool.annotations[hint], 'boolean', `${tool.name}.${hint}`);
			}
			assert.equal(tool.outputSchema.type, 'object', `${tool.name} flat object outputSchema`);
			assert.equal(
				Array.isArray(tool.outputSchema.anyOf) && tool.outputSchema.anyOf.some(branch => branch.required?.includes('error')),
				false,
				`${tool.name} outputSchema must not wrap errorSchema`,
			);
			assertNormalizedSchema(tool.inputSchema, `${tool.name}.inputSchema`);
			assertNormalizedSchema(tool.outputSchema, `${tool.name}.outputSchema`);

			let result = results.get(tool.name);
			assert.ok(result, `${tool.name} sample called`);
			if (tool.name === 'search_notes' && result.isError && JSON.parse(result.content[0].text).error?.code === 'markdown_dependency_unavailable') {
				// Without monorepo node_modules installed, verify search_notes using a filter query that skips markdown-it section lookup.
				result = (await session.handle({
					jsonrpc: '2.0', id: 999, method: 'tools/call', params: { name: 'search_notes', arguments: { query: 'title:Body', mode: 'keyword' } },
				})).result;
			}
			assert.equal(result.isError, false, `${tool.name} sample succeeded: ${result.content?.[0]?.text}`);
			assert.ok(result.structuredContent !== undefined, `${tool.name} success includes structuredContent`);
			const validationErrors = validateJsonSchema(tool.outputSchema, result.structuredContent, tool.name);
			assert.deepEqual(validationErrors, [], `${tool.name} output failed schema validation: ${validationErrors.join('; ')}`);
		}

		// Verify top-level notebook schemas match real runtime shapes (null vs '').
		assert.equal(results.get('create_notebook').structuredContent.parent_id, null);
		assert.equal(results.get('update_notebook').structuredContent.parent_id, '');

		// Verify error responses omit structuredContent and include diagnostic text.
		for (const [label, result] of errorSamples) {
			assert.equal(result.isError, true, label);
			assert.equal(result.structuredContent, undefined, `${label} omits structuredContent`);
			const parsed = JSON.parse(result.content[0].text);
			assert.equal(typeof parsed.error.code, 'string', label);
		}
		assert.match(JSON.parse(errorSamples.get('read_note_invalid_arguments').content[0].text).error.message, /extra/);

		// Verify catalog character budget stays well under the 45-60% reduction ceiling.
		const serialized = JSON.stringify({ tools });
		assert.ok(serialized.length <= 95_000, `writable tools/list char budget exceeded: ${serialized.length}`);
	} finally {
		session.close();
	}
});

test('validator enforces not, minItems, minLength, pattern, and returns field-specific invalid_tool_arguments diagnostics', async () => {
	let backendCalls = 0;
	const service = {
		async createNoteWithRevision() { backendCalls++; return {}; },
		async createAttachment() { backendCalls++; return {}; },
		async updateAttachment() { backendCalls++; return {}; },
		async manageTags() { backendCalls++; return {}; },
		async semanticSearchNotes() { backendCalls++; return {}; },
		async updateNotebook() { backendCalls++; return {}; },
		async renameTag() { backendCalls++; return {}; },
		async updateNoteWithRevision() { backendCalls++; return {}; },
	};
	const session = createMcpSession(service, { allowWrites: true, stateless: true });
	try {
		const file = { download_url: 'https://files.example.test/a.bin', file_id: 'f1' };
		const cases = [
			['create_attachment', { filename: 'a.bin', content_base64: 'AQI=', content_file: file }, /cannot combine.*content_base64.*content_file/i],
			['update_attachment', { id: resourceId, content_base64: 'AQI=', content_file: file }, /cannot combine.*content_base64.*content_file/i],
			['manage_tags', { note_id: noteId, add: [] }, /add.*at least 1/i],
			['manage_tags', { note_id: noteId, remove: [''] }, /remove\[0\].*at least 1/i],
			['create_note', { title: '', notebook_id: notebookId }, /title.*at least 1/i],
			['update_notebook', { id: notebookId, title: '' }, /title.*at least 1/i],
			['rename_tag', { id: resourceId, title: '' }, /title.*at least 1/i],
			['update_note', { id: noteId, base_revision_id: revisionId, body_patch: '' }, /body_patch.*at least 1/i],
			['update_note', { id: noteId, base_revision_id: revisionId, replace_text: { find: '', replace: 'x' } }, /replace_text\.find.*at least 1/i],
			['semantic_search_notes', { query: 'test', notebook_id: 'not-hex' }, /notebook_id.*format/i],
			['semantic_search_notes', { query: 'test', tag_id: 'not-hex' }, /tag_id.*format/i],
		];
		for (const [name, args, pattern] of cases) {
			const response = await session.handle({
				jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
			});
			assert.equal(response.result.isError, true, name);
			assert.equal(response.result.structuredContent, undefined, name);
			const error = JSON.parse(response.result.content[0].text).error;
			assert.equal(error.code, 'invalid_tool_arguments', name);
			assert.match(error.message, pattern, `${name}: ${error.message}`);
		}
		assert.equal(backendCalls, 0);
	} finally {
		session.close();
	}
});

test('annotations reflect openWorldHint, idempotentHint, and readOnlyHint accurately across write and read tools', async () => {
	const session = createOutputSchemaTestSession({ allowWrites: true });
	try {
		const tools = new Map((await session.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools.map(t => [t.name, t]));
		for (const name of ['create_note', 'update_note', 'create_attachment', 'update_attachment']) {
			assert.equal(tools.get(name).annotations.openWorldHint, true, `${name}.openWorldHint`);
		}
		for (const name of ['update_notebook', 'rename_tag', 'manage_tags']) {
			assert.deepEqual(tools.get(name).annotations, {
				readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false,
			}, name);
		}
		for (const name of ['delete_note', 'delete_notebook']) {
			assert.deepEqual(tools.get(name).annotations, {
				readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false,
			}, name);
		}
		for (const name of ['restore_note', 'restore_notebook']) {
			assert.deepEqual(tools.get(name).annotations, {
				readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
			}, name);
		}
		for (const name of ['list_note_attachments', 'read_attachment']) {
			assert.deepEqual(tools.get(name).annotations, {
				readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
			}, name);
		}
	} finally {
		session.close();
	}
});

test('error normalization maps clip_notebook_unavailable and attachment file errors cleanly and preserves safe messages', async () => {
	const service = {
		async updateNotebook() { throw new ServiceError('clip_notebook_unavailable'); },
		async restoreNote() { throw new ServiceError('trash_item_not_deleted', false, 'private text'); },
		async grepNotes() { throw new ServiceError('note_unavailable', false, 'private text'); },
		async readNoteWithRevision() { throw new ServiceError('request_cancelled', false, 'private text'); },
		async search() { throw new ServiceError('semantic_query_syntax_not_supported'); },
		async createAttachment() { throw new ServiceError('note_file_unsafe_url'); },
		async updateAttachment() { throw new ServiceError('note_file_download_failed'); },
	};
	const session = createMcpSession(service, { allowWrites: true, stateless: true });
	const originalError = console.error;
	console.error = () => {};
	try {
		const nbErr = JSON.parse((await session.handle({
			jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_notebook', arguments: { id: notebookId, title: 'X' } },
		})).result.content[0].text).error;
		assert.equal(nbErr.code, 'notebook_unavailable');
		assert.match(nbErr.message, /notebook/i);

		const trashErr = JSON.parse((await session.handle({
			jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'restore_note', arguments: { id: noteId } },
		})).result.content[0].text).error;
		assert.equal(trashErr.code, 'trash_item_not_deleted');
		assert.match(trashErr.message, /Trash/);
		assert.equal(trashErr.message.includes('private text'), false);

		const grepErr = JSON.parse((await session.handle({
			jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'grep_notes', arguments: { pattern: 'x', note_ids: [noteId] } },
		})).result.content[0].text).error;
		assert.equal(grepErr.code, 'note_unavailable');
		assert.match(grepErr.message, /not available/);

		const attCreateErr = JSON.parse((await session.handle({
			jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'create_attachment', arguments: { filename: 'a.bin', content_base64: 'AQI=' } },
		})).result.content[0].text).error;
		assert.equal(attCreateErr.code, 'attachment_file_unsafe_url');
		assert.match(attCreateErr.message, /attachment file/i);

		const attUpdateErr = JSON.parse((await session.handle({
			jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'update_attachment', arguments: { id: resourceId, title: 'x' } },
		})).result.content[0].text).error;
		assert.equal(attUpdateErr.code, 'attachment_file_download_failed');
		assert.match(attUpdateErr.message, /attachment file/i);

		const readCancelErr = JSON.parse((await session.handle({
			jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'read_note', arguments: { id: noteId } },
		})).result.content[0].text).error;
		assert.equal(readCancelErr.code, 'request_cancelled');
		assert.match(readCancelErr.message, /cancelled/i);

		const searchSyntaxErr = JSON.parse((await session.handle({
			jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'search_notes', arguments: { query: 'tag:x', mode: 'semantic' } },
		})).result.content[0].text).error;
		assert.equal(searchSyntaxErr.code, 'semantic_query_syntax_not_supported');
		assert.match(searchSyntaxErr.message, /plain text/i);
	} finally {
		console.error = originalError;
		session.close();
	}
});

test('dynamic instructions reflect allowWrites and semanticEnabled on both initialize and server/discover, and resources/read serves joplin-resource URIs', async () => {
	const service = {
		async readAttachment(id) {
			if (id !== resourceId) throw new ServiceError('attachment_unavailable');
			return { id, filename: 'photo.png', mime: 'image/png', contentBase64: 'AQI=' };
		},
	};
	for (const [options, expected, forbidden] of [
		[{ allowWrites: false, semanticEnabled: false }, [/Read-only session/, /semantic search is disabled/], [/base_revision_id/, /Request user approval/, /unavailable until configured and implemented/]],
		[{ allowWrites: true, allowAttachmentWrites: true, semanticEnabled: true }, [/base_revision_id/, /trailing newline/, /semantic_search_notes \(semantic chunks\)/], [/Read-only session/, /Request user approval/, /Local save is not sync confirmation/, /semantic search is disabled/]],
		[{ allowWrites: true, allowAttachmentWrites: false }, [/Attachment writes are disabled/, /semantic chunks when enabled/], [/Read-only session/, /Request user approval/]],
	]) {
		const session = createMcpSession(service, { ...options, stateless: true });
		try {
			const legacy = (await session.handle({
				jsonrpc: '2.0', id: 1, method: 'initialize',
				params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
			})).result;
			const modern = (await session.handle({
				jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: modernMeta },
			})).result;
			assert.equal(legacy.instructions, modern.instructions);
			assert.ok(Array.isArray(legacy.serverInfo.icons));
			assert.ok(Array.isArray(modern._meta['io.modelcontextprotocol/serverInfo'].icons));
			for (const re of expected) assert.match(modern.instructions, re);
			for (const re of forbidden) assert.doesNotMatch(modern.instructions, re);
		} finally {
			session.close();
		}
	}

	const session = createMcpSession(service, { stateless: true });
	try {
		const uri = `joplin-resource://${resourceId}/photo.png`;
		const ok = await session.handle({
			jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri, _meta: modernMeta },
		});
		assert.equal(ok.result.resultType, 'complete');
		assert.equal(Object.hasOwn(ok.result._meta['io.modelcontextprotocol/serverInfo'], 'icons'), false);
		assert.deepEqual(ok.result.contents, [{ uri, mimeType: 'image/png', blob: 'AQI=' }]);

		const missing = await session.handle({
			jsonrpc: '2.0', id: 11, method: 'resources/read', params: { uri: `joplin-resource://${'0'.repeat(32)}/missing.bin`, _meta: modernMeta },
		});
		assert.equal(missing.error.code, -32002);

		const wrongName = await session.handle({
			jsonrpc: '2.0', id: 13, method: 'resources/read', params: { uri: `joplin-resource://${resourceId}/other.png`, _meta: modernMeta },
		});
		assert.equal(wrongName.error.code, -32002);

		const malformed = await session.handle({
			jsonrpc: '2.0', id: 12, method: 'resources/read', params: { uri: 'joplin-resource://not-hex/photo.png', _meta: modernMeta },
		});
		assert.equal(malformed.error.code, -32002);
	} finally {
		session.close();
	}
});

test('output schemas accept empty-string notebook_id for notes restored to the notebook root', async () => {
	const rootNote = {
		id: noteId, accountId: 'alice', parent_id: '', title: 'Root note', body: 'Hello\n',
		created_time: 1, updated_time: 2, is_todo: 0, todo_completed: 0, todo_due: 0,
		source_url: '', source: '', source_application: '',
		markup_language: 1, encryption_applied: 0, deleted_time: 0, is_locked: 0,
		notebook_title: null, tags: [], revision_id: revisionId, previous_revision_id: null, changed: false,
	};
	const service = {
		async status() { return { accountEmail: 'alice@example.test' }; },
		async readNoteWithRevision() { return rootNote; },
		async search() {
			return {
				accountId: 'alice', requestedMode: 'keyword', executedMode: 'keyword',
				semantic: { state: 'unavailable' }, hasMore: false, total: 1, items: [rootNote],
			};
		},
		async semanticSearchNotes() {
			return {
				items: [{ noteId, title: 'Root note', notebookId: '', chunkIndex: 0, chunkText: 'Hello', score: 0.9 }],
				total: 1,
			};
		},
	};
	const session = createMcpSession(service, { stateless: true });
	try {
		const tools = new Map((await session.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools.map(t => [t.name, t]));
		for (const [name, args] of [
			['read_note', { id: noteId }],
			['get_note', { id: noteId }],
			['search_notes', { query: 'title:Root', mode: 'keyword' }],
			['semantic_search_notes', { query: 'hello' }],
		]) {
			const res = (await session.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })).result;
			assert.equal(res.isError, false, name);
			const actualNotebookId = name.includes('search') ? res.structuredContent.results[0].notebook_id : res.structuredContent.notebook_id;
			assert.equal(actualNotebookId, '', `${name} preserves root notebook_id ''`);
			assert.deepEqual(validateJsonSchema(tools.get(name).outputSchema, res.structuredContent, name), [], name);
		}
	} finally {
		session.close();
	}
});
