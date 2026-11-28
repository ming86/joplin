import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	accountId, noteId, notebookId, revisionId, tagId, resourceId, conflictId,
	createOutputSchemaTestSession, callOutputSchemaSamples,
} from './output-schema-fixtures.mjs';

test('every enabled catalog tool publishes an output schema without changing input schemas or annotations', async () => {
	const readonlySession = createOutputSchemaTestSession({ allowWrites: false });
	const writableSession = createOutputSchemaTestSession({ allowWrites: true });
	try {
		const readonly = await callOutputSchemaSamples(readonlySession);
		const writable = await callOutputSchemaSamples(writableSession);
		assert.equal(readonly.tools.length, 19);
		assert.equal(writable.tools.length, 32);
		const writableByName = new Map(writable.tools.map(tool => [tool.name, tool]));
		for (const tool of writable.tools) {
			assert.ok(tool.title, `${tool.name} has a title`);
			assert.ok(tool.outputSchema, `${tool.name} has an output schema`);
			assert.equal(tool.outputSchema.type, 'object', `${tool.name} success schema is an object`);
			assert.ok(Object.keys(tool.outputSchema.properties ?? {}).length > 0, `${tool.name} success schema has fields`);
			assert.ok(tool.outputSchema.required?.length > 0, `${tool.name} success schema requires fields`);
		}
		for (const tool of readonly.tools) {
			const counterpart = writableByName.get(tool.name);
			assert.deepEqual(counterpart.inputSchema, tool.inputSchema, `${tool.name} input schema is unchanged`);
			assert.deepEqual(counterpart.annotations, tool.annotations, `${tool.name} annotations are unchanged`);
			assert.deepEqual(counterpart.outputSchema, tool.outputSchema, `${tool.name} output is protocol-era independent`);
		}
		assert.equal(readonly.results.size, 19);
		assert.equal(writable.results.size, 32);
		for (const name of ['grep_notes', 'list_trash', 'list_attachment_notes']) assert.ok(readonly.results.has(name), `${name} is sampled in read-only mode`);
		for (const name of ['restore_note', 'restore_notebook']) assert.ok(!readonly.results.has(name), `${name} is omitted in read-only mode`);
		const listNotebooks = writableByName.get('list_notebooks');
		assert.deepEqual(listNotebooks.inputSchema.properties, {});
		assert.deepEqual(Object.keys(listNotebooks.outputSchema.properties), ['notebooks']);
		assert.equal(listNotebooks.outputSchema.additionalProperties, false);
		const createNote = writableByName.get('create_note').outputSchema;
		assert.deepEqual(Object.keys(createNote.properties), [
			'id', 'title', 'notebook_id', 'updated_time', 'revision_id',
			'body_length', 'body_size_bytes', 'body_sha256', 'body_total_line_count',
		]);
		assert.deepEqual(createNote.required, Object.keys(createNote.properties));
		assert.equal(createNote.additionalProperties, false);
		const updateNote = writableByName.get('update_note').outputSchema;
		assert.deepEqual(Object.keys(updateNote.properties), [
			'id', 'updated_time', 'revision_id', 'previous_revision_id', 'changed',
			'body_length', 'body_size_bytes', 'body_sha256', 'body_total_line_count',
		]);
		assert.deepEqual(updateNote.required, ['id', 'updated_time', 'revision_id', 'previous_revision_id', 'changed']);
		assert.equal(updateNote.additionalProperties, false);
		assert.deepEqual(updateNote.anyOf, [
			{ not: { anyOf: [{ required: ['body_length'] }, { required: ['body_size_bytes'] }, { required: ['body_sha256'] }, { required: ['body_total_line_count'] }] } },
			{ required: ['body_length', 'body_size_bytes', 'body_sha256', 'body_total_line_count'] },
		]);
		assert.match(updateNote.properties.body_length.description, /any body operation/);
		assert.equal(updateNote.properties.body_total_line_count.type, 'integer');
		assert.equal(updateNote.properties.body_total_line_count.minimum, 1);
		for (const name of ['list_trash', 'list_attachment_notes', 'restore_note', 'restore_notebook']) {
			const schema = writableByName.get(name).outputSchema;
			assert.ok(schema.required.includes('accountEmail'), `${name} exposes the authenticated identity`);
			assert.equal(Object.hasOwn(schema.properties, 'accountId'), false, `${name} hides the internal account id`);
		}
	} finally {
		readonlySession.close();
		writableSession.close();
	}
});

test('tool output samples preserve aliases, nullable history, semantic chunks, and attachment resource bytes', async () => {
	const session = createOutputSchemaTestSession();
	try {
		const { tools, results, errorSamples } = await callOutputSchemaSamples(session);
		const schemas = new Map(tools.map(tool => [tool.name, tool.outputSchema]));
		const status = results.get('get_status').structuredContent;
		assert.equal(status.accountEmail, 'alice@example.test');
		assert.equal(status.accountId, accountId);
		assert.deepEqual(schemas.get('get_status').properties.accountEmail.type, ['string', 'null']);
		assert.ok(schemas.get('get_status').required.includes('accountEmail'));
		const syncSchema = schemas.get('get_status').properties.sync;
		assert.ok(syncSchema.required.includes('kind'));
		assert.ok(syncSchema.required.includes('lastPeriodicFullSync'));
		assert.deepEqual(syncSchema.properties.kind.enum, ['full', 'upload', 'poll', null]);
		assert.match(syncSchema.properties.kind.description, /preparation and authentication/);
		assert.match(syncSchema.properties.kind.description, /running is false/);
		const periodicFullSyncSchema = syncSchema.properties.lastPeriodicFullSync;
		assert.match(periodicFullSyncSchema.description, /including when it failed/);
		assert.match(periodicFullSyncSchema.description, /resets when the service restarts/);
		assert.deepEqual(periodicFullSyncSchema.anyOf[1], { type: 'null' });
		const timingSchema = periodicFullSyncSchema.anyOf[0];
		assert.ok(timingSchema.required.includes('startTime'));
		assert.ok(timingSchema.required.includes('completedTime'));
		assert.deepEqual(timingSchema.properties.startTime.type, 'integer');
		assert.equal(timingSchema.properties.startTime.minimum, 0);
		assert.equal(timingSchema.properties.startTime.maximum, Number.MAX_SAFE_INTEGER);
		assert.deepEqual(timingSchema.properties.completedTime.type, ['integer', 'null']);
		assert.match(timingSchema.properties.completedTime.description, /Unix epoch milliseconds/);
		assert.match(timingSchema.properties.completedTime.description, /null until/);
		const modernRead = results.get('read_note').structuredContent;
		const legacyRead = results.get('get_note').structuredContent;
		assert.equal(typeof modernRead.is_todo, 'boolean');
		assert.equal(typeof modernRead.todo_completed, 'boolean');
		assert.equal(typeof legacyRead.is_todo, 'number');
		assert.equal(typeof legacyRead.todo_completed, 'number');
		assert.equal(schemas.get('read_note').properties.is_todo.type, 'boolean');
		assert.equal(schemas.get('get_note').properties.is_todo.type, 'integer');
		assert.deepEqual(schemas.get('read_note').properties.nextOffset.type, ['integer', 'null']);

		const notebooks = results.get('list_notebooks').structuredContent;
		assert.deepEqual(Object.keys(notebooks), ['notebooks']);
		assert.deepEqual(Object.keys(schemas.get('list_notebooks').properties), ['notebooks']);
		const created = results.get('create_note').structuredContent;
		assert.deepEqual(Object.keys(created).sort(), [
			'body_length', 'body_sha256', 'body_size_bytes', 'body_total_line_count',
			'id', 'notebook_id', 'revision_id', 'title', 'updated_time',
		]);
		assert.equal(Object.hasOwn(created, 'body'), false);
		const updated = results.get('update_note').structuredContent;
		assert.deepEqual(Object.keys(updated).sort(), [
			'body_length', 'body_sha256', 'body_size_bytes', 'body_total_line_count',
			'changed', 'id', 'previous_revision_id', 'revision_id', 'updated_time',
		]);
		assert.equal(Object.hasOwn(updated, 'body'), false);
		const trash = results.get('list_trash').structuredContent;
		assert.equal(trash.accountEmail, 'alice@example.test');
		assert.deepEqual(trash.items.map(item => item.type), ['note', 'notebook']);
		assert.deepEqual(Object.keys(results.get('restore_note').structuredContent).sort(), ['accountEmail', 'id', 'parent_id', 'restored']);
		assert.deepEqual(Object.keys(results.get('restore_notebook').structuredContent).sort(), ['accountEmail', 'id', 'parent_id', 'restored']);
		const references = results.get('list_attachment_notes').structuredContent;
		assert.equal(references.accountEmail, 'alice@example.test');
		assert.equal(references.attachment_id, resourceId);
		assert.deepEqual(Object.keys(references.items[0]).sort(), ['created_time', 'deleted_time', 'id', 'is_conflict', 'parent_id', 'title', 'updated_time']);

		const keywordSearch = results.get('search_notes').structuredContent;
		assert.equal(Object.hasOwn(keywordSearch, 'items'), false);
		assert.equal(keywordSearch.requestedMode, 'keyword');
		assert.equal(keywordSearch.executedMode, 'keyword');
		assert.equal(keywordSearch.semantic.state, 'unavailable');
		assert.equal(keywordSearch.hasMore, false);
		assert.equal(keywordSearch.total, 1);
		assert.deepEqual(Object.keys(keywordSearch.results[0]).sort(), ['id', 'notebook_id', 'snippet', 'title', 'updated_time']);
		assert.equal(keywordSearch.results[0].id, noteId);
		assert.equal(keywordSearch.results[0].snippet, 'Body 🔧');
		assert.equal(Object.hasOwn(schemas.get('search_notes').properties, 'items'), false);
		for (const field of ['results', 'total', 'hasMore', 'requestedMode', 'executedMode', 'semantic']) assert.ok(schemas.get('search_notes').properties[field], field);
		const grep = results.get('grep_notes').structuredContent;
		assert.equal(grep.accountEmail, 'alice@example.test');
		assert.equal(Object.hasOwn(grep, 'accountId'), false);
		assert.equal(grep.items[0].note_id, noteId);
		assert.equal(Object.hasOwn(grep.items[0], 'accountId'), false);
		assert.equal(Object.hasOwn(grep.items[0], 'accountEmail'), false);
		assert.equal(grep.items[0].revision_id, revisionId);
		assert.equal(grep.items[0].line_length, 'Body 🔧'.length);
		assert.deepEqual(grep.items[0].context_before, []);
		assert.deepEqual(grep.items[0].context_after, []);
		const hybridResponse = await session.handle({
			jsonrpc: '2.0', id: 200, method: 'tools/call',
			params: { name: 'search_notes', arguments: { query: 'Body', mode: 'hybrid' } },
		});
		const hybridSearch = hybridResponse.result.structuredContent;
		assert.equal(Object.hasOwn(hybridSearch, 'items'), false);
		assert.equal(hybridSearch.requestedMode, 'hybrid');
		assert.equal(hybridSearch.executedMode, 'hybrid');
		assert.equal(hybridSearch.semantic.state, 'ready');
		assert.deepEqual(Object.keys(hybridSearch.results[0]).sort(), ['chunk', 'id', 'notebook_id', 'provenance', 'score', 'semanticExcerpt', 'snippet', 'title', 'updated_time']);
		assert.equal(hybridSearch.results[0].provenance, 'hybrid');
		assert.equal(hybridSearch.results[0].score, 0.875);
		assert.equal(hybridSearch.results[0].chunk.offsetUnit, 'utf8-byte');
		const searchRowSchema = schemas.get('search_notes').properties.results.items;
		for (const field of ['score', 'provenance', 'semanticExcerpt', 'chunk']) assert.ok(searchRowSchema.properties[field], field);

		const revisionList = results.get('list_note_revisions').structuredContent;
		assert.equal(revisionList.items[0].parent_revision_id, null);
		const revisionSchema = schemas.get('list_note_revisions').properties.items.items.properties.parent_revision_id;
		assert.deepEqual(revisionSchema.type, ['string', 'null']);
		const combinedRevisions = results.get('list_revisions').structuredContent;
		assert.deepEqual(Object.keys(combinedRevisions).sort(), ['accountEmail', 'hasMore', 'items', 'limit', 'page']);
		assert.deepEqual(Object.keys(combinedRevisions.items[0]).sort(), [
			'captured_time', 'current_notebook_id', 'current_title', 'note_id', 'parent_revision_id', 'revision_id',
		]);
		assert.equal(combinedRevisions.accountEmail, 'alice@example.test');
		const combinedRevisionSchema = schemas.get('list_revisions');
		assert.deepEqual(combinedRevisionSchema.required, ['accountEmail', 'items', 'page', 'limit', 'hasMore']);
		assert.equal(combinedRevisionSchema.properties.items.items.additionalProperties, false);
		assert.equal(Object.hasOwn(combinedRevisionSchema.properties.items.items.properties, 'accountId'), false);
		assert.match(combinedRevisionSchema.properties.items.items.properties.captured_time.description, /not collection, synchronization, or first-observed time/);
		const comparison = results.get('compare_note_revisions').structuredContent;
		assert.equal(comparison.to_current, true);
		assert.equal(comparison.metadata_changes[0].from.present, true);
		assert.equal(comparison.metadata_changes[0].to.present, false);
		const metadataChange = schemas.get('compare_note_revisions').properties.metadata_changes.items.properties.from;
		assert.equal(metadataChange.oneOf.length, 2);

		const conflict = results.get('read_conflict').structuredContent;
		assert.equal(conflict.conflict.status, 'available');
		assert.equal(conflict.original.status, 'locked');
		assert.equal(Object.hasOwn(conflict.original, 'note'), false);
		assert.equal(schemas.get('read_conflict').properties.original.oneOf.some(side => side.properties.status.const === 'locked'), true);

		const semanticChunks = results.get('semantic_search_notes');
		assert.equal(semanticChunks.isError, false);
		assert.deepEqual(semanticChunks.structuredContent, {
			results: [{
				note_id: noteId, title: note.title, notebook_id: notebookId,
				chunk_index: 2, chunk_text: 'The complete matching source chunk.', score: 0.877,
			}],
			total: 1,
		});
		assert.deepEqual(Object.keys(schemas.get('semantic_search_notes').properties), ['results', 'total']);
		const semanticChunkSchema = schemas.get('semantic_search_notes').properties.results.items;
		assert.deepEqual(Object.keys(semanticChunkSchema.properties), [
			'note_id', 'title', 'notebook_id', 'chunk_index', 'chunk_text', 'score',
		]);
		assert.deepEqual(semanticChunkSchema.required, [
			'note_id', 'title', 'notebook_id', 'chunk_index', 'chunk_text', 'score',
		]);
		assert.equal(Object.hasOwn(schemas.get('semantic_search_notes').properties, 'accountId'), false);
		assert.equal(Object.hasOwn(schemas.get('semantic_search_notes').properties, 'accountEmail'), false);
		assert.equal(errorSamples.get('read_note_unavailable').isError, true);
		assert.equal(errorSamples.get('read_note_unavailable').structuredContent, undefined);
		assert.equal(JSON.parse(errorSamples.get('read_note_unavailable').content[0].text).error.code, 'note_unavailable');
		assert.equal(errorSamples.get('read_note_invalid_arguments').isError, true);
		assert.equal(errorSamples.get('read_note_invalid_arguments').structuredContent, undefined);
		assert.equal(JSON.parse(errorSamples.get('read_note_invalid_arguments').content[0].text).error.code, 'invalid_tool_arguments');

		const readAttachment = results.get('read_attachment');
		assert.equal(readAttachment.isError, false);
		assert.equal(readAttachment.structuredContent.filename, 'diagram.png');
		assert.equal(Object.hasOwn(readAttachment.structuredContent, 'contentBase64'), false);
		assert.equal(schemas.get('read_attachment').properties.contentBase64, undefined);
		assert.deepEqual(readAttachment.content[1], {
			type: 'resource',
			resource: { uri: `joplin-resource://${resourceId}/diagram.png`, mimeType: 'image/png', blob: 'AQI=' },
		});
	} finally {
		session.close();
	}
});
