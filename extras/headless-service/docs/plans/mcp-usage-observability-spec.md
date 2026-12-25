# MCP Tool Usage Observability Spec

**Status:** Implemented locally (verified; pending Cloudflare Worker and VPS rollout)
**Date:** 2026-12-25
**Goal:** Record complete, per-client MCP tool call traces (full arguments, full text responses, errors, retries, latency, and sizes) on this single-person private server so we can analyze real AI agent behavior and improve the MCP tool catalog, schemas, and descriptions.

## 1. Scope & Component Boundaries

Zero changes to `packages/lib/` or `packages/app-cli/`.

| Component | Responsibility |
| --- | --- |
| `extras/cloudflare-mcp-worker/` | Forward trusted per-client attribution (`clientId`, DCR `clientName`, `User-Agent`) on every `/mcp` POST across old and new OAuth tokens. |
| `extras/headless-service/` | Write a rotated 200 MiB JSONL usage log at the transport layer (`http.mjs` and `stdio.mjs`), add `/data/telemetry` to `Containerfile`, and ship an offline analyzer (`scripts/analyze-mcp-usage.mjs`). |
| `/Users/ming/Scripts/` | Add `/data/telemetry` mount and env var to `joplin-headless-mcp.container` and `remote.sh`, keep Ansible parity (`roles/joplin_headless/tasks/present.yml`), and update `DISASTER-RECOVERY.md` and `joplin-headless-quadlet/README.md`. |

## 2. Per-Client Attribution

Because `src/mcp/http.mjs` is stateless per POST and legacy MCP (`2025-11-25`) sends `clientInfo` only on `initialize`, the Cloudflare Worker supplies authoritative client identity on every `/mcp` request:

1. **OAuth `clientId`:** Read `ctx.auth.clientId` in `src/index.ts` (already populated by `@cloudflare/workers-oauth-provider` for all existing and new tokens with zero KV reads).
2. **OAuth `clientName`:**
   - In `src/auth-handler.ts` (`completeAuthorization`), call `env.OAUTH_PROVIDER.lookupClient(resumed.request.clientId)` inside `try/catch` once during login and store explicit `clientName: client?.clientName ?? null` in `props`. Using `Object.hasOwn(props, 'clientName')` skips KV reads on `/mcp` for all newly authorized grants, including nameless clients.
   - In `src/index.ts` (`apiHandler`), if `!Object.hasOwn(props, 'clientName')`, fall back to `bindings.OAUTH_PROVIDER.lookupClient(auth.clientId)` wrapped in `try/catch` (best-effort, never failing `/mcp`), backed by a bounded in-isolate `Map<string, string | null>` cache (max 64 entries, checked with `.has()` so negative hits are cached). We intentionally avoid reading private `OAUTH_KV` keys inside `tokenExchangeCallback`.
3. **Header encoding & anti-spoofing (`src/mcp-forwarder.ts`):**
   - Add `'user-agent'` to `REQUEST_HEADERS`, stripping non-printable-ASCII (`[^\x20-\x7e]`) and capping at 256 chars.
   - Set `x-mcp-oauth-client-id` (printable ASCII, capped at 256 chars) and `x-mcp-oauth-client-name` (strip control chars, cap at 128 code points, UTF-8 percent-encode via `encodeURIComponent` so non-Latin1 RFC 7591 `client_name` values never throw `TypeError` in `Headers.set()`).
   - Because `REQUEST_HEADERS` is a strict allowlist, external callers cannot spoof `x-mcp-oauth-*` headers.
4. **Sidecar correlation (`src/mcp/http.mjs`, `src/mcp/stdio.mjs`, `src/mcp/session.mjs`):**
   - `http.mjs` safely decodes `x-mcp-oauth-client-name` (`try { decodeURIComponent(...) } catch { ... }`) and combines Worker headers (`oauthClientId`, `oauthClientName`, `userAgent`) with protocol `clientInfo` (`params.clientInfo` on legacy `initialize`, or `params._meta['io.modelcontextprotocol/clientInfo']` on `2026-07-28`).
   - Stateful `stdio` sessions retain `params.clientInfo` from `initialize` for the lifetime of the session so subsequent `tools/call` lines do not collapse to `"stdio"`.
   - Record all raw attribution fields under `client`, compute `client.key = oauthClientName || protocolName || oauthClientId || userAgent || transport` for display/rollups, and group episodes by `oauthClientId || client.key` so distinct OAuth clients sharing a name (such as two `"Claude"` registrations) do not interleave.

## 3. Logging Boundary, JSONL Schema & Redaction

### Single Transport-Level Logging Boundary

- Log **once per handled request** at the transport boundary (`http.mjs` for HTTP and `stdio.mjs` for stdio), never double-logging inside `session.mjs`.
- **Logged:** `initialize`, `server/discover`, `tools/list`, `tools/call` (including unknown/disabled tool names rejected at `session.mjs:238`), `resources/list`, `resources/read`, and pre-session `/mcp` transport/JSON-RPC rejections in `http.mjs` (`-32700`, `-32600`, `-32022`, `-32602`, `-32020`, `protocol_version_required`, `406`, `415`, `503`).
- **Skipped:** `/healthz`, `/readyz`, `ping`, and JSON-RPC `notifications/*`. Cancelled requests (including modern `2026-07-28` calls where `session.handle` returns `null`) still emit one record with `outcome: 'cancelled'`.
- Keep the hot-path record lean (no 31-tool `summary` extractor in the request handler); derive collection counts, `hasMore`/`has_more`, result `truncated`, and target note IDs offline in `analyze-mcp-usage.mjs`.

```json
{
  "v": 1,
  "ts": "2026-12-25T02:35:01.123Z",
  "transport": "http",
  "httpStatus": 200,
  "protocolVersion": "2025-11-25",
  "rpcId": 12,
  "method": "tools/call",
  "client": {
    "key": "Claude",
    "oauthClientId": "abc123",
    "oauthClientName": "Claude",
    "protocolName": null,
    "protocolVersion": null,
    "userAgent": "Claude-User/1.0"
  },
  "tool": "update_note",
  "elapsedMs": 84,
  "outcome": "tool_error",
  "error": {
    "layer": "tool",
    "code": "note_conflict",
    "message": "Note changed since base_revision_id; reread the note and retry.",
    "outcomeUnknown": false
  },
  "arguments": {
    "id": "0123456789abcdef0123456789abcdef",
    "base_revision_id": "fedcba9876543210fedcba9876543210",
    "body_patch": "..."
  },
  "result": null,
  "responseBytes": 182,
  "binaryBlocks": [],
  "logTruncated": false
}
```

### Error Extraction, Full Body Capture & Safety Guards

- **Error extraction:**
  - Tool errors (`isError: true` from `tools.mjs`) place `{ error: { code, message?, outcomeUnknown?, action? } }` JSON only inside `content[0].text` (no `structuredContent`; `action` appears only when `outcomeUnknown === true`, and `invalid_tool_arguments` omits `outcomeUnknown`). Extract this object from `content[0].text` under `{ layer: 'tool', ... }`.
  - JSON-RPC errors log `{ layer: 'rpc', code, message, data? }`.
  - Pre-session HTTP rejections log `{ layer: 'http', status, code }`.
- **Captured verbatim:**
  - Full tool `arguments` (including full `body`, `body_patch`, `replace_text`, `query`, `pattern`, `title`, and IDs).
  - Full `error` payload returned to the agent.
  - Full `result` (`structuredContent`) on successful `tools/call` responses (including note bodies, search snippets, outlines, and diffs).
- **Redacted, omitted, or bounded:**
  - Never log `Authorization`, bearer/API tokens, or encryption keys.
  - Redact `body_file.download_url` and `content_file.download_url` by keeping only `protocol + host + pathname` (stripping userinfo, `?query`, and `#fragment`), failing closed to `"[unparseable_url]"` if URL parsing throws.
  - Replace `arguments.content_base64`, all `content[1..]` binary/resource blocks (`read_attachment`, `output: 'file'` on `read_note`, `read_note_revision`, `compare_note_revisions`, and `read_conflict` which can emit two blocks), and `resources/read` blobs with compact entries in `binaryBlocks` (`{ source, type, mimeType, bytes }`).
  - Summarize `tools/list` results as `{ toolCount, toolNames }` instead of repeating ~25 KB of static schemas.
  - Omit `serverInfo.icons` data URIs (~12.5 KB PNG base64) from `initialize` and `server/discover` results.
  - **Synchronous bounded serialization (2 MiB line cap):** Run redaction, truncation, and `JSON.stringify` synchronously before enqueuing the final UTF-8 string into the async writer queue so raw request/response buffers (up to 128 MiB) are never retained past `requestPayload.release()` / `responsePayload.release()`. If a serialized line exceeds 2 MiB, truncate oversized strings in `result` first, then in `arguments` if still over 2 MiB, and set `logTruncated: true`.

## 4. Storage, 200 MiB Rotation, Lifecycle & VPS Mounts

- **Entrypoint-only initialization & validation:**
  - Initialize the usage logger only in server entrypoints (`mcp-http.mjs` and `mcp.mjs`), not inside `openMcpRuntime` (which non-server CLIs like `semantic-index.mjs` and `scripts/check-semantic.mjs` also call).
  - `JOPLIN_MCP_USAGE_LOG`: optional absolute non-symlink path to the active JSONL file (unset = disabled). Invalid values fail closed at startup with `invalid_mcp_configuration`.
  - `JOPLIN_MCP_USAGE_LOG_MAX_BYTES`: optional positive safe integer (`>= 4096`), default **`209715200` (200 MiB)** split across **4 files of 50 MiB**. Invalid values fail closed at startup.
  - Emit a separate one-time stderr event `{"event":"mcp_usage_log_configured","enabled":true,"maxBytes":209715200}` when enabled, leaving the existing `mcp_startup_settings` JSON shape untouched for existing tests and fleet supervisors.
  - Note: local concurrent `stdio` processes sharing one file path are unsupported (single-writer assumption; production runs a single HTTP MCP process).
- **Rotation & fault isolation:**
  - Active file `<path>` plus numbered archives `<path>.1`, `<path>.2`, `<path>.3` (all mode `0600`), rotated pre-write under a single serialized async queue (`rm .3`, `.2 -> .3`, `.1 -> .2`, `active -> .1`, append `active`, matching `packages/app-cli/app/headless/diagnostics.ts`).
  - Bound the in-memory queue of already-serialized lines (max 256 entries or 32 MiB). On overflow or disk error (`ENOSPC`, `EACCES`, etc.), drop new records, increment a drop counter, and emit a rate-limited stderr warning without failing any MCP request.
  - In `http.mjs:close()`, flush pending usage-log writes **after** `Promise.allSettled([stopped, ...pending])` completes (within `shutdownMs = 5000`); likewise flush on `stdio.mjs` close.
- **Container, Quadlet, Ansible parity & DR updates:**
  - `extras/headless-service/deploy/Containerfile`: add `/data/telemetry` to `install -d -o node -g node -m 0700`.
  - `/Users/ming/Scripts/vps/joplin-headless-quadlet/remote.sh`: create `$DATA_DIR/telemetry` via `podman unshare mkdir -p -m 700 "$DATA_DIR/telemetry"`, `podman unshare chown 1000:1000 "$DATA_DIR/telemetry"`, and `podman unshare chmod 700 "$DATA_DIR/telemetry"`.
  - `/Users/ming/Scripts/vps/joplin-headless-quadlet/joplin-headless-mcp.container`: add `Volume=%h/.local/share/joplin-headless/telemetry:/data/telemetry:rw` and `Environment=JOPLIN_MCP_USAGE_LOG=/data/telemetry/mcp-usage.jsonl`.
  - `/Users/ming/Scripts/ansible/roles/joplin_headless/tasks/present.yml`: add `{{ joplin_headless_data_dir }}/telemetry` so `ansible/scripts/check_parity.py` stays green.
  - Update `/Users/ming/Scripts/vps/joplin-quadlet/docs/DISASTER-RECOVERY.md` (create `.../telemetry` on restore) and `/Users/ming/Scripts/vps/joplin-headless-quadlet/README.md` (runtime layout and inspection command).
  - Verified unaffected: `get_storage_summary` (walks only `/data/profile` and the 4 `personal.sqlite*` files) and Restic backups (`joplin-backup.sh` excludes `~/.local/share/joplin-headless/`).

## 5. Offline Analysis Script (`extras/headless-service/scripts/analyze-mcp-usage.mjs`)

Zero-dependency Node CLI that reads rotated archives in chronological order (`.3 -> .2 -> .1 -> active`) and supports `--client`, `--tool`, `--since`, `--gap-sec` (default `60`), `--episodes`, and `--json`:

1. **Client & tool matrix:** Call counts, error counts/rates, p50/p95 `elapsedMs`, p50/p95 `responseBytes`, and **unused tools** derived from the latest logged `tools/list` `toolNames` (falling back to catalog definitions if no `tools/list` appears in the window).
2. **Failure & unknown-tool hotspots:** Grouped by `(client, tool, error.layer, error.code, error.message)` including unknown/disabled tools agents tried to call.
3. **Retry & friction detector** (within an episode: same `oauthClientId || client.key`, calls within `--gap-sec`; disambiguate colliding names with a short `oauthClientId` suffix):
   - **Direct retries:** Any failed tool call followed by the same tool, reporting changed argument keys/values and whether the retry succeeded.
   - **Edit recovery loops:** Any failed `update_note` (`note_conflict`, `note_patch_*`, `replace_text_*`, `validation_error`) -> `read_note` -> `update_note` on the same note ID.
   - **Search-miss fallbacks:** Zero-result `search_notes` or `semantic_search_notes` followed by `grep_notes`, another search, or `list_notes`.
   - **Slicing & pagination loops:** Repeated `read_note` on the same `id` with advancing `offset` or `start_line`/`end_line`, plus multi-page `list_notes`, `search_notes`, `grep_notes`, `list_revisions`, `list_trash`, `list_conflicts`, and `list_attachment_notes`.
   - Offline derivation covers all 6 collection keys (`items`, `results`, `notebooks`, `tags`, `attachments`, `outline`), `hasMore` vs `has_more` (including nested `read_conflict`), and result `truncated` vs `logTruncated`.
4. **Episode export & VPS inspection:** Outputs compact episode transcripts (full args/errors on friction episodes) for direct review or AI analysis. Because host files under `~/.local/share/joplin-headless/telemetry` are owned by rootless mapped UID `1000`, run directly inside the container:
   ```sh
   ssh vps-husg1 'podman exec joplin-headless-mcp node /app/extras/headless-service/scripts/analyze-mcp-usage.mjs /data/telemetry/mcp-usage.jsonl'
   ```

## 6. Verification & Rollout

- **Tests:**
  - `extras/cloudflare-mcp-worker`: unit + `test:worker` coverage for `x-mcp-oauth-client-id`, percent-encoded non-ASCII `x-mcp-oauth-client-name`, explicit `null` `props.clientName` on new grants, `try/catch` + negative-cached `lookupClient` fallback on legacy grants, header sanitization/anti-spoofing, and `user-agent` forwarding.
  - `extras/headless-service`: unit + HTTP/stdio transport tests covering single-boundary logging, pre-session HTTP rejections, `content[0].text` tool error extraction, full-body capture, 2 MiB `result`-then-`arguments` synchronous truncation, `download_url` fail-closed redaction, `tools/list` + `serverInfo.icons` + multi-block binary omission, 4-file rotation, queue overflow / disk error isolation, post-drain shutdown flush, stateful stdio `clientInfo`, and `analyze-mcp-usage.mjs` episode/retry detection.
  - `/Users/ming/Scripts`: run `python3 /Users/ming/Scripts/ansible/scripts/check_parity.py`.
- **Deploy order:**
  1. Deploy `extras/cloudflare-mcp-worker` (`npm run deploy`; backward-compatible with current sidecar).
  2. Build and verify `joplin-headless` Linux image (`Containerfile` + packaged SQLCipher native tests), then deploy with `/Users/ming/Scripts/vps/joplin-headless-quadlet/deploy.sh`.
