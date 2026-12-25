import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopClient } from '../src/desktop/client.mjs';
import { ServiceError } from '../src/errors.mjs';
import { createPayloadCapacity } from '../src/mcp/payload-capacity.mjs';
import {
	ATTACHMENT_FIELDS,
	createAttachmentsDomain,
	displayFilename,
	effectiveDiskExtension,
	mimeToFileExtension,
} from '../src/domain/attachments.mjs';
import { createMockDesktop } from './helpers/mock-desktop.mjs';

const AUTH = { token: 'test-desktop-token' };
const MISSING_ID = '00000000000000000000000000000000';

/** Create a mock Desktop, client, and attachments domain bound together for one test. */
async function setup(options = {}) {
	const mock = await createMockDesktop(options);
	const desktop = createDesktopClient({ baseUrl: mock.url });
	const attachments = createAttachmentsDomain(desktop);
	return {
		mock,
		desktop,
		attachments,
		close: () => mock.close(),
	};
}

/** Assert an async function rejects with a ServiceError matching code and optional outcomeUnknown. */
async function assertServiceError(fn, code, outcomeUnknown) {
	await assert.rejects(fn, error => {
		assert.ok(error instanceof ServiceError, `expected ServiceError, got ${error}`);
		assert.equal(error.code, code);
		if (outcomeUnknown !== undefined) assert.equal(error.outcomeUnknown, outcomeUnknown);
		return true;
	});
}

describe('attachment helpers', () => {
	it('maps common MIME types strictly matching Joplin mime-utils-types.ts including octet-stream -> bin', () => {
		assert.equal(mimeToFileExtension('image/png'), 'png');
		assert.equal(mimeToFileExtension('IMAGE/JPEG'), 'jpg');
		assert.equal(mimeToFileExtension('text/plain'), 'txt');
		assert.equal(mimeToFileExtension('text/html'), 'htm');
		assert.equal(mimeToFileExtension('audio/mpeg'), 'mp2');
		assert.equal(mimeToFileExtension('audio/ogg'), 'oga');
		assert.equal(mimeToFileExtension('image/tiff'), 'tif');
		assert.equal(mimeToFileExtension('application/octet-stream'), 'bin');
		assert.equal(mimeToFileExtension('application/javascript'), 'js');
		assert.equal(mimeToFileExtension('application/xml'), 'xml');
		assert.equal(mimeToFileExtension('application/rtf'), 'rtf');
		assert.equal(mimeToFileExtension('application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 'docx');
		// Entries absent from Joplin mime-utils-types.ts return ''.
		for (const unlisted of [
			'image/heic',
			'text/x-markdown',
			'text/javascript',
			'text/xml',
			'text/rtf',
			'application/yaml',
			'text/yaml',
			'application/gzip',
			'application/x-gzip',
			'audio/mp3',
			'audio/flac',
			'audio/aac',
		]) {
			assert.equal(mimeToFileExtension(unlisted), '', `expected '' for ${unlisted}`);
		}
		assert.equal(mimeToFileExtension('text/plain; charset=utf-8'), '');
		assert.equal(mimeToFileExtension('application/x-unknown-format'), '');
		assert.equal(mimeToFileExtension(''), '');
	});

	it('computes effectiveDiskExtension and pathless displayFilename', () => {
		assert.equal(effectiveDiskExtension({ file_extension: 'PNG', mime: 'text/plain' }), 'png');
		assert.equal(effectiveDiskExtension({ file_extension: '', mime: 'text/plain' }), 'txt');
		assert.equal(effectiveDiskExtension({ file_extension: '', mime: 'application/octet-stream' }), 'bin');
		assert.equal(effectiveDiskExtension({ file_extension: '', mime: 'application/x-custom-blob' }), '');
		assert.equal(effectiveDiskExtension({ file_extension: '', mime: 'text/html' }), 'htm');

		assert.equal(displayFilename({ id: MISSING_ID, title: 'photo', file_extension: 'png' }), 'photo.png');
		assert.equal(displayFilename({ id: MISSING_ID, title: 'photo.PNG', file_extension: 'png' }), 'photo.PNG');
		assert.equal(displayFilename({ id: MISSING_ID, title: '../dir/secret.pdf', file_extension: 'pdf' }), 'secret.pdf');
		assert.equal(displayFilename({ id: MISSING_ID, title: '', filename: '/tmp/stored.bin', file_extension: '' }), 'stored.bin');
		assert.equal(displayFilename({ id: MISSING_ID, title: '', filename: '', file_extension: 'txt' }), `${MISSING_ID}.txt`);
		assert.equal(displayFilename({ id: MISSING_ID, title: 'report', file_extension: '../bad' }), 'report');
		assert.match(ATTACHMENT_FIELDS, /encryption_blob_encrypted/);
	});
});

for (const legacy3x of [true, false]) {
	const mode = legacy3x ? 'legacy3x' : 'devLatest';

	describe(`attachments domain (${mode})`, () => {
		it('listNoteAttachments filters encrypted and locked resources and strips size: -1', async () => {
			const ctx = await setup({ legacy3x });
			try {
				const note = ctx.mock.seedNote({ title: 'Host Note' });
				const plain = ctx.mock.seedResource({ title: 'doc', file_extension: 'pdf', mime: 'application/pdf', size: -1 });
				const pendingBlob = ctx.mock.seedResource({
					title: 'remote',
					file_extension: 'png',
					mime: 'image/png',
					encryption_blob_encrypted: 1,
				});
				const encrypted = ctx.mock.seedResource({ title: 'enc', encryption_applied: 1 });
				const locked = ctx.mock.seedResource({ title: 'lock', is_locked: 1 });
				for (const r of [plain, pendingBlob, encrypted, locked]) {
					ctx.mock.attachResource(r.id, note.id);
				}

				const res = await ctx.attachments.listNoteAttachments({ noteId: note.id }, AUTH);
				assert.equal(res.note_id, note.id);
				assert.equal(res.attachments.length, 2);
				const byId = new Map(res.attachments.map(a => [a.id, a]));
				assert.equal(Object.hasOwn(byId.get(plain.id), 'size'), false);
				assert.equal(byId.get(plain.id).filename, 'doc.pdf');
				assert.equal(byId.get(plain.id).encryption_blob_encrypted, false);
				assert.equal(byId.get(pendingBlob.id).encryption_blob_encrypted, true);

				const encNote = ctx.mock.seedNote({ encryption_applied: 1 });
				const lockedNote = ctx.mock.seedNote({ is_locked: 1 });
				const trashedNote = ctx.mock.seedNote({ deleted_time: 1234 });
				const conflictNote = ctx.mock.seedNote({ is_conflict: 1 });
				for (const id of [MISSING_ID, encNote.id, lockedNote.id, trashedNote.id, conflictNote.id]) {
					await assertServiceError(() => ctx.attachments.listNoteAttachments({ noteId: id }, AUTH), 'note_unavailable', false);
				}
			} finally {
				await ctx.close();
			}
		});

		it('listAttachmentNotes filters locked/encrypted notes, sorts id ASC, slices client-side, and maps dangling 500', async () => {
			const ctx = await setup({ legacy3x });
			try {
				const resource = ctx.mock.seedResource({ title: 'shared.txt' });
				const n3 = ctx.mock.seedNote({ id: '33333333333333333333333333333333', title: 'Three', parent_id: '' });
				const n1 = ctx.mock.seedNote({ id: '11111111111111111111111111111111', title: 'One', parent_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
				const n2 = ctx.mock.seedNote({ id: '22222222222222222222222222222222', title: 'Two', deleted_time: 500, is_conflict: 1 });
				const locked = ctx.mock.seedNote({ id: '00000000000000000000000000000001', title: 'Secret', is_locked: 1 });
				const encrypted = ctx.mock.seedNote({ id: '00000000000000000000000000000002', title: 'Enc', encryption_applied: 1 });
				for (const n of [n3, n1, n2, locked, encrypted]) {
					ctx.mock.attachResource(resource.id, n.id);
				}

				const page1 = await ctx.attachments.listAttachmentNotes({ id: resource.id, page: 1, limit: 2 }, AUTH);
				assert.equal(page1.attachment_id, resource.id);
				assert.deepEqual(page1.notes.map(n => n.id), [n1.id, n2.id]);
				assert.equal(page1.notes[0].parent_id, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
				assert.equal(page1.notes[1].deleted_time, 500);
				assert.equal(page1.notes[1].is_conflict, 1);
				assert.equal(page1.hasMore, true);

				const page2 = await ctx.attachments.listAttachmentNotes({ id: resource.id, page: 2, limit: 2 }, AUTH);
				assert.deepEqual(page2.notes.map(n => n.id), [n3.id]);
				assert.equal(page2.notes[0].parent_id, null);
				assert.equal(page2.hasMore, false);

				const exact = await ctx.attachments.listAttachmentNotes({ id: resource.id, page: 1, limit: 3 }, AUTH);
				assert.equal(exact.notes.length, 3);
				assert.equal(exact.hasMore, false);

				const dangling = ctx.mock.seedResource({ title: 'dangling.txt', danglingNotes: true });
				await assertServiceError(
					() => ctx.attachments.listAttachmentNotes({ id: dangling.id }, AUTH),
					'backend_request_failed',
					false,
				);
			} finally {
				await ctx.close();
			}
		});

		it('getAttachment and readAttachment handle binary roundtrip, encrypted blobs, and missing blobs', async () => {
			const ctx = await setup({ legacy3x });
			try {
				const raw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00]);
				const ok = ctx.mock.seedResource({ title: 'img', file_extension: 'png', mime: 'image/png', bytes: raw });
				const meta = await ctx.attachments.getAttachment({ id: ok.id }, AUTH);
				assert.equal(meta.filename, 'img.png');
				assert.equal(meta.size, raw.length);
				assert.equal(meta.encryption_blob_encrypted, false);

				const read = await ctx.attachments.readAttachment({ id: ok.id }, AUTH);
				assert.deepEqual(read.bytes, raw);
				assert.equal(read.base64, raw.toString('base64'));
				assert.equal(read.attachment.id, ok.id);

				const crypted = ctx.mock.seedResource({ title: 'crypted', encryption_blob_encrypted: 1, hasBlob: true });
				ctx.mock.clearRequests();
				await assertServiceError(() => ctx.attachments.readAttachment({ id: crypted.id }, AUTH), 'attachment_not_decrypted', false);
				assert.equal(ctx.mock.getRequests().some(r => r.path.endsWith('/file')), false);

				const missingBlob = ctx.mock.seedResource({ title: 'gone', hasBlob: false });
				await assertServiceError(() => ctx.attachments.readAttachment({ id: missingBlob.id }, AUTH), 'attachment_not_downloaded', false);

				const encMeta = ctx.mock.seedResource({ encryption_applied: 1 });
				const lockedMeta = ctx.mock.seedResource({ is_locked: 1 });
				for (const id of [MISSING_ID, encMeta.id, lockedMeta.id]) {
					await assertServiceError(() => ctx.attachments.getAttachment({ id }, AUTH), 'attachment_unavailable', false);
					await assertServiceError(() => ctx.attachments.readAttachment({ id }, AUTH), 'attachment_unavailable', false);
				}
			} finally {
				await ctx.close();
			}
		});

		it('createAttachment validates inputs, always sends ASCII props, synthesizes extensions, and reloads full metadata', async () => {
			const ctx = await setup({ legacy3x });
			try {
				const bytes = Buffer.from('hello binary');

				for (const badName of ['', 'a'.repeat(256), 'a/b', 'a\\b', '.', '..', 'a\0b', 'a\nb']) {
					await assertServiceError(
						() => ctx.attachments.createAttachment({ filename: badName, bytes }, AUTH),
						'invalid_attachment_input',
						false,
					);
				}
				for (const badMime of ['', 'not-a-mime', 'text/', '/plain', 'text/plain\r\nX: 1', 'text/plain; badparam', ' text/plain']) {
					await assertServiceError(
						() => ctx.attachments.createAttachment({ filename: 'f.txt', bytes, mime: badMime }, AUTH),
						'invalid_attachment_input',
						false,
					);
				}
				await assertServiceError(() => ctx.attachments.createAttachment({ filename: 'f.txt', bytes, title: 'bad\0title' }, AUTH), 'validation_error', false);
				await assertServiceError(() => ctx.attachments.createAttachment({ filename: 'f.txt', bytes, title: 'x'.repeat(4097) }, AUTH), 'validation_error', false);
				await assertServiceError(() => ctx.attachments.createAttachment({ filename: 'f.txt', bytes: 'not-bytes' }, AUTH), 'invalid_attachment_input', false);

				const created = await ctx.attachments.createAttachment({
					filename: 'diagram [v1]',
					title: '架構圖 🚀',
					mime: 'image/png',
					bytes,
				}, AUTH);
				assert.equal(created.attachment.title, '架構圖 🚀');
				assert.equal(created.attachment.file_extension, 'png');
				assert.equal(created.attachment.mime, 'image/png');
				assert.equal(created.attachment.size, bytes.length);
				assert.equal(created.markdown_link, `[diagram \\[v1\\]](:/${created.attachment.id})`);

				const postReq = ctx.mock.getRequests().find(r => r.method === 'POST' && r.path === '/resources');
				assert.ok(postReq.multipart.props);
				assert.equal(postReq.multipart.data.filename, 'diagram [v1].png');
				assert.equal(JSON.parse(postReq.multipart.props.text).title, '架構圖 🚀');

				// Empty title is allowed on createAttachment and updateAttachment (clearable); NUL or >4096 chars fails.
				const emptyTitleCreated = await ctx.attachments.createAttachment({
					filename: 'empty-title.txt',
					bytes,
					title: '',
					mime: 'text/plain',
				}, AUTH);
				assert.equal(emptyTitleCreated.attachment.title, '');

				// Without explicit title, filename becomes title; octet-stream synthesizes .bin matching Joplin.
				ctx.mock.clearRequests();
				const fallback = await ctx.attachments.createAttachment({
					filename: 'rawblob',
					mime: 'application/octet-stream',
					bytes,
				}, AUTH);
				const fallbackPost = ctx.mock.getRequests().find(r => r.method === 'POST' && r.path === '/resources');
				assert.equal(fallbackPost.multipart.data.filename, 'rawblob.bin');
				assert.equal(fallback.attachment.title, 'rawblob');
				assert.equal(fallback.attachment.file_extension, 'bin');
				assert.equal(ctx.mock.getRequests().some(r => r.method === 'GET' && r.path === `/resources/${fallback.attachment.id}`), true);

				// Extensionless filename with custom mime never issues follow-up PUT and stays readable.
				ctx.mock.clearRequests();
				const customExtless = await ctx.attachments.createAttachment({
					filename: 'customblob',
					mime: 'application/x-custom-blob',
					bytes,
				}, AUTH);
				assert.equal(ctx.mock.getRequests().some(r => r.method === 'PUT'), false);
				const readCustom = await ctx.attachments.readAttachment({ id: customExtless.attachment.id }, AUTH);
				assert.deepEqual(readCustom.bytes, bytes);
			} finally {
				await ctx.close();
			}
		});

		it('updateAttachment enforces metadata-only extension guards and read-only mapping', async () => {
			const ctx = await setup({ legacy3x });
			try {
				const txt = ctx.mock.seedResource({ title: 'notes.txt', file_extension: 'txt', mime: 'text/plain' });
				await assertServiceError(() => ctx.attachments.updateAttachment({ id: txt.id }, AUTH), 'attachment_update_required', false);

				// Safe title edit (including multibyte characters under legacy3x) and clearing title to "".
				const renamed = await ctx.attachments.updateAttachment({ id: txt.id, title: '筆記標題 📝' }, AUTH);
				assert.equal(renamed.attachment.title, '筆記標題 📝');
				const clearedTitle = await ctx.attachments.updateAttachment({ id: txt.id, title: '' }, AUTH);
				assert.equal(clearedTitle.attachment.title, '');

				// Same-effective-extension filename and mime edits succeed.
				const sameExt = await ctx.attachments.updateAttachment({
					id: txt.id,
					filename: 'notes-v2.TXT',
					mime: 'text/markdown',
				}, AUTH);
				assert.equal(sameExt.attachment.title, 'notes-v2.TXT');
				assert.equal(sameExt.attachment.mime, 'text/markdown');

				// Extension-changing filename edit rejected without issuing PUT.
				ctx.mock.clearRequests();
				await assertServiceError(
					() => ctx.attachments.updateAttachment({ id: txt.id, filename: 'notes.pdf' }, AUTH),
					'attachment_extension_change_requires_content',
					false,
				);
				assert.equal(ctx.mock.getRequests().some(r => r.method === 'PUT'), false);

				// Extensionless mime drift (octet-stream -> text/plain) rejected without issuing PUT.
				const extensionless = ctx.mock.seedResource({ title: 'blob', file_extension: '', mime: 'application/octet-stream' });
				ctx.mock.clearRequests();
				await assertServiceError(
					() => ctx.attachments.updateAttachment({ id: extensionless.id, mime: 'text/plain' }, AUTH),
					'attachment_extension_change_requires_content',
					false,
				);
				assert.equal(ctx.mock.getRequests().some(r => r.method === 'PUT'), false);

				// Extensionless parameterized mime drift (text/plain -> text/plain; charset=utf-8) also rejected.
				const extlessTxt = ctx.mock.seedResource({ title: 'plain', file_extension: '', mime: 'text/plain' });
				await assertServiceError(
					() => ctx.attachments.updateAttachment({ id: extlessTxt.id, mime: 'text/plain; charset=utf-8' }, AUTH),
					'attachment_extension_change_requires_content',
					false,
				);

				// Extensionless octet-stream -> custom mime would shift <id>.bin to <id> and MUST be rejected without PUT.
				ctx.mock.clearRequests();
				await assertServiceError(
					() => ctx.attachments.updateAttachment({ id: extensionless.id, mime: 'application/x-custom-blob' }, AUTH),
					'attachment_extension_change_requires_content',
					false,
				);
				assert.equal(ctx.mock.getRequests().some(r => r.method === 'PUT'), false);

				// Same-mime case variant and matching .bin filename remain allowed on extensionless octet-stream.
				const sameMime = await ctx.attachments.updateAttachment({
					id: extensionless.id,
					filename: 'blob.BIN',
					mime: 'APPLICATION/OCTET-STREAM',
				}, AUTH);
				assert.equal(sameMime.attachment.title, 'blob.BIN');

				// Confirm mock disk-path simulation fails readAttachment if mime shifts without moving the blob.
				ctx.mock.state.resources.get(extensionless.id).mime = 'application/x-custom-blob';
				await assertServiceError(
					() => ctx.attachments.readAttachment({ id: extensionless.id }, AUTH),
					'attachment_not_downloaded',
					false,
				);

				// Encrypted blob rejects updates before mutating.
				const crypted = ctx.mock.seedResource({ encryption_blob_encrypted: 1 });
				await assertServiceError(
					() => ctx.attachments.updateAttachment({ id: crypted.id, title: 'x' }, AUTH),
					'attachment_not_decrypted',
					false,
				);
			} finally {
				await ctx.close();
			}
		});

		it('updateAttachment byte replacement preflights blobs, preserves extension with props:{}, handles stale idle, and reloads full metadata', async () => {
			const ctx = await setup({ legacy3x });
			try {
				// Missing blob caught by preflight BEFORE mutating.
				const missing = ctx.mock.seedResource({ title: 'missing.png', file_extension: 'png', mime: 'image/png', hasBlob: false });
				ctx.mock.clearRequests();
				await assertServiceError(
					() => ctx.attachments.updateAttachment({ id: missing.id, bytes: Buffer.from('new') }, AUTH),
					'attachment_not_downloaded',
					false,
				);
				assert.equal(ctx.mock.getRequests().some(r => r.method === 'PUT'), false);

				// Stale FETCH_STATUS_IDLE passes /file preflight, fails multipart PUT with write_outcome_unknown.
				const stale = ctx.mock.seedResource({
					title: 'stale.png',
					file_extension: 'png',
					mime: 'image/png',
					hasBlob: true,
					fetchStatus: 'idle',
				});
				await assertServiceError(
					() => ctx.attachments.updateAttachment({ id: stale.id, bytes: Buffer.from('new') }, AUTH),
					'write_outcome_unknown',
					true,
				);

				// Byte replacement without filename preserves existing extension, sends props: {}, and reloads full metadata.
				const target = ctx.mock.seedResource({
					title: 'photo.png',
					file_extension: 'png',
					mime: 'image/png',
					bytes: Buffer.from('old'),
				});
				const replacement = Buffer.from('new-image-bytes');
				ctx.mock.clearRequests();
				const updated = await ctx.attachments.updateAttachment({ id: target.id, bytes: replacement }, AUTH);
				const reqs = ctx.mock.getRequests();
				const putReq = reqs.find(r => r.method === 'PUT' && r.path === `/resources/${target.id}`);
				assert.equal(putReq.multipart.data.filename, 'upload.png');
				assert.equal(putReq.multipart.props.text, '{}');
				assert.equal(reqs.filter(r => r.method === 'GET' && r.path === `/resources/${target.id}`).length, 2);
				assert.equal(updated.attachment.mime, 'image/png');
				assert.equal(updated.attachment.file_extension, 'png');
				assert.equal(updated.attachment.size, replacement.length);
				assert.deepEqual(ctx.mock.state.resources.get(target.id).bytes, replacement);

				// Byte replacement with explicit mime triggers follow-up JSON PUT despite sparse multipart response.
				ctx.mock.clearRequests();
				const withMime = await ctx.attachments.updateAttachment({
					id: target.id,
					filename: 'renamed',
					mime: 'image/webp',
					bytes: Buffer.from('webp-bytes'),
				}, AUTH);
				const mimeReqs = ctx.mock.getRequests();
				const multipartPut = mimeReqs.find(r => r.method === 'PUT' && r.multipart);
				const jsonPut = mimeReqs.find(r => r.method === 'PUT' && r.body);
				assert.equal(multipartPut.multipart.data.filename, 'renamed.webp');
				assert.deepEqual(jsonPut.body, { mime: 'image/webp' });
				assert.equal(withMime.attachment.title, 'renamed');
				assert.equal(withMime.attachment.mime, 'image/webp');
			} finally {
				await ctx.close();
			}
		});
	});
}

describe('attachments custom MIME follow-up and post-commit invariants', () => {
	it('runs follow-up JSON PUT for non-empty file_extension or extensionless custom mime, and skips when extensionless mime would drift', async () => {
		const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
		const calls = [];
		const baseResource = (overrides = {}) => ({
			id,
			title: 'item',
			mime: 'application/octet-stream',
			file_extension: 'dat',
			size: 4,
			created_time: 100,
			updated_time: 100,
			encryption_applied: 0,
			encryption_blob_encrypted: 0,
			is_locked: 0,
			...overrides,
		});

		function makeFakeDesktop({ postResource, reloadResource, putError }) {
			calls.length = 0;
			return {
				async requestMultipart(method, path, opts) {
					calls.push({ kind: 'multipart', method, path, opts });
					return postResource;
				},
				async requestJson(method, path, opts) {
					calls.push({ kind: 'json', method, path, opts });
					if (method === 'PUT') {
						if (putError) throw putError;
						return { ...reloadResource, ...opts.body };
					}
					return reloadResource;
				},
			};
		}

		// Non-empty file_extension triggers follow-up JSON PUT with postCommit: true.
		let domain = createAttachmentsDomain(makeFakeDesktop({
			postResource: baseResource({ mime: 'application/octet-stream', file_extension: 'dat' }),
			reloadResource: baseResource({ mime: 'application/vnd.example.data', file_extension: 'dat' }),
		}));
		await domain.createAttachment({ filename: 'f.dat', mime: 'application/vnd.example.data', bytes: Buffer.from('abcd') }, AUTH);
		assert.equal(calls.filter(c => c.kind === 'json' && c.method === 'PUT').length, 1);
		assert.equal(calls.find(c => c.kind === 'json' && c.method === 'PUT').opts.postCommit, true);
		assert.deepEqual(calls.find(c => c.kind === 'json' && c.method === 'PUT').opts.body, { mime: 'application/vnd.example.data' });

		// Empty file_extension skips follow-up PUT even for custom mime so <id>.bin cannot shift to <id>.
		domain = createAttachmentsDomain(makeFakeDesktop({
			postResource: baseResource({ mime: 'application/octet-stream', file_extension: '' }),
			reloadResource: baseResource({ mime: 'application/octet-stream', file_extension: '' }),
		}));
		await domain.createAttachment({ filename: 'f', mime: 'application/x-custom', bytes: Buffer.from('abcd') }, AUTH);
		assert.equal(calls.filter(c => c.kind === 'json' && c.method === 'PUT').length, 0);

		// Empty file_extension with known extensionful mime skips follow-up PUT to avoid ENOENT drift.
		domain = createAttachmentsDomain(makeFakeDesktop({
			postResource: baseResource({ mime: 'application/octet-stream', file_extension: '' }),
			reloadResource: baseResource({ mime: 'application/octet-stream', file_extension: '' }),
		}));
		await domain.createAttachment({ filename: 'f', mime: 'text/plain', bytes: Buffer.from('abcd') }, AUTH);
		assert.equal(calls.filter(c => c.kind === 'json' && c.method === 'PUT').length, 0);

		// Post-commit reload failure (even 404/not_found) becomes write_outcome_unknown.
		domain = createAttachmentsDomain({
			async requestMultipart() { return baseResource(); },
			async requestJson() { throw new ServiceError('not_found', { outcomeUnknown: false }); },
		});
		await assertServiceError(
			() => domain.createAttachment({ filename: 'f.dat', bytes: Buffer.from('abcd') }, AUTH),
			'write_outcome_unknown',
			true,
		);
	});

	it('maps read_only_item on metadata-only updateAttachment PUT to attachment_read_only', async () => {
		const id = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
		const domain = createAttachmentsDomain({
			async requestJson(method) {
				if (method === 'GET') {
					return {
						id,
						title: 'ro.txt',
						mime: 'text/plain',
						file_extension: 'txt',
						size: 1,
						created_time: 100,
						updated_time: 100,
						encryption_applied: 0,
						encryption_blob_encrypted: 0,
						is_locked: 0,
					};
				}
				throw new ServiceError('read_only_item', { outcomeUnknown: false });
			},
		});
		await assertServiceError(
			() => domain.updateAttachment({ id, title: 'changed' }, AUTH),
			'attachment_read_only',
			false,
		);
	});

	it('remaps read_only_item and not_found on byte-replacement updateAttachment PUT', async () => {
		const id = 'cccccccccccccccccccccccccccccccc';
		const resource = {
			id,
			title: 'file.txt',
			mime: 'text/plain',
			file_extension: 'txt',
			size: 4,
			created_time: 100,
			updated_time: 100,
			encryption_applied: 0,
			encryption_blob_encrypted: 0,
			is_locked: 0,
		};
		for (const [upstreamCode, expectedCode] of [
			['read_only_item', 'attachment_read_only'],
			['not_found', 'attachment_unavailable'],
		]) {
			const domain = createAttachmentsDomain({
				async requestJson() { return resource; },
				async requestBinary() { return { ok: true, contentType: 'text/plain' }; },
				async requestMultipart() { throw new ServiceError(upstreamCode, { outcomeUnknown: false }); },
			});
			await assertServiceError(
				() => domain.updateAttachment({ id, bytes: Buffer.from('next') }, AUTH),
				expectedCode,
				false,
			);
		}
	});

	it('rejects oversized readAttachment before base64-encoding and cancels stream on overflow', async () => {
		const id = 'dddddddddddddddddddddddddddddddd';
		const makeMeta = size => ({
			id,
			title: 'big.bin',
			mime: 'application/octet-stream',
			file_extension: 'bin',
			size,
			created_time: 100,
			updated_time: 100,
			encryption_applied: 0,
			encryption_blob_encrypted: 0,
			is_locked: 0,
		});

		// 1. Preflight check rejects known size exceeding raw + base64 estimate without opening stream.
		let streamOpened = false;
		const preflightDomain = createAttachmentsDomain({
			async requestJson() { return makeMeta(40); },
			async requestBinary() {
				streamOpened = true;
				return { ok: true, contentType: 'application/octet-stream', bytes: Buffer.alloc(40) };
			},
		});
		const preflightOwner = createPayloadCapacity({ limitBytes: 80 }).createOwner({ operation: 'read_attachment' });
		try {
			await assertServiceError(
				() => preflightDomain.readAttachment({ id }, AUTH, undefined, { payloadOwner: preflightOwner }),
				'resource_capacity_exceeded',
				false,
			);
			assert.equal(streamOpened, false);
		} finally {
			preflightOwner.release();
		}

		// 2. When metadata size is stale (-1), streaming cancels reader on overflow before base64 encoding.
		let cancelled = false;
		let encodeCalled = false;
		const streamingClient = createDesktopClient({
			baseUrl: 'http://127.0.0.1:41184',
			fetchImpl: async url => {
				if (String(url).endsWith('/file?token=' + AUTH.token)) {
					let pulled = 0;
					const stream = new ReadableStream({
						pull(controller) {
							pulled++;
							controller.enqueue(new Uint8Array(30));
							if (pulled >= 3) controller.close();
						},
						cancel() {
							cancelled = true;
						},
					});
					return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
				}
				return new Response(JSON.stringify(makeMeta(-1)), { status: 200, headers: { 'Content-Type': 'application/json' } });
			},
		});
		const streamingDomain = createAttachmentsDomain(streamingClient);
		const streamOwner = createPayloadCapacity({ limitBytes: 50 }).createOwner({ operation: 'read_attachment' });
		try {
			await assertServiceError(
				() => streamingDomain.readAttachment({ id }, AUTH, undefined, { payloadOwner: streamOwner }),
				'resource_capacity_exceeded',
				false,
			);
			assert.equal(cancelled, true);
		} finally {
			streamOwner.release();
		}

		// 3. Raw bytes fit (40 <= 50), but raw + base64 (40 + 56 = 96 > 50) fails BEFORE Buffer.prototype.toString('base64').
		const origToString = Buffer.prototype.toString;
		Buffer.prototype.toString = function patched(encoding, ...rest) {
			if (encoding === 'base64' && this.length === 40) encodeCalled = true;
			return origToString.call(this, encoding, ...rest);
		};
		const base64Owner = createPayloadCapacity({ limitBytes: 50 }).createOwner({ operation: 'read_attachment' });
		try {
			const base64Domain = createAttachmentsDomain({
				async requestJson() { return makeMeta(-1); },
				async requestBinary(_path, opts) {
					const bytes = Buffer.alloc(40, 0x41);
					opts.payloadOwner.reserve(bytes.length);
					return { ok: true, contentType: 'application/octet-stream', bytes };
				},
			});
			await assertServiceError(
				() => base64Domain.readAttachment({ id }, AUTH, undefined, { payloadOwner: base64Owner }),
				'resource_capacity_exceeded',
				false,
			);
			assert.equal(encodeCalled, false);
		} finally {
			Buffer.prototype.toString = origToString;
			base64Owner.release();
		}
	});
});
