# Trash Tools Rename & Hardening Plan

**Status:** Deployed to `vps-husg1` on 2026-12-14. Production read-only checks and refreshed Codex connector acceptance passed.
**Date:** 2026-12-14
**Scope:**
- Zero upstream `packages/lib/models/` patches (`BaseItem.ts` and `ItemChange.ts` remain untouched).
- Zero `HeadlessNoteService` or revision-stack changes (`HeadlessPerformance.ts`, `HeadlessNoteService.ts`, `packages/app-cli/app/headless/revisions.ts`, `src/revision-client.mjs`, `src/revisions.mjs`, `src/mcp/grep-tools.mjs`, and `src/mcp/session.mjs` remain untouched).
- Native Trash vertical slice: `packages/lib/services/HeadlessTrash.ts`, `packages/app-cli/app/headless/trash.ts`, `packages/lib/services/HeadlessTrash.test.ts`, and `packages/app-cli/tests/headless/trash.test.cjs`.
- Headless service & MCP layer under `extras/headless-service/`: `src/trash-client.mjs`, `src/trash.mjs`, `src/errors.mjs`, `src/diagnostics.mjs`, `index.d.mts`, `src/mcp/tools.mjs`, `src/mcp/trash-tools.mjs`, `src/mcp/maintenance-tools.mjs`, `src/mcp/output-schemas.mjs`, `src/mcp/trash-output-schemas.mjs`, `src/mcp/maintenance-attachment-output-schemas.mjs`, tests, and docs.
- `extras/cloudflare-mcp-worker/`: no code changes required.

---

## 1. Problem Statement & Motivation

The headless MCP catalog previously exposed `delete_note` and `delete_notebook`, which had two concrete defects:

1. **Misleading tool names:** Neither tool permanently deletes anything. Both call Joplin's soft-delete (`toTrash: true`), return `{ id, trashed: true }`, and pair with `list_trash`, `restore_note`, and `restore_notebook`. Calling them `delete_*` causes models either to alarm users about irreversible deletion during ordinary cleanup or to give false assurance when a user asks to permanently purge sensitive content.
2. **Unguarded recursive notebook trashing (`delete_notebook`) and REST-based note deletion (`delete_note`):** `delete_notebook` previously checked `getNotebook(id)` only on the target folder before calling `DELETE /folders/:id` (`Folder.batchDelete(..., { deleteChildren: true, toTrash: true })`). A single bare ID could move an unbounded subtree to Trash without confirming non-empty intent or reporting how many items moved, and silently trashed locked (`is_locked = 1`) and encrypted (`encryption_applied = 1`) descendant notes, encrypted sub-notebooks, and active items stranded under already-trashed folders. `delete_note` performed a separate `GET /notes/:id` check followed by `DELETE /notes/:id` without rejecting conflict copies or read-only shared notes through a dedicated native preflight path.

After an ablation pass, we kept every real safety guard while cutting unnecessary machinery: `move_note_to_trash` stays ID-only (Trash moves are recoverable via `restore_note`, so revision CAS is unnecessary overhead), and both `trashNote` and `trashNotebook` run native preflight checks before delegating directly to Joplin's native `Note.delete(id, { toTrash: true })` and `Folder.delete(id, { toTrash: true })` followed by `ItemChange.waitForAllSaved()`, eliminating custom SQLite CAS/transaction code and upstream model patches.

---

## 2. Confirmed Decisions

| ID | Topic | Confirmed Decision |
| --- | --- | --- |
| **T1** | Tool naming & rollout | Clean breaking MCP rename: replace `delete_note` with **`move_note_to_trash`** and `delete_notebook` with **`move_notebook_to_trash`**. Do not keep deprecated `delete_*` aliases in MCP; refresh connected MCP clients after deploy. Keep `destructiveHint: true` and `idempotentHint: false` in MCP `annotations` (noting annotations are hints; hosts decide when to prompt). |
| **T2** | Library & backend compatibility | Keep `AccountService.deleteNote` and `AccountService.deleteNotebook` intact for non-MCP library callers. Expose `trashNote(input, signal)` and `trashNotebook(input, signal)` alongside `listTrash`, `restoreNote`, and `restoreNotebook` on both `JoplinBackend` and `AccountService` in `index.d.mts`, with `ServiceError.details?: NotebookNotEmptyDetails`. Guarded MCP tools never fall back to unguarded `deleteNote`/`deleteNotebook`. |
| **T3** | `move_note_to_trash` contract | ID-only (`{ id }`, no `base_revision_id`). Runs native preflight checks in `HeadlessTrash.trashNote` to reject missing, conflict, already-trashed, encrypted, or locked notes (`note_unavailable`) and read-only shared notes (`note_read_only`), then calls native `Note.delete(id, { toTrash: true })` and awaits `ItemChange.waitForAllSaved()`. Returns `{ id, trashed: true }`. |
| **T4** | `move_notebook_to_trash` contract | Accept `{ id, recursive?: boolean }` with `recursive` defaulting to `false`. Run a single-query subtree preflight across the complete descendant hierarchy (including already-trashed folders). Reject reserved virtual IDs or missing/encrypted/trashed target (`notebook_unavailable`), encrypted or locked active items anywhere in the subtree (`notebook_contains_protected_items`), active items stranded under an already-trashed sub-notebook (`notebook_trashed_branch_active`), read-only shared items (`notebook_read_only`), and non-empty active subtrees unless `recursive: true` is passed (`notebook_not_empty` with exact `active_notes` and `active_sub_notebooks` counts). Delegate mutation to native `Folder.delete(id, { toTrash: true })` and await `ItemChange.waitForAllSaved()`. Return `{ id, trashed: true, trashed_notes, trashed_notebooks }`. |
| **T5** | Capability gating | Keep both tools under `allowWrites: true`. Do not add a new environment flag; the catalog stays at 6 capability variants with unchanged tool counts (`17/16`, `28/27`, `30/29`) and stays within the regression ceilings in `tests/mcp-schema-audit.test.mjs`. |

---

## 3. Target Contracts

### A. `move_note_to_trash`

- **Registration:** `src/mcp/trash-tools.mjs` under `if (allowWrites)` (grouping all five Trash lifecycle tools together: `list_trash`, `move_note_to_trash`, `move_notebook_to_trash`, `restore_note`, `restore_notebook`). Remove `delete_note` from `src/mcp/tools.mjs`.
- **Title:** `Move Note to Trash`
- **Annotations:** `deleteAnnotations` (`readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`, `openWorldHint: false`)
- **Description:** `"Move a note to Trash (recoverable via list_trash / restore_note; not permanent deletion; rejects locked, encrypted, conflict, or read-only notes)."`
- **Input schema (`exactObject`, required `['id']`):**
  - `id`: 32-char lowercase hex note ID.
- **Output schema (`exactObject`, required `['id', 'trashed']`):**
  - `id`: 32-char lowercase hex note ID.
  - `trashed`: `{ type: 'boolean', const: true }`.
- **Pre-mutation error codes (`applied: false`, `outcomeUnknown: false`):**
  - `invalid_tool_arguments` / `invalid_trash_input`: malformed ID or unexpected properties.
  - `note_unavailable`: missing, conflict (`is_conflict = 1`), already trashed (`deleted_time > 0`), encrypted (`encryption_applied !== 0`), or locked (`is_locked !== 0`).
  - `note_read_only`: read-only shared note.
- **Uncertain write errors (`outcomeUnknown: true`):** `write_outcome_unknown` on transport drop, HTTP 5xx, post-mutation failure, or unusable response payload, with zero automatic retries. HTTP 404 on `POST services/headless` maps to `backend_request_failed` (core/adapter version skew).

### B. `move_notebook_to_trash`

- **Registration:** `src/mcp/trash-tools.mjs` under `if (allowWrites)`, removing `delete_notebook` from `src/mcp/maintenance-tools.mjs`.
- **Title:** `Move Notebook to Trash`
- **Annotations:** `deleteAnnotations` (`readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`, `openWorldHint: false`)
- **Description:** `"Move an empty notebook to Trash, or pass recursive: true to move a notebook and its active descendants to Trash (recoverable via list_trash / restore_notebook; not permanent deletion; rejects subtrees with encrypted, locked, or stranded active items under trashed folders)."`
- **Input schema (`exactObject`, required `['id']`):**
  - `id`: 32-char lowercase hex notebook ID.
  - `recursive`: `{ type: 'boolean', default: false, description: 'Required (true) when the notebook contains active notes or sub-notebooks.' }`.
- **Output schema (`exactObject`, required `['id', 'trashed', 'trashed_notes', 'trashed_notebooks']`):**
  - `id`: 32-char lowercase hex target notebook ID.
  - `trashed`: `{ type: 'boolean', const: true }`.
  - `trashed_notes`: `{ type: 'integer', minimum: 0, description: 'Number of active notes moved to Trash.' }`.
  - `trashed_notebooks`: `{ type: 'integer', minimum: 1, description: 'Total active notebooks moved to Trash, including the target notebook.' }`.
- **Count & delegation notes:**
  - On rejection (`notebook_not_empty`), counts report **`active_notes`** and **`active_sub_notebooks`** (descendant notebooks excluding the target itself). An empty notebook (including one whose only descendants are already-trashed empty sub-notebooks) has `active_notes = 0` and `active_sub_notebooks = 0` and succeeds with `recursive: false`.
  - On success, `trashed_notebooks` counts all active notebooks moved to Trash including the target notebook (`1 + active_sub_notebooks`, always `>= 1`), and `trashed_notes` counts active non-conflict notes moved to Trash (`>= 0`).
  - Delegating to native `Folder.delete(id, { toTrash: true })` may refresh `deleted_time` on already-trashed empty sub-notebooks, while `trashed_notes` and `trashed_notebooks` continue to count only active items.
  - **Restore semantics (`restore_notebook`):** Restoring a notebook uses Joplin's native recursive restoration (`restoreItems.ts`). It may also restore descendants that were already in Trash before the move, and nested sub-notebooks may be restored at the root if their parent is still unavailable when processed. Restoration therefore does not guarantee exact hierarchy reconstruction; document this caveat in `docs/mcp.md`.
- **Pre-mutation error codes (`applied: false`, `outcomeUnknown: false`):**
  - `invalid_tool_arguments` / `invalid_trash_input`
  - `notebook_unavailable` (target missing, reserved Trash/Conflicts virtual ID, encrypted, already in Trash, or subtree contains a corrupt folder cycle)
  - `notebook_contains_protected_items` (any discovered folder in `all_subtree` has `encryption_applied !== 0`, including already-trashed sub-notebooks that native `Folder.delete` would otherwise save, or any active non-conflict note in `all_subtree` has `encryption_applied !== 0` or `is_locked !== 0`, including beneath an already-trashed sub-notebook)
  - `notebook_trashed_branch_active` (an already-trashed sub-notebook in `all_subtree` still contains active folders or active non-conflict notes)
  - `notebook_read_only` (any discovered folder in `all_subtree`, including already-trashed sub-notebooks, or any active descendant note is a read-only shared item)
  - `notebook_not_empty` (non-empty active subtree with `recursive !== true`; MCP formats a safe message from validated non-negative safe integers `active_notes` and `active_sub_notebooks`)
- **Uncertain write errors (`outcomeUnknown: true`):** `write_outcome_unknown` on transport drop, HTTP 5xx, post-mutation failure, or unusable response payload, with zero automatic retries. HTTP 404 on `POST services/headless` maps to `backend_request_failed`.

---

## 4. Native Core Design (`packages/lib` & `packages/app-cli`)

All native work stays inside `packages/lib/services/HeadlessTrash.ts` and `packages/app-cli/app/headless/trash.ts`, with zero edits to upstream models (`BaseItem.ts`, `ItemChange.ts`, `Folder.ts`, `Note.ts`) or `HeadlessNoteService.ts`.

### A. `HeadlessTrash.trashNote`

1. Validate plain object input with allowed key `['id']` and 32-hex `id` (`invalid_trash_input`).
2. Load the note's eligibility and share fields (`id, deleted_time, encryption_applied, is_locked, is_conflict, share_id`). Reject missing, conflict, already-trashed, encrypted, or locked notes with `note_unavailable`.
3. Enforce cached share write permissions via `needsShareReadOnlyChecks` + `checkIfItemsCanBeChanged`, mapping `ErrorCode.IsReadOnly` to `note_read_only`.
4. Delegate to native `Note.delete(request.id, { toTrash: true })` and await `ItemChange.waitForAllSaved()`.
5. Return `{ id: request.id, trashed: true }`.

### B. `HeadlessTrash.trashNotebook`

1. Validate plain object input with allowed keys `['id', 'recursive']`, 32-hex `id`, and optional boolean `recursive` (`invalid_trash_input`).
2. Reject reserved virtual folder IDs (`getTrashFolderId()`, `Folder.conflictFolderId()`) with `notebook_unavailable`.
3. Run one recursive `UNION ALL` query (`all_subtree`) to load all descendant folders and active non-conflict notes from a single read snapshot.
4. Reject missing, trashed, or encrypted target (`notebook_unavailable`), verify the discovered folder hierarchy contains no cycles before calling recursive `Folder.delete` (`notebook_unavailable`), and partition `activeFolders` (BFS from target through active folders), `hiddenActiveFolders`, `activeNotes`, and `hiddenActiveNotes`.
5. Enforce preflight checks in strict precedence order:
   - Any encrypted folder in `all_subtree` (including already-trashed sub-notebooks) or any encrypted/locked active note in `all_subtree` -> `notebook_contains_protected_items`.
   - Active folders or notes under already-trashed sub-notebooks -> `notebook_trashed_branch_active`.
   - Read-only shared items across all discovered folders and active notes via `checkIfItemsCanBeChanged` -> `notebook_read_only`.
   - Non-empty active subtree (`activeNotes > 0 || activeSubNotebooks > 0`) without `recursive: true` -> `notebook_not_empty` with `details: { active_notes, active_sub_notebooks }`.
6. Delegate to native `Folder.delete(request.id, { toTrash: true })` and await `ItemChange.waitForAllSaved()`.
7. Return `{ id: request.id, trashed: true, trashed_notes: activeNotes.length, trashed_notebooks: activeFolders.length }`.

### C. CLI Action Registration (`packages/app-cli/app/headless/trash.ts`)

- Register `trashNote` and `trashNotebook` alongside `listTrash`, `restoreNote`, and `restoreNotebook`, wrapped in `withTrashPreflightErrors` (forwarding validated `details` on `notebook_not_empty` and keeping unexpected post-preflight errors outside `applied: false`).

---

## 5. Headless Service & MCP Layer Changes (`extras/headless-service`)

1. **Trash client (`src/trash-client.mjs`):**
   - Add `trashNote(input, signal)` calling `POST services/headless` with `{ action: 'trashNote', id }` and `{ writeOperation: true }`, mapping HTTP 404 to `backend_request_failed`, allowing preflight error codes `invalid_trash_input`, `note_unavailable`, and `note_read_only`, and validating `{ id, trashed: true }` (else `write_outcome_unknown`).
   - Keep `trashNotebook(input, signal)` with preflight error codes `invalid_trash_input`, `notebook_unavailable`, `notebook_contains_protected_items`, `notebook_trashed_branch_active`, `notebook_not_empty` (with validated `details`), and `notebook_read_only`.
   - Spread automatically onto `createJoplinClient` in `src/joplin.mjs`.
2. **Account service & types (`src/trash.mjs`, `src/errors.mjs`, `index.mjs`, `index.d.mts`):**
   - Add `trashNote(input, signal)` to `createTrashService` (`permit('write')`, plain object with only `'id'`, 32-hex check, `{ accountId, ...await core().trashNote({ id }, signal) }`), spread automatically onto `AccountService` in `index.mjs` alongside existing `deleteNote` and `deleteNotebook`.
   - Declare `TrashNoteInput`, `TrashNoteResult`, `AccountTrashNoteResult`, `TrashNotebookInput`, `TrashNotebookResult`, `AccountTrashNotebookResult`, `NotebookNotEmptyDetails`, `ServiceError.details`, and `trashNote`/`trashNotebook` on `JoplinBackend` and `AccountService` in `index.d.mts`.
3. **Diagnostics (`src/diagnostics.mjs`):**
   - Keep `notebook_not_empty`, `notebook_contains_protected_items`, `notebook_trashed_branch_active`, and `trash_item_not_deleted` quiet on `stderr` in `logOperationError`.
4. **MCP catalog, schemas & error maps (`src/mcp/tools.mjs`, `src/mcp/trash-tools.mjs`, `src/mcp/maintenance-tools.mjs`, `src/mcp/output-schemas.mjs`, `src/mcp/trash-output-schemas.mjs`, `src/mcp/maintenance-attachment-output-schemas.mjs`):**
   - Rename `delete_note` -> `move_note_to_trash` (ID-only) and `delete_notebook` -> `move_notebook_to_trash` (`{ id, recursive? }`), both registered in `src/mcp/trash-tools.mjs` under `if (allowWrites)` with output schemas in `src/mcp/trash-output-schemas.mjs`.
   - Keep `move_note_to_trash` out of `revisionToolNames`, keep `read_note`/`grep_notes`/`session.mjs` unchanged for `update_note` optimistic locking, keep only the live preflight error codes in `generalErrorMessages`, and keep validated count formatting for `notebook_not_empty` in `src/mcp/tools.mjs`.

---

## 6. Affected Tests & Documentation Inventory

### Native Tests (`packages/lib` & `packages/app-cli`)
- `packages/lib/services/HeadlessTrash.test.ts` (Jest): cover `trashNote` (active note soft-delete, `ItemChange.waitForAllSaved()`, missing/conflict/trashed/encrypted/locked `note_unavailable`, read-only `note_read_only`, invalid input) and `trashNotebook` (empty notebook, virtual ID rejection, non-empty `notebook_not_empty` with counts, `recursive: true`, protected item blocking, active items under trashed folder blocking, read-only blocking, already-trashed empty sub-notebook succeeding without `recursive: true` and counting only active items, `ItemChange.waitForAllSaved()`).
- `packages/app-cli/tests/headless/trash.test.cjs`: cover `createHeadlessTrashActions` wiring (`listTrash`, `trashNote`, `trashNotebook`, `restoreNote`, `restoreNotebook`) and `withTrashPreflightErrors` forwarding of `details` on `notebook_not_empty`.

### Headless-Service Tests (`extras/headless-service/tests/`)
- `tests/trash-client.test.mjs`: cover `trashNote` and `trashNotebook` requests, preflight error translation, validated `details`, malformed reply `write_outcome_unknown`, and HTTP 404 version skew.
- `tests/trash.test.mjs`: cover `trashNote` and `trashNotebook` service methods, permission checks, `move_note_to_trash` and `move_notebook_to_trash` tool contracts, safe `notebook_not_empty` message formatting, and `unknown_tool` for retired `delete_note`/`delete_notebook`.
- `tests/diagnostics.test.mjs`: verify expected Trash preflight errors remain quiet on `stderr`.
- `tests/maintenance.test.mjs`: verify `delete_notebook` is removed from `registerMaintenanceTools`.
- `tests/fixtures.mjs`, `tests/output-schema-fixtures.mjs`, `tests/mcp-output-schemas.test.mjs`, `tests/mcp-schema-audit.test.mjs`, `tests/mcp-parity.test.mjs`, `tests/mcp.test.mjs`, `tests/mcp-modern-http.test.mjs`: align all mocks, schemas, catalog budgets, parity checks, and ID-only `move_note_to_trash` expectations.
- `tests/mcp-native.test.mjs`: cover real SQLCipher `move_note_to_trash` (active note, already-trashed `note_unavailable`, `restore_note`, locked note `note_unavailable`) and `move_notebook_to_trash` (empty notebook, parent with only already-trashed empty sub-notebook without `recursive: true`, `notebook_not_empty`, `notebook_trashed_branch_active`, `notebook_contains_protected_items`, and `recursive: true`).
- `tests/types.test.mts` & `tests/mcp-types.test.mts`: verify `trashNote`, `trashNotebook`, `ServiceError.details`, and intact `deleteNote`/`deleteNotebook` declarations.

### Documentation (`extras/headless-service/`)
- `docs/mcp.md`: document ID-only `move_note_to_trash` (including conflict rejection), preflight-guarded `move_notebook_to_trash`, `ItemChange.waitForAllSaved()`, and the native `restore_notebook` caveat.
- `README.md`: align write and Trash summaries.
- `deploy/README.md`: note core/MCP image parity and client discovery refresh after rollout.

---

## 7. Deployment and acceptance results

### Packaged Linux validation

All 644 tests passed with zero failures and zero skips. The native Trash Jest suite passed 18 tests, the headless CLI suite passed 115, and the headless-service suite passed 511. Workspace compilation and both TypeScript declaration checks passed.

The packaged MCP tests exercised Trash writes and restoration against an encrypted SQLCipher core using disposable profiles. E2EE sync, semantic search, and Web Clipper integration also passed. The final runs mounted the missing Jest setup file and extension fixtures read-only and used an init process for worker cleanup.

### Production rollout on 2026-12-14

The core and MCP adapter both ran the verified Linux/amd64 image `joplin-headless:trash-21d3ac933` from commit `21d3ac933`. Both running image IDs matched `sha256:e996cbd89b0c91578ca8bf26e83e2f7906d706da056b8542aa85038eea28c51b`. The previous image remained available as `joplin-headless:demand-c7d9e1ce5` for rollback.

Restarting both services stopped their shared Podman pod and left the services inactive. Starting `joplin-headless-pod.service`, `joplin-headless-core.service`, and `joplin-headless-mcp.service` together restored service. No configuration, database schema, or Cloudflare Worker changes were needed.

### Read-only production acceptance

| Check | Observed result |
| --- | --- |
| Health and readiness | `/healthz` returned `{"ok":true}` and `/readyz` returned `{"ready":true}`. |
| Authenticated `tools/list` and refreshed Codex catalog | Both exposed 28 tools, including `move_note_to_trash` and `move_notebook_to_trash`. Neither exposed `delete_note` or `delete_notebook`. Both replacements require only `id`. The notebook tool also accepts optional `recursive`. |
| Connector status | The semantic index was ready with 15,631 indexed notes, zero pending and zero failed. The sync poll completed with zero errors. Decryption was idle with no missing master key. After refresh, Codex reported 15,632 indexed notes. |
| Search | `Welcome to Joplin` returned 20 semantic chunks at loose relevance and five hybrid results with `executedMode: "hybrid"`. |
| Attachment read | Codex received `WebClipper.png` (8,894 bytes) as an MCP image block. |
| Refreshed connector | `get_status` succeeded and `list_trash(limit: 1)` returned one item. |

Production checks did not mutate notes or notebooks. Connector refresh was verified in Codex only. Other clients with cached catalogs need to refresh discovery before using the renamed tools.
