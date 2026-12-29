import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { createEmbeddingTransport } from '../src/semantic/http.mjs';
import { bindEmbeddingProvider, noteFingerprint, createAccountRegistry } from '../index.mjs';
import { chunkNote, chunkSettings, fuseRanks, isIndexable } from '../src/semantic/chunks.mjs';
import { openSemanticStore, acquireSemanticLease } from '../src/semantic/store.mjs';
import { createSemanticEngine } from '../src/semantic/engine.mjs';
import { openMcpRuntime } from '../src/semantic/runtime.mjs';
import { server, readJson, note, noteId, folderId, space, account } from './fixtures.mjs';
import { ServiceError } from '../src/errors.mjs';

const sqliteModule = process.env.JOPLIN_TEST_SQLITE_MODULE;
const native = { skip: !sqliteModule ? 'Set JOPLIN_TEST_SQLITE_MODULE for real SQLCipher store/index tests.' : false };
const vectorResponse = texts => ({ data: texts.map((text, index) => ({ index, embedding: /cat|feline/.test(text) ? [1, 0] : [0, 1] })), usage: { prompt_tokens: texts.length * 3 } });
function temporary(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'joplin-semantic-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
async function fixture(t, options = {}) {
	const dir = temporary(t); const args = { filename: path.join(dir, 'index.db'), accountId: 'alice', key: randomBytes(32).toString('hex'), sqliteModule, space, model: 'fake', ...options };
	const store = await openSemanticStore(args); t.after(() => store.close());
	let cursor = 0; const events = []; const notes = new Map([[noteId, { ...note, title: 'cats', body: 'feline searchable protected canary', parent_id: folderId }]]);
	const change = (id = noteId, type = 2) => { cursor++; events.push({ id: cursor, itemId: id, itemType: 1, type }); };
	const backend = {
		async getNote(id) { if (!notes.has(id)) throw new ServiceError('not_found'); return { ...notes.get(id) }; },
		async listNotes({ page, limit }) { const values = [...notes.values()].sort((a,b) => a.id.localeCompare(b.id)); return { items: structuredClone(values.slice((page-1)*limit, page*limit)), hasMore: values.length > page*limit }; },
		async search() { return { items: structuredClone([...notes.values()]), hasMore: false }; },
		async changes(after) { return { cursor: String(cursor), items: after === undefined ? [] : events.filter(e => e.id > Number(after)), hasMore: false }; },
	};
	let calls = 0; let transport = async texts => { calls++; return vectorResponse(texts); };
	const provider = bindEmbeddingProvider(space, (...a) => transport(...a));
	let clock = Date.now();
	const engine = createSemanticEngine({ accountId: 'alice', store, backend, provider, chunks: options.chunks, now: () => clock });
	t.after(() => engine.close());
	return { args, store, engine, backend, notes, change, calls: () => calls, setTransport: fn => { transport = fn; }, advance: ms => { clock += ms; } };
}

/** Inspect persisted chunk rows directly, including rows hidden by pending/deleted note state. */
async function storedChunkCount(args) {
	const sqlite = createRequire(import.meta.url)(sqliteModule);
	const db = await new Promise((resolve, reject) => { const instance = new sqlite.Database(args.filename, error => error ? reject(error) : resolve(instance)); });
	try {
		await new Promise((resolve, reject) => db.exec(`PRAGMA key = "x'${args.key}'"`, error => error ? reject(error) : resolve()));
		return await new Promise((resolve, reject) => db.get('SELECT count(*) AS count FROM chunks', (error, row) => error ? reject(error) : resolve(row.count)));
	} finally { await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve())); }
}

test('UTF-8 chunks cover long multilingual notes, preserve codepoints, bound input and hash content', () => {
	const text = 'English 中文 😀 newline\n'.repeat(200);
	const chunks = chunkNote({ title: 'title 中文', body: text }, { maxBytes: 256, overlapBytes: 20 });
	const source = Buffer.from(text); const covered = new Uint8Array(source.length);
	for (const c of chunks) { assert.ok(Buffer.byteLength(c.text) <= 256); assert.ok(!c.text.includes('\uFFFD')); covered.fill(1,c.start,c.end); }
	assert.ok(covered.every(Boolean)); assert.equal(chunks[0].start,0); assert.equal(chunks.at(-1).end,source.length);
	assert.deepEqual(chunkNote({ title:'',body:'' }), []);
	assert.equal(chunkNote({ title:'title-only',body:'' }).length,1);
	assert.throws(() => chunkNote({ title:'x',body:text }, { maxBytes:256,maxChunks:1 }), /chunk_limit/);
	assert.throws(() => chunkSettings({ maxBytes:100 }), /invalid_configuration/);
});
test('rank fusion combines ranks rather than incompatible raw scores and deduplicates note IDs', () => {
	const a={id:'a',score:100000}, b={id:'b',score:0.99};
	const result=fuseRanks([a,b,a],[b],10); assert.equal(result[0].id,'b'); assert.equal(result[0].provenance,'hybrid'); assert.equal(result.length,2);
});
test('real HTTP common embedding route applies preparation exactly once and reorders batch responses', async t => {
	let got;
	const url=await server(t, async(req,res)=> { got=await readJson(req); assert.equal(req.url,'/v1/embeddings'); assert.equal(req.headers.authorization,'Bearer synthetic'); res.end(JSON.stringify({data:[{index:1,embedding:[0,3]},{index:0,embedding:[2,0]}],usage:{prompt_tokens:7}})); });
	const p=bindEmbeddingProvider({...space,documentPrefix:'doc: '},createEmbeddingTransport({baseUrl:url+'/v1',model:'fake',remoteProcessing:false,apiKey:'synthetic'}));
	const result=await p.embed(['first','second'],'document'); assert.deepEqual(got.input,['doc: first','doc: second']); assert.equal(got.encoding_format,'float'); assert.deepEqual(result.vectors,[[1,0],[0,1]]); assert.equal(result.inputTokens,7);
});
test('HTTP transport refuses remote disclosure by default and validates batches and nonempty inputs', async () => {
	assert.throws(()=>createEmbeddingTransport({baseUrl:'https://example.com/v1',model:'m',remoteProcessing:false}),/remote_processing/);
	let calls=0; const transport=createEmbeddingTransport({baseUrl:'http://localhost/v1',model:'m',remoteProcessing:false,maxBatch:1},()=>{calls++;});
	await assert.rejects(transport([''],'query'),/invalid_configuration/); await assert.rejects(transport(['a','b'],'document'),/batch/); assert.equal(calls,0);
});
test('HTTP transport accepts input and response bodies above the former byte caps', async t => {
	const input = 'é'.repeat(4097);
	const padding = 'x'.repeat(16 * 1024 * 1024 + 1);
	const responseBody = JSON.stringify({ data: [], padding });
	let inputBytes = 0;
	const url = await server(t, async (req, res) => {
		const body = await readJson(req);
		inputBytes = Buffer.byteLength(body.input[0]);
		res.setHeader('content-type', 'application/json');
		res.end(responseBody);
	});
	const transport = createEmbeddingTransport({ baseUrl: url, model: 'm', remoteProcessing: false });
	const result = await transport([input], 'query');
	assert.equal(inputBytes, 8194);
	assert.equal(result.padding.length, 16 * 1024 * 1024 + 1);
});
test('HTTP failures preserve bounded retry metadata without leaking provider payload or credential', async t => {
	const url=await server(t, async (_req,res)=>{ res.writeHead(429,{'retry-after':'30'}); res.end('private diagnostic'); });
	const p=bindEmbeddingProvider(space,createEmbeddingTransport({baseUrl:url,model:'fake',remoteProcessing:false}));
	await assert.rejects(p.embed(['x'],'query'), e=>e.code==='embedding_rate_limited' && e.retryAfterMs===30000 && !JSON.stringify(e).includes('private'));
});
test('HTTP deterministic input failures stay distinct from quota, authorization and provider failures', async () => {
	for (const [status, code] of [[400, 'embedding_input_rejected'], [413, 'embedding_input_rejected'], [422, 'embedding_input_rejected'], [429, 'embedding_rate_limited'], [401, 'embedding_authorization_failed'], [403, 'embedding_authorization_failed'], [500, 'embedding_provider_unavailable']]) {
		const transport = createEmbeddingTransport({ baseUrl: 'http://localhost/v1', model: 'fake', remoteProcessing: false }, async () => new Response('private', { status }));
		await assert.rejects(transport(['synthetic'], 'document'), error => error.code === code);
	}
});
test('redirect, malformed body, timeout and cancellation fail boundedly', async t => {
	let kind='redirect'; let redirected=0;
	const target=await server(t, (_req,res)=>{redirected++;res.end('{}');});
	const url=await server(t, (_req,res)=> {
		if(kind==='redirect') {res.writeHead(302,{location:target});res.end();}
		if(kind==='malformed') res.end('{bad');
		if(kind==='timeout') { /* deliberately pending */ }
	});
	const f=createEmbeddingTransport({baseUrl:url,model:'m',remoteProcessing:false,timeoutMs:50});
	await assert.rejects(f(['x'],'query'),/provider_unavailable/);assert.equal(redirected,0);
	kind='malformed'; await assert.rejects(f(['x'],'query'),/provider_unavailable/);
	kind='timeout';await assert.rejects(f(['x'],'query'),/provider_unavailable/);
	await assert.rejects(f(['x'],'query',AbortSignal.abort()),/request_cancelled/);
});

test('native encrypted index reopens, owner/key/model checks fail closed and stopped copy restores',native,async t=>{
	const f=await fixture(t); await f.engine.runOnce(); assert.equal(f.engine.status().state,'ready');
	assert.equal((await f.engine.search({query:'feline'})).items[0].id,noteId);
	assert.ok(!fs.readFileSync(f.args.filename).includes(Buffer.from('protected canary')));
	if(fs.existsSync(f.args.filename+'-wal')) assert.ok(!fs.readFileSync(f.args.filename+'-wal').includes(Buffer.from('protected canary')));
	await assert.rejects(openSemanticStore(f.args),/in_use/);
	await f.engine.close();
	await assert.rejects(openSemanticStore({...f.args,key:'0'.repeat(64)}),/store_unavailable/);
	await assert.rejects(openSemanticStore({...f.args,key:''}),/invalid_semantic_key/);
	await assert.rejects(openSemanticStore({...f.args,accountId:'bob'}),/account_mismatch/);
	await assert.rejects(openSemanticStore({...f.args,space:{...space,revision:'new'}}),/rebuild_required/);
	const copy=f.args.filename+'.restored';fs.copyFileSync(f.args.filename,copy);
	const restored=await openSemanticStore({...f.args,filename:copy}); t.after(()=>restored.close());
	assert.equal((await restored.rank([1,0]))[0].id,noteId);
	const reset=await openSemanticStore({...f.args,model:'new-model',rebuild:true});t.after(()=>reset.close());assert.equal(reset.generation,2);assert.equal((await reset.rank([1,0])).length,0);
});
test('native note chunk replacement rolls back on invalid vector and stale revision cannot publish',native,async t=>{
	const f=await fixture(t); await f.engine.runOnce(); const prior=await f.store.rank([1,0]);
	const n=f.notes.get(noteId); const row=await f.store.state(noteId);
	await assert.rejects(f.store.publish(n,row.revision,'new-hash',[{ordinal:0,start:0,end:1,text:'x',hash:'h',vector:[1]}]),/invalid_embedding/);
	await assert.rejects(f.store.publish(n,row.revision,'new-hash',[{ordinal:0,start:0,end:1,text:'x',hash:'h',vector:[1e-50,0]}]),/invalid_embedding_response/);
	assert.deepEqual(await f.store.rank([1,0]),prior);
	await f.store.enqueue([noteId]);assert.equal(await f.store.publish(n,row.revision,'new',[]),false);
	await f.store.fail(noteId, row.revision, 'embedding_input_rejected', null, 'stale-hash');
	const pending = await f.store.state(noteId); assert.equal(pending.state, 'pending'); assert.equal(pending.observed_fingerprint, null);
	assert.equal((await f.store.rank([1,0])).length,0); // pending notes not served
});
test('native chunk mismatch purges stored vectors and reindexes unchanged source',native,async t=>{
	const f=await fixture(t);await f.engine.runOnce();
	const row=await f.store.state(noteId);
	await f.store.publish(f.notes.get(noteId),row.revision,row.source_fingerprint,[{ordinal:0,start:0,end:1,text:'stale chunk',hash:'stale-content-hash',vector:[1,0]}]);

	assert.deepEqual(await f.engine.searchChunks({query:'feline'}),{items:[],total:0});
	const invalidated=await f.store.state(noteId);
	assert.equal(invalidated.state,'pending');assert.equal(invalidated.source_fingerprint,null);assert.equal(invalidated.observed_fingerprint,null);
	assert.equal(await storedChunkCount(f.args),0);

	const calls=f.calls();await f.engine.runOnce();
	assert.equal(f.calls(),calls+1);assert.equal((await f.store.state(noteId)).state,'indexed');
	assert.equal(await storedChunkCount(f.args),1);
	assert.equal((await f.engine.searchChunks({query:'feline'})).items.length,1);
});
test('native rankChunks returns stable chunk hits and applies note and notebook scopes before top-k',native,async t=>{
	const f=await fixture(t); const second='c'.repeat(32),third='d'.repeat(32),otherNotebook='e'.repeat(32);
	const records=[
		{...note,id:noteId,parent_id:folderId},
		{...note,id:second,parent_id:folderId},
		{...note,id:third,parent_id:otherNotebook},
	];
	await f.store.enqueue(records.map(record=>record.id));
	for (const record of records) {
		const state=await f.store.state(record.id);
		const vectors=record.id===noteId?[[1,0],[1,0]]:record.id===second?[[1,0],[0,1]]:[[1,0]];
		const values=vectors.map((vector,ordinal)=>({ordinal,start:ordinal*10,end:ordinal*10+10,text:`${record.id}-${ordinal}`,hash:`content-${record.id}-${ordinal}`,vector}));
		await f.store.publish(record,state.revision,`source-${record.id}`,values);
	}

	const ranked=await f.store.rankChunks([1,0],{limit:10});
	assert.deepEqual(ranked.map(candidate=>[candidate.id,candidate.chunk.ordinal]),[
		[noteId,0],[noteId,1],[second,0],[third,0],[second,1],
	]);
	assert.equal(ranked[0].contentHash,`content-${noteId}-0`);
	assert.deepEqual(ranked[0].chunk,{ordinal:0,start:0,end:10,offsetUnit:'utf8-byte'});
	assert.deepEqual((await f.store.rankChunks([1,0],{limit:2})).map(candidate=>candidate.id),[noteId,noteId]);
	assert.deepEqual((await f.store.rankChunks([1,0],{limit:1,noteIds:new Set([second])})).map(candidate=>candidate.id),[second]);
	assert.deepEqual((await f.store.rankChunks([1,0],{limit:1,notebookId:otherNotebook})).map(candidate=>candidate.id),[third]);
	assert.deepEqual(await f.store.rankChunks([1,0],{noteIds:new Set()}),[]);
	assert.deepEqual((await f.store.rankChunks([1,0],{noteIds:new Set([second]),minScore:0.1})).map(candidate=>candidate.chunk.ordinal),[0]);

	const noteRank=await f.store.rank([1,0]);
	assert.deepEqual(noteRank.map(candidate=>candidate.id),[noteId,second,third]);
	assert.deepEqual(Object.keys(noteRank[0]).sort(),['chunk','excerpt','hash','id','score']);
	await assert.rejects(f.store.rankChunks([1,0],{signal:AbortSignal.abort()}),error=>error.code==='request_cancelled');
	await assert.rejects(f.store.rank([1,0],100,undefined,AbortSignal.abort()),error=>error.code==='request_cancelled');
});
test('native index updates/deletes/excludes locked notes and avoids re-embedding unchanged content',native,async t=>{
	const f=await fixture(t);await f.engine.runOnce();const count=f.calls();
	await f.engine.runOnce({rescan:true});assert.equal(f.calls(),count);
	f.notes.get(noteId).body='dogs';f.notes.get(noteId).title='canine';f.change();await f.engine.runOnce();assert.equal(f.calls(),count+1);
	assert.equal((await f.store.rank([0,1]))[0].score,1);
	f.notes.get(noteId).is_locked=1;f.change();await f.engine.runOnce();assert.equal((await f.store.rank([0,1])).length,0);
	f.notes.get(noteId).is_locked=0;f.change();await f.engine.runOnce();assert.equal((await f.store.rank([0,1])).length,1);
	f.notes.delete(noteId);await f.engine.runOnce({rescan:true});assert.equal((await f.store.rank([0,1])).length,0);
});
test('native completed index stays idle over time and resumes persisted events after restart',native,async t=>{
	const f = await fixture(t);
	const second = 'c'.repeat(32);
	f.notes.set(second, { ...note, id: second, title: 'other cats', body: 'cats' });
	const work = { lists: 0, gets: [], observations: [], cursors: [] };
	const backend = {
		...f.backend,
		async listNotes(...args) { work.lists++; return f.backend.listNotes(...args); },
		async getNote(id, signal) { work.gets.push(id); return f.backend.getNote(id, signal); },
		async changes(cursor, signal) { work.cursors.push(cursor); return f.backend.changes(cursor, signal); },
	};
	const provider = bindEmbeddingProvider(space, async texts => vectorResponse(texts));
	/** Records corpus observations while preserving the real persisted store. */
	const trackedStore = store => ({ ...store, observe(note, hash) { work.observations.push(note.id); return store.observe(note, hash); } });
	let clock = Date.now();
	let engine = createSemanticEngine({ accountId: 'alice', backend, provider, store: trackedStore(f.store), now: () => clock });
	t.after(() => engine.close());
	await engine.runOnce();
	assert.equal(work.lists, 1);
	assert.equal(work.observations.length, 2);
	const checkpoint = (await f.store.info()).rescan_checkpoint;

	// Elapsed time alone must not revisit either note or update the scan timestamp.
	work.lists = 0; work.gets = []; work.observations = []; work.cursors = [];
	clock += 31 * 60 * 1000;
	await engine.runOnce();
	assert.equal(work.lists, 0);
	assert.deepEqual(work.gets, []);
	assert.deepEqual(work.observations, []);
	assert.equal((await f.store.info()).rescan_checkpoint, checkpoint);

	f.notes.get(noteId).title = 'canine'; f.notes.get(noteId).body = 'dogs'; f.change();
	await engine.runOnce();
	assert.equal(work.lists, 0);
	assert.deepEqual(work.gets, [noteId, noteId]);
	assert.deepEqual(work.observations, []);
	assert.equal((await f.store.rank([0,1]))[0].id, noteId);
	assert.equal((await f.store.info()).event_cursor, '1');

	await engine.close();
	const reopened = await openSemanticStore(f.args);
	engine = createSemanticEngine({ accountId: 'alice', backend, provider, store: trackedStore(reopened), now: () => clock });
	work.gets = []; work.cursors = [];
	f.notes.get(noteId).title = 'cats again'; f.notes.get(noteId).body = 'feline'; f.change();
	await engine.runOnce();
	assert.deepEqual(work.cursors, [undefined, '1']);
	assert.equal(work.lists, 0);
	assert.deepEqual(work.gets, [noteId, noteId]);
	assert.deepEqual(work.observations, []);
	assert.equal((await reopened.info()).event_cursor, '2');
	assert.equal((await reopened.info()).rescan_checkpoint, checkpoint);
	assert.equal((await reopened.rank([1,0])).find(candidate => candidate.id === noteId).score, 1);
});
test('native stale in-flight response is discarded and newer content is indexed on next cycle',native,async t=>{
	const f=await fixture(t);let changed=false;
	f.setTransport(async texts=>{ if(!changed) {changed=true; f.notes.get(noteId).body='dogs';f.notes.get(noteId).title='canine';}return vectorResponse(texts); });
	await f.engine.runOnce();assert.equal((await f.store.rank([1,0])).length,0);assert.equal((await f.store.state(noteId)).state,'pending');
	await f.engine.runOnce();assert.equal((await f.store.rank([0,1]))[0].score,1);
});
test('native cursor queue is durable across interruption; quota pause persists and keyword fallback remains',native,async t=>{
	const f=await fixture(t);f.setTransport(async()=>{const e=new ServiceError('embedding_rate_limited');e.retryAfterMs=60000;throw e;});
	await f.engine.runOnce();const info=await f.store.info();assert.ok(info.runtime.retry_after>Date.now());assert.equal((await f.store.state(noteId)).state,'error');
	const result=await f.engine.search({query:'cat',mode:'hybrid'});assert.equal(result.executedMode,'keyword');assert.equal(result.semantic.state,'degraded');assert.equal(result.items.length,1);
	await f.engine.close();const reopened=await openSemanticStore(f.args);t.after(()=>reopened.close());assert.equal((await reopened.info()).runtime.retry_after,info.runtime.retry_after);
	await reopened.enqueue(['c'.repeat(32)],'100');assert.equal((await reopened.info()).event_cursor,'100');assert.equal((await reopened.state('c'.repeat(32))).state,'pending');
});
test('native hybrid keyword fallback preserves notebook scope during provider failure',native,async t=>{
	const f=await fixture(t);const other='c'.repeat(32),otherNotebook='d'.repeat(32);
	f.notes.set(other,{...note,id:other,parent_id:otherNotebook,title:'cats outside scope',body:'cat'});
	await f.engine.runOnce();
	f.setTransport(async()=>{throw new ServiceError('embedding_provider_unavailable');});
	const result=await f.engine.search({query:'cat',mode:'hybrid',notebookId:folderId});
	assert.equal(result.executedMode,'keyword');
	assert.deepEqual(result.items.map(item=>item.id),[noteId]);
});
test('native source validation suppresses stale excerpts even before the next event poll',native,async t=>{
	const f=await fixture(t);await f.engine.runOnce();f.notes.get(noteId).body='changed immediately';
	assert.equal((await f.engine.search({query:'feline'})).items.length,0);assert.equal((await f.store.state(noteId)).state,'pending');
	await f.engine.runOnce();f.notes.delete(noteId);assert.equal((await f.engine.search({query:'feline'})).items.length,0);
});
test('native notebook scope applies before semantic ranking and unsafe query filters are never ignored',native,async t=>{
	const f=await fixture(t); const second='c'.repeat(32),other='d'.repeat(32);f.notes.set(second,{...note,id:second,parent_id:other,title:'cats two',body:'cats'});await f.engine.runOnce();
	const result=await f.engine.search({query:'cat',notebookId:other});assert.deepEqual(result.items.map(n=>n.id),[second]);
	await assert.rejects(f.engine.search({query:'cat tag:private'}),/query_syntax/);await assert.rejects(f.engine.search({query:'cat -dog'}),/query_syntax/);await assert.rejects(f.engine.search({query:'cat',page:2}),/pagination/);
	const registry=createAccountRegistry([account()],{makeBackend:()=>f.backend,makeSemanticBackend:()=>f.engine});
	assert.equal((await registry.forPrincipal('alice','alice').search({query:'cat',mode:'semantic'})).executedMode,'semantic');
	assert.throws(()=>registry.forPrincipal('bob','alice'),/account_not_available/);
});
test('native hybrid search includes readable HTML notes outside the semantic index',native,async t=>{
	const f=await fixture(t);f.notes.delete(noteId);
	const html='c'.repeat(32);f.notes.set(html,{...note,id:html,title:'HTML cats',body:'<p>cat</p>',markup_language:2});
	await f.engine.runOnce();assert.equal(await f.store.state(html),undefined);
	const result=await f.engine.search({query:'cat',mode:'hybrid'});
	assert.equal(result.executedMode,'hybrid');assert.deepEqual(result.items.map(item=>item.id),[html]);
	assert.equal(result.items[0].markup_language,2);assert.equal(result.items[0].provenance,'keyword');
});
test('native provider outage recovers from persisted pending work without blocking the core',native,async t=>{
	const f=await fixture(t);f.setTransport(async()=>{throw new ServiceError('embedding_provider_unavailable');});await f.engine.runOnce();assert.equal(f.engine.status().state,'degraded');
	f.advance(60000); f.setTransport(async texts=>vectorResponse(texts));await f.engine.runOnce();assert.equal(f.engine.status().state,'ready');
	assert.equal((await f.engine.search({query:'feline'})).items.length,1);
});
test('native deterministic note failures skip retries, preserve search and resume after edits', native, async t => {
	for (const kind of ['http400', 'chunkLimit']) await t.test(kind, async t => {
		const f = await fixture(t, { chunks: { maxBytes: 256, maxChunks: 1 } });
		const good = 'c'.repeat(32);
		let transportCalls = 0;
		const transport = createEmbeddingTransport({ baseUrl: 'http://localhost/v1', model: 'fake', remoteProcessing: false }, async (_url, options) => {
			transportCalls++;
			const input = JSON.parse(options.body).input;
			return input.some(text => text.includes('rejected')) ? new Response('', { status: 400 }) : Response.json(vectorResponse(input));
		});
		f.setTransport(transport);
		await f.engine.runOnce();
		assert.equal((await f.store.state(noteId)).state, 'indexed');
		// Event enqueue clears the scan fingerprint before the attempted edit fails.
		f.notes.get(noteId).body = kind === 'chunkLimit' ? 'rejected '.repeat(100) : 'rejected'; f.change();
		f.notes.set(good, { ...note, id: good, title: 'cats', body: 'feline' }); f.change(good, 1);
		await f.engine.runOnce();
		const failed = await f.store.state(noteId);
		assert.equal(failed.state, 'error');
		assert.equal(failed.error_code, kind === 'http400' ? 'embedding_input_rejected' : 'note_exceeds_chunk_limit');
		assert.equal(failed.retry_after, null);
		assert.equal(failed.observed_fingerprint, noteFingerprint(f.notes.get(noteId), space.preprocessingVersion));
		assert.equal(f.engine.status().reason, failed.error_code);
		assert.equal((await f.store.info()).runtime.retry_after, 0);
		assert.equal((await f.store.state(good)).state, 'indexed');
		const result = await f.engine.search({ query: 'feline' });
		assert.equal(result.executedMode, 'semantic');
		assert.deepEqual(result.items.map(item => item.id), [good]);

		// An unchanged full scan must not turn a terminal error back into pending work.
		const calls = transportCalls; f.advance(600000);
		await f.engine.runOnce({ rescan: true });
		assert.equal(transportCalls, calls);
		assert.deepEqual(await f.store.state(noteId), failed);
		assert.deepEqual(await f.store.due(Date.now() + 86400000), []);
		f.notes.get(noteId).body = 'feline edited'; f.change();
		await f.engine.runOnce();
		assert.equal((await f.store.state(noteId)).state, 'indexed');
		assert.equal(transportCalls, calls + 1);
	});
});
test('native cursor reset clears the completed checkpoint before an interrupted first scan page', native, async t => {
	const f = await fixture(t); await f.engine.runOnce();
	await f.store.enqueue([], '999');
	const list = f.backend.listNotes; const controller = new AbortController();
	f.backend.listNotes = async () => { controller.abort(); throw new ServiceError('request_cancelled'); };
	await f.engine.runOnce({ signal: controller.signal });
	assert.equal((await f.store.info()).event_cursor, '0');
	assert.equal((await f.store.info()).rescan_checkpoint, null);
	await assert.rejects(f.store.resetCursor('bad'), /invalid_cursor/);
	assert.equal((await f.store.info()).event_cursor, '0');
	let scans = 0;
	f.backend.listNotes = async (...args) => { scans++; return list(...args); };
	await f.engine.runOnce();
	assert.equal(scans, 1);
	assert.equal(f.engine.status().initialScanComplete, true);
	assert.equal(f.engine.status().state, 'ready');
});
test('native events erase stale chunks during provider backoff and conflicts stay out of search', native, async t => {
	const f = await fixture(t);
	const encrypted = 'c'.repeat(32), trashed = 'd'.repeat(32), conflict = 'e'.repeat(32), unchanged = 'f'.repeat(32);
	for (const id of [encrypted, trashed, conflict, unchanged]) f.notes.set(id, { ...note, id, title: 'cats', body: 'feline', is_conflict: 0 });
	const getNote = f.backend.getNote;
	f.backend.getNote = async (id, signal, options) => { assert.deepEqual(options, { includeConflict: true }); return getNote(id, signal); };
	await f.engine.runOnce();
	assert.equal(await storedChunkCount(f.args), 5);
	f.notes.get(conflict).is_conflict = 1;
	assert.equal(isIndexable(f.notes.get(conflict)), false);
	for (const mode of ['semantic', 'hybrid']) {
		const result = await f.engine.search({ query: 'feline', mode });
		assert.ok(result.items.length > 0);
		assert.ok(result.items.every(item => item.id !== conflict && !Object.hasOwn(item, 'is_conflict')));
	}

	// Event commits remove physical chunk rows even while the provider cannot run.
	await f.store.pause(Date.now() + 600000, 'embedding_rate_limited');
	f.notes.delete(noteId); f.change(noteId, 3);
	f.notes.get(encrypted).encryption_applied = 1; f.change(encrypted);
	f.notes.get(trashed).deleted_time = 100; f.change(trashed);
	f.change(conflict); f.change(unchanged, 3); f.change(unchanged, 1);
	const calls = f.calls();
	await f.engine.runOnce();
	assert.equal(f.calls(), calls);
	assert.equal(await storedChunkCount(f.args), 0);
	assert.equal((await f.store.info()).event_cursor, '6');
	for (const id of [noteId, encrypted, trashed, conflict]) assert.equal((await f.store.state(id)).state, 'deleted');
	assert.equal((await f.store.state(unchanged)).state, 'pending');
	await f.store.pause(0, null); await f.engine.runOnce();
	assert.equal((await f.store.state(unchanged)).state, 'indexed');
	assert.equal(await storedChunkCount(f.args), 1);
});
test('native API outage does not advance cursor; reconciliation failure is not an empty successful scan',native,async t=>{
	const f=await fixture(t);await f.engine.runOnce();const before=await f.store.info();
	const saved=f.backend.listNotes; f.backend.listNotes=async()=>{throw new ServiceError('backend_unavailable');};
	await assert.rejects(f.engine.runOnce({rescan:true}),/backend_unavailable/);assert.equal((await f.store.info()).event_cursor,before.event_cursor);assert.equal(f.engine.status().state,'degraded');
	f.backend.listNotes=saved;await f.engine.runOnce({rescan:true});assert.equal(f.engine.status().state,'ready');
});
test('configured bad semantic key degrades optional search without breaking keyword API access',native,async t=>{
	const dir=temporary(t); const url=await server(t,(_req,res)=>res.end(JSON.stringify({items:[note],hasMore:false,total:1})));
	const tokenFile=path.join(dir,'token');fs.writeFileSync(tokenFile,'synthetic',{mode:0o600}); const keyFile=path.join(dir,'key');fs.writeFileSync(keyFile,'bad-key',{mode:0o600});
	const cfg=path.join(dir,'config.json');const a=account();
	fs.writeFileSync(cfg,JSON.stringify({accountId:'alice',baseUrl:url,apiTokenFile:tokenFile,semantic:{enabled:true,keyFile,sqliteModule,embedding:a.embedding}}));
	const runtime=await openMcpRuntime(cfg);t.after(()=>runtime.close());assert.equal(runtime.engine.status().state,'unavailable');
	assert.equal((await runtime.service.search({query:'x',mode:'hybrid'})).executedMode,'keyword');
});
test('native serialized transactions roll back invalid event batch and cursor together',native,async t=>{
	const f=await fixture(t);await f.engine.runOnce();const cursor=(await f.store.info()).event_cursor;
	await assert.rejects(f.store.enqueue(['e'.repeat(32),'bad-id'],'999'),/invalid_note/);
	assert.equal(await f.store.state('e'.repeat(32)),undefined);assert.equal((await f.store.info()).event_cursor,cursor);
	await assert.rejects(f.store.enqueue([noteId],'999',['bad-id']),/invalid_note/);
	assert.equal((await f.store.state(noteId)).state,'indexed');
	assert.equal(await storedChunkCount(f.args),1);assert.equal((await f.store.info()).event_cursor,cursor);
});
test('native cancellation leaves pending work resumable and a source cursor reset triggers reconciliation',native,async t=>{
	const f=await fixture(t);await f.engine.runOnce();f.notes.get(noteId).body='canine';f.change();
	const ac=new AbortController();f.setTransport(async()=>{ac.abort();throw new ServiceError('request_cancelled');});
	await f.engine.runOnce({signal:ac.signal});assert.equal((await f.store.state(noteId)).state,'pending');
	await f.store.enqueue([],'999');f.setTransport(async texts=>vectorResponse(texts));await f.engine.runOnce();
	assert.equal(f.engine.status().state,'ready');assert.equal((await f.store.info()).event_cursor,'1');
});
test('acquireSemanticLease reclaims only mismatched bootId leases and fails closed otherwise', t => {
	const currentBootId = '11111111-1111-1111-1111-111111111111';
	const priorBootId = '22222222-2222-2222-2222-222222222222';
	const writeLease = (dir, content) => {
		const lease = path.join(dir, 'index.db.lock');
		fs.mkdirSync(lease, { mode: 0o700 });
		if (content !== undefined) fs.writeFileSync(path.join(lease, 'owner.json'), content, { mode: 0o600 });
		return lease;
	};

	// Same bootId must fail closed and leave the active lock directory intact.
	const sameDir = temporary(t);
	const sameOwner = JSON.stringify({ pid: 2, bootId: currentBootId });
	const sameLease = writeLease(sameDir, sameOwner);
	assert.throws(() => acquireSemanticLease(sameLease, { bootId: currentBootId }), error => error instanceof ServiceError && error.code === 'semantic_store_in_use');
	assert.equal(fs.readFileSync(path.join(sameLease, 'owner.json'), 'utf8'), sameOwner);

	// Missing, malformed, and legacy owner metadata must all fail closed without removing the lock.
	for (const content of [undefined, '{bad json', JSON.stringify({ pid: 2 })]) {
		const dir = temporary(t);
		const lease = writeLease(dir, content);
		assert.throws(() => acquireSemanticLease(lease, { bootId: currentBootId }), error => error instanceof ServiceError && error.code === 'semantic_store_in_use');
		assert.equal(fs.existsSync(lease), true);
		if (content !== undefined) assert.equal(fs.readFileSync(path.join(lease, 'owner.json'), 'utf8'), content);
	}

	// Null currentBootId disables cross-boot recovery even when owner.json carries a prior bootId.
	const nullDir = temporary(t);
	const nullOwner = JSON.stringify({ pid: 2, bootId: priorBootId });
	const nullLease = writeLease(nullDir, nullOwner);
	assert.throws(() => acquireSemanticLease(nullLease, { bootId: null }), error => error instanceof ServiceError && error.code === 'semantic_store_in_use');
	assert.equal(fs.readFileSync(path.join(nullLease, 'owner.json'), 'utf8'), nullOwner);

	// Mismatched prior bootId is reclaimed, emits the recovery event, writes the new owner, and releases cleanly.
	const recoverDir = temporary(t);
	const recoverLease = writeLease(recoverDir, JSON.stringify({ pid: 2, bootId: priorBootId }));
	const stderrLines = [];
	const logged = t.mock.method(console, 'error', line => stderrLines.push(String(line)));
	const handle = acquireSemanticLease(recoverLease, { bootId: currentBootId });
	logged.mock.restore();
	assert.deepEqual(stderrLines, [JSON.stringify({ event: 'semantic_stale_lock_recovered' })]);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(recoverLease, 'owner.json'), 'utf8')), { pid: process.pid, bootId: currentBootId });
	assert.equal(fs.readdirSync(recoverDir).some(entry => entry.includes('.stale.')), false);
	handle.release();
	handle.release();
	assert.equal(fs.existsSync(recoverLease), false);
});

test('semantic backends cannot cross account binding even when a trusted factory returns the wrong instance',async()=>{
	const r=createAccountRegistry([account()],{makeSemanticBackend:()=>({accountId:'bob',status:()=>({state:'ready'})})});
	await assert.rejects(r.forPrincipal('alice','alice').status(),/semantic_account_mismatch/);
});
test('real ordinary SQLite and a plaintext database are rejected without plaintext adoption',{
	skip: !sqliteModule || !process.env.JOPLIN_PLAIN_SQLITE_MODULE ? 'Set SQLCipher and ordinary sqlite3 module paths.' : false,
},async t=>{
	const f=await fixture(t);await f.engine.close();
	const filename=f.args.filename+'.plain';const plain=createRequire(import.meta.url)(process.env.JOPLIN_PLAIN_SQLITE_MODULE);
	const db=await new Promise((resolve,reject)=>{const d=new plain.Database(filename,e=>e?reject(e):resolve(d));});
	await new Promise((resolve,reject)=>db.exec("CREATE TABLE valuable(body TEXT); INSERT INTO valuable VALUES('plaintext canary');",e=>e?reject(e):resolve()));
	await new Promise((resolve,reject)=>db.close(e=>e?reject(e):resolve()));const before=fs.readFileSync(filename);
	await assert.rejects(openSemanticStore({...f.args,filename,sqliteModule:process.env.JOPLIN_PLAIN_SQLITE_MODULE}),/sqlcipher_4_required/);
	await assert.rejects(openSemanticStore({...f.args,filename}),/semantic_store_unavailable/);
	assert.deepEqual(fs.readFileSync(filename),before);
});
