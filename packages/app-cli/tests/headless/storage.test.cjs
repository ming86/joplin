const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const load = require('./loadSource.cjs');

/** Create an in-memory SQLite database with the Joplin columns read by `storage.ts`. */
function createInMemoryStorageDb(t) {
	const db = new DatabaseSync(':memory:');
	t.after(() => db.close());

	db.exec(`
		CREATE TABLE folders (
			id TEXT PRIMARY KEY,
			title TEXT,
			parent_id TEXT,
			deleted_time INTEGER,
			encryption_applied INTEGER
		);
		CREATE TABLE notes (
			id TEXT PRIMARY KEY,
			parent_id TEXT,
			title TEXT,
			body TEXT,
			is_conflict INTEGER,
			deleted_time INTEGER,
			is_locked INTEGER,
			encryption_applied INTEGER,
			encryption_cipher_text TEXT
		);
		CREATE TABLE revisions (
			id TEXT PRIMARY KEY,
			item_type INTEGER,
			item_id TEXT,
			title_diff TEXT,
			body_diff TEXT,
			metadata_diff TEXT,
			encryption_applied INTEGER,
			encryption_cipher_text TEXT
		);
		CREATE TABLE resources (
			id TEXT PRIMARY KEY,
			size INTEGER,
			encryption_applied INTEGER
		);
	`);

	const run = (sql, params = []) => {
		db.prepare(sql).run(...params);
	};

	const sqlCalls = [];
	const dbWrapper = {
		async selectOne(sql) {
			sqlCalls.push(sql);
			return db.prepare(sql).get();
		},
		async selectAll(sql) {
			sqlCalls.push(sql);
			return db.prepare(sql).all();
		},
	};

	return { dbWrapper, run, sqlCalls };
}

/** Load `storage.ts` with isolated Joplin model/diagnostic mocks and optional `fs/promises` overrides. */
function loadStorageModule(overrides = {}) {
	const diagnostics = [];
	const loaded = load('packages/app-cli/app/headless/storage.ts', {
		'@joplin/lib/models/Note': overrides.Note ?? { db: () => overrides.db },
		'@joplin/lib/models/Setting': overrides.Setting ?? {
			value: key => (key === 'profileDir' ? overrides.profileDir : overrides.resourceDir),
		},
		'./diagnostics': {
			logHeadlessError: (...args) => diagnostics.push(args),
		},
		...(overrides.fsPromises ? { 'fs/promises': overrides.fsPromises } : {}),
	});
	return { ...loaded, diagnostics };
}

/** Create a temporary directory cleaned up automatically when the test ends. */
function makeTempDir(t, prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test('empty database and profile return zeroed CoreStorageSummary without sidecar disk fields', async t => {
	const { dbWrapper } = createInMemoryStorageDb(t);
	const profileDir = makeTempDir(t, 'joplin-storage-empty-');
	const { createHeadlessStorageActions } = loadStorageModule();
	const actions = createHeadlessStorageActions({
		getDb: () => dbWrapper,
		getProfileDir: () => profileDir,
		getResourceDir: () => path.join(profileDir, 'resources'),
	});

	assert.equal(Object.getPrototypeOf(actions), null);
	assert.deepEqual(Object.keys(actions), ['storageSummary']);

	const summary = await actions.storageSummary();
	assert.deepEqual(summary, {
		notes: { count: 0, bytes: 0 },
		revisions: { count: 0, bytes: 0 },
		attachments: { count: 0, bytes: 0 },
		trash: { notes_count: 0, notebooks_count: 0, bytes: 0 },
		conflicts: { count: 0, bytes: 0 },
		disk: {
			database_bytes: 0,
			resources_bytes: 0,
			other_profile_bytes: 0,
		},
		notebooks: [],
	});
	assert.equal('semantic_index_bytes' in summary.disk, false);
	assert.equal('total_bytes' in summary.disk, false);
});

test('SQLite queries enforce UTF-8 byte lengths, mutually exclusive partitions, strict encryption_applied, and notebook rules', async t => {
	const { dbWrapper, run, sqlCalls } = createInMemoryStorageDb(t);
	const profileDir = makeTempDir(t, 'joplin-storage-sql-');

	const nbAlpha = 'a'.repeat(32);
	const nbBeta = 'b'.repeat(32);
	const nbGamma = 'c'.repeat(32);
	const nbParent = 'f'.repeat(32);
	const nbTieOne = '1'.repeat(32);
	const nbTieTwo = '2'.repeat(32);
	const nbEmpty = '0'.repeat(32);
	const nbEncrypted = 'd'.repeat(32);
	const nbNullEnc = 'e'.repeat(32);
	const nbTrashedPlain = '9'.repeat(32);
	const nbTrashedEnc = '8'.repeat(32);

	const insertFolder = (id, title, parentId, deletedTime, encryptionApplied) => {
		run(
			'INSERT INTO folders (id, title, parent_id, deleted_time, encryption_applied) VALUES (?, ?, ?, ?, ?)',
			[id, title, parentId, deletedTime, encryptionApplied],
		);
	};
	insertFolder(nbParent, 'Parent', '', 0, 0);
	insertFolder(nbAlpha, 'Alpha', nbParent, 0, 0);
	insertFolder(nbBeta, 'Beta', 'not-a-valid-id', 0, 0);
	insertFolder(nbGamma, null, 'A'.repeat(32), null, 0);
	insertFolder(nbTieTwo, 'Tie Two', null, 0, 0);
	insertFolder(nbTieOne, 'Tie One', '', 0, 0);
	insertFolder(nbEmpty, 'Empty', '', 0, 0);
	insertFolder(nbEncrypted, 'SecretEncryptedFolder', '', 0, 1);
	insertFolder(nbNullEnc, 'SecretNullFolder', '', 0, null);
	insertFolder(nbTrashedPlain, 'TrashedPlainFolder', '', 500, 0);
	insertFolder(nbTrashedEnc, 'SecretTrashedFolder', '', 600, 1);

	const insertNote = (id, parentId, title, body, opts = {}) => {
		run(
			'INSERT INTO notes (id, parent_id, title, body, is_conflict, deleted_time, is_locked, encryption_applied, encryption_cipher_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
			[
				id,
				parentId,
				title,
				body,
				opts.isConflict !== undefined ? opts.isConflict : 0,
				opts.deletedTime !== undefined ? opts.deletedTime : 0,
				opts.isLocked !== undefined ? opts.isLocked : 0,
				opts.encryptionApplied !== undefined ? opts.encryptionApplied : 0,
				opts.cipherText !== undefined ? opts.cipherText : '',
			],
		);
	};

	// Active UTF-8 note in nbAlpha: '🦉测试' (10 bytes) + '🚀' (4 bytes) = 14 bytes.
	insertNote('n1', nbAlpha, '🦉测试', '🚀', { deletedTime: null, isConflict: null });
	// Locked active note in nbAlpha: body stores lock ciphertext ('lock4' = 5 bytes), title 'SecretLockNote' = 14 bytes -> 19 bytes.
	insertNote('n2', nbAlpha, 'SecretLockNote', 'lock4', { isLocked: 1, encryptionApplied: 0, deletedTime: -1 });
	// Encrypted active note in nbBeta: uses cipherText ('cipher1234' = 10 bytes), ignores title/body.
	insertNote('n3', nbBeta, 'SecretPlainTitleShouldBeIgnored', 'SecretBody', { encryptionApplied: 1, cipherText: 'cipher1234' });
	// Active note with NULL encryption_applied in nbBeta: strict = 0 check treats it as encrypted ('nullciph' = 8 bytes).
	insertNote('n4', nbBeta, 'ShouldNotCountTitle', 'ShouldNotCountBody', { encryptionApplied: null, cipherText: 'nullciph' });
	// Active note with NULL title/body in nbGamma: 0 bytes, still counts as 1 note.
	insertNote('n5', nbGamma, null, null);
	// Tie-breaker notebooks: nbTieOne and nbTieTwo both have 20 total bytes and 1 note -> nbTieOne sorts before nbTieTwo by id.
	insertNote('n6', nbTieOne, 'ten-bytes1', 'ten-bytes1');
	insertNote('n7', nbTieTwo, 'ten-bytes2', 'ten-bytes2');
	// Orphaned and rootless active notes: included in global notes, excluded from notebooks.
	insertNote('n8', '', 'root', '12'); // 6 bytes
	insertNote('n9', 'missing-notebook-id', 'orphan', '123'); // 9 bytes

	// Active conflict notes (deleted_time <= 0 and is_conflict != 0).
	insertNote('c1', nbAlpha, 'c', 'conf1', { isConflict: 1 }); // 6 bytes
	insertNote('c2', nbBeta, 'ignored', 'ignored', { isConflict: 2, deletedTime: null, encryptionApplied: 1, cipherText: 'conf-enc' }); // 8 bytes

	// Trashed notes (deleted_time > 0 takes precedence over is_conflict != 0).
	insertNote('t1', nbAlpha, 'tr', 'trash', { deletedTime: 100 }); // 7 bytes
	insertNote('t2', nbAlpha, 'tc', 'trash-conf', { deletedTime: 200, isConflict: 1 }); // 12 bytes
	insertNote('t3', nbBeta, 'ignored', 'ignored', { deletedTime: 300, encryptionApplied: 1, cipherText: 'tr-enc' }); // 6 bytes

	const insertRev = (id, itemType, itemId, titleDiff, bodyDiff, metadataDiff, encryptionApplied, cipherText) => {
		run(
			'INSERT INTO revisions (id, item_type, item_id, title_diff, body_diff, metadata_diff, encryption_applied, encryption_cipher_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
			[id, itemType, itemId, titleDiff, bodyDiff, metadataDiff, encryptionApplied, cipherText],
		);
	};
	// Decrypted note revision on active note n1 in nbAlpha: '测'(3) + 'ab'(2) + 'x'(1) = 6 bytes.
	insertRev('r1', 1, 'n1', '测', 'ab', 'x', 0, '');
	// Decrypted note revision with NULL diffs on active note n5 in nbGamma: 'rev15'(5) = 5 bytes (pushes nbGamma ahead of nbEmpty).
	insertRev('r2', 1, 'n5', null, 'rev15', null, 0, '');
	// Non-note revision (item_type = 2) on active note ID: global revisions only, excluded from notebook revisions_bytes.
	insertRev('r3', 2, 'n1', 'aa', 'bb', 'cc', 0, ''); // 6 bytes
	// Decrypted revision on trashed note, conflict note, and orphaned note ID: global only.
	insertRev('r4', 1, 't1', 't', 'rr', '', 0, ''); // 3 bytes
	insertRev('r5', 1, 'c1', 'c', 'rr', '', 0, ''); // 3 bytes
	insertRev('r6', 1, 'missing-note', 'o', 'rr', '', 0, ''); // 3 bytes
	// Encrypted revision and NULL encryption_applied revision: global only via cipherText.
	insertRev('r7', 1, '', 'ignored', 'ignored', 'ignored', 1, 'rev-cipher'); // 10 bytes
	insertRev('r8', 1, 'n1', 'ignored', 'ignored', 'ignored', null, 'rev-null'); // 8 bytes

	const insertRes = (id, size, encryptionApplied) => {
		run('INSERT INTO resources (id, size, encryption_applied) VALUES (?, ?, ?)', [id, size, encryptionApplied]);
	};
	insertRes('res1', 1200, 0);
	insertRes('res2', 300, 0);
	insertRes('res3', -1, 0); // unbackfilled
	insertRes('res4', 0, 1); // un-decrypted E2EE
	insertRes('res5', 999, 1); // encrypted with stale size
	insertRes('res6', 500, null); // NULL encryption_applied
	insertRes('res7', null, 0); // NULL size

	const { createHeadlessStorageActions } = loadStorageModule();
	const summary = await createHeadlessStorageActions({
		getDb: () => dbWrapper,
		getProfileDir: () => profileDir,
		getResourceDir: () => path.join(profileDir, 'resources'),
	}).storageSummary();

	assert.equal(sqlCalls.some(sql => /OCTET_LENGTH/i.test(sql)), false);

	// Global category assertions.
	// Active notes: 14 + 19 + 10 + 8 + 0 + 20 + 20 + 6 + 9 = 106 bytes across 9 notes.
	assert.deepEqual(summary.notes, { count: 9, bytes: 106 });
	// Revisions: 6 + 5 + 6 + 3 + 3 + 3 + 10 + 8 = 44 bytes across 8 revisions.
	assert.deepEqual(summary.revisions, { count: 8, bytes: 44 });
	// Attachments: 7 rows total, 1200 + 300 = 1500 bytes.
	assert.deepEqual(summary.attachments, { count: 7, bytes: 1500 });
	// Trash: 3 notes (7 + 12 + 6 = 25 bytes) and 2 notebooks (plain + encrypted).
	assert.deepEqual(summary.trash, { notes_count: 3, notebooks_count: 2, bytes: 25 });
	// Conflicts: 2 notes (6 + 8 = 14 bytes).
	assert.deepEqual(summary.conflicts, { count: 2, bytes: 14 });

	// Privacy: encrypted/locked folder titles and note titles never appear in output.
	const serialized = JSON.stringify(summary);
	for (const forbidden of [
		'SecretEncryptedFolder',
		'SecretNullFolder',
		'TrashedPlainFolder',
		'SecretTrashedFolder',
		'SecretLockNote',
		'SecretPlainTitleShouldBeIgnored',
		'ShouldNotCountTitle',
	]) {
		assert.equal(serialized.includes(forbidden), false, `Forbidden string leaked: ${forbidden}`);
	}

	// Notebook rows and deterministic sorting:
	// nbAlpha: 14+19=33 notes + 6 rev = 39 total, 2 notes
	// nbTieOne / nbTieTwo: 20 notes + 0 rev = 20 total, 1 note (sorted by id ascending)
	// nbBeta: 10+8=18 notes + 0 rev = 18 total, 2 notes
	// nbGamma: 0 notes + 5 rev = 5 total, 1 note
	// nbEmpty & nbParent: 0 total, 0 notes (sorted by id ascending: '000...' before 'fff...')
	assert.deepEqual(summary.notebooks, [
		{ id: nbAlpha, title: 'Alpha', parent_id: nbParent, notes_count: 2, notes_bytes: 33, revisions_bytes: 6 },
		{ id: nbTieOne, title: 'Tie One', parent_id: null, notes_count: 1, notes_bytes: 20, revisions_bytes: 0 },
		{ id: nbTieTwo, title: 'Tie Two', parent_id: null, notes_count: 1, notes_bytes: 20, revisions_bytes: 0 },
		{ id: nbBeta, title: 'Beta', parent_id: null, notes_count: 2, notes_bytes: 18, revisions_bytes: 0 },
		{ id: nbGamma, title: '', parent_id: null, notes_count: 1, notes_bytes: 0, revisions_bytes: 5 },
		{ id: nbEmpty, title: 'Empty', parent_id: null, notes_count: 0, notes_bytes: 0, revisions_bytes: 0 },
		{ id: nbParent, title: 'Parent', parent_id: null, notes_count: 0, notes_bytes: 0, revisions_bytes: 0 },
	]);
});

test('notebooks tie-break by notes_count descending before id ascending and handle prototype-named keys safely', async t => {
	const { dbWrapper, run } = createInMemoryStorageDb(t);
	const profileDir = makeTempDir(t, 'joplin-storage-sort-');
	const idFewNotes = 'a'.repeat(32);
	const idManyNotes = 'z'.repeat(32);

	run('INSERT INTO folders VALUES (?, ?, ?, ?, ?)', [idFewNotes, 'OneBigNote', '', 0, 0]);
	run('INSERT INTO folders VALUES (?, ?, ?, ?, ?)', [idManyNotes, 'TwoSmallNotes', '', 0, 0]);
	run('INSERT INTO folders VALUES (?, ?, ?, ?, ?)', ['__proto__', 'ProtoFolder', '', 0, 0]);

	// Both valid notebooks total 10 bytes, but idManyNotes has 2 notes vs 1 note.
	run("INSERT INTO notes VALUES (?, ?, ?, ?, 0, 0, 0, 0, '')", ['n1', idFewNotes, '12345', '67890']);
	run("INSERT INTO notes VALUES (?, ?, ?, ?, 0, 0, 0, 0, '')", ['n2', idManyNotes, 'ab', 'cde']);
	run("INSERT INTO notes VALUES (?, ?, ?, ?, 0, 0, 0, 0, '')", ['n3', idManyNotes, 'fg', 'hij']);

	const { createHeadlessStorageActions } = loadStorageModule();
	const summary = await createHeadlessStorageActions({
		getDb: () => dbWrapper,
		getProfileDir: () => profileDir,
		getResourceDir: () => path.join(profileDir, 'resources'),
	}).storageSummary();

	assert.deepEqual(summary.notebooks.map(nb => nb.id), [idManyNotes, idFewNotes, '__proto__']);
	assert.deepEqual(summary.notebooks[2], {
		id: '__proto__',
		title: 'ProtoFolder',
		parent_id: null,
		notes_count: 0,
		notes_bytes: 0,
		revisions_bytes: 0,
	});
});

test('disk walker separates database, nested resources, sibling resources-old, other files, and skips symlinks', async t => {
	const { dbWrapper } = createInMemoryStorageDb(t);
	const root = makeTempDir(t, 'joplin-storage-fs-');
	const profileDir = path.join(root, 'profile');
	const resourceDir = path.join(profileDir, 'resources');
	const outsideTarget = path.join(root, 'outside-secret');

	fs.mkdirSync(path.join(resourceDir, 'nested'), { recursive: true });
	fs.mkdirSync(path.join(profileDir, 'resources-old'), { recursive: true });
	fs.mkdirSync(path.join(profileDir, 'cache'), { recursive: true });
	fs.mkdirSync(outsideTarget, { recursive: true });

	// Top-level database files -> database_bytes (10 + 4 + 6 + 3 = 23).
	fs.writeFileSync(path.join(profileDir, 'database.sqlite'), Buffer.alloc(10));
	fs.writeFileSync(path.join(profileDir, 'database.sqlite-journal'), Buffer.alloc(4));
	fs.writeFileSync(path.join(profileDir, 'database.sqlite-wal'), Buffer.alloc(6));
	fs.writeFileSync(path.join(profileDir, 'database.sqlite-shm'), Buffer.alloc(3));

	// Resources (including nested) -> resources_bytes (25 + 15 = 40).
	fs.writeFileSync(path.join(resourceDir, 'blob1.bin'), Buffer.alloc(25));
	fs.writeFileSync(path.join(resourceDir, 'nested', 'blob2.bin'), Buffer.alloc(15));

	// Sibling resources-old, nested database.sqlite, and cache/log files -> other_profile_bytes (11 + 12 + 13 + 14 + 16 = 66).
	fs.writeFileSync(path.join(profileDir, 'resources-old', 'legacy.bin'), Buffer.alloc(11));
	fs.writeFileSync(path.join(profileDir, 'resources-old-file'), Buffer.alloc(12));
	fs.writeFileSync(path.join(profileDir, 'cache', 'database.sqlite'), Buffer.alloc(13));
	fs.writeFileSync(path.join(profileDir, 'log-headless.txt'), Buffer.alloc(14));
	fs.writeFileSync(path.join(profileDir, 'settings.json'), Buffer.alloc(16));

	// Symlinks (file, directory, and dangling) must all be ignored.
	fs.writeFileSync(path.join(outsideTarget, 'big.bin'), Buffer.alloc(5000));
	fs.symlinkSync(path.join(outsideTarget, 'big.bin'), path.join(profileDir, 'linked-file.bin'));
	fs.symlinkSync(outsideTarget, path.join(profileDir, 'linked-dir'));
	fs.symlinkSync(path.join(outsideTarget, 'does-not-exist'), path.join(resourceDir, 'dangling-link'));

	const { createHeadlessStorageActions } = loadStorageModule();
	const summary = await createHeadlessStorageActions({
		getDb: () => dbWrapper,
		getProfileDir: () => profileDir,
		getResourceDir: () => resourceDir,
	}).storageSummary();

	assert.deepEqual(summary.disk, {
		database_bytes: 23,
		resources_bytes: 40,
		other_profile_bytes: 66,
	});
});

test('disk walker handles missing resources dir, external resourceDir, equal resourceDir, and empty resourceDir safely', async t => {
	const { dbWrapper } = createInMemoryStorageDb(t);
	const root = makeTempDir(t, 'joplin-storage-layout-');
	const profileDir = path.join(root, 'profile');
	const externalResDir = path.join(root, 'external-resources');
	fs.mkdirSync(profileDir, { recursive: true });
	fs.mkdirSync(path.join(externalResDir, 'sub'), { recursive: true });
	fs.writeFileSync(path.join(profileDir, 'database.sqlite'), Buffer.alloc(20));
	fs.writeFileSync(path.join(profileDir, 'notes.log'), Buffer.alloc(7));
	fs.writeFileSync(path.join(externalResDir, 'sub', 'item.bin'), Buffer.alloc(33));

	const { createHeadlessStorageActions } = loadStorageModule();

	// Missing inside resources/.
	assert.deepEqual((await createHeadlessStorageActions({
		getDb: () => dbWrapper,
		getProfileDir: () => profileDir,
		getResourceDir: () => path.join(profileDir, 'resources'),
	}).storageSummary()).disk, {
		database_bytes: 20,
		resources_bytes: 0,
		other_profile_bytes: 7,
	});

	// Separate external resourceDir.
	assert.deepEqual((await createHeadlessStorageActions({
		getDb: () => dbWrapper,
		getProfileDir: () => profileDir,
		getResourceDir: () => externalResDir,
	}).storageSummary()).disk, {
		database_bytes: 20,
		resources_bytes: 33,
		other_profile_bytes: 7,
	});

	// Symlinked external resourceDir is skipped.
	const linkedResDir = path.join(root, 'linked-resources');
	fs.symlinkSync(externalResDir, linkedResDir);
	assert.deepEqual((await createHeadlessStorageActions({
		getDb: () => dbWrapper,
		getProfileDir: () => profileDir,
		getResourceDir: () => linkedResDir,
	}).storageSummary()).disk, {
		database_bytes: 20,
		resources_bytes: 0,
		other_profile_bytes: 7,
	});

	// resourceDir === profileDir avoids double-counting and preserves database_bytes precedence.
	assert.deepEqual((await createHeadlessStorageActions({
		getDb: () => dbWrapper,
		getProfileDir: () => profileDir,
		getResourceDir: () => profileDir,
	}).storageSummary()).disk, {
		database_bytes: 20,
		resources_bytes: 7,
		other_profile_bytes: 0,
	});

	// resourceDir enclosing profileDir avoids double-counting profileDir files.
	assert.deepEqual((await createHeadlessStorageActions({
		getDb: () => dbWrapper,
		getProfileDir: () => profileDir,
		getResourceDir: () => root,
	}).storageSummary()).disk, {
		database_bytes: 20,
		resources_bytes: 40, // 7 inside profile + 33 in externalResDir
		other_profile_bytes: 0,
	});

	// Empty resourceDir does not resolve to process.cwd().
	assert.deepEqual((await createHeadlessStorageActions({
		getDb: () => dbWrapper,
		getProfileDir: () => profileDir,
		getResourceDir: () => '',
	}).storageSummary()).disk, {
		database_bytes: 20,
		resources_bytes: 0,
		other_profile_bytes: 7,
	});
});

test('disk walker runs sequentially, ignores ENOENT races, and skips post-readdir symlinks', async t => {
	const { dbWrapper } = createInMemoryStorageDb(t);
	const root = makeTempDir(t, 'joplin-storage-seq-');
	const profileDir = path.join(root, 'profile');
	fs.mkdirSync(path.join(profileDir, 'vanished-dir'), { recursive: true });
	fs.writeFileSync(path.join(profileDir, 'keep.txt'), Buffer.alloc(9));
	fs.writeFileSync(path.join(profileDir, 'vanished-file.txt'), Buffer.alloc(100));
	fs.writeFileSync(path.join(profileDir, 'became-symlink.txt'), Buffer.alloc(200));

	let inFlight = 0;
	let maxInFlight = 0;
	const trackConcurrency = async fn => {
		inFlight++;
		maxInFlight = Math.max(maxInFlight, inFlight);
		try {
			await new Promise(resolve => setTimeout(resolve, 2));
			return await fn();
		} finally {
			inFlight--;
		}
	};

	const { createHeadlessStorageActions } = loadStorageModule({
		fsPromises: {
			readdir(target, options) {
				return trackConcurrency(() => {
					if (path.basename(target) === 'vanished-dir') {
						return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
					}
					return fs.promises.readdir(target, options);
				});
			},
			lstat(target) {
				return trackConcurrency(async () => {
					if (path.basename(target) === 'vanished-file.txt') {
						throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
					}
					const stat = await fs.promises.lstat(target);
					if (path.basename(target) === 'became-symlink.txt') {
						return {
							size: stat.size,
							isSymbolicLink: () => true,
							isDirectory: () => false,
							isFile: () => false,
						};
					}
					return stat;
				});
			},
		},
	});

	const summary = await createHeadlessStorageActions({
		getDb: () => dbWrapper,
		getProfileDir: () => profileDir,
		getResourceDir: () => path.join(profileDir, 'resources'),
	}).storageSummary();

	assert.equal(maxInFlight, 1);
	assert.deepEqual(summary.disk, {
		database_bytes: 0,
		resources_bytes: 0,
		other_profile_bytes: 9,
	});
});

test('default Note.db() and Setting.value wiring works when no test overrides are supplied', async t => {
	const { dbWrapper } = createInMemoryStorageDb(t);
	const profileDir = makeTempDir(t, 'joplin-storage-defaults-');
	fs.writeFileSync(path.join(profileDir, 'database.sqlite'), Buffer.alloc(12));

	const { createHeadlessStorageActions } = loadStorageModule({
		Note: { db: () => dbWrapper },
		Setting: {
			value: key => {
				if (key === 'profileDir') return profileDir;
				if (key === 'resourceDir') return path.join(profileDir, 'resources');
				throw new Error(`Unexpected setting key: ${key}`);
			},
		},
	});

	const summary = await createHeadlessStorageActions().storageSummary();
	assert.deepEqual(summary.disk, {
		database_bytes: 12,
		resources_bytes: 0,
		other_profile_bytes: 0,
	});
});

test('SQLite and filesystem errors log sanitized diagnostics and never leak raw messages or host paths', async t => {
	const { dbWrapper } = createInMemoryStorageDb(t);
	const profileDir = makeTempDir(t, 'joplin-storage-errors-');

	const sqlSecret = '/private/sqlite/secret-db-path SQLITE_CORRUPT table notes';
	const sqlError = Object.assign(new Error(sqlSecret), { code: 'SQLITE_CORRUPT' });
	const failingDbModule = loadStorageModule();
	await assert.rejects(
		failingDbModule.createHeadlessStorageActions({
			getDb: () => ({
				async selectOne() { throw sqlError; },
				async selectAll() { return []; },
			}),
			getProfileDir: () => profileDir,
			getResourceDir: () => path.join(profileDir, 'resources'),
		}).storageSummary(),
		err => {
			assert.equal(err.message, 'Headless storage summary unavailable.');
			assert.equal(err.message.includes('secret'), false);
			return true;
		},
	);
	assert.deepEqual(failingDbModule.diagnostics, [['storageSummary', 'notes-summary', sqlError]]);

	const fsSecret = `EACCES: permission denied, scandir '${profileDir}/private-secret-sub'`;
	const fsError = Object.assign(new Error(fsSecret), { code: 'EACCES' });
	const failingFsModule = loadStorageModule({
		fsPromises: {
			lstat: (...args) => fs.promises.lstat(...args),
			readdir: async () => { throw fsError; },
		},
	});
	await assert.rejects(
		failingFsModule.createHeadlessStorageActions({
			getDb: () => dbWrapper,
			getProfileDir: () => profileDir,
			getResourceDir: () => path.join(profileDir, 'resources'),
		}).storageSummary(),
		err => {
			assert.equal(err.message, 'Headless storage summary unavailable.');
			assert.equal(err.message.includes(profileDir), false);
			assert.equal(err.message.includes('EACCES'), false);
			return true;
		},
	);
	assert.deepEqual(failingFsModule.diagnostics, [['storageSummary', 'disk-usage', fsError]]);

	const emptyProfileModule = loadStorageModule();
	await assert.rejects(
		emptyProfileModule.createHeadlessStorageActions({
			getDb: () => dbWrapper,
			getProfileDir: () => '   ',
			getResourceDir: () => '',
		}).storageSummary(),
		{ message: 'Headless storage summary unavailable.' },
	);
	assert.equal(emptyProfileModule.diagnostics.length, 1);
	assert.equal(emptyProfileModule.diagnostics[0][0], 'storageSummary');
	assert.equal(emptyProfileModule.diagnostics[0][1], 'disk-usage');
});

test('storageSummary wires through createHeadlessActionApi REST dispatch and diagnostics tracks storage call sites', async t => {
	const { dbWrapper } = createInMemoryStorageDb(t);
	const profileDir = makeTempDir(t, 'joplin-storage-rest-');
	fs.writeFileSync(path.join(profileDir, 'database.sqlite'), Buffer.alloc(5));

	const { createHeadlessStorageActions } = loadStorageModule();
	const { createHeadlessActionApi } = load('packages/app-cli/app/headless/status.ts', {
		'./diagnostics': { logHeadlessError: () => {} },
	});
	const actionApi = createHeadlessActionApi(
		() => ({
			syncStarted: false,
			syncPending: false,
			syncReport: { errors: [] },
			notLoadedMasterKeys: [],
			decryptionWorker: { state: 'idle', itemIndex: 0, itemCount: 0 },
		}),
		async () => 0,
		async () => null,
		createHeadlessStorageActions({
			getDb: () => dbWrapper,
			getProfileDir: () => profileDir,
			getResourceDir: () => path.join(profileDir, 'resources'),
		}),
	);

	class HttpError extends Error {}
	const routes = ['folders', 'notes', 'resources', 'tags', 'master_keys', 'search', 'ping', 'auth', 'events', 'revisions', 'mcp'];
	const apiMocks = Object.fromEntries(routes.map(name => [`./routes/${name}`, {}]));
	Object.assign(apiMocks, {
		'../../BaseModel': { UserSideValidationError: class UserSideValidationError extends Error {} },
		'../../models/utils/types': {},
		'./utils/errors': {
			ErrorMethodNotAllowed: HttpError,
			ErrorForbidden: HttpError,
			ErrorBadRequest: HttpError,
			ErrorNotFound: HttpError,
			ErrorValidation: HttpError,
		},
		'../../path-utils': { ltrimSlashes: value => value.replace(/^\/+/, '') },
		md5: () => '',
	});
	const Api = load('packages/lib/services/rest/Api.ts', apiMocks).default;
	const router = new Api('private-token', null, actionApi);

	await assert.rejects(
		router.route('POST', 'services/headless', {}, JSON.stringify({ action: 'storageSummary' })),
		/Missing "token"/,
	);
	const response = await router.route(
		'POST',
		'services/headless',
		{ token: 'private-token' },
		JSON.stringify({ action: 'storageSummary' }),
	);
	assert.equal(response.disk.database_bytes, 5);
	assert.deepEqual(response.notebooks, []);

	// Verify diagnostics.ts accepts 'storage' frames in stackModules.
	const logged = [];
	class StubLogger {
		addTarget() {}
		error(message) { logged.push(message); }
		info() {}
	}
	const diagnosticsModule = load('packages/app-cli/app/headless/diagnostics.ts', {
		'@joplin/utils/Logger': { default: StubLogger, TargetType: { Console: 1, File: 2 }, __esModule: true },
	});
	t.mock.method(console, 'error', () => {});
	const err = new Error('private-storage-failure');
	err.stack = 'Error: private-storage-failure\n    at readStorageSummary (/app/packages/app-cli/app/headless/storage.ts:242:9)';
	diagnosticsModule.logHeadlessError('storageSummary', 'disk-usage', err);
	assert.equal(logged.length, 1);
	const parsed = JSON.parse(logged[0]);
	assert.deepEqual(parsed.errors[0].callSites, ['storage:242:9']);
	assert.equal(logged[0].includes('private-storage-failure'), false);
});
