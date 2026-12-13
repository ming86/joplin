import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTools } from '../src/mcp/tools.mjs';
import { createNoteFileResources } from '../src/mcp/note-file-resources.mjs';
import { isMcpToolResult } from '../src/mcp/attachment-tools.mjs';

const noteId = 'a'.repeat(32);
const revisionId = 'b'.repeat(32);
const accountId = 'local-profile-binding';
const accountEmail = 'signed-in@example.test';
const note = { id: noteId, accountId, title: 'Example', body: 'Exact 🔧\r\n', revision_id: revisionId, updated_time: 10 };
const metadataChanges = [{
	field: 'example',
	from: { present: true, value: { accountId: 'native-field' } },
	to: { present: false },
}];

/** Build the real tool catalog around service results carrying the local account binding. */
function fixture(overrides = {}, options = {}) {
	let statusReads = 0;
	const service = {
		async status() { statusReads++; return { accountId, accountEmail }; },
		async readNoteWithRevision() { return { ...note }; },
		async listNotes() { return { accountId, items: [{ ...note }], page: 1, hasMore: false }; },
		async search() { return { accountId, items: [{ ...note }] }; },
		async listRevisions() {
			return {
				accountId,
				items: [{
					note_id: noteId,
					revision_id: revisionId,
					parent_revision_id: null,
					captured_time: 10,
					current_title: note.title,
					current_notebook_id: null,
					accountId,
				}],
				page: 1,
				limit: 20,
				hasMore: false,
			};
		},
		async readNoteRevision() { return { ...note, metadata: { accountId: 'native-field' } }; },
		async compareNoteRevisions() { return { accountId, metadata_changes: metadataChanges }; },
		async readAttachment() { return { accountId, id: noteId, filename: 'sample.bin', mime: 'application/octet-stream', contentBase64: 'AP8=' }; },
		async updateNoteWithRevision() { return { ...note, previous_revision_id: revisionId, changed: false }; },
		...overrides,
	};
	return { tools: createTools(service, options), statusReads: () => statusReads };
}

/** Assert the public JSON text describes exactly the structured result. */
function assertMatchingContent(result) {
	assert.equal(result.isError, false, result.content[0].text);
	assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
	return result.structuredContent;
}

/** Assert an identity-bearing record omits profile identity. */
function assertNoAccount(record) {
	assert.equal(Object.hasOwn(record, 'accountId'), false);
	assert.equal(Object.hasOwn(record, 'accountEmail'), false);
}

test('note, search, list and revision tools omit profile identity without reading status', async () => {
	const { tools, statusReads } = fixture();
	const value = assertMatchingContent(await tools.call('read_note', { id: noteId }));
	assertNoAccount(value);
	assert.equal(value.body, note.body);
	const list = assertMatchingContent(await tools.call('list_notes'));
	assertNoAccount(list);
	assertNoAccount(list.items[0]);
	const listSchema = tools.list().find(tool => tool.name === 'list_notes').outputSchema;
	assertNoAccount(listSchema.properties);
	const search = assertMatchingContent(await tools.call('search_notes', { query: 'Example' }));
	assertNoAccount(search);
	assert.equal(search.results[0].id, noteId);
	const accountRevisions = assertMatchingContent(await tools.call('list_revisions', { note_ids: [noteId] }));
	assertNoAccount(accountRevisions);
	assert.equal(accountRevisions.items[0].current_title, note.title);
	assertNoAccount(accountRevisions.items[0]);
	const revision = assertMatchingContent(await tools.call('read_note_revision', { note_id: noteId, revision_id: revisionId }));
	assertNoAccount(revision);
	assert.deepEqual(revision.metadata, { accountId: 'native-field' });
	const comparison = assertMatchingContent(await tools.call('compare_note_revisions', { note_id: noteId, from_revision_id: revisionId }));
	assertNoAccount(comparison);
	assert.deepEqual(comparison.metadata_changes, metadataChanges);
	assert.equal(statusReads(), 0);
});

test('list_notes satisfies its schema whether the service page carries an account id', async () => {
	for (const attributed of [false, true]) {
		const { tools } = fixture({
			async listNotes() {
				return { ...(attributed ? { accountId } : {}), items: [{ ...note }], hasMore: true };
			},
		});
		const result = assertMatchingContent(await tools.call('list_notes'));
		assertNoAccount(result);
		assertNoAccount(result.items[0]);
		const schema = tools.list().find(tool => tool.name === 'list_notes').outputSchema;
		// Check the actual page and row contracts: required fields and every returned field's type.
		for (const [record, contract] of [[result, schema], [result.items[0], schema.properties.items.items]]) {
			for (const key of contract.required) assert.ok(Object.hasOwn(record, key), key);
			for (const [key, value] of Object.entries(record)) {
				const rule = contract.properties[key];
				if (!rule) {
					assert.notEqual(contract.additionalProperties, false, key);
					continue;
				}
				const type = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) && [rule.type].flat().includes('integer') ? 'integer' : typeof value;
				assert.ok([rule.type].flat().includes(type), key);
			}
		}
	}
});

test('note file exports project metadata before embedding the exact UTF-8 body', async t => {
	const store = createNoteFileResources();
	t.after(() => store.close());
	const { tools } = fixture({}, { noteFileResources: store });
	const result = await tools.call('read_note', { id: noteId, output: 'file' });
	const value = assertMatchingContent(result);
	assertNoAccount(value);
	assert.equal(isMcpToolResult(result), true);
	assert.equal(Object.hasOwn(value, 'body'), false);
	assert.equal(result.content.length, 2);
	assert.equal(Buffer.from(result.content[1].resource.blob, 'base64').toString('utf8'), note.body);
	assert.deepEqual(store.read(value.file.uri).contents, [result.content[1].resource]);
	assert.equal(result.content[0].text.includes(accountId), false);
});

test('native attachment results retain their marker and binary resource after account projection', async () => {
	const { tools } = fixture();
	const result = await tools.call('read_attachment', { id: noteId });
	assertNoAccount(assertMatchingContent(result));
	assert.equal(isMcpToolResult(result), true);
	assert.deepEqual(result.content[1], {
		type: 'resource',
		resource: { uri: `joplin-resource://${noteId}/sample.bin`, mimeType: 'application/octet-stream', blob: 'AP8=' },
	});
	assert.equal(Object.hasOwn(result.structuredContent, 'contentBase64'), false);
});

test('status retains its diagnostic binding and compact update acknowledgments stay compact', async () => {
	const { tools } = fixture({}, { allowWrites: true });
	const status = assertMatchingContent(await tools.call('get_status'));
	assert.deepEqual(status, { accountId, accountEmail });
	const acknowledgment = assertMatchingContent(await tools.call('update_note', { id: noteId, base_revision_id: revisionId, title: 'Changed' }));
	assert.deepEqual(acknowledgment, { id: noteId, updated_time: 10, revision_id: revisionId, previous_revision_id: revisionId, changed: false });
});
