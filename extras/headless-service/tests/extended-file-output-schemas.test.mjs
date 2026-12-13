import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMcpSession } from '../src/mcp/session.mjs';

const accountId = 'alice';
const noteId = 'a'.repeat(32);
const conflictId = 'b'.repeat(32);
const fromRevisionId = 'c'.repeat(32);
const toRevisionId = 'd'.repeat(32);
const body = 'A historical body with emoji 🧰 and café.\n';

/** Check the emitted keys for a mode and verify each belongs to the flat schema. */
function assertModeKeys(schema, value, expected, label) {
	assert.equal(schema.additionalProperties, false, `${label} schema is closed`);
	assert.deepEqual(Object.keys(value).sort(), [...expected].sort(), label);
	for (const key of expected) assert.ok(Object.hasOwn(schema.properties, key), `${label} declares ${key}`);
	for (const key of schema.required) assert.ok(Object.hasOwn(value, key), `${label} includes required ${key}`);
}

const inlineBodyKeys = ['body', 'body_length', 'body_offset', 'body_returned_chars', 'has_more', 'next_offset'];
const measuredBodyKeys = ['body_length', 'body_size_bytes', 'body_sha256'];

/** Build a session whose native reads return stable revision and conflict records. */
function createFixtureSession({ conflictStatus = 'available', originalStatus = 'locked' } = {}) {
	const conflictNote = {
		id: conflictId,
		parent_id: '',
		title: 'Conflict copy',
		body,
		created_time: 1,
		updated_time: 2,
		is_todo: 0,
		todo_completed: 0,
		markup_language: 1,
		is_conflict: 1,
		conflict_original_id: noteId,
	};
	const service = {
		async readNoteRevision() {
			return {
				note_id: noteId,
				revision_id: fromRevisionId,
				captured_time: 10,
				title: 'Historical title',
				body,
				metadata: { markup_language: 1, is_todo: 0 },
				accountId,
			};
		},
		async compareNoteRevisions() {
			return {
				accountId,
				note_id: noteId,
				from_revision_id: fromRevisionId,
				to_revision_id: toRevisionId,
				to_current: false,
				from_body_total_line_count: 2,
				to_body_total_line_count: 4,
				title_diff: 'title patch',
				body_diff: 'body patch',
				metadata_changes: [],
			};
		},
		async readConflict() {
			return {
				accountId,
				conflict: { id: conflictId, status: conflictStatus, note: conflictNote },
				original: { id: originalStatus === 'unlinked' ? null : noteId, status: originalStatus },
			};
		},
	};
	return createMcpSession(service, { stateless: true });
}

/** Return a tool's structured output through the real MCP session path. */
async function callTool(session, id, name, args) {
	const response = await session.handle({
		jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
	});
	assert.equal(response.result.isError, false, `${name} returns a successful result`);
	return response.result;
}

test('revision and conflict mode schemas match real inline, file, and metadata results', async t => {
	const session = createFixtureSession();
	t.after(() => session.close());
	const toolsResponse = await session.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
	const schemas = new Map(toolsResponse.result.tools.map(tool => [tool.name, tool.outputSchema]));
	const noteIdArgs = { note_id: noteId, revision_id: fromRevisionId };
	const revisionSchema = schemas.get('read_note_revision');
	assert.equal(revisionSchema.oneOf, undefined);
	const revisionKeys = ['note_id', 'revision_id', 'captured_time', 'title', 'metadata', 'body_total_line_count'];

	const inlineRevision = (await callTool(session, 2, 'read_note_revision', noteIdArgs)).structuredContent;
	assertModeKeys(revisionSchema, inlineRevision, [...revisionKeys, ...inlineBodyKeys], 'inline revision');
	assert.equal(inlineRevision.body, body);
	assert.equal(inlineRevision.body_total_line_count, 2);
	const fileRevisionResult = await callTool(session, 3, 'read_note_revision', { ...noteIdArgs, output: 'file' });
	const fileRevision = fileRevisionResult.structuredContent;
	assertModeKeys(revisionSchema, fileRevision, [...revisionKeys, 'file'], 'file revision');
	assert.equal(fileRevision.body_total_line_count, 2);
	assert.equal(fileRevisionResult.content[1].resource.uri, fileRevision.file.uri);
	const metadataRevision = (await callTool(session, 4, 'read_note_revision', { ...noteIdArgs, output: 'metadata' })).structuredContent;
	assertModeKeys(revisionSchema, metadataRevision, [...revisionKeys, ...measuredBodyKeys], 'metadata revision');
	assert.equal(metadataRevision.body_length, body.length);
	assert.equal(metadataRevision.body_total_line_count, 2);
	assert.equal(metadataRevision.body_size_bytes, Buffer.byteLength(body, 'utf8'));

	const compareSchema = schemas.get('compare_note_revisions');
	assert.equal(compareSchema.oneOf, undefined);
	const compareKeys = [
		'note_id', 'from_revision_id', 'to_revision_id', 'to_current',
		'from_body_total_line_count', 'to_body_total_line_count', 'metadata_changes',
	];
	const compareArgs = { note_id: noteId, from_revision_id: fromRevisionId, to_revision_id: toRevisionId };
	const inlineComparison = (await callTool(session, 5, 'compare_note_revisions', compareArgs)).structuredContent;
	assertModeKeys(compareSchema, inlineComparison, [...compareKeys, 'title_diff', 'body_diff'], 'inline comparison');
	assert.equal(inlineComparison.title_diff, 'title patch');
	assert.equal(inlineComparison.from_body_total_line_count, 2);
	assert.equal(inlineComparison.to_body_total_line_count, 4);
	const fileComparisonResult = await callTool(session, 6, 'compare_note_revisions', { ...compareArgs, output: 'file' });
	const fileComparison = fileComparisonResult.structuredContent;
	assertModeKeys(compareSchema, fileComparison, [...compareKeys, 'file'], 'file comparison');
	assert.equal(fileComparison.from_body_total_line_count, 2);
	assert.equal(fileComparison.to_body_total_line_count, 4);
	assert.equal(fileComparison.metadata_changes.length, 0);
	assert.equal(fileComparisonResult.content[1].resource.uri, fileComparison.file.uri);

	const conflictSchema = schemas.get('read_conflict');
	const conflictNoteSchema = conflictSchema.properties.conflict.properties.note;
	const conflictKeys = [
		'id', 'parent_id', 'title', 'created_time', 'updated_time', 'is_todo', 'todo_completed',
		'markup_language', 'is_conflict', 'conflict_original_id', 'body_total_line_count',
	];
	const conflictModes = [['inline', inlineBodyKeys], ['file', ['file']], ['metadata', measuredBodyKeys]];
	for (const [index, [output, modeKeys]] of conflictModes.entries()) {
		const result = await callTool(session, 7 + index, 'read_conflict', { id: conflictId, output });
		assert.deepEqual(result.structuredContent.original, { id: noteId, status: 'locked' }, 'unavailable original retains its existing status shape');
		const conflictNoteOutput = result.structuredContent.conflict.note;
		assertModeKeys(conflictNoteSchema, conflictNoteOutput, [...conflictKeys, ...modeKeys], `${output} conflict note`);
		assert.equal(conflictNoteOutput.parent_id, null);
		assert.equal(conflictNoteOutput.body_total_line_count, 2);
		if (output === 'inline') assert.equal(conflictNoteOutput.body, body);
		if (output === 'file') {
			assert.equal(result.content.some(item => item.type === 'resource' && item.resource.uri === conflictNoteOutput.file.uri), true);
		}
		if (output === 'metadata') assert.equal(conflictNoteOutput.body_length, body.length);
	}

	const fileDescriptor = revisionSchema.properties.file;
	assert.equal(fileDescriptor.properties.size.type, 'integer');
	assert.equal(fileDescriptor.properties.size.minimum, 0);
	assert.equal(fileDescriptor.properties.sha256.pattern, '^[a-f0-9]{64}$');
	assert.equal(fileDescriptor.properties.expires_at.format, 'date-time');
	assert.equal(revisionSchema.properties.body_length.type, 'integer');
	assert.equal(revisionSchema.properties.body_size_bytes.type, 'integer');
	assert.equal(revisionSchema.properties.body_sha256.pattern, '^[a-f0-9]{64}$');
});

test('unavailable conflict sides expose only their id and status across output modes', async t => {
	for (const [conflictStatus, originalStatus] of [
		['trashed', 'missing'], ['encrypted', 'trashed'], ['locked', 'encrypted'], ['locked', 'unlinked'],
	]) {
		await t.test(`${conflictStatus} conflict and ${originalStatus} original`, async t => {
			const session = createFixtureSession({ conflictStatus, originalStatus });
			t.after(() => session.close());
			for (const [index, output] of ['inline', 'file', 'metadata'].entries()) {
				const result = await callTool(session, index + 1, 'read_conflict', { id: conflictId, output });
				assert.deepEqual(result.structuredContent, {
					conflict: { id: conflictId, status: conflictStatus },
					original: { id: originalStatus === 'unlinked' ? null : noteId, status: originalStatus },
				}, output);
				assert.equal(result.content.length, 1, output);
			}
		});
	}
});
