import type { Dirent, Stats } from 'fs';
import { lstat, readdir } from 'fs/promises';
import * as path from 'path';
import Note from '@joplin/lib/models/Note';
import Setting from '@joplin/lib/models/Setting';
import { logHeadlessError } from './diagnostics';

/** Aggregate item count and UTF-8 content bytes for one note, revision, attachment, or conflict bucket. */
export interface StorageCategorySummary {
	count: number;
	bytes: number;
}

/** Aggregate item counts and UTF-8 content bytes for items currently in Trash. */
export interface StorageTrashSummary {
	notes_count: number;
	notebooks_count: number;
	bytes: number;
}

/** Local profile disk usage buckets reported by the native core before sidecar merging. */
export interface CoreDiskSummary {
	database_bytes: number;
	resources_bytes: number;
	other_profile_bytes: number;
}

/** Direct active note and decrypted revision totals for one active decrypted notebook. */
export interface NotebookStorageSummary {
	id: string;
	title: string;
	parent_id: string | null;
	notes_count: number;
	notes_bytes: number;
	revisions_bytes: number;
}

/** Account-wide SQLite and local disk storage breakdown returned by the `storageSummary` action. */
export interface CoreStorageSummary {
	notes: StorageCategorySummary;
	revisions: StorageCategorySummary;
	attachments: StorageCategorySummary;
	trash: StorageTrashSummary;
	conflicts: StorageCategorySummary;
	disk: CoreDiskSummary;
	notebooks: NotebookStorageSummary[];
}

/** Minimal read-only database interface matching `Note.db()`. */
export interface StorageDatabase {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Matches Database.selectOne/selectAll Row return shape
	selectOne(sql: string): Promise<Record<string, any> | undefined>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Matches Database.selectAll Row generic default
	selectAll<T = Record<string, any>>(sql: string): Promise<T[]>;
}

/** Injectable native accessors for isolated unit testing of `createHeadlessStorageActions`. */
export interface HeadlessStorageDependencies {
	/** Return the initialized SQLite database wrapper. */
	getDb?: ()=> StorageDatabase;
	/** Return the active headless profile directory path. */
	getProfileDir?: ()=> string;
	/** Return the active resource blob directory path. */
	getResourceDir?: ()=> string;
}

/** Raw SQL row returned for account-wide note, conflict, and trash note totals. */
interface NotesSummaryRow {
	notes_count: number;
	notes_bytes: number;
	conflicts_count: number;
	conflicts_bytes: number;
	trash_notes_count: number;
	trash_bytes: number;
}

/** Raw SQL row returned for account-wide count and byte aggregates. */
interface CountBytesRow {
	count: number;
	bytes: number;
}

/** Raw SQL row returned for active decrypted folders. */
interface ActiveFolderRow {
	id: string;
	title: string;
	parent_id: string | null;
}

/** Raw SQL row returned for trashed folder counts. */
interface CountRow {
	count: number;
}

/** Raw SQL row returned for active note totals grouped by direct `parent_id`. */
interface ParentNoteAggregateRow {
	parent_id: string;
	notes_count: number;
	notes_bytes: number;
}

/** Raw SQL row returned for decrypted note revision bytes grouped by direct `parent_id`. */
interface ParentRevisionAggregateRow {
	parent_id: string;
	revisions_bytes: number;
}

/** Top-level SQLite files inside `profileDir` counted under `disk.database_bytes`. */
const databaseFilenames = new Set([
	'database.sqlite',
	'database.sqlite-journal',
	'database.sqlite-wal',
	'database.sqlite-shm',
]);

// Use LENGTH(CAST(... AS BLOB)) instead of OCTET_LENGTH because sqlite3@5.1.6 bundles SQLite 3.41.2.
/** SQL expression computing UTF-8 content bytes for one `notes` row. */
const noteBytesSql = `
	CASE WHEN encryption_applied = 0
		THEN LENGTH(CAST(COALESCE(title, '') AS BLOB)) + LENGTH(CAST(COALESCE(body, '') AS BLOB))
		ELSE LENGTH(CAST(COALESCE(encryption_cipher_text, '') AS BLOB))
	END
`;

/** SQL expression computing UTF-8 diff or ciphertext bytes for one `revisions` row. */
const revisionBytesSql = `
	CASE WHEN encryption_applied = 0
		THEN LENGTH(CAST(COALESCE(title_diff, '') AS BLOB))
			+ LENGTH(CAST(COALESCE(body_diff, '') AS BLOB))
			+ LENGTH(CAST(COALESCE(metadata_diff, '') AS BLOB))
		ELSE LENGTH(CAST(COALESCE(encryption_cipher_text, '') AS BLOB))
	END
`;

/** Coerce a numeric aggregate or file size to a non-negative integer. */
function nonNegativeInt(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

/** Normalize a raw parent notebook ID to a 32-character lowercase hex ID or `null`. */
function normalizeParentId(raw: unknown): string | null {
	return typeof raw === 'string' && /^[a-f0-9]{32}$/.test(raw) ? raw : null;
}

/** Identify missing-path errors so transient files and uncreated directories do not fail disk sizing. */
function isEnoentError(error: unknown): boolean {
	return Boolean(error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT');
}

/** Check whether a resolved path equals or resides inside a resolved base directory without prefix collisions. */
function isWithinDirectory(baseDir: string, candidatePath: string): boolean {
	const rel = path.relative(baseDir, candidatePath);
	return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Walk a directory tree sequentially, skipping symlinks and ignoring `ENOENT` races. */
async function walkDirectory(
	rootDir: string,
	onFile: (parentDir: string, name: string, fullPath: string, size: number)=> void,
	shouldSkipDirectory?: (dirPath: string)=> boolean,
): Promise<void> {
	let rootStat: Stats;
	try {
		rootStat = await lstat(rootDir);
	} catch (error) {
		if (isEnoentError(error)) return;
		throw error;
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;

	const pendingDirs = [rootDir];
	while (pendingDirs.length > 0) {
		const currentDir = pendingDirs.pop()!;
		let entries: Dirent[];
		try {
			entries = await readdir(currentDir, { withFileTypes: true });
		} catch (error) {
			if (isEnoentError(error)) continue;
			throw error;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const entryPath = path.join(currentDir, entry.name);
			let stat: Stats;
			try {
				stat = await lstat(entryPath);
			} catch (error) {
				if (isEnoentError(error)) continue;
				throw error;
			}
			if (stat.isSymbolicLink()) continue;
			if (stat.isDirectory()) {
				if (!shouldSkipDirectory?.(entryPath)) pendingDirs.push(entryPath);
			} else if (stat.isFile()) {
				onFile(currentDir, entry.name, entryPath, nonNegativeInt(stat.size));
			}
		}
	}
}

/** Sum regular-file bytes inside the profile directory and optional external resource directory. */
async function measureProfileDiskUsage(profileDir: string, resourceDir: string): Promise<CoreDiskSummary> {
	if (typeof profileDir !== 'string' || !profileDir.trim()) {
		throw new Error('Missing profile directory.');
	}
	const resolvedProfileDir = path.resolve(profileDir);
	const resolvedResourceDir = typeof resourceDir === 'string' && resourceDir.trim()
		? path.resolve(resourceDir)
		: null;

	let databaseBytes = 0;
	let resourcesBytes = 0;
	let otherProfileBytes = 0;

	await walkDirectory(resolvedProfileDir, (parentDir, name, fullPath, size) => {
		if (parentDir === resolvedProfileDir && databaseFilenames.has(name)) {
			databaseBytes += size;
		} else if (resolvedResourceDir && isWithinDirectory(resolvedResourceDir, fullPath)) {
			resourcesBytes += size;
		} else {
			otherProfileBytes += size;
		}
	});

	if (resolvedResourceDir && !isWithinDirectory(resolvedProfileDir, resolvedResourceDir)) {
		await walkDirectory(
			resolvedResourceDir,
			(_parentDir, _name, _fullPath, size) => {
				resourcesBytes += size;
			},
			dirPath => isWithinDirectory(resolvedProfileDir, dirPath),
		);
	}

	return {
		database_bytes: databaseBytes,
		resources_bytes: resourcesBytes,
		other_profile_bytes: otherProfileBytes,
	};
}

/** Collect account-wide database category totals, per-notebook sizes, and local host disk usage. */
async function readStorageSummary(
	getDb: ()=> StorageDatabase,
	getProfileDir: ()=> string,
	getResourceDir: ()=> string,
): Promise<CoreStorageSummary> {
	let stage = 'notes-summary';
	try {
		const db = getDb();

		const notesRow = (await db.selectOne(`
			SELECT
				COALESCE(SUM(CASE WHEN COALESCE(deleted_time, 0) <= 0 AND COALESCE(is_conflict, 0) = 0 THEN 1 ELSE 0 END), 0) AS notes_count,
				COALESCE(SUM(CASE WHEN COALESCE(deleted_time, 0) <= 0 AND COALESCE(is_conflict, 0) = 0 THEN (${noteBytesSql}) ELSE 0 END), 0) AS notes_bytes,
				COALESCE(SUM(CASE WHEN COALESCE(deleted_time, 0) <= 0 AND COALESCE(is_conflict, 0) != 0 THEN 1 ELSE 0 END), 0) AS conflicts_count,
				COALESCE(SUM(CASE WHEN COALESCE(deleted_time, 0) <= 0 AND COALESCE(is_conflict, 0) != 0 THEN (${noteBytesSql}) ELSE 0 END), 0) AS conflicts_bytes,
				COALESCE(SUM(CASE WHEN COALESCE(deleted_time, 0) > 0 THEN 1 ELSE 0 END), 0) AS trash_notes_count,
				COALESCE(SUM(CASE WHEN COALESCE(deleted_time, 0) > 0 THEN (${noteBytesSql}) ELSE 0 END), 0) AS trash_bytes
			FROM notes
		`)) as NotesSummaryRow | undefined;

		stage = 'revisions-summary';
		const revisionsRow = (await db.selectOne(`
			SELECT
				COUNT(*) AS count,
				COALESCE(SUM(${revisionBytesSql}), 0) AS bytes
			FROM revisions
		`)) as CountBytesRow | undefined;

		stage = 'attachments-summary';
		const attachmentsRow = (await db.selectOne(`
			SELECT
				COUNT(*) AS count,
				COALESCE(SUM(CASE WHEN encryption_applied = 0 AND size >= 0 THEN size ELSE 0 END), 0) AS bytes
			FROM resources
		`)) as CountBytesRow | undefined;

		stage = 'notebooks-summary';
		const trashedFoldersRow = (await db.selectOne(`
			SELECT COUNT(*) AS count
			FROM folders
			WHERE COALESCE(deleted_time, 0) > 0
		`)) as CountRow | undefined;

		const folderRows = await db.selectAll<ActiveFolderRow>(`
			SELECT
				id,
				COALESCE(title, '') AS title,
				parent_id
			FROM folders
			WHERE COALESCE(deleted_time, 0) <= 0
				AND encryption_applied = 0
		`);

		const noteParentRows = await db.selectAll<ParentNoteAggregateRow>(`
			SELECT
				COALESCE(parent_id, '') AS parent_id,
				COUNT(*) AS notes_count,
				COALESCE(SUM(${noteBytesSql}), 0) AS notes_bytes
			FROM notes
			WHERE COALESCE(deleted_time, 0) <= 0
				AND COALESCE(is_conflict, 0) = 0
			GROUP BY COALESCE(parent_id, '')
		`);

		const revisionParentRows = await db.selectAll<ParentRevisionAggregateRow>(`
			SELECT
				COALESCE(n.parent_id, '') AS parent_id,
				COALESCE(SUM(
					LENGTH(CAST(COALESCE(r.title_diff, '') AS BLOB))
					+ LENGTH(CAST(COALESCE(r.body_diff, '') AS BLOB))
					+ LENGTH(CAST(COALESCE(r.metadata_diff, '') AS BLOB))
				), 0) AS revisions_bytes
			FROM revisions r
			JOIN notes n ON n.id = r.item_id
			WHERE r.encryption_applied = 0
				AND r.item_type = 1
				AND COALESCE(n.deleted_time, 0) <= 0
				AND COALESCE(n.is_conflict, 0) = 0
			GROUP BY COALESCE(n.parent_id, '')
		`);

		const noteStatsByParent = new Map<string, { notesCount: number; notesBytes: number }>();
		for (const row of noteParentRows) {
			const parentId = typeof row.parent_id === 'string' ? row.parent_id : '';
			noteStatsByParent.set(parentId, {
				notesCount: nonNegativeInt(row.notes_count),
				notesBytes: nonNegativeInt(row.notes_bytes),
			});
		}

		const revisionBytesByParent = new Map<string, number>();
		for (const row of revisionParentRows) {
			const parentId = typeof row.parent_id === 'string' ? row.parent_id : '';
			revisionBytesByParent.set(parentId, nonNegativeInt(row.revisions_bytes));
		}

		const notebooks: NotebookStorageSummary[] = folderRows.map(folder => {
			const id = typeof folder.id === 'string' ? folder.id : String(folder.id ?? '');
			const noteStats = noteStatsByParent.get(id);
			const revisionsBytes = revisionBytesByParent.get(id) ?? 0;
			return {
				id,
				title: typeof folder.title === 'string' ? folder.title : '',
				parent_id: normalizeParentId(folder.parent_id),
				notes_count: noteStats?.notesCount ?? 0,
				notes_bytes: noteStats?.notesBytes ?? 0,
				revisions_bytes: revisionsBytes,
			};
		});

		notebooks.sort((a, b) =>
			(b.notes_bytes + b.revisions_bytes) - (a.notes_bytes + a.revisions_bytes) ||
			b.notes_count - a.notes_count ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
		);

		stage = 'disk-usage';
		const disk = await measureProfileDiskUsage(getProfileDir(), getResourceDir());

		return {
			notes: {
				count: nonNegativeInt(notesRow?.notes_count),
				bytes: nonNegativeInt(notesRow?.notes_bytes),
			},
			revisions: {
				count: nonNegativeInt(revisionsRow?.count),
				bytes: nonNegativeInt(revisionsRow?.bytes),
			},
			attachments: {
				count: nonNegativeInt(attachmentsRow?.count),
				bytes: nonNegativeInt(attachmentsRow?.bytes),
			},
			trash: {
				notes_count: nonNegativeInt(notesRow?.trash_notes_count),
				notebooks_count: nonNegativeInt(trashedFoldersRow?.count),
				bytes: nonNegativeInt(notesRow?.trash_bytes),
			},
			conflicts: {
				count: nonNegativeInt(notesRow?.conflicts_count),
				bytes: nonNegativeInt(notesRow?.conflicts_bytes),
			},
			disk,
			notebooks,
		};
	} catch (error) {
		logHeadlessError('storageSummary', stage, error);
		// REST returns exception messages, so storage errors must not expose host paths or SQLite details.
		throw new Error('Headless storage summary unavailable.');
	}
}

/** Return the fixed read-only storage summary action exposed by the headless service. */
export function createHeadlessStorageActions(dependencies: HeadlessStorageDependencies = {}) {
	const getDb = dependencies.getDb ?? (() => Note.db());
	const getProfileDir = dependencies.getProfileDir ?? (() => Setting.value('profileDir'));
	const getResourceDir = dependencies.getResourceDir ?? (() => Setting.value('resourceDir'));

	return Object.assign(Object.create(null), {
		/** Return account-wide SQLite category totals, per-notebook totals, and profile disk usage. */
		storageSummary: () => readStorageSummary(getDb, getProfileDir, getResourceDir),
	});
}
