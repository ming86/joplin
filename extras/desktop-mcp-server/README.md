# Joplin Desktop HTTP MCP Server

Standalone HTTP Model Context Protocol (MCP) server for an unmodified, standard **Joplin Desktop** instance.

It speaks to Desktop's built-in Web Clipper Data API (`127.0.0.1:41184..41194`) and optionally proxies Desktop's built-in `POST /mcp` endpoint for semantic search. It requires no Joplin fork patches, no direct SQLite access, and no native addons.

## Requirements

- **Node.js `>= 22.12`** (ESM-only, single runtime dependency: `markdown-it`)
- **Joplin Desktop** running with **Web Clipper enabled** (Tools -> Options -> Web Clipper) and a non-empty authorization token configured
  - Keep Desktop unlocked (E2EE master keys loaded) while serving requests.
  - Note: if you manually clear Desktop's `api.token` setting to empty, Desktop disables Web Clipper authentication. Always keep a non-empty Desktop token.
- *(Optional)* **Joplin Desktop built-in MCP + AI semantic indexing** enabled if you want `semantic_search_notes` exposed automatically.

## Quickstart

Install dependencies:

```sh
cd extras/desktop-mcp-server
npm install
```

### 1. Localhost zero-config pass-through (default, read-only)

Start the server without storing any tokens on disk:

```sh
node ./src/cli.mjs
```

- Listens on `http://127.0.0.1:41191` (`POST /mcp`, `GET /healthz`, `GET /readyz`).
- Auto-discovers Joplin Desktop across ports `41184..41194` (automatically skipping its own listen port `41191`).
- Clients authenticate every `POST /mcp` request using Joplin Desktop's Web Clipper token via either `Authorization: Bearer <desktop-token>` or `?token=<desktop-token>`.
- Add `--allow-writes` (or `JOPLIN_MCP_ALLOW_WRITES=true`) to enable mutation tools.

### 2. Remote tunnel with a separate client bearer token

For remote MCP hosts (for example behind Cloudflare Tunnel or `extras/cloudflare-mcp-worker`), keep Desktop's raw token private by supplying both a Joplin token and a separate client bearer token via `0600` files:

```sh
chmod 600 ~/.config/joplin-desktop-mcp/joplin.token ~/.config/joplin-desktop-mcp/bearer.token

node ./src/cli.mjs \
  --port 41191 \
  --joplin-token-file ~/.config/joplin-desktop-mcp/joplin.token \
  --bearer-token-file ~/.config/joplin-desktop-mcp/bearer.token \
  --allow-writes
```

Clients present only `--bearer-token` to `/mcp`; the server validates it in constant time and forwards `--joplin-token` to Desktop.

## CLI & Environment Reference

CLI flags take precedence over environment variables. Boolean environment variables accept only exact `true` or `false`.

| CLI Flag | Environment Variable | Default | Notes |
|---|---|---|---|
| `--host <host>` | `MCP_HOST` | `127.0.0.1` | Listener hostname or IP literal |
| `--port <port>` | `MCP_PORT` | `41191` | Listener TCP port (`0..65535`) |
| `--joplin-url <url>` | `JOPLIN_BASE_URL` | *(auto-discover)* | Optional explicit Desktop URL (`https:` or loopback `http:`) |
| `--allow-insecure-http` | `JOPLIN_ALLOW_INSECURE_HTTP` | `false` | Permit non-loopback `http://` for `--joplin-url` |
| `--joplin-token <tok>` | `JOPLIN_API_TOKEN` | *(pass-through)* | Fixed Desktop Web Clipper token |
| `--joplin-token-file <path>` | `JOPLIN_API_TOKEN_FILE` | *(pass-through)* | `0600` regular file (no symlinks/group/world bits) |
| `--bearer-token <tok>` | `MCP_BEARER_TOKEN` | *(none)* | Client token override; requires a Joplin token |
| `--bearer-token-file <path>` | `MCP_BEARER_TOKEN_FILE` | *(none)* | `0600` regular file; requires a Joplin token |
| `--allowed-origins <list>` | `MCP_ALLOWED_ORIGINS` | *(empty)* | Comma-separated exact `http(s)://host[:port]` origins |
| `--allow-writes` | `JOPLIN_MCP_ALLOW_WRITES` | `false` | Enable note, notebook, tag, and Trash mutations |
| `--allow-attachment-writes` / `--no-allow-attachment-writes` | `JOPLIN_MCP_ALLOW_ATTACHMENT_WRITES` | `true` | Enable/disable `create_attachment` and `update_attachment` when writes are enabled |
| `--timeout-ms <ms>` | `JOPLIN_TIMEOUT_MS` | `15000` | Desktop Data API timeout (`1000..120000`) |
| `-h`, `--help` | — | — | Print CLI help |

## HTTP Endpoints & Protocol

- `GET /healthz`: Unauthenticated liveness probe (`200 { "ok": true }`). Rejects any query string (`400`).
- `GET /readyz`: Unauthenticated Desktop readiness probe (`200 { "ready": true }` or `503 { "ready": false }`). Rejects any query string (`400`).
- `POST /mcp`: Stateless JSON-RPC 2.0 MCP transport supporting `2026-07-28` (`server/discover`, routing headers, complete-result envelopes), `2025-11-25`, and `2025-06-18`.
  - Strict `Host` and `Origin` allowlists, `Cache-Control: no-store`, 8 concurrent dispatch cap, `128 MiB` active payload cap, `256 MiB` retained `joplin-note-file://` export cap (15-minute TTL, isolated per token SHA-256 digest), and graceful 5-second drain on `SIGINT`/`SIGTERM`.

## Tool Catalog (Up to 27 Tools)

### Read-Only (13 base + 1 conditional)
- **Status & Discovery:** `get_status`, `list_notebooks` *(omits `note_count`)*, `list_tags`, `list_notes`
- **Search & Reading:** `search_notes`, `semantic_search_notes` *(exposed automatically when Desktop built-in MCP exposes it enabled)*, `grep_notes` *(literal + worker-isolated 30s-bounded regex)*, `read_note` *(inline, UTF-16/line slices, Markdown `outline`/`section`, `metadata`, or `joplin-note-file://` export)*
- **Trash, Conflicts & Attachments:** `list_trash`, `list_conflicts`, `read_conflict`, `list_note_attachments`, `list_attachment_notes`, `read_attachment` *(raster image blocks or embedded resources + `joplin-resource://`)*

### Write Tools (+11 with `--allow-writes`)
- **Notes:** `create_note`, `update_note` *(supports `body`, `body_file`, contextual `body_patch`, and `replace_text`, guarded by `base_fingerprint`)*
- **Organization & Trash:** `create_notebook`, `update_notebook`, `create_tag`, `rename_tag`, `manage_tags`, `move_note_to_trash`, `move_notebook_to_trash`, `restore_note`, `restore_notebook`

### Attachment Write Tools (+2 with `--allow-writes` and `--allow-attachment-writes`)
- `create_attachment`, `update_attachment` *(supports `content_base64` and HTTPS `content_file`)*

## Honest Desktop Tradeoffs

- **Best-effort `base_fingerprint` concurrency:** `update_note` checks a deterministic SHA-256 `v1:` fingerprint against Desktop before writing. Because stock Desktop's `PUT /notes/:id` has no atomic SQLite lock or `If-Match`, a simultaneous edit in the Desktop editor or background sync between `GET` and `PUT` can still race. Desktop also creates note revisions asynchronously (default every 10 minutes, if enabled).
- **Omitted headless-only tools:** `list_revisions`, `read_note_revision`, `compare_note_revisions`, and `get_storage_summary` are omitted because stock Desktop's HTTP API cannot faithfully or scalably back them.
- **Semantic search caveats:** `search_notes` relies on Desktop `GET /search`, which automatically blends semantic hits on plain free-text queries when Desktop AI indexing is enabled. `semantic_search_notes` proxies to Desktop `POST /mcp` and post-filters returned notes against live eligibility; Desktop cannot report whether AI indexing is complete, so unindexed vaults may return empty results (and the first call may trigger Desktop's local embedding model download).
- **Attachment updates & references:** Changing an attachment's effective disk extension requires supplying replacement bytes (metadata-only extension changes are rejected to avoid `ENOENT`), and replacing bytes with a new extension may leave `<id>.<oldExt>` on Desktop's disk. `list_attachment_notes` reflects Desktop's asynchronous `note_resources` index.

## Testing & Live Smoke Check

Run the offline unit and HTTP integration test suite (no running Desktop required):

```sh
npm test
```

Run the disposable live smoke test against a running Joplin Desktop instance (creates and permanently removes only its own synthetic temporary notebook/items):

```sh
node ./scripts/smoke-desktop.mjs --confirm-live --token "$JOPLIN_API_TOKEN"
```
