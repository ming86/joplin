import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	accountId, noteId, notebookId, revisionId, resourceId,
	createOutputSchemaTestSession, callOutputSchemaSamples,
} from './output-schema-fixtures.mjs';

test('every enabled tool publishes a structured result schema with identity limited to status', async () => {
	const readonlySession = createOutputSchemaTestSession({ allowWrites: false });
	const writableSession = createOutputSchemaTestSession({ allowWrites: true });
	try {
		const readonly = await callOutputSchemaSamples(readonlySession);
		const writable = await callOutputSchemaSamples(writableSession);
		assert.equal(readonly.tools.length, 18);
		assert.equal(writable.tools.length, 31);
		const writableByName = new Map(writable.tools.map(tool => [tool.name, tool]));
		for (const tool of writable.tools) {
			const result = writable.results.get(tool.name);
			assert.equal(result.isError, false, `${tool.name} sample succeeds: ${result.content[0].text}`);
			assert.ok(tool.title, `${tool.name} has a title`);
			assert.ok(tool.outputSchema, `${tool.name} has an output schema`);
			assert.equal(tool.outputSchema.type, 'object', `${tool.name} success schema is an object`);
			assert.ok(Object.keys(tool.outputSchema.properties ?? {}).length > 0, `${tool.name} success schema has fields`);
			assert.ok(tool.outputSchema.required?.length > 0, `${tool.name} success schema requires fields`);
			if (tool.name !== 'get_status') {
				for (const field of ['accountId', 'accountEmail']) {
					assert.equal(Object.hasOwn(tool.outputSchema.properties, field), false, `${tool.name} schema omits ${field}`);
					assert.equal(Object.hasOwn(result.structuredContent, field), false, `${tool.name} result omits ${field}`);
				}
			}
		}
		for (const tool of readonly.tools) {
			const counterpart = writableByName.get(tool.name);
			assert.deepEqual(counterpart.inputSchema, tool.inputSchema, `${tool.name} input schema matches across write settings`);
			assert.deepEqual(counterpart.annotations, tool.annotations, `${tool.name} annotations match across write settings`);
			assert.deepEqual(counterpart.outputSchema, tool.outputSchema, `${tool.name} output schema matches across write settings`);
		}
		assert.equal(readonly.results.size, 18);
		assert.equal(writable.results.size, 31);
		for (const name of ['grep_notes', 'list_trash', 'list_attachment_notes']) assert.ok(readonly.results.has(name), `${name} is sampled in read-only mode`);
		for (const name of ['move_note_to_trash', 'move_notebook_to_trash', 'restore_note', 'restore_notebook']) assert.ok(!readonly.results.has(name), `${name} is omitted in read-only mode`);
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
		assert.equal(updateNote.anyOf, undefined);
		assert.match(updateNote.properties.body_length.description, /any body operation/);
		assert.equal(updateNote.properties.body_total_line_count.type, 'integer');
		assert.equal(updateNote.properties.body_total_line_count.minimum, 1);
	} finally {
		readonlySession.close();
		writableSession.close();
	}
});

test('tool output samples preserve nullable history, semantic chunks, and attachment image bytes', async () => {
	const session = createOutputSchemaTestSession();
	try {
		const { tools, results, errorSamples } = await callOutputSchemaSamples(session);
		const schemas = new Map(tools.map(tool => [tool.name, tool.outputSchema]));
		const status = results.get('get_status').structuredContent;
		assert.equal(status.accountEmail, 'alice@example.test');
		assert.equal(status.accountId, accountId);
		const storageSummarySchema = schemas.get('get_storage_summary');
		assert.deepEqual(storageSummarySchema.required, ['notes', 'revisions', 'attachments', 'trash', 'conflicts', 'disk', 'notebooks']);
		assert.equal(storageSummarySchema.additionalProperties, false);
		assert.deepEqual(storageSummarySchema.properties.disk.properties.semantic_index_bytes, { type: ['integer', 'null'], minimum: 0 });
		assert.equal(results.get('get_storage_summary').structuredContent.disk.semantic_index_bytes, null);
		assert.deepEqual(schemas.get('get_status').properties.accountEmail.type, ['string', 'null']);
		assert.ok(schemas.get('get_status').required.includes('accountEmail'));
		const syncSchema = schemas.get('get_status').properties.sync;
		assert.ok(syncSchema.required.includes('kind'));
		assert.ok(syncSchema.required.includes('lastPeriodicFullSync'));
		assert.deepEqual(syncSchema.properties.kind.enum, ['full', 'upload', 'poll', null]);
		const periodicFullSyncSchema = syncSchema.properties.lastPeriodicFullSync;
		assert.deepEqual(periodicFullSyncSchema.anyOf[1], { type: 'null' });
		const timingSchema = periodicFullSyncSchema.anyOf[0];
		assert.ok(timingSchema.required.includes('startTime'));
		assert.ok(timingSchema.required.includes('completedTime'));
		assert.deepEqual(timingSchema.properties.startTime.type, 'integer');
		assert.equal(timingSchema.properties.startTime.minimum, 0);
		assert.equal(timingSchema.properties.startTime.maximum, Number.MAX_SAFE_INTEGER);
		assert.deepEqual(timingSchema.properties.completedTime.type, ['integer', 'null']);
		const modernRead = results.get('read_note').structuredContent;
		assert.equal(typeof modernRead.is_todo, 'boolean');
		assert.equal(typeof modernRead.todo_completed, 'boolean');
		assert.equal(modernRead.todo_completed_time, 0);
		assert.equal(modernRead.parent_id, null);
		assert.equal(modernRead.notebook_id, null);
		assert.equal(schemas.get('read_note').properties.is_todo.type, 'boolean');
		assert.equal(schemas.has('get_note'), false);
		assert.deepEqual(schemas.get('read_note').properties.next_offset.type, ['integer', 'null']);

		const notebooks = results.get('list_notebooks').structuredContent;
		assert.deepEqual(Object.keys(notebooks), ['notebooks']);
		assert.equal(notebooks.notebooks[0].parent_id, null);
		assert.deepEqual(Object.keys(schemas.get('list_notebooks').properties), ['notebooks']);
		assert.equal(results.get('create_notebook').structuredContent.parent_id, null);
		assert.equal(results.get('update_notebook').structuredContent.parent_id, null);
		const listRow = results.get('list_notes').structuredContent.items[0];
		assert.equal(listRow.parent_id, null);
		assert.equal(listRow.body_length, 'Body 🔧'.length);
		for (const field of ['encryption_applied', 'deleted_time', 'is_locked']) {
			assert.equal(Object.hasOwn(listRow, field), false);
			assert.equal(Object.hasOwn(modernRead, field), false);
		}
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
		assert.deepEqual(trash.items.map(item => item.type), ['note', 'notebook']);
		assert.equal(trash.items[1].parent_id, null);
		assert.deepEqual(results.get('move_note_to_trash').structuredContent, { id: noteId, trashed: true });
		assert.deepEqual(results.get('move_notebook_to_trash').structuredContent, {
			id: notebookId, trashed: true, trashed_notes: 0, trashed_notebooks: 1,
		});
		assert.equal(schemas.has('delete_note'), false);
		assert.equal(schemas.has('delete_notebook'), false);
		assert.deepEqual(results.get('restore_note').structuredContent, { id: noteId, parent_id: null, restored: true });
		assert.deepEqual(results.get('restore_notebook').structuredContent, { id: notebookId, parent_id: null, restored: true });
		const references = results.get('list_attachment_notes').structuredContent;
		assert.equal(references.items[0].parent_id, null);
		assert.equal(references.attachment_id, resourceId);
		assert.deepEqual(Object.keys(references.items[0]).sort(), ['created_time', 'deleted_time', 'id', 'is_conflict', 'parent_id', 'title', 'updated_time']);

		const linkedAttachments = results.get('list_note_attachments').structuredContent.attachments;
		assert.equal(linkedAttachments[0].id, resourceId);
		assert.equal(Object.hasOwn(linkedAttachments[0], 'accountId'), false);

		const keywordSearch = results.get('search_notes').structuredContent;
		assert.equal(Object.hasOwn(keywordSearch, 'items'), false);
		assert.equal(keywordSearch.requestedMode, 'keyword');
		assert.equal(keywordSearch.executedMode, 'keyword');
		assert.equal(keywordSearch.semantic.state, 'unavailable');
		assert.equal(keywordSearch.hasMore, false);
		assert.equal(keywordSearch.total, 1);
		assert.deepEqual(Object.keys(keywordSearch.results[0]).sort(), ['body_length', 'id', 'notebook_id', 'snippet', 'title', 'updated_time']);
		assert.equal(keywordSearch.results[0].id, noteId);
		assert.equal(keywordSearch.results[0].snippet, 'Body 🔧');
		assert.equal(keywordSearch.results[0].notebook_id, null);
		assert.equal(keywordSearch.results[0].body_length, 'Body 🔧'.length);
		assert.equal(Object.hasOwn(schemas.get('search_notes').properties, 'items'), false);
		for (const field of ['results', 'total', 'hasMore', 'requestedMode', 'executedMode', 'semantic']) assert.ok(schemas.get('search_notes').properties[field], field);
		const grep = results.get('grep_notes').structuredContent;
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
			params: { name: 'search_notes', arguments: { query: 'Body', mode: 'hybrid', notebook_id: notebookId } },
		});
		const hybridSearch = hybridResponse.result.structuredContent;
		assert.equal(Object.hasOwn(hybridSearch, 'items'), false);
		assert.equal(hybridSearch.requestedMode, 'hybrid');
		assert.equal(hybridSearch.executedMode, 'hybrid');
		assert.equal(hybridSearch.semantic.state, 'ready');
		assert.equal(hybridSearch.notebook_id, notebookId);
		assert.equal(Object.hasOwn(hybridSearch, 'notebookId'), false);
		assert.deepEqual(Object.keys(hybridSearch.results[0]).sort(), ['body_length', 'chunk', 'id', 'notebook_id', 'provenance', 'score', 'semanticExcerpt', 'snippet', 'title', 'updated_time']);
		assert.equal(hybridSearch.results[0].provenance, 'hybrid');
		assert.equal(hybridSearch.results[0].score, 0.875);
		assert.equal(hybridSearch.results[0].chunk.offsetUnit, 'utf8-byte');
		const searchRowSchema = schemas.get('search_notes').properties.results.items;
		for (const field of ['score', 'provenance', 'semanticExcerpt', 'chunk']) assert.ok(searchRowSchema.properties[field], field);

		assert.equal(schemas.has('list_note_revisions'), false);
		const combinedRevisions = results.get('list_revisions').structuredContent;
		assert.deepEqual(Object.keys(combinedRevisions).sort(), ['hasMore', 'items', 'limit', 'page']);
		assert.deepEqual(Object.keys(combinedRevisions.items[0]).sort(), [
			'captured_time', 'current_notebook_id', 'current_title', 'note_id', 'parent_revision_id', 'revision_id',
		]);
		assert.equal(combinedRevisions.items[0].parent_revision_id, null);
		assert.equal(combinedRevisions.items[0].current_notebook_id, null);
		const combinedRevisionSchema = schemas.get('list_revisions');
		assert.deepEqual(combinedRevisionSchema.required, ['items', 'page', 'limit', 'hasMore']);
		assert.equal(combinedRevisionSchema.properties.items.items.additionalProperties, false);
		assert.equal(Object.hasOwn(combinedRevisionSchema.properties.items.items.properties, 'accountId'), false);
		assert.match(combinedRevisionSchema.properties.items.items.properties.captured_time.description, /item_updated_time/);
		const comparison = results.get('compare_note_revisions').structuredContent;
		assert.equal(comparison.to_current, true);
		assert.equal(comparison.metadata_changes[0].from.present, true);
		assert.equal(comparison.metadata_changes[0].to.present, false);
		const metadataChange = schemas.get('compare_note_revisions').properties.metadata_changes.items.properties.from;
		assert.deepEqual(metadataChange.required, ['present']);
		assert.deepEqual(Object.keys(metadataChange.properties), ['present', 'value']);

		const conflict = results.get('read_conflict').structuredContent;
		assert.equal(conflict.conflict.status, 'available');
		assert.equal(conflict.original.status, 'locked');
		assert.equal(Object.hasOwn(conflict.original, 'note'), false);
		assert.deepEqual(schemas.get('read_conflict').properties.original.properties.status.enum, ['available', 'missing', 'trashed', 'encrypted', 'locked', 'unlinked']);

		const semanticChunks = results.get('semantic_search_notes');
		assert.equal(semanticChunks.isError, false);
		assert.deepEqual(semanticChunks.structuredContent, {
			results: [{
				note_id: noteId, title: 'A note', notebook_id: null,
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
		assert.equal(readAttachment.structuredContent.uri, `joplin-resource://${resourceId}/diagram.png`);
		assert.equal(Object.hasOwn(readAttachment.structuredContent, 'contentBase64'), false);
		assert.equal(schemas.get('read_attachment').properties.contentBase64, undefined);
		assert.deepEqual(readAttachment.content[1], {
			type: 'image', mimeType: 'image/png', data: 'AQI=',
		});
	} finally {
		session.close();
	}
});
