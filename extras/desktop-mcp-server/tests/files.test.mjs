import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { ServiceError } from '../src/errors.mjs';
import { createPayloadCapacity, defaultActivePayloadBytes, defaultRetainedExportBytes } from '../src/mcp/payload-capacity.mjs';
import { createFileDownloader, createNoteBodyFileReader, createNoteFileResources } from '../src/mcp/files.mjs';
import {
	attachmentResourceUri,
	fileInputSchema,
	fingerprintSchema,
	idSchema,
	inputObject,
	isCanonicalBase64,
	parseAttachmentResourceUri,
	validateArguments,
} from '../src/mcp/primitives.mjs';
import { getToolOutputSchema, outputSchemas } from '../src/mcp/schemas.mjs';

const noteId = '0123456789abcdef0123456789abcdef';
const fingerprintA = `v1:${'a'.repeat(64)}`;
const fingerprintB = `v1:${'b'.repeat(64)}`;
const tokenA = 'a'.repeat(64);
const tokenB = 'b'.repeat(64);

function fakeResponse(statusCode, headers, chunks) {
	const response = new EventEmitter();
	response.statusCode = statusCode;
	response.headers = headers;
	response.destroy = () => {};
	response[Symbol.asyncIterator] = async function* () {
		for (const chunk of chunks) yield chunk;
	};
	return response;
}

function fakeRequestFactory(responseFactory) {
	return (url, options, callback) => {
		const req = new EventEmitter();
		req.destroy = () => {};
		req.end = () => {
			if (options.lookup) {
				options.lookup(url.hostname, { all: true }, (error, addresses) => {
					if (error) {
						req.emit('error', error);
						return;
					}
					callback(responseFactory(url, options, addresses));
				});
				return;
			}
			callback(responseFactory(url, options, []));
		};
		return req;
	};
}

test('createPayloadCapacity enforces defaults, single-item overflow, concurrent occupancy, and release', () => {
	assert.equal(defaultActivePayloadBytes, 128 * 1024 * 1024);
	assert.equal(defaultRetainedExportBytes, 256 * 1024 * 1024);
	assert.throws(() => createPayloadCapacity({ limitBytes: 0 }), /invalid_payload_capacity/);

	const capacity = createPayloadCapacity({ limitBytes: 10 });
	const ownerA = capacity.createOwner({ operation: 'op_a' });
	const ownerB = capacity.createOwner({ operation: 'op_b' });

	assert.throws(
		() => ownerA.reserve(11),
		err => err instanceof ServiceError && err.code === 'resource_capacity_exceeded' && /exceeds the payload byte capacity/.test(err.message),
	);
	assert.equal(capacity.usedBytes, 0);

	ownerA.reserve(6);
	assert.equal(ownerA.usedBytes, 6);
	assert.equal(capacity.usedBytes, 6);

	assert.throws(
		() => ownerB.reserve(5),
		err => err instanceof ServiceError && err.code === 'resource_capacity_exceeded' && /is occupied/.test(err.message),
	);
	assert.equal(ownerB.usedBytes, 0);
	assert.equal(capacity.usedBytes, 6);

	ownerB.reserve(4);
	assert.equal(capacity.usedBytes, 10);

	ownerA.release();
	ownerA.release();
	assert.equal(ownerA.usedBytes, 0);
	assert.equal(capacity.usedBytes, 4);
	assert.throws(() => ownerA.reserve(1), /payload_owner_released/);

	ownerB.release();
	assert.equal(capacity.usedBytes, 0);
});

test('createNoteFileResources isolates exports by ownerTokenDigest and tracks note_fingerprint', () => {
	let clock = 1_700_000_000_000;
	const store = createNoteFileResources({ now: () => clock });
	try {
		const exported = store.exportNote({
			ownerTokenDigest: tokenA,
			note: { id: noteId, title: 'My Note', body: 'hello world', markup_language: 1 },
			noteFingerprint: fingerprintA,
		});
		assert.match(exported.descriptor.uri, /^joplin-note-file:\/\/[^/]+\/My%20Note-89abcdef\.md$/);
		assert.equal(exported.descriptor.note_fingerprint, fingerprintA);
		assert.equal(exported.descriptor.mime_type, 'text/markdown; charset=utf-8');
		assert.equal(exported.descriptor.size, 11);
		assert.equal(Buffer.from(exported.resource.blob, 'base64').toString('utf8'), 'hello world');

		const listA = store.list(tokenA);
		assert.equal(listA.length, 1);
		assert.equal(listA[0].uri, exported.descriptor.uri);
		assert.deepEqual(store.list(tokenB), []);

		const readA = store.read(exported.descriptor.uri, tokenA);
		assert.equal(readA.contents.length, 1);
		assert.equal(readA.contents[0].blob, exported.resource.blob);

		assert.throws(
			() => store.read(exported.descriptor.uri, tokenB),
			err => err instanceof ServiceError && err.code === 'resource_not_found',
		);

		assert.throws(
			() => store.exportNote({
				ownerTokenDigest: tokenA,
				note: { id: noteId, title: 'Bad', body: 'x', revision_id: noteId },
			}),
			err => err instanceof ServiceError && err.code === 'invalid_note_input',
		);

		// Expire at exactly lifetimeMs (15 min).
		clock += 15 * 60 * 1000;
		assert.deepEqual(store.list(tokenA), []);
		assert.throws(
			() => store.read(exported.descriptor.uri, tokenA),
			err => err instanceof ServiceError && err.code === 'resource_not_found',
		);
	} finally {
		store.close();
	}
});

test('createNoteFileResources is non-evicting when full and exportTexts rolls back atomically', () => {
	const capacity = createPayloadCapacity({ limitBytes: 12 });
	const store = createNoteFileResources({ capacity, now: () => 1_700_000_000_000 });
	try {
		const first = store.exportText({
			ownerTokenDigest: tokenA,
			filename: 'first.md',
			mimeType: 'text/markdown; charset=utf-8',
			text: '123456',
		});
		assert.equal(capacity.usedBytes, 6);

		// Batch needs 4 + 4 = 8 bytes; only 6 remain so neither item should be stored or evict first.
		assert.throws(
			() => store.exportTexts({
				ownerTokenDigest: tokenA,
				items: [
					{ filename: 'conflict.md', mimeType: 'text/markdown; charset=utf-8', text: 'abcd' },
					{ filename: 'original.md', mimeType: 'text/markdown; charset=utf-8', text: 'efgh' },
				],
			}),
			err => err instanceof ServiceError && err.code === 'resource_capacity_exceeded',
		);
		assert.equal(capacity.usedBytes, 6);
		assert.equal(store.list(tokenA).length, 1);
		assert.equal(store.list(tokenA)[0].uri, first.descriptor.uri);

		// Cross-token write cannot evict tokenA's retained entry.
		assert.throws(
			() => store.exportText({
				ownerTokenDigest: tokenB,
				filename: 'other.md',
				mimeType: 'text/markdown; charset=utf-8',
				text: '1234567',
			}),
			err => err instanceof ServiceError && err.code === 'resource_capacity_exceeded',
		);
		assert.equal(store.read(first.descriptor.uri, tokenA).contents[0].uri, first.descriptor.uri);
	} finally {
		store.close();
	}
	assert.equal(capacity.usedBytes, 0);
});

test('createFileDownloader blocks unsafe schemes, credentials, ports, and private IPv4/IPv6 addresses', async () => {
	let requestCalled = false;
	const download = createFileDownloader({
		lookup: (_host, _opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]),
		request: fakeRequestFactory(() => {
			requestCalled = true;
			return fakeResponse(200, {}, [Buffer.from('ok')]);
		}),
	});

	const invalidUrls = [
		'http://example.com/file.md',
		'https://user:pass@example.com/file.md',
		'https://example.com:8443/file.md',
		'not-a-url',
	];
	for (const url of invalidUrls) {
		await assert.rejects(
			() => download({ download_url: url, file_id: 'f1' }),
			err => err instanceof ServiceError && err.code === 'note_file_invalid_url',
		);
	}

	const unsafeLiterals = [
		'https://127.0.0.1/file.md',
		'https://10.0.0.1/file.md',
		'https://169.254.169.254/latest/meta-data',
		'https://172.16.0.1/file.md',
		'https://192.168.1.1/file.md',
		'https://[::1]/file.md',
		'https://[fc00::1]/file.md',
		'https://[fe80::1]/file.md',
		'https://[::ffff:127.0.0.1]/file.md',
	];
	for (const url of unsafeLiterals) {
		await assert.rejects(
			() => download({ download_url: url, file_id: 'f1' }),
			err => err instanceof ServiceError && err.code === 'note_file_unsafe_url',
		);
	}
	assert.equal(requestCalled, false);

	// DNS resolving to private IP is blocked before socket connects.
	const privateDnsDownload = createFileDownloader({
		lookup: (_host, _opts, cb) => cb(null, [{ address: '10.20.30.40', family: 4 }]),
		request: fakeRequestFactory(() => {
			requestCalled = true;
			return fakeResponse(200, {}, [Buffer.from('ok')]);
		}),
	});
	await assert.rejects(
		() => privateDnsDownload({ download_url: 'https://rebind.example/file.md', file_id: 'f1' }),
		err => err instanceof ServiceError && err.code === 'note_file_unsafe_url',
	);
	assert.equal(requestCalled, false);

	// Valid public HTTPS download returns exact bytes and charges payloadOwner.
	const owner = createPayloadCapacity({ limitBytes: 100 }).createOwner({ operation: 'dl' });
	const bytes = await download({ download_url: 'https://example.com/file.md', file_id: 'f1' }, undefined, owner);
	assert.equal(bytes.toString('utf8'), 'ok');
	assert.equal(owner.usedBytes, 2);
	owner.release();

	// 3xx redirects are rejected without following Location.
	const redirectDownload = createFileDownloader({
		lookup: (_host, _opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]),
		request: fakeRequestFactory(() => fakeResponse(302, { location: 'https://127.0.0.1/secret' }, [])),
	});
	await assert.rejects(
		() => redirectDownload({ download_url: 'https://example.com/redirect', file_id: 'f1' }),
		err => err instanceof ServiceError && err.code === 'note_file_download_failed',
	);

	// Strict UTF-8 body reader rejects invalid byte sequences.
	const invalidUtf8Reader = createNoteBodyFileReader({
		lookup: (_host, _opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]),
		request: fakeRequestFactory(() => fakeResponse(200, {}, [Buffer.from([0xff, 0xfe])])),
	});
	await assert.rejects(
		() => invalidUtf8Reader({ download_url: 'https://example.com/bad.md', file_id: 'f1' }),
		err => err instanceof ServiceError && err.code === 'note_file_invalid_utf8',
	);
});

test('validateArguments enforces strict additionalProperties, patterns, fingerprintSchema, and URI helpers', () => {
	const schema = inputObject({
		id: idSchema,
		base_fingerprint: fingerprintSchema,
		mode: { type: 'string', enum: ['inline', 'file'] },
		file: fileInputSchema,
		tags: { type: 'array', items: { type: 'string', minLength: 1 } },
		limit: { type: 'integer', minimum: 1, maximum: 100 },
	}, ['id', 'base_fingerprint']);

	assert.equal(validateArguments(schema, { id: noteId, base_fingerprint: fingerprintA }), null);
	assert.match(validateArguments(schema, { id: noteId, base_fingerprint: fingerprintA, extra: 1 }), /Unknown argument 'extra'/);
	assert.match(validateArguments(schema, { id: 'BAD', base_fingerprint: fingerprintA }), /32-character lowercase hex id/);
	assert.match(validateArguments(schema, { id: noteId, base_fingerprint: fingerprintB.toUpperCase() }), /v1 note fingerprint/);
	assert.match(validateArguments(schema, { id: noteId, base_fingerprint: noteId }), /v1 note fingerprint/);
	assert.match(validateArguments(schema, { id: noteId, base_fingerprint: fingerprintA, mode: 'raw' }), /must be one of inline, file/);
	assert.match(validateArguments(schema, { id: noteId, base_fingerprint: fingerprintA, tags: ['ok', ''] }), /tags\[1\]/);
	assert.match(validateArguments(schema, { id: noteId, base_fingerprint: fingerprintA, limit: 1.5 }), /must be an integer/);
	assert.match(
		validateArguments(schema, { id: noteId, base_fingerprint: fingerprintA, file: { download_url: 'https://example.com/a', file_id: '1', bogus: true } }),
		/Unknown argument 'file\.bogus'/,
	);

	const uri = attachmentResourceUri(noteId, 'diagram 1.png');
	assert.equal(uri, `joplin-resource://${noteId}/diagram%201.png`);
	assert.deepEqual(parseAttachmentResourceUri(uri), {
		id: noteId,
		encodedFilename: 'diagram%201.png',
		filename: 'diagram 1.png',
	});
	assert.equal(parseAttachmentResourceUri('joplin-resource://bad/file.png'), null);
	assert.equal(parseAttachmentResourceUri(`joplin-resource://${noteId}/%E0%A4%A`), null);
});

test('schemas.mjs defines flat output schemas for all 27 Desktop MCP tools', () => {
	const expectedTools = [
		'get_status',
		'list_notebooks',
		'list_tags',
		'list_notes',
		'search_notes',
		'semantic_search_notes',
		'grep_notes',
		'read_note',
		'list_trash',
		'list_conflicts',
		'read_conflict',
		'list_note_attachments',
		'list_attachment_notes',
		'read_attachment',
		'create_note',
		'update_note',
		'create_notebook',
		'update_notebook',
		'create_tag',
		'rename_tag',
		'manage_tags',
		'move_note_to_trash',
		'move_notebook_to_trash',
		'restore_note',
		'restore_notebook',
		'create_attachment',
		'update_attachment',
	];
	assert.deepEqual(Object.keys(outputSchemas).sort(), [...expectedTools].sort());
	for (const tool of expectedTools) {
		const schema = getToolOutputSchema(tool);
		assert.equal(schema.type, 'object', `${tool} must be a flat object schema`);
		assert.equal('oneOf' in schema, false, `${tool} must not use top-level oneOf`);
		assert.equal('anyOf' in schema, false, `${tool} must not use top-level anyOf`);
	}
	assert.equal('revision_id' in getToolOutputSchema('read_note').properties, false);
	assert.equal('note_fingerprint' in getToolOutputSchema('read_note').properties, true);
	assert.equal('note_count' in getToolOutputSchema('list_notebooks').properties.notebooks.items.properties, false);
	assert.equal('total' in getToolOutputSchema('search_notes').properties, false);
	assert.equal('mode' in getToolOutputSchema('search_notes').properties, false);
	assert.deepEqual(getToolOutputSchema('read_conflict').properties.original.properties.id, { type: ['string', 'null'] });
	assert.throws(() => getToolOutputSchema('list_revisions'), /Missing output schema/);
});

test('isCanonicalBase64 and format=base64 validate >= 6 MiB payloads without stack overflow', () => {
	// 6 MiB raw bytes -> 8 MiB base64 encoded string (well past V8 backtracking regex overflow threshold).
	const bigBase64 = Buffer.alloc(6 * 1024 * 1024, 0x42).toString('base64');
	assert.ok(bigBase64.length >= 8 * 1024 * 1024);
	assert.equal(isCanonicalBase64(bigBase64), true);

	const schema = inputObject({ content_base64: { type: 'string', format: 'base64' } }, ['content_base64']);
	assert.equal(validateArguments(schema, { content_base64: bigBase64 }), null);
	assert.equal(validateArguments(schema, { content_base64: '' }), null);
	assert.equal(validateArguments(schema, { content_base64: 'Zg==' }), null);
	assert.equal(validateArguments(schema, { content_base64: 'Zm8=' }), null);
	assert.equal(validateArguments(schema, { content_base64: 'Zm9v' }), null);

	for (const bad of [
		'abc',
		'ab=c',
		'a===',
		'Zh==', // non-zero trailing padding bits (0x61 & 0x0f !== 0)
		'Zm9=', // non-zero trailing padding bits (0x39 & 0x03 !== 0)
		'Zm9v!',
		'Zm9v\n',
		`${bigBase64.slice(0, -1)}!`,
	]) {
		assert.equal(isCanonicalBase64(bad), false, `expected invalid base64 for ${bad.slice(0, 16)}`);
		assert.match(validateArguments(schema, { content_base64: bad }), /valid canonical base64/);
	}
});
