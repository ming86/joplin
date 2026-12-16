# Storage Summary MCP Tool Plan (`get_storage_summary`)

**Status:** Implemented locally (pending packaged Linux SQLCipher verification and rollout)
**Date:** 2026-12-14
**Scope:**
- Zero changes to `packages/lib/` (no upstream model, database, or service patches).
- Native headless read-only action in `packages/app-cli/`: `app/headless/storage.ts`, 1 wiring addition in `app/app.ts`, `'storage'` entry in `app/headless/diagnostics.ts`, new `tests/headless/storage.test.cjs`, and mock update in `tests/headless/application.test.cjs`.
- Headless service & MCP layer in `extras/headless-service/`: wire directly through existing `src/joplin.mjs`, `index.mjs`, `index.d.mts`, `src/mcp/tools.mjs`, and `src/mcp/output-schemas.mjs` (zero new wrapper files under `src/`), plus tests and docs (`docs/mcp.md`, `README.md`, `deploy/README.md`).
- `extras/cloudflare-mcp-worker/`: no code changes required.

---

## 1. Problem Statement & Motivation

The headless MCP surface currently has no way to answer "roughly how big is my Joplin account profile, and where is the space going?" Existing tools only expose single-item sizes (`body_length` on `list_notes`, `body_size_bytes` on `read_note`, per-attachment `size` on `list_note_attachments`) and direct-child `note_count` on `list_notebooks`. Neither `get_status` nor any other MCP tool reports account-wide category totals, per-notebook note/revision sizes, version-history footprint, attachment totals, trash/conflict footprint, or local host disk usage.

Because an approximate breakdown is sufficient, Joplin's local SQLite database and profile directory already hold everything needed locally without remote API calls, on-demand attachment downloads, or E2EE ciphertext math. (Joplin Server's `GET api/users/:id` does not return `total_item_size` or quota fields.)

### Simplification & Ablation Summary

We stripped out speculative complexity so the feature stays small, cheap to maintain, and easy to reason about:
- **Zero input arguments (`{}`):** Dropped `notebook_id` scoping, polymorphic response shapes, and the `limit` parameter (`1..50`). Removing `limit` removes input validation across four layers (`tools.mjs`, `index.mjs`, `joplin.mjs`, `storage.ts`) and eliminates a custom `invalid_storage_summary_input` error code.
- **No ranked item leaderboards:** Dropped `largest_notes`, `largest_revision_histories`, and `largest_attachments`. `list_notes` already returns `body_length`, and dropping `largest_revision_histories` eliminates locked-revision reconciliation (`r.is_locked` vs. `list_revisions`), `in_trash` flags, and large output-schema arrays.
- **Flat per-notebook rows instead of subtree BFS:** `notebooks` returns all active decrypted notebooks flat with `parent_id` and direct `notes_count`, `notes_bytes`, and `revisions_bytes` (matching `list_notebooks`, which already returns all notebooks without a `limit`). Eliminates folder-graph BFS, cycle detection, encrypted-child rollup rules, and `direct_note_count` vs. `subtree_note_count` duplication; callers or models can roll up subtrees from `parent_id` on demand.
- **No derived or micro counters:** Dropped `approx_logical_total_bytes` (sum of the five categories), top-level `notebooks_count`, `attachments.unknown_size_count`, locked/encrypted sub-buckets, 4-way revision splits, `tags` counts, and `resource_local_states` splits.
- **No `packages/lib` edits or extra sidecar wrappers:** All read-only SQL and `profileDir` disk sizing live in `packages/app-cli/app/headless/storage.ts` (matching `maintenance.ts`), while `extras/headless-service/index.mjs` adds `semantic_index_bytes`.

---

## 2. Confirmed Decisions

| ID | Topic | Confirmed Decision |
| --- | --- | --- |
| **S1** | Tool placement & rollout | Add one dedicated read-only MCP tool named **`get_storage_summary`** rather than overloading `get_status` (keeping `get_status` fast for health checks). Purely additive (non-breaking); available in both read-only and writable modes with `readAnnotations`. |
| **S2** | Input & uniform shape | Zero arguments (`object({})`), matching `get_status` and `list_notebooks`. Always returns one uniform account-wide breakdown. |
| **S3** | Attachments granularity | Report account-level attachment totals (`count`, `bytes`). Do not attribute attachments per notebook: Joplin's `note_resources` table lags up to 4 hours, aborts on the first un-decrypted note, and attachments can be shared across multiple notebooks. |
| **S4** | Per-notebook breakdown | Return all active decrypted notebooks flat (`id`, `title`, `parent_id`, `notes_count`, `notes_bytes`, `revisions_bytes`) using direct active notes and their decrypted revisions. |
| **S5** | Local host disk usage & privacy | Include local host `disk` usage (`total_bytes`, `database_bytes`, `resources_bytes`, `semantic_index_bytes`, `other_profile_bytes`). Never expose host filesystem paths, filenames, raw OS/SQLite error text, or titles of encrypted (`encryption_applied != 0`) items. |
| **S6** | Account identity invariant | Keep `accountId` and `accountEmail` exclusive to `get_status` (enforced by `createAccountResultPresenter` and `tests/mcp-output-schemas.test.mjs`). |

---

## 3. Target MCP & Service Contract

### A. Tool Registration (`src/mcp/tools.mjs` & `src/mcp/output-schemas.mjs`)

- **Name:** `get_storage_summary`
- **Title:** `Get Storage Summary`
- **Annotations:** `readAnnotations` (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`)
- **Description:** `"Return approximate account storage usage by category (notes, revisions, attachments, trash, conflicts), local host disk usage, and per-notebook note and revision sizes."`
- **Input schema:** `object({})` (no parameters; `additionalProperties: false`).
- **Output schema (flat top-level `exactObject`, all top-level keys required; omit redundant per-leaf `description` strings to keep catalog size compact, matching `list_notebooks` and `list_trash`):**
  - `notes`: `exactObject({ count: nonNegativeInt, bytes: nonNegativeInt })` (active non-deleted, non-conflict notes)
  - `revisions`: `exactObject({ count: nonNegativeInt, bytes: nonNegativeInt })` (all stored revisions across active, trashed, orphaned, locked, and encrypted rows)
  - `attachments`: `exactObject({ count: nonNegativeInt, bytes: nonNegativeInt })` (`count` covers all `resources` rows; `bytes` sums `resources.size` only where `encryption_applied = 0 AND size >= 0`, because un-decrypted E2EE resources persist with `size = 0` via `Database.formatValue(TYPE_INT, '')`)
  - `trash`: `exactObject({ notes_count: nonNegativeInt, notebooks_count: nonNegativeInt, bytes: nonNegativeInt })`
  - `conflicts`: `exactObject({ count: nonNegativeInt, bytes: nonNegativeInt })`
  - `disk`: `exactObject({ total_bytes: nonNegativeInt, database_bytes: nonNegativeInt, resources_bytes: nonNegativeInt, semantic_index_bytes: nullableNonNegativeInt, other_profile_bytes: nonNegativeInt })` where `nullableNonNegativeInt = { type: ['integer', 'null'], minimum: 0 }` (satisfies the schema-audit rule against 2-branch nullable `anyOf`)
  - `notebooks`: array of `exactObject({ id, title: string, parent_id: nullableId, notes_count: nonNegativeInt, notes_bytes: nonNegativeInt, revisions_bytes: nonNegativeInt })`

### B. Error Handling

- `invalid_tool_arguments`: MCP schema check rejects unexpected arguments (standard `object({})` validation).
- `backend_request_failed`: native core HTTP 5xx/400 error, HTTP 404 from `POST services/headless` (core/adapter version skew, explicitly remapped from `not_found` inside `storageSummary()` in `src/joplin.mjs` so version skew is never mistaken for a missing item or suppressed by `diagnostics.mjs`), or unexpected non-`ENOENT` filesystem error when statting the semantic DB.
- Standard `src/joplin.mjs` transport and validation codes propagate unchanged: `invalid_backend_response` (malformed core payload), `backend_unavailable` (transport/timeout/JSON parse failure), `backend_authorization_failed` (HTTP 401/403), and `request_cancelled` (aborted `AbortSignal`).
- All errors set `outcomeUnknown = false` and never expose host paths or raw OS/SQLite error messages.

### C. Service & TypeScript API (`extras/headless-service/index.d.mts`, `index.mjs`, `src/joplin.mjs`)

- Add `StorageSummary` and `CoreStorageSummary` (core disk without `semantic_index_bytes` / final `total_bytes`) types in `index.d.mts`.
- Add `storageSummary(signal?: AbortSignal): Promise<CoreStorageSummary>` to `JoplinBackend`: `src/joplin.mjs` calls `POST services/headless` with `{ action: 'storageSummary' }`, `writeOperation: false`, and strict allowlist validation, and catches `ServiceError('not_found')` to rethrow `new ServiceError('backend_request_failed', false, undefined, { cause, diagnostics })` (matching `postTrashWrite` in `src/trash-client.mjs`).
- Add `storageSummary(signal?: AbortSignal): Promise<StorageSummary>` to `AccountService` (`index.mjs`): enforces `permit('read')`, checks `if (signal?.aborted) throw new ServiceError('request_cancelled')` before backend and semantic-DB disk calls, stats `config.semantic.databasePath` (already held in closure across all entrypoints), and returns the merged `disk` object.
- In `src/mcp/tools.mjs`, register as a one-liner matching `get_status`: `add('get_storage_summary', '...', object({}), (_args, signal) => service.storageSummary(signal))`.

---

## 4. Native Core Design (`packages/app-cli/app/headless/storage.ts`)

All native logic lives in one small read-only module (`packages/app-cli/app/headless/storage.ts`), exported as `createHeadlessStorageActions()` and merged into `extraActions` in `packages/app-cli/app/app.ts` (lines 35 to 43 and 126 to 135). Add `'storage'` to `stackModules` in `packages/app-cli/app/headless/diagnostics.ts` (line 44).

### A. SQLite Byte Sizing & Mutually Exclusive Partitions

Use `LENGTH(CAST(COALESCE(col, '') AS BLOB))` for UTF-8 byte lengths. Do **not** use `OCTET_LENGTH(...)` because bundled `sqlite3@5.1.6` ships SQLite 3.41.2 (`OCTET_LENGTH` requires SQLite 3.43+). Follow existing headless defensive NULL handling (`COALESCE(deleted_time, 0)`, `COALESCE(is_conflict, 0)`, and strict `encryption_applied = 0`).

1. **Notes summary (mutually exclusive & exhaustive across all `notes` rows):**
   - Per-row byte expression (`note_bytes`):
     - When `encryption_applied = 0`: `LENGTH(CAST(COALESCE(title, '') AS BLOB)) + LENGTH(CAST(COALESCE(body, '') AS BLOB))` (for locked notes, `body` stores note-lock ciphertext).
     - Otherwise (`encryption_applied != 0` or `NULL`): `LENGTH(CAST(COALESCE(encryption_cipher_text, '') AS BLOB))`.
   - Partition precedence (exhaustive and mutually exclusive):
     - **Trash:** `COALESCE(deleted_time, 0) > 0` -> `trash.notes_count`, `trash.bytes`.
     - **Conflicts:** `COALESCE(deleted_time, 0) <= 0 AND COALESCE(is_conflict, 0) != 0` -> `conflicts.count`, `conflicts.bytes`. (Inherent to Joplin E2EE, `is_conflict` is not in `keepKeys`, so un-decrypted conflict notes count under `notes` until decrypted.)
     - **Active notes:** `COALESCE(deleted_time, 0) <= 0 AND COALESCE(is_conflict, 0) = 0` -> `notes.count`, `notes.bytes`.

2. **Revisions summary (`revisions`):**
   - Per-row byte expression (`rev_bytes`):
     - When `encryption_applied = 0`: `LENGTH(CAST(COALESCE(title_diff, '') AS BLOB)) + LENGTH(CAST(COALESCE(body_diff, '') AS BLOB)) + LENGTH(CAST(COALESCE(metadata_diff, '') AS BLOB))`.
     - Otherwise: `LENGTH(CAST(COALESCE(encryption_cipher_text, '') AS BLOB))`.
   - Account totals: `COUNT(*)` and `COALESCE(SUM(rev_bytes), 0)` across all rows in `revisions`.

3. **Attachments summary (`resources`):**
   - `count`: `COUNT(*)`.
   - `bytes`: `COALESCE(SUM(CASE WHEN encryption_applied = 0 AND size >= 0 THEN size ELSE 0 END), 0)`. (Un-decrypted E2EE resources store `encryption_applied = 1` and `size = 0`, and unbackfilled rows store `size = -1`; both count in `attachments.count` and add `0` to `attachments.bytes`.)

4. **Notebooks & Trash notebook count (`folders` + two `GROUP BY` queries):**
   - Query `id, title, parent_id, deleted_time, encryption_applied` from `folders`:
     - `trash.notebooks_count`: count where `COALESCE(deleted_time, 0) > 0`.
     - Active decrypted notebooks: rows where `COALESCE(deleted_time, 0) <= 0 AND encryption_applied = 0`.
   - Query direct active non-conflict note aggregates grouped by `COALESCE(parent_id, '')` where `COALESCE(deleted_time, 0) <= 0 AND COALESCE(is_conflict, 0) = 0`: `notes_count` and `notes_bytes` (using `note_bytes` so locked/encrypted active notes in a decrypted notebook still contribute to its count and bytes without leaking titles).
   - Query direct decrypted note revision bytes grouped by `COALESCE(n.parent_id, '')` for `revisions r JOIN notes n ON n.id = r.item_id WHERE r.encryption_applied = 0 AND r.item_type = 1 AND COALESCE(n.deleted_time, 0) <= 0 AND COALESCE(n.is_conflict, 0) = 0`. (Un-decrypted E2EE revisions have empty `item_id` in Joplin and therefore count in account `revisions.bytes` but cannot be attributed to a notebook until decrypted.)
   - Normalize `parent_id` with a local helper `normalizeParentId(raw)` (32-char lowercase hex string or `null`, converting `''`, `null`, or malformed legacy IDs to `null` so `nullableId` validation always holds).
   - Sort `notebooks` deterministically by `(notes_bytes + revisions_bytes) DESC, notes_count DESC, id ASC`.

### B. Local Host Disk Usage & Error Safety

- **Core (`packages/app-cli/app/headless/storage.ts`):**
  - Read `profileDir = Setting.value('profileDir')` and `resourceDir = Setting.value('resourceDir')`.
  - Walk `profileDir` sequentially (no unbounded `Promise.all` over flat `resources/` directories, avoiding `EMFILE` on large profiles) using `fs.promises.readdir(..., { withFileTypes: true })` and `fs.promises.lstat(...)`:
    - Skip symbolic links (`isSymbolicLink()`).
    - Ignore `ENOENT` on both `readdir` and `lstat` (handles transient `database.sqlite-journal`, disappearing `tmp/` files/subdirs, or a not-yet-created `resources/` directory).
    - Top-level regular files matching `database.sqlite`, `database.sqlite-journal`, `database.sqlite-wal`, or `database.sqlite-shm` add to `database_bytes`.
    - Check `resourceDir` containment using segment-safe `path.relative(resolvedResourceDir, candidate)` (never bare `startsWith`, which misclassifies sibling directories like `resources-old/`). Regular files under `resolvedResourceDir` add to `resources_bytes` (if `resourceDir` is outside `profileDir`, walk it separately with the same sequential symlink/`ENOENT`-safe walker).
    - All other regular files under `profileDir` (`log-headless*.txt`, `cache/`, `tmp/`, `headless-profile.json`, `settings.json`, etc.) add to `other_profile_bytes`.
  - Wrap SQLite and filesystem stages with `logHeadlessError('storageSummary', stage, error)` and rethrow `new Error('Headless storage summary unavailable.')` on unexpected failures so host paths and SQLite errors never cross REST.
- **Sidecar (`extras/headless-service/index.mjs`):**
  - Stat `[databasePath, `${databasePath}-journal`, `${databasePath}-wal`, `${databasePath}-shm`]` via `fs.promises.lstat` using `config.semantic.databasePath`. (Note: `canonicalPlannedPath` in `index.mjs` resolves pre-existing symlinks on `databasePath` at startup, while `lstat` still skips post-startup, dangling, or sidecar `-journal`/`-wal`/`-shm` symlinks.)
  - Skip symlinks and `ENOENT`. If at least one regular file exists, `semantic_index_bytes` is the byte sum (even if semantic search is currently disabled and a stale DB remains on disk); if none exist, `semantic_index_bytes` is `null`.
  - Compute `disk.total_bytes = database_bytes + resources_bytes + other_profile_bytes + (semantic_index_bytes ?? 0)`. (Document in `docs/mcp.md` that `disk.total_bytes` assumes `semantic.databasePath` is stored outside `profileDir`, matching container and fleet layouts, rather than leaking `profileDir` across REST.)
  - On non-`ENOENT` filesystem failure, throw `new ServiceError('backend_request_failed', false, undefined, { cause, diagnostics: requestDiagnostics({ operation: 'storageSummary', stage: 'semantic_disk_stat' }) })` (passing `outcomeUnknown = false` explicitly so read-only failures never emit write-recovery guidance, and leaking zero paths).

---

## 5. Implementation Sequence & Affected Files

### Phase 1: Native Headless Action (`packages/app-cli`)
- Add `packages/app-cli/app/headless/storage.ts` (injectable `db` / `profileDir` / `resourceDir` factory for unit testing + default runtime wiring using `Note.db()` and `Setting.value`).
- Wire `createHeadlessStorageActions()` into `packages/app-cli/app/app.ts` (`runHeadlessService`) and add `'storage'` to `stackModules` in `packages/app-cli/app/headless/diagnostics.ts`.
- Add `packages/app-cli/tests/headless/storage.test.cjs`:
  - Real in-memory `sqlite3` tests (following `maintenance.test.cjs`) covering mutually exclusive note partitions, multi-byte UTF-8 byte sizing (`LENGTH(CAST(... AS BLOB))` vs. char count), locked/encrypted notes & revisions, `resources.size = -1` and un-decrypted `encryption_applied = 1, size = 0` resource rows, exclusion of trashed/encrypted folders from `notebooks`, orphaned/empty `parent_id` normalization, and deterministic sorting.
  - Real temp-directory filesystem tests covering `database.sqlite` + `-journal`/`-wal`/`-shm`, nested `resources/`, sibling `resources-old/` non-misclassification, missing `resources/` (`ENOENT` on `readdir`), `other_profile_bytes`, symlink skipping, and safe error wrapping with zero path leakage.
- Update `packages/app-cli/tests/headless/application.test.cjs` (lines 55 to 62) to mock `./headless/storage`.

### Phase 2: Headless Service Adapter, MCP Tool & Tests (`extras/headless-service`)
- Update `src/joplin.mjs`: add strict `storageSummaryResult` validator, HTTP 404 (`not_found`) to `backend_request_failed` remapping, and `storageSummary(signal)` on `createJoplinClient`.
- Update `index.mjs`: add `storageSummary(signal)` on `AccountService` with `permit('read')`, `signal?.aborted` checks, sidecar `semantic_index_bytes` (`-journal`/`-wal`/`-shm`), and `disk.total_bytes`.
- Update `index.d.mts`: declare `CoreStorageSummary`, `StorageSummary`, `JoplinBackend.storageSummary`, and `AccountService.storageSummary`.
- Update `src/mcp/tools.mjs` (`toolTitles` + one-line `add('get_storage_summary', ...)` with `readAnnotations` and `object({})`) and `src/mcp/output-schemas.mjs` (compact flat output schema).
- Update test fixtures and exact tool-count assertions (`17/16 -> 18/17`, `28/27 -> 29/28`, `30/29 -> 31/30`):
  - `tests/fixtures.mjs`, `tests/output-schema-fixtures.mjs`
  - `tests/mcp-schema-audit.test.mjs` (add `'get_storage_summary'` to `readTools`, update all 6 counts, and adjust any exceeded `maxChars` ceiling tightly after measuring exact serialized catalog sizes)
  - `tests/mcp-output-schemas.test.mjs`, `tests/mcp.test.mjs`, `tests/mcp-parity.test.mjs`, `tests/mcp-http.test.mjs`, `tests/mcp-native.test.mjs`, `tests/fleet.test.mjs`, `tests/semantic-native.test.mjs`, `tests/web-runtime.test.mjs`
  - `tests/types.test.mts`, `tests/mcp-types.test.mts`
- Add focused tests (in `tests/accounts.test.mjs` and `tests/mcp.test.mjs`, or a concise `tests/storage-summary.test.mjs`) covering `get_storage_summary` end-to-end over MCP, rejection of unexpected arguments, HTTP 404 version-skew remapping to `backend_request_failed` with `outcomeUnknown: false`, `semantic_index_bytes` (regular + `-journal`/`-wal`/`-shm`, absent -> `null`, post-init or sidecar symlink ignored, non-`ENOENT` stat failure returning `outcomeUnknown: false` without path leakage), `signal?.aborted`, account-identity stripping, and no path leakage.
- Add a native end-to-end assertion in `tests/mcp-native.test.mjs` calling `get_storage_summary` against the real encrypted SQLCipher profile and checking non-zero `disk.database_bytes`, `notes`, and `notebooks`.

### Phase 3: Documentation & Verification
- Update `extras/headless-service/docs/mcp.md`: add `get_storage_summary` to the tools table, document approximate/E2EE semantics (un-decrypted conflict notes count under `notes` until decrypted; un-decrypted E2EE resources and `size < 0` rows count in `attachments.count` with `0` bytes; `notebooks` reports direct active note and decrypted revision bytes per decrypted notebook), document local disk buckets (noting `disk.total_bytes` assumes `semantic.databasePath` is stored outside `profileDir`), and update catalog counts (`18, 29, 31` with semantic; `17, 28, 30` without).
- Update `extras/headless-service/README.md` (line 15) and `extras/headless-service/deploy/README.md` (line 73: catalog counts, production profile expectation `29` / `28`, and adding `get_storage_summary` to the matching core/MCP image operations list).
- Measure final serialized `tools/list` character counts across all 6 variants and record them in the verification summary.

---

## 6. Verification Checklist

### Local Verification (Run Before Commit)
- `PATH="/opt/homebrew/bin:$PATH" NODE_PATH="$PWD/node_modules/.headless-types/node_modules" node --test packages/app-cli/tests/headless/storage.test.cjs packages/app-cli/tests/headless/application.test.cjs packages/app-cli/tests/headless/diagnostics.test.cjs packages/app-cli/tests/headless/status.test.cjs packages/app-cli/tests/headless/maintenance.test.cjs`
- TS 6 static diagnostics (`strict: false`, matching root `tsconfig.json`) on `packages/app-cli/app/headless/storage.ts`, `packages/app-cli/app/headless/diagnostics.ts`, and `packages/app-cli/app/app.ts`
- `PATH="/opt/homebrew/bin:$PATH" node --test extras/headless-service/tests/*.test.mjs`
- `PATH="/opt/homebrew/bin:$PATH" extras/cloudflare-mcp-worker/node_modules/.bin/tsc --ignoreConfig --noEmit --strict --module NodeNext --moduleResolution NodeNext --target ES2022 extras/headless-service/tests/mcp-types.test.mts extras/headless-service/tests/types.test.mts`

### Packaged Linux / Live Runtime Verification (Before Production Rollout)
- Rebuild `packages/app-cli` and run `extras/headless-service/tests/mcp-native.test.mjs` and `semantic-native.test.mjs` with zero skips against encrypted SQLCipher (`JOPLIN_MCP_TEST_CLI`, `JOPLIN_HEADLESS_SQLITE_MODULE`, and semantic test env vars).
- Deploy updated core + sidecar together (so `storageSummary` action is present before MCP advertises `get_storage_summary`) and refresh connected MCP clients to pick up the new read-only tool.
