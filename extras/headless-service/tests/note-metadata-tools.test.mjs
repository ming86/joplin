import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createTools } from '../src/mcp/tools.mjs';

const noteId = 'a'.repeat(32);
const revisionId = 'b'.repeat(32);
const body = 'A😀é漢\r\n metadata body';

/** Build read tools with one revision snapshot and a spy for file exports. */
function fixture() {
	let reads = 0;
	let exports = 0;
	const service = {
		async readNoteWithRevision(id) {
			reads++;
			assert.equal(id, noteId);
			return {
				id: noteId,
				accountId: 'local-account',
				title: 'Metadata note',
				parent_id: '',
				body,
				tags: ['unicode'],
				is_todo: 1,
				todo_due: -1,
				todo_completed: 1700000000000,
				encryption_applied: 0,
				deleted_time: 0,
				is_locked: 0,
				source_url: 'https://example.test/source',
				source: 'native-source-id',
				source_application: 'net.example.reader',
				revision_id: revisionId,
				previous_revision_id: null,
				changed: false,
				updated_time: 10,
			};
		},
	};
	const noteFileResources = {
		exportNote(note) {
			exports++;
			const uri = 'joplin-note-file://snapshot/metadata-note.md';
			return {
				file: {
					uri, filename: 'metadata-note.md', mime_type: 'text/markdown; charset=utf-8',
					size: Buffer.byteLength(note.body), sha256: 'c'.repeat(64), expires_at: '2026-10-23T00:00:00.000Z',
				},
				resource: { uri, mimeType: 'text/markdown; charset=utf-8', blob: Buffer.from(note.body).toString('base64') },
			};
		},
	};
	return {
		tools: createTools(service, { noteFileResources }),
		get reads() { return reads; },
		get exports() { return exports; },
	};
}

test('metadata reads return native context and exact UTF-16 and UTF-8 body measurements', async () => {
	const context = fixture();
	const { tools } = context;
	const result = await tools.call('read_note', { id: noteId, output: 'metadata' });
	assert.equal(result.isError, false);
	assert.equal(result.content.length, 1);
	const value = result.structuredContent;
	assert.equal(value.id, noteId);
	assert.equal(Object.hasOwn(value, 'accountEmail'), false);
	assert.equal(Object.hasOwn(value, 'accountId'), false);
	assert.equal(value.revision_id, revisionId);
	assert.equal(value.previous_revision_id, null);
	assert.equal(value.changed, false);
	assert.equal(value.notebook_id, null);
	assert.equal(value.parent_id, null);
	assert.equal(value.notebook_title, null);
	assert.deepEqual(value.tags, ['unicode']);
	assert.equal(value.is_todo, true);
	assert.equal(value.todo_completed, true);
	assert.equal(value.todo_completed_time, 1700000000000);
	assert.equal(value.todo_due, -1);
	assert.equal(value.source_url, 'https://example.test/source');
	assert.equal(value.source, 'native-source-id');
	assert.equal(value.source_application, 'net.example.reader');
	assert.equal(value.body_length, body.length);
	assert.equal(value.body_size_bytes, Buffer.byteLength(body, 'utf8'));
	assert.equal(value.body_sha256, createHash('sha256').update(body, 'utf8').digest('hex'));
	for (const field of ['body', 'file', 'body_offset', 'body_returned_chars', 'has_more', 'offset', 'next_offset', 'totalLength', 'offsetUnit']) {
		assert.equal(Object.hasOwn(value, field), false, field);
	}
	assert.equal(result.content[0].text.includes(body), false);
	assert.equal(context.reads, 1);
	assert.equal(context.exports, 0);
});

test('read_note projects source and completion metadata in every output mode', async () => {
	const context = fixture();
	const { tools } = context;
	const metadataKeys = [
		'id', 'title', 'parent_id', 'tags', 'is_todo', 'todo_due', 'todo_completed', 'todo_completed_time',
		'source_url', 'source', 'source_application', 'revision_id', 'previous_revision_id', 'changed',
		'updated_time', 'notebook_id', 'notebook_title', 'body_total_line_count',
	];
	for (const [args, modeKeys] of [
		[{ output: 'inline' }, ['body', 'body_length', 'body_offset', 'body_returned_chars', 'has_more', 'next_offset']],
		[{ outline: true }, ['outline', 'body_length']],
		[{ output: 'file' }, ['file']],
		[{ output: 'metadata' }, ['body_length', 'body_size_bytes', 'body_sha256']],
	]) {
		const result = await tools.call('read_note', { id: noteId, ...args });
		assert.equal(result.isError, false);
		const value = result.structuredContent;
		assert.deepEqual(Object.keys(value).sort(), [...metadataKeys, ...modeKeys].sort());
		assert.equal(value.todo_due, -1);
		assert.equal(value.source_url, 'https://example.test/source');
		assert.equal(value.source, 'native-source-id');
		assert.equal(value.source_application, 'net.example.reader');
		assert.equal(value.is_todo, true);
		assert.equal(value.todo_completed, true);
		assert.equal(value.todo_completed_time, 1700000000000);
		assert.equal(value.parent_id, null);
		assert.equal(value.notebook_id, null);
		if (args.output === 'inline') {
			assert.equal(value.body, body);
			assert.equal(value.next_offset, null);
		}
		if (args.output === 'file') assert.equal(result.content[1].resource.uri, value.file.uri);
	}
	assert.equal(context.reads, 4);
	assert.equal(context.exports, 1);
});

test('metadata reads reject all slicing selectors before reading a note', async () => {
	const context = fixture();
	const { tools } = context;
	for (const selector of [{ offset: 0 }, { max_chars: 0 }, { start_line: 1 }, { end_line: 1 }, { section: '0' }, { outline: true }]) {
		const result = await tools.call('read_note', { id: noteId, output: 'metadata', ...selector });
		assert.equal(result.isError, true);
		assert.equal(result.structuredContent, undefined);
		const error = JSON.parse(result.content[0].text).error;
		assert.equal(error.code, 'note_file_slice_conflict');
		assert.match(error.message, /body selectors or navigation/);
	}
	assert.equal(context.reads, 0);
});

test('read tool schemas describe metadata as a distinct body-free result mode', async () => {
	const { tools } = fixture();
	const definition = tools.list().find(tool => tool.name === 'read_note');
	assert.deepEqual(definition.inputSchema.properties.output.enum, ['inline', 'file', 'metadata']);
	assert.match(definition.description, /output=metadata/i);
	assert.match(definition.description, /output=file/i);

	const success = definition.outputSchema;
	for (const field of ['todo_due', 'source_url', 'source', 'source_application']) {
		assert.ok(success.properties[field], field);
		assert.ok(success.required.includes(field), `read_note requires ${field}`);
	}
	assert.equal(success.properties.todo_due.type, 'integer');
	assert.equal(Object.hasOwn(success.properties.todo_due, 'minimum'), false);
	assert.match(success.properties.todo_due.description, /Unix epoch ms/i);
	assert.equal(success.properties.source_url.type, 'string');
	assert.match(success.properties.source_url.description, /Origin URL/);
	assert.equal(success.properties.source.type, 'string');
	assert.equal(success.properties.source_application.type, 'string');
	assert.equal(success.anyOf, undefined);
	assert.equal(success.properties.body_size_bytes.type, 'integer');
	assert.equal(success.properties.body_sha256.pattern, '^[a-f0-9]{64}$');
});
