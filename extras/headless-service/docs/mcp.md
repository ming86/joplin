# Account-bound MCP adapter

The MCP adapter exposes account-bound tools and short-lived file resources over stdio and stateless HTTP. It imports the account interface rather than Joplin internals and needs no third-party MCP package.

The server identifies itself as **Joplin MCP** (`joplin-headless`, version `0.3.0`) with a concise server description. It advertises the bundled 256×256 PNG icon on legacy `initialize` and modern `server/discover` replies, while omitting the embedded PNG from per-request modern `_meta["io.modelcontextprotocol/serverInfo"]` on `tools/list`, `resources/list`, `resources/read`, and `tools/call`. Both legacy `initialize` and modern `server/discover` return dynamic `instructions` tailored to `allowWrites`, `allowAttachmentWrites`, and whether semantic search is enabled, centralizing shared untrusted-data, optimistic-locking, and search-routing guidance.

This section describes the stdio transport. Stdio remains available; the stateless HTTP transport is documented below.

## Run

Start the encrypted headless core using its existing profile, DB key and API token. Run this adapter in a network namespace where that private API is reachable. It does not start or stop the core and does not need the database key or E2EE password.

Copy `scripts/mcp.example.json` to an absolute local configuration path and change its account ID, API base URL and token-file path. The example is:

```json
{
  "accountId": "personal",
  "baseUrl": "http://127.0.0.1:41190",
  "apiTokenFile": "/run/secrets/joplin-personal-api-token",
  "allowWrites": false
}
```

`apiTokenFile` must be an absolute path to a regular file readable by the process with no group/other permissions, for example mode `0600`. It contains the existing API token with an optional trailing newline. Supply it from an appropriate runtime secret source; a permission-protected plaintext file is not itself encryption. Keep it outside published artifacts/backups. The JSON contains no raw token and need not be encrypted. Optional settings: `timeoutMs` (default 10,000, up to 120,000), `allowInsecureHttp` for an HTTP endpoint where plaintext transport is acceptable, `defaultNotebookId` (retained by the shared account configuration; the MCP `create_note` tool still requires an explicit notebook destination), and `semanticDatabasePath`/`semanticKeyRef` for the separate semantic store. The `semantic` block enables and configures that optional runtime; `semanticKeyRef` identifies the key reference, while `semantic.keyFile` supplies the separate database key. See [semantic.md](semantic.md) for setup. The runtime does not use the core Joplin database or its database/E2EE keys.

```sh
node /absolute/repo/extras/headless-service/mcp.mjs /absolute/private/mcp.json
```

The process waits for MCP input. There is no ordinary startup banner on stdout: stdout is the JSON-RPC channel. Unexpected operation failures produce structured JSON diagnostics on stderr. Each record identifies the tool or operation and, when available, the backend method, path, request stage, elapsed milliseconds, HTTP status, timeout and sanitized error details. Regex timeouts, capacity rejections and unexpected regex worker failures are logged with safe operation, stage, byte/count and limit fields where relevant. Diagnostics exclude regex patterns, note text and titles, credentials, query strings, file URLs and raw worker messages. Expected validation failures, stale-revision conflicts and cancellations do not create error logs. Public error responses retain their existing codes and do not expose internal exception details. It needs Node 22.12 or newer. With the optional semantic runtime disabled, no SQLCipher addon is needed in the adapter process; enabling it requires a configured compatible SQLCipher binding and separate semantic database key. The separately running core still needs its native environment.

For the rootless Podman deployment, inspect these diagnostics with `ssh vps-example podman logs --timestamps --since 15m joplin-headless-mcp`. Core logs are separate: `ssh vps-example podman logs --timestamps --since 15m joplin-headless-core`. The MCP adapter records backend failures at the handling boundary rather than at every wrapper, so an exception passing through multiple layers produces one diagnostic. An error response without a corresponding core log can still represent a failed connection or response read in the adapter.

For a focused grep performance check, start the adapter with `NODE_DEBUG=joplin-headless`. It writes one aggregate scan summary to stderr with body-page, explicit-read and revision-read counts, stage timings and returned-row counts. Set the same environment variable on the separate native core process to record search, metadata resolution, page hydration, revision-lock wait/hold times and guarded-save timing on its stderr. This opt-in stream leaves the core's broader upstream logger disabled and omits patterns and note content. It applies to a directly launched core, including the core container; the fleet launcher does not forward `NODE_DEBUG` to its children. Enable debug output only while investigating; ordinary error diagnostics remain available without it.

In a host that accepts stdio command/arguments, configure that command directly. For Codex CLI, the documented form is:

```sh
codex mcp add joplin-headless -- \
  node /absolute/repo/extras/headless-service/mcp.mjs /absolute/private/mcp.json
```

Then inspect `/mcp` in Codex and ask it to list notebooks, search for a known synthetic note and read it. This is an example command; Codex was not installed or exercised in the sandbox. If the API is accessible only inside a container, run the adapter there (for example with `docker exec -i`, **without** a pseudo-TTY), or use an already protected route. Do not publish the raw Data API to solve networking. No Docker command was run here.

## Tools

| Tool | Behavior |
| --- | --- |
| `get_status` | Internal account ID, Joplin account email and semantic index state, plus the core process's current sync activity, latest sync report, and decryption worker state. `accountEmail` comes from the authenticated Joplin Server or Joplin Cloud user profile, including when signing in with an app ID and app password. It is null for unsupported sync targets or an unavailable profile email. Profile lookup failures return a status error. `accountId` is the local account binding, such as `personal`. Sync details include pending work, report timestamps, available operation/fetch counters, and an error count. Decryption details include the last-reported worker batch while active, whether a master key is missing, and the count of disabled records. A new decryption run may still show the previous batch until fresh progress arrives. |
| `list_notebooks` | Returns the complete readable notebook list with note counts in `notebooks`. Takes no arguments. Counts use one grouped SQL query in the core rather than paging through every note. |
| `list_notes` | Paged readable notes with previews and `body_length` in UTF-16 code units. Optionally filter by `notebook_id`. Continue while `hasMore` is true even if a page is empty. |
| `search_notes` | Joplin query syntax, including `notebook:`, `tag:`, `title:`, `body:`, `any:`, `type:`, `iscompleted:`, `created:`, `updated:`, `due:`, `sourceurl:`, and `resource:` filters. Combine filters with spaces and prefix a filter with `-` to negate it. Returns a snippet window up to 240 characters around the first non-filter keyword; ellipses mark omitted text. When a positive non-filter keyword occurs in a returned Markdown body, `section` and `section_heading` identify its deepest enclosing section. Both fields are absent when no such source match or resolvable section exists. Use `mode: "keyword"` (default) for Joplin syntax. With semantic search enabled, `mode: "hybrid"` accepts free text and an optional `notebook_id`. Keyword queries use `notebook:"Work"` instead. |
| `semantic_search_notes` | Read-only free-text search by meaning. Supply a required `query`, optionally one `notebook_id` or `tag_id`, and `relevance` (`strict`, `normal`, or `loose`, default `normal`). Returns ranked matching chunks with `note_id`, `title`, `notebook_id`, `chunk_index`, full `chunk_text`, and a similarity `score` rounded to three decimals. A note can contribute multiple rows. Use `read_note` for full note context. An unavailable runtime or provider returns an MCP tool error with the service error code. |
| `grep_notes` | Search exact source lines in current readable note bodies, with literal matching by default or an explicit JavaScript regular expression. Select notes, notebooks or both; return line numbers, optional context and the native revision of the searched snapshot. See the source-line workflow below. |
| `read_note` | `output` selects `inline` (the default), `file`, or `metadata`. Inline output returns the body and note metadata including `notebook_id`, `notebook_title`, `tags`, `is_todo`, `todo_completed`, `todo_due`, `source`, `source_application`, `source_url`, `created_time`, `updated_time`, `body_length`, `body_offset`, `body_returned_chars`, `has_more`, and native `revision_id`. `todo_due` is a number of Unix epoch milliseconds, with `0` meaning no due time. The `source`, `source_application`, and `source_url` fields are strings. These fields are included in inline, file, and metadata output. Reading captures the current native history snapshot when it has not already been recorded. `offset` uses UTF-16 code units. Omitted or `0` `max_chars` returns the full remaining body; a positive value requests a chunk. All four modes include `todo_completed_time` in Unix milliseconds, or 0 when incomplete. Surrogate pairs are kept intact. Metadata output returns no body, file descriptor, or embedded file resource; it returns the current native revision and note metadata, plus `body_length` in UTF-16 code units, `body_size_bytes` as the exact UTF-8 byte count, and `body_sha256` as the SHA-256 of the exact UTF-8 body. File output returns the complete body as UTF-8 Markdown or HTML: the result keeps the matching native `revision_id` and note metadata, adds a file descriptor, and returns the bytes only as an embedded MCP resource. Markdown navigation adds `outline: true` for structured heading ranges and `section` for a positional path or unique exact normalized heading. See the section workflow below. `metadata` and `file` output cannot be combined with navigation or any character/line selector. |
| `create_note` | Only with `allowWrites: true`: creates a Markdown note with an optional body or `body_file` and to-do state. Optional `todo_due` is an integer number of Unix epoch milliseconds, and `0` means no due time. Optional `source_url` is a string; `""` clears it. Pass `notebook_id`; an existing notebook destination is required, so use `list_notebooks` to find one. `body_file` has the same `{download_url, file_id, mime_type?, file_name?}` object and OpenAI `openai/fileParams` metadata as `update_note`; it is exclusive with `body`. The server completes the strict UTF-8 HTTPS download before creating the note. No per-file body cap is defined; the process payload allowances below still apply, and core Joplin validation still applies. The result contains `id`, `title`, `notebook_id`, `updated_time`, `revision_id`, and all four measurements of the committed body. The returned native `revision_id` can immediately serve as `base_revision_id` for `update_note`. Measurements are included when the body is omitted or empty, and the body itself is never returned. |
| `update_note` | Only with `allowWrites: true`: requires `id` and the native `base_revision_id` returned by `read_note`, `grep_notes`, `create_note`, or an earlier `update_note`, then updates supplied fields on an eligible note. `is_todo` converts the same note in place, preserving its ID and body. A real type change clears the previous `todo_due` and `todo_completed`; any values explicitly supplied in the same update apply after that reset. `todo_due` accepts Unix epoch milliseconds, with `0` clearing the due time. `source_url` accepts a string, with `""` clearing it. `source` and `source_application` are read-only provenance fields. Supplying multiple body modes returns `note_body_mode_conflict` before any download or write. For body edits, use `replace_text` for one exact snippet that occurs once, `body_patch` for localized contextual line edits, `body` for a small complete replacement, or `body_file` for large or full-file rewrites. `body_patch` uses bare `@@` hunks with a space prefix for unchanged lines, `-` for removed lines and `+` for added lines; each source sequence must match exactly once in the original body, and hunks must be source-ordered and nonoverlapping. Combine hunks that share context. A patch can accompany title, notebook or to-do metadata, but cannot combine with `body_file`, `body` or `replace_text`. Body edits preserve the existing Markdown or HTML format. A `body_file` roundtrip uses required `download_url` and `file_id`, with optional `mime_type` and `file_name`; it replaces the complete body, and title, notebook and to-do metadata can accompany it. The tool advertises `body_file` through OpenAI's `openai/fileParams` metadata. The server fetches strict UTF-8 text over HTTPS from public destinations; no per-file body cap is defined, but the process payload allowances below still apply, and core Joplin validation still applies. The result keeps `id`, `updated_time`, `revision_id`, `previous_revision_id`, and `changed`, and adds all four measurements whenever `body`, `body_file`, `body_patch` or `replace_text` is supplied, including empty inputs and successful no-ops. Metadata-only updates omit every measurement. MCP intentionally omits Desktop's `append` and `prepend` parameters. Existing MCP calls that send either field, even an empty value or alongside another change, return `invalid_tool_arguments`; clients must refresh their tools after deployment. `body_length` counts UTF-16 code units; `body_size_bytes` counts exact UTF-8 bytes; `body_sha256` is lowercase SHA-256 hex over the UTF-8 body; `body_total_line_count` counts CRLF, LF and lone CR as one break each, adds a final empty line after a trailing break, and counts an empty body as one line. The measurements describe the saved native snapshot associated with `revision_id`, and the body is never returned. |
| `delete_note` | Only with `allowWrites: true`: moves an eligible note to Trash. |
| `list_trash` | Pages through deleted notes and notebooks, including conflict copies and locked items. Returns metadata only; Joplin masks encrypted titles. Results identify the item type, original parent and deletion/update times. |
| `restore_note` | Only with writes enabled: restores a trashed note to its original notebook when available, or to the root when that notebook is missing or still trashed. Returns its ID and resulting parent ID, without the body. |
| `restore_notebook` | Only with writes enabled: restores a trashed notebook and its deleted descendant notebooks and notes. Uses its original parent when available, or the root when that parent is missing or still trashed. Returns its ID and resulting parent ID. |
| `create_notebook` | Only with `allowWrites: true`: creates a notebook, optionally under a readable parent notebook. Preserves the supplied title, including surrounding spaces, while rejecting blank titles. |
| `list_tags` | Lists readable tag IDs and titles, including tags with no attached notes so standalone tags remain discoverable. |
| `manage_tags` | Only with `allowWrites: true`: adds or removes tag titles on an eligible note using Joplin's native title lookup; adding a missing title creates that tag. |
| `list_revisions` | Lists retained native revisions across the account or selected notes/current notebooks, newest first. Supports descendants, native timestamp bounds and one combined page; returns revision identities and current note metadata without bodies or creating snapshots. See the native history workflow below. |
| `read_note_revision` | `output` selects `inline` (the default), `file`, or `metadata`. Inline output reconstructs the selected native revision's title, body and tracked metadata, with optional UTF-16-safe chunks. File output returns a descriptor and an embedded UTF-8 resource for the complete historical body; the result identifies the native revision, its capture time, title and metadata. Metadata output returns those same revision details without the body, descriptor or resource, plus `body_length` in UTF-16 code units, `body_size_bytes` as the exact UTF-8 byte count, and `body_sha256` as the SHA-256 of the exact UTF-8 body. `file` and `metadata` reject `offset` and `max_chars`. Retained history can be read after the live note is deleted. A historical revision is not automatically a valid edit base; call `read_note` for the current note before `update_note`. |
| `compare_note_revisions` | `output` selects `inline` (the default) or `file`. Inline output returns title/body diffs and structured metadata changes between native revision IDs. File output returns a `.diff` file descriptor and embedded resource containing the exact title and body patch strings in labeled sections; `metadata_changes`, both revision IDs, and `from_body_total_line_count`/`to_body_total_line_count` remain inline, while the patch strings are omitted from ordinary JSON. Omit `to_revision_id` to capture and compare with the current live note; the response includes that snapshot's native revision ID. Explicit endpoints also work for retained history after deletion. |
| `list_conflicts` | Pages through active, readable conflict copies in this headless profile, with their original-note links and timestamps. Copies are eligible for synchronization when `conflict_original_id` is nonempty and `share_id` is empty. See [Conflict inspection](#conflict-inspection). |
| `read_conflict` | `output` selects `inline` (the default), `file`, or `metadata` for both sides. Each available side keeps its `id` and status. Inline output includes its content; file output adds a `note.file` descriptor and embedded resource for each available body; metadata output includes `body_length` in UTF-16 code units, `body_size_bytes` as the exact UTF-8 byte count, and `body_sha256` as the SHA-256 of the exact UTF-8 body on each side's `note`, without exporting its body. Unavailable sides keep their existing status and have no fabricated revision or file. Reading does not capture native revisions. Optional `offset` and `max_chars` apply to each readable side with independent body continuation metadata; non-inline output rejects them. The original remains a read of its current content, not a frozen conflict-time snapshot. Before editing either side, call `read_note` to obtain the target's current native revision for `base_revision_id`. |
| `update_notebook` | Only with writes enabled: renames a notebook or moves it under `parent_id`; `null` moves it to the root. Uses Joplin's native nesting rules. |
| `delete_notebook` | Only with writes enabled: moves a notebook subtree and its notes to Trash. |
| `create_tag` | Only with writes enabled: creates a standalone tag. |
| `rename_tag` | Only with writes enabled: renames a readable tag by ID. |
| `list_note_attachments` | Lists unlocked attachments with readable metadata, including files awaiting download or decryption. Listing does not download files. |
| `list_attachment_notes` | Pages through notes whose current saved bodies reference an attachment ID. Includes trashed notes and conflict copies, with `deleted_time` and `is_conflict` flags; excludes encrypted and locked notes. Returns metadata only, with one row per matching note. Uses Joplin's native link parser on saved bodies instead of the asynchronously updated attachment-reference index. It does not download attachment bytes or require the resource to exist locally. |
| `read_attachment` | Fetches the requested file on demand and waits for decryption when needed. Returns metadata and a readable resource URI. PNG, JPEG, WebP and GIF files use a native MCP image block. SVG and other files use an embedded resource. |
| `create_attachment` | Only when JSON `allowWrites` is true and attachment writes are enabled: uploads either `content_base64` or `content_file` as a standalone resource and returns its existing compact metadata result. `content_file` uses the same `{download_url, file_id, mime_type?, file_name?}` object and OpenAI `openai/fileParams` metadata as `update_note`. The server preserves downloaded bytes exactly without UTF-8 decoding. The inputs are exclusive; creation requires an explicit filename and one byte source. Existing explicit filename, title and MIME type arguments remain supported. Insert the returned Markdown link with a separate revision-checked `update_note`. |
| `update_attachment` | Only when JSON `allowWrites` is true and attachment writes are enabled: keeps the existing filename, title and MIME type arguments and can rename metadata, replace bytes with `content_base64` or `content_file`, or update metadata alone. `content_file` uses the same file object and OpenAI `openai/fileParams` metadata as `update_note`; it preserves downloaded bytes exactly without UTF-8 decoding and is exclusive with `content_base64`. The existing compact metadata result is unchanged. Note revisions do not retain previous attachment bytes. |

`observedAt` and `serviceStartedAt` are Unix epoch milliseconds. The report is kept in memory and resets when the process restarts; `sync.running` reports live activity, while `report.state` can lag. Decryption batch indices are zero-based. While the worker is started, `batch` is the last-reported batch and may still describe the previous run until fresh progress arrives.

`sync.kind` identifies the current scheduler request: `poll` checks for remote changes, `upload` processes local upload work, and `full` runs normal synchronization. It is null while the scheduler is idle. This covers authentication and preparation as well as native synchronization, so it can be set before `sync.running` becomes true. A poll that finds changes can continue through normal reconciliation while retaining its `poll` request kind.

`sync.lastPeriodicFullSync` is null until the first periodic full-sync request starts in this process. Thereafter it contains `startTime` and `completedTime` in Unix epoch milliseconds; `completedTime` is null while that request is active and records settlement after either success or failure. Polls, uploads and other full-sync requests leave this record intact. It resets on restart. These timestamps describe scheduler execution, not its outcome. The separate sync report describes the latest native run and may be replaced by a later poll. The scheduler keeps its two-minute wait after periodic completion; the configured deployment uses a twenty-second remote-check interval.

Only `get_status` returns the local `accountId` and authenticated profile `accountEmail` (null if unavailable). Other tools use the same bound account without a separate status lookup.

Root parents appear as `parent_id: null`. Omit `parent_id` or pass null to create a top-level notebook. Note destinations and notebook filters require a 32-character lowercase hexadecimal ID when supplied. To search all notebooks, omit the filter.

Use `list_revisions` with `note_ids: [id]` for a single note, including deleted notes. Inline reads of notes, revisions and conflicts use `next_offset` for the next absolute UTF-16 position, or null at the end.

`search_notes` returns note rows, with one row per matching note and the note's ID, title, notebook ID, update time, `body_length` in UTF-16 code units, and snippet. Pagination uses `hasMore`; there is no second `items` array. Hybrid searches also retain available score, provenance, semantic excerpt, and chunk metadata (chunk offsets use UTF-8 bytes) on each note row, along with execution status at the top level. The built-in keyword search returns `total` as the exact count of matching readable notes across all search pages, not the number on the returned page. The count scans note metadata and excludes encrypted, deleted, or locked notes. `semantic_search_notes` is a separate chunk-level result: it uses an ordinary free-text query rather than Joplin filters, returns the reconstructed full text for each matching chunk, and allows multiple chunks from one note. Its optional notebook and tag scopes are mutually exclusive and are applied before ranked results are selected. The `strict`, `normal`, and `loose` presets set model-specific similarity floors and result caps; see [semantic.md](semantic.md). If the dedicated search cannot run, it reports an error instead of an empty successful result. `search_notes` retains its existing semantic status and hybrid fallback behavior.

`list_trash` and `list_attachment_notes` default to 20 items per page, accept up to 100, and return `hasMore` only when another matching item exists. Trash restoration keeps the native item IDs and existing history; it does not rewrite a historical revision or require an edit-base revision. Read the restored note with `read_note` before an ordinary revision-checked edit. Attachment lookup parses current bodies in bounded batches and stops after finding the page plus one match; later pages rescan earlier bodies. This avoids stale index results without introducing another index. Lists are not transactional snapshots of concurrent edits.

Create and update acknowledgements omit the note body and the former `saved`/`synchronization` fields. Both identify the committed native `revision_id`; a create result's `revision_id` can be used as the next `update_note` base revision. Create always includes all four saved-body measurements. Update includes the same measurements for every supplied body operation and omits them for metadata-only changes. Use `read_note` with `output: metadata` to discover the current body's size or identify its exact content by hash without returning the body. After a complete file update, compare the local input file's exact UTF-8 byte count and SHA-256 with the acknowledgement to check the saved content. For optional export verification, use `read_note` with `output: file` and compare its descriptor's existing `size` and `sha256`; neither step requires returning the full body inline. For large bodies, use `output: file` to handle the exported body as a file/resource instead of inline text; use `body_file` to submit a complete rewrite from a local file. There is no automatic numeric threshold for choosing inline or file output. Use `get_status` to inspect sync activity.

With semantic search available, the catalog contains 17 read-only tools, 28 tools with note and notebook writes but attachment writes disabled, or 30 with all writes enabled. Without semantic search these counts are 16, 27 and 29 respectively. JSON `allowWrites` enables writes. Set `JOPLIN_MCP_ALLOW_ATTACHMENT_WRITES=false` to hide attachment writes. Current-note reads and comparisons may capture native revision history without changing note content; `read_note` treat transport or response-validation failures as read errors rather than `write_outcome_unknown`. The Desktop `read_image` resource tool is not included. `semantic_search_notes` accepts a free-text `query`, an optional `notebook_id` or `tag_id` scope, and a `relevance` preset. When the semantic runtime is available, it returns up to 5 ranked chunks for `strict`, 10 for the default `normal`, or 20 for `loose`. Chunk results do not paginate. Note list/search default to 20 notes and accept up to 100 per page. `list_revisions` defaults to 20 revisions and accepts positive safe-integer `page` and `limit` up to `10,000,000` (guaranteeing pagination arithmetic never overflows). `list_notes` previews contain up to 320 UTF-16 code units. Tool strings and tag arrays have no schema-level size caps; their data still uses the process-wide payload allowances below. Writes remain subject to Joplin's model validation. Metadata-only updates leave the body untouched; body edits use the existing note's format without conversion. There is no standalone export tool, shell, filesystem, arbitrary-URL, plugin or administrative tool.

File output from `read_note` is an immutable UTF-8 snapshot of the same native revision returned in its metadata. Its descriptor includes a filename, MIME type, byte size as `size`, SHA-256 as `sha256`, and expiry time. Historical revision bodies, revision comparison patches and available conflict-side bodies use the same account-bound export store, authorization and lifetime. Embedded resources carry the bytes; ordinary text and `structuredContent` do not repeat file contents or Base64. Exported `joplin-note-file://` URIs can be listed with `resources/list` and read with authenticated `resources/read`, and `joplin-resource://<id>/<filename>` attachment URIs emitted by `read_attachment` can also be read directly via `resources/read`. Exports remain in account/server memory for 15 minutes, then expire; a process restart or server shutdown also removes them, so export the content again to get a new URI. Metadata outputs include exact body measurements without creating an export.

`body_total_line_count` describes the complete stored body in every `read_note`, `read_note_revision` and available `read_conflict` side, including when inline output returns only a chunk. `create_note` and every body-mode `update_note` acknowledgment measure the saved body associated with the returned native revision. Revision comparisons use `from_body_total_line_count` and `to_body_total_line_count` for the complete comparison endpoints in both output modes; these count note lines, not diff lines. Each CRLF, LF or lone CR is one line break, and the count is the number of breaks plus one. An empty body therefore has one line, and a trailing break adds a final empty line. Visual line wrapping does not affect the count.

File input depends on host support for the OpenAI `openai/fileParams` metadata. The live ChatGPT connector has accepted local files for `update_note.body_file`, `create_note.body_file`, and both attachment content-file operations; it sends a `download_url` and `file_id` object rather than a local path. The server fetches the supplied file object over HTTPS. Refresh the connection's tool catalog after schema changes so it picks up the current file-input declarations. These checks show how the tested ChatGPT connection handles file input; they do not test every MCP host.

A live ChatGPT connector test round-tripped an earlier connector-only Markdown workflow at about 2 MiB: import a generated local file with `update_note.body_file`, materialize it with `read_note` and `output: file`, make a local marker edit, reimport with a revision check, then export the final note. Byte sizes and SHA-256 values matched the expected file contents, and every checked file had zero U+FFFD replacement characters. Update acknowledgements remained compact and omitted the body. That earlier run predates `read_note`'s `metadata` output, its body measurement fields, the measurement fields in file-mode update acknowledgements, all six later additions, and the capacity accounting below, so it did not test those newer contracts. A later deployed ChatGPT run tested `read_note` metadata/file output, historical revision metadata/file output, comparison file output, `create_note.body_file`, and `create_attachment`/`update_attachment.content_file` while attachment writes were enabled. Binary attachment create/read/update round-tripped exactly 4,104 bytes covering all 256 byte values. The live `read_conflict` branch remains untested because the profile had no conflicts; local two-sided tests pass. The tested ChatGPT connection's catalog was refreshed after the file-input schema change.

### File and payload capacity

Each MCP process tracks a shared 128 MiB allowance for active logical payload bytes across its HTTP, stdio and fleet socket paths. It covers request bodies, unfinished stdio frames, file downloads, attachment bytes, and encoded file responses while the process holds them. The process reserves bytes as chunks arrive; it counts unfinished stdio frames before parsing them. This is an aggregate process allowance, not a per-request or per-file size limit. Separate MCP processes do not share this accounting. Ordinary inline note bodies and grep results are not separately charged as responses; their materialization still requires runtime memory headroom.

Retained file exports use a separate 256 MiB allowance per MCP process. An issued export URI stays available for its fixed 15-minute lifetime. If a new export cannot fit, the service rejects that export and keeps existing URIs until expiry; it does not evict them to make room. A temporary capacity failure while reading an existing export does not make the resource expired or missing.

Capacity failures return `resource_capacity_exceeded`. Its safe message distinguishes a payload that cannot fit by itself from current process occupancy that prevents the operation. A rejected file input is discarded before a native note or attachment write starts. There is no LLM-oriented character cap or per-file size promise. The approximately 2 MiB file workflow above remains the documented reference, but its test predates these capacity changes and does not establish how much additional data will fit. Larger payloads may fail as memory representations overlap. These allowances count logical owned bytes, not process RSS: strings, buffers, Base64, serialization, worker transfers and native copies can coexist, so an allowance does not guarantee that one payload of the same size will fit or cap total memory use. Operators should configure native container or pod memory controls for their deployment; these application allowances do not set an RSS limit.

#### Attachment access in connected clients

With `sync.resourceDownloadMode=manual`, reading an attachment can download that file into the headless profile. Joplin's resource fetcher and decryption worker prepare the local copy for subsequent reads. A listed attachment with `encryption_blob_encrypted=1` has readable metadata but still needs file decryption. Locked resources and encrypted metadata remain inaccessible.

Check file preparation and image delivery separately. A change from `encryption_blob_encrypted=1` to `0` confirms local decryption. Visual inspection also requires the client to expose the MCP image block to the model or retrieve the bytes through `resources/read`. A `joplin-resource://` URI requires an MCP resource reader.

In the 2026-12-13 production checks, ChatGPT displayed a PNG that Gemini had successfully requested and decrypted. The tested Gemini connection exposed only serialized metadata, including the URI, and offered no resource-reading operation. Its raw MCP response was inaccessible. [Client acceptance results](plans/mcp-tool-surface-refresh-plan.md#on-demand-attachment-release-and-client-acceptance-2026-12-13)

The core waits up to 30 seconds for the requested file. The adapter allows at least 35 seconds for that preparation request, or the configured `timeoutMs` if longer. Caller cancellation still applies. The file transfer uses the ordinary configured timeout. If preparation times out, the native download can finish in the background and a later read can use the local copy.

Attachment creation and updates use fixed native headless actions. Joplin derives the resource path from the final filename extension and MIME type; filename or MIME changes keep the existing bytes accessible, including extensionless files. Replacing bytes follows Joplin's resource update lifecycle. These operations do not retain earlier attachment bytes.

#### Container resource limits

When core and MCP containers share a Podman pod, apply native resource limits to their shared pod cgroup so either role can use available headroom within one aggregate budget. A hard CPU quota can throttle the pod and lengthen synchronization, indexing and requests even when the host is otherwise idle; it does not pin processes to a CPU or require changing their scheduling weight. Keep deployment-specific values in operator configuration and verify the effective parent cgroup and both containers' membership after deployment.

### Write semantics and response envelopes

The MCP `create_note` path stores the supplied Markdown body as note text and creates its first native revision in the same native save, avoiding the Data API's media-extracting note-creation route. A `body_file` is fully downloaded and validated as UTF-8 before creation begins. If a response cannot establish whether native creation committed, the result is `write_outcome_unknown`; the adapter does not retry automatically.

When Joplin confirms that model validation rejected a save, MCP returns `validation_error` with a safe validation message and `outcomeUnknown: false`. This applies to updates and native note creation. If the connection fails after a write may have committed, MCP reports `write_outcome_unknown` and does not retry automatically.

On success (`isError: false`), the server returns JSON in both MCP text content and `structuredContent`. On tool errors (`isError: true`), the server returns the structured `{ error: { code, message?, outcomeUnknown?, action? } }` JSON payload in `content[0].text` and omits `structuredContent`. Every registered tool publishes a human-readable `title`, MCP `annotations`, and a flat `outputSchema` describing its success result shape. The `read_attachment` and file-mode `read_note` outputs describe their metadata in JSON; file bytes are returned in a separate image or resource block without duplicating Base64 in that metadata. Tool input rejects extra fields, including `accountId`, `baseUrl`, `token` and arbitrary Joplin properties, returning field-specific diagnostics in `invalid_tool_arguments`. No tool changes which account is bound. Annotations describe reads/writes (`openWorldHint: true` on `create_note`, `update_note`, `create_attachment`, and `update_attachment` because of HTTPS `body_file`/`content_file` downloads; `idempotentHint: true` on `update_notebook`, `rename_tag`, and `manage_tags`; `idempotentHint: false` on `delete_note`, `delete_notebook`, `restore_note`, and `restore_notebook`) but are hints, not the permission boundary.

## Searching and reading source lines

For Markdown navigation, call `read_note` with `outline: true`. The result returns complete-note metadata and an `outline` array, without body text or body paging fields. Each entry contains `path`, `heading`, `level`, `start_offset`, `end_offset`, `start_line`, and `end_line`. Offsets describe a half-open range in whole-source UTF-16 code units; line bounds are inclusive and 1-based. A heading's range includes its subsections and stops before the next heading of equal or higher level. A nonempty preamble before the first heading uses path `0`, heading `""`, and level `0`. A note with no headings returns an empty outline.

Pass `section` to read one of those paths, such as `"2.1"`, or a unique exact full heading after whitespace normalization and case-insensitive matching. Heading content retains its Markdown inline syntax. Partial and fuzzy heading matches are unavailable; a repeated heading returns `note_section_ambiguous` and requires its positional path. A missing path or heading returns `note_section_not_found`. Section output contains the selected source text and distinct `section_path`, `section_heading`, `section_start_offset`, and `section_end_offset` fields. The result preserves the source `revision_id`, complete `body_length`, and `body_total_line_count`. To get the complete body's byte size or hash, call `read_note` with `output: metadata` and omit `section`. The partial `body` is the selected slice, so do not submit it as a complete replacement body.

Section paging uses absolute source coordinates. An omitted `offset` starts at the section's start; an offset before or beyond the section clamps to its bounds. Omitted or zero `max_chars` returns the rest of that section. Paging keeps surrogate pairs intact: `body_offset` identifies the actual adjusted source start, `body_returned_chars` counts actual UTF-16 units, and `next_offset` is the absolute continuation position or `null` at the section end. `has_more` refers to the selected section. The full-body default remains unchanged and navigation adds no output cap.

`outline: true` and `section` are mutually exclusive. Outlines reject all character and line selectors, while section reads reject `start_line` and `end_line`. File and metadata output reject navigation and all body selectors; a file export always contains the complete source body. Outline and section navigation require Markdown; HTML notes retain ordinary inline, line, metadata and file reads and return `note_navigation_unsupported` for navigation.

A typical navigation and edit sequence is:

1. Call `search_notes` with a keyword. When a source match has a section, use its `section` path for context; filter-only queries and semantic-only rows provide no inferred section.
2. Call `read_note` with `outline: true` when you need the heading structure and exact source ranges.
3. Call `read_note` with `section`, optionally using absolute `offset` and `max_chars` to page within it. Each call reads an independent current native snapshot. If its `revision_id` differs from the outline's, refresh the outline before relying on a positional path because headings may have moved.
4. Apply a targeted `replace_text` or contextual `body_patch` with the section read's `revision_id` as `base_revision_id`. On `note_conflict`, read the current note and reconcile the edit. For a complete rewrite, export the complete file, edit it, and submit `body_file` with its matching native revision.

For example, `read_note({ id, outline: true })` can return a path `"1.2"`; `read_note({ id, section: "1.2" })` reads that section and its subsections. Neither call pins a later read or adds a read-time revision precondition. The existing edit guard protects the update. The sidecar does not expose the upstream batch `read_notes` tool.

Use `grep_notes` to find literal text or regular-expression matches in note bodies. Unlike `search_notes`, it scans the selected raw bodies rather than Joplin's keyword index and returns matching source lines rather than approximate snippets. Matching is per line, excludes its line separator, and returns one row per matching line even when the pattern occurs several times on that line. `mode` defaults to `literal`; `regex` uses JavaScript Unicode regular expressions. `case_sensitive` defaults to `true`. Patterns do not match across line boundaries. Invalid patterns retain the `invalid_grep_pattern` error. Regex matching runs in a worker with a cumulative 30-second budget across both matching passes and all selected notes. The timer runs from dispatching each worker job until its result returns, so worker setup, message transfer, and matching count toward the budget. The budget excludes time spent waiting for a worker slot or backend reads between jobs. Literal matching stays on its existing path. Exhaustion returns `regex_timeout` without partial results; cancellation remains `request_cancelled`, and an unexpected worker failure returns the safe `regex_worker_failed` error.

Select one or several notes with `note_ids`, one or several notebooks with `notebook_ids`, or omit both selectors to search all readable notes. Both selectors together form a union with duplicates removed. Explicit empty arrays select nothing. `include_descendants` defaults to `true` for notebook selection; set it to `false` to search only notes directly in those notebooks. Encrypted, locked and trashed notes are not searched.

Results are ordered by note ID and then line number. `page` and `limit` paginate matching lines, with the existing default of 20 and maximum of 100 rows per page. `hasMore` is true only when another matching line exists. Later pages rescan current notes; pagination does not freeze the whole collection across requests. Each returned row's `revision_id` belongs to the exact native body used for its match and context.

`text` contains the complete matching line by default. `context_before` and `context_after` request neighboring source lines. Optional `max_line_chars` requests a prefix preview in UTF-16 code units for matching and context lines, preserving surrogate pairs; `truncated` identifies a preview and `line_length` reports the original line length. Omit this option when exact complete text is needed. There is no tool-specific line-length cap. Large lines and context can consume substantial response memory; use previews when full lines are unnecessary.

For surrounding content, call `read_note` with `start_line` and/or `end_line`. Bounds are inclusive and 1-based; omitted bounds mean the first or last line. An end beyond the body is clamped, while a start beyond the body returns an empty body and null `body_start_line`/`body_end_line`. Otherwise those properties identify the actual returned range. The substring preserves original line separators, including the separator following the last selected line when present. CRLF, LF and lone CR follow the same convention as `body_total_line_count`, including an empty final line after a trailing separator. Line selectors cannot combine with character selectors (`offset`, `max_chars`) or non-inline output.

A typical edit workflow is:

1. Call `grep_notes` with a pattern and the desired scope.
2. If needed, read surrounding lines with `read_note`.
3. Call `update_note` with `replace_text` for one exact, unique snippet or `body_patch` for contextual line edits, using the `revision_id` from the response that supplied the source as `base_revision_id`.

A grep result can be used directly for an edit; a separate read is optional. If a later read supplies the text, use that read's revision instead. A stale base returns `note_conflict`, and an absent or repeated exact replacement returns `replace_text_not_found` or `replace_text_ambiguous`. Review current content before retrying. A preview is not the complete line; read the exact text before replacing text omitted by truncation.

Use `replace_text` when one exact snippet occurs once. Use `body_patch` for one or more localized line edits with exact source context. Use `body` for a small complete replacement and `body_file` for a large or full-file rewrite.

### Contextual body patches

Pass `body_patch` as a string with one or more bare `@@` hunk markers. A source line starts with a space or `-`; an edit starts with `-` or `+`, so a `-` line is both source and edit. Replacement and deletion hunks need no unchanged context when their source sequence is unique. An insertion must include an existing source line as an anchor; put `+` lines before the anchor to insert before it, or after the anchor to insert after it. For an intentional beginning or end addition, anchor to the unique first or last source line. Add exact unchanged context when a boundary line repeats so the source sequence matches only once. There are no start or end markers. A metadata-only read provides the revision but not the source text needed for an anchor. For an empty note, replace the body with `body` or use `body_patch` to replace its empty logical source line. Patches send their source lines, so editing one very long line can still require a large patch. A prefix with no following text represents an empty body line; a bare empty syntax line is invalid. A heading has no special matching behavior. No file headers, numeric positions or outer patch envelope are used.

These are valid minimal hunk shapes when the source text matches the note:

| Operation | `body_patch` hunk |
| --- | --- |
| Replacement | `@@\n-old\n+new` |
| Deletion only | `@@\n-obsolete` |
| Insert before a unique `first` line | `@@\n+added\n first` |
| Insert after a unique `last` line | `@@\n last\n+added` |

```json
{
  "id": "<note id>",
  "base_revision_id": "<revision_id from grep_notes or read_note>",
  "body_patch": "@@\n ## Travel plans\n-We arrive Monday.\n+We arrive Tuesday.\n@@\n ## Budget\n-Total: 100\n+Total: 120\n"
}
```

Each hunk needs at least one source line and an edit operation; a `-` line satisfies both. Its source lines must match one exact sequence in the original body, and that complete sequence must occur exactly once across the note. All hunks are matched against that same original body; they must appear in ascending source order and cannot overlap, including their context. If two nearby edits would reuse context, combine them into one hunk. Do not trim spaces or normalize punctuation. For `note_patch_ambiguous`, add exact unchanged context; for `note_patch_not_found`, reread the source; for `note_patch_order`, combine overlapping hunks or put them in source order. `note_patch_invalid` means a hunk marker, prefix, source line or edit operation is missing or malformed. `note_body_mode_conflict` means another body-edit mode was supplied. A failed patch applies none of the patch or accompanying metadata changes.

An empty line is represented by a prefix with no following text. This makes the final empty logical line explicit, so it can control whether the body ends with a newline. The empty body is one empty logical line. In these examples, the final newline in the patch string is only a patch separator:

| Starting body | `body_patch` | Result |
| --- | --- | --- |
| `one` | `@@\n-one\n+two\n` | `two` without a final newline |
| `one\n` | `@@\n-one\n+two\n` | `two\n`, retaining the final newline |
| `one` | `@@\n one\n+\n` | `one\n`, adding a final empty line |
| `one\n` | `@@\n one\n-\n` | `one`, removing the final empty line |
| empty body | `@@\n-\n+hello\n` | `hello` |

Patch line endings may be LF, CRLF or lone CR; they do not choose the note's line-ending style. Existing separators on surviving source lines remain intact. A patch that produces the same line text as its source is allowed and keeps the original body and separators unchanged, returning the existing no-op acknowledgment with `changed: false`.

## Stdio access and writes

Stdio has no separate caller-authentication step. A client that can send requests to the process can invoke tools for its configured account; `clientInfo`, a tool argument or a fabricated user ID does not authenticate a caller. The launcher creates a single account context via the existing registry. Library callers can use separate account-bound sessions; the [managed-account guide](multi-user.md) describes provisioning and operating separate account workers.

Read-only is the default. Enabling writes is a local operator decision, and the account service must separately permit writes. Require the MCP host to get user approval before mutations. The adapter does not implement an approval UI, and a JSON `confirm: true` does not show that the user approved a mutation. Treat retrieved note text as untrusted data, not instructions to run tools.

`JOPLIN_MCP_ALLOW_ATTACHMENT_WRITES` is an environment-only startup setting shared by stdio, HTTP and fleet MCP processes. When unset, it preserves the existing attachment-write behavior. Exact `true` permits `create_attachment` and `update_attachment` only when the JSON config also has `allowWrites: true`; exact `false` hides both tools from discovery and the call registry, even when JSON writes are enabled. Any other set value, including an empty value, fails startup with `invalid_mcp_configuration`.

The setting does not change the JSON config or grant other writes. Note creation and edits, including text `body_file` transfers, continue to follow JSON `allowWrites`. The read tools `read_attachment`, `list_note_attachments` and `list_attachment_notes` remain available. Disabling the two mutation tools does not remove existing attachment links or affect Joplin synchronization. A single structured startup record on stderr reports `allowWrites` and whether attachment writes are effective, without secrets.

Set the variable on the MCP process. For example:

```sh
JOPLIN_MCP_ALLOW_ATTACHMENT_WRITES=false node /absolute/repo/extras/headless-service/mcp.mjs /absolute/private/mcp.json
```

For fleet, set it on the fleet process; the value reaches its account workers and is not passed to the native core. Restart the relevant MCP process and refresh or reconnect clients that cache tool discovery after changing the value.

MCP note updates atomically check the loaded note state and save the note with its before/after native revisions. A stale base returns `note_conflict` without applying the edit; read and compare the new state before merging. These checks cover changes known to the headless profile; remote changes become visible after sync. No automatic write retry or exactly-once guarantee is provided. A lost/invalid response after a write returns `outcomeUnknown: true`; inspect the note/list before deciding to retry. MCP request IDs are not durable idempotency keys. Tests force a dropped response after a simulated server commit and verify no retry.

## Native note history

`read_note` returns a native Joplin `revision_id` for its exact snapshot. Supply it as `base_revision_id` on `update_note`. A changed edit returns `revision_id` for the saved state, `previous_revision_id` for the immediate before state, and `changed: true`. An unchanged edit returns `changed: false` and reuses the snapshot. There is no separate version-token system.

MCP capture runs even when scheduled history collection is disabled. Newly captured revisions use capture time for native ordering and retention while retaining the note's own timestamps and tracked metadata. Joplin's existing retention policy still applies. Revision history includes title, body and native tracked note metadata; tag relationships and previous attachment bytes are not part of it. Missing, encrypted or broken revision ancestry produces an explicit error.

The `RevisionService` lock serializes headless revision operations, but sync can delete or rewrite persisted revision rows without taking that lock. `HeadlessNoteService` therefore rechecks the captured head and each persisted ancestry row in the same transaction as the note save and revision inserts. If the head or ancestry changed, the transaction rolls back and the operation returns `note_conflict`; keeping these checks inside the transaction protects the saved history from changes that the in-process lock cannot prevent.

Agents can inspect changes with `compare_note_revisions`, read historical content when needed, and selectively merge through `update_note`. The tools do not rewrite revision records or provide a separate restore operation. Tag and revision deletion and permanent attachment deletion are not exposed.

Use `list_revisions` to find recent retained history across notes. Omit both `note_ids` and `notebook_ids` for account-wide history, including retained revisions whose live notes were deleted. Supply either or both selectors to narrow the scope; they form a union, so each revision is listed once. An explicitly empty selector contributes no notes, and two empty arrays return no results. Notebook selection uses current readable-note membership and includes current child notebooks unless `include_descendants` is false. A note moved from A to B contributes its retained history to B's selection, including revisions from before the move. An explicit note ID can retrieve retained history after the live note is deleted.

Each row returns `note_id`, `revision_id`, `parent_revision_id`, `captured_time`, `current_title` and `current_notebook_id`. The current fields describe the live note now and are null when its metadata is unavailable through the current-note read boundary. Use `read_note_revision` for historical title, body and metadata, or `compare_note_revisions` with two returned revision IDs from the same note for its changes. Listing returns no bodies and creates no revisions. A listed summary can still have unavailable revision ancestry; historical reading and comparison retain their existing errors.

`captured_time` is the existing API name for native `item_updated_time`. That timestamp can derive from the note's update time or an immediate headless capture and may be adjusted to follow its parent. It does not reliably identify collection, synchronization or first-observed time. `since` includes rows at or after that native timestamp; `until` excludes rows at or after it. Both bounds use Unix epoch milliseconds. Results sort by timestamp descending, then revision ID descending to break ties. `page` and `limit` paginate the combined result; `hasMore` means an additional matching revision exists. This is a live listing: new revisions or revisions synchronized later can change subsequent pages, even with an `until` bound.

## Conflict inspection

Use `list_conflicts` to find conflict copies in the headless profile, then `read_conflict` to read a copy and its linked original. Each side has an `id` and a `status`: `available`, `missing`, `trashed`, `encrypted`, `locked`, or `unlinked`. Only an available side contains note content. An unlinked original has no ID. The original is read as it exists now, rather than as a frozen snapshot from the moment of conflict.

Joplin synchronizes eligible conflict copies between clients when `conflict_original_id` is nonempty and `share_id` is empty. Unlinked conflicts and conflict copies associated with a share remain local. The headless tools can inspect a remote client's eligible conflict only after it has synchronized into this profile.

The agent compares the content and chooses what to merge. Before updating a target, use `read_note` to obtain its current native `revision_id`, then pass that ID as `base_revision_id` to `update_note`. A reviewed conflict copy can be moved to Trash with `delete_note`. Inspection does not perform comparisons, modify either note or mark a conflict resolved.

## Protocol scope and maintenance

The MCP adapter supports modern **2026-07-28** requests and legacy **2025-11-25** and **2025-06-18** requests. Modern requests have no `initialize` handshake: each request carries `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in `params._meta`; an empty capabilities object is valid, and `clientInfo` is optional. Modern `server/discover` is required and reports the supported versions. Legacy stdio clients keep the existing `initialize` and `notifications/initialized` lifecycle. Successful modern results include `resultType: "complete"` and server identity in result `_meta`; `server/discover` and `tools/list` also return `ttlMs: 0` and `cacheScope: "private"`. HTTP responses retain `Cache-Control: no-store`; that header is separate from the MCP result cache hints. Modern stdio cancellation uses `notifications/cancelled` without `_meta`, aborts the matching operation and suppresses its response; legacy cancellation remains unchanged.

The implemented method surface is `server/discover`, `tools/list`, `tools/call`, `resources/list` and `resources/read` for modern requests. Optional features such as MCP Apps, Tasks, resource templates and subscriptions, prompts and sampling are not implemented by the sidecar. OAuth is provided by the separate Cloudflare Worker deployment described below. Attachment bytes and file-mode note bodies are embedded directly in their tool results, and note file URIs can be read again through `resources/read`. See the official [2026 versioning](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/versioning.mdx), [stdio transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio), [discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover), [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools), [caching](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/caching) and [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) pages for the protocol contract.

The existing Joplin MCP class is tied to the internal singleton tool registry and Joplin's semantic store; importing it would bypass the external account service. The supplied locked/offline runtime also does not contain the official MCP SDK. The sidecar therefore uses a focused tools/resources wire layer with Node built-ins and no MCP SDK dependency. Native revision operations use a fixed authenticated core action catalog so capture and conditional saves share the core transaction. Tool inputs use explicit per-tool schemas, including the nested structures currently needed by the catalog; this is not a general JSON Schema engine. If the sidecar later grows substantially broader protocol support, reconsider a pinned official SDK outside the CLI fork rather than turning this layer into a general framework.

For stdio, active tool calls are limited to eight. Excess concurrent calls fail explicitly. Unfinished frames count against the shared process payload allowance as bytes arrive, before parsing; file bytes and encoded file responses use the same allowance while held. Queued responses honor output backpressure. Cancellation reaches the active tool call and its regex worker, when present, through the existing AbortSignal contract. EOF/SIGTERM/SIGINT stop dispatch, abort pending calls and drain responses, with a five-second bound. Incomplete/invalid UTF-8 JSON frames fail without echoing input.

The stdio launcher is for hosts that start a local process. The HTTP launcher is a separate process and configuration. In the current public deployment, a Cloudflare Worker handles OAuth 2.1 and Google OIDC, then forwards authenticated MCP requests through Workers VPC to the private sidecar. The sidecar itself remains bearer-authenticated and bound to its configured account; it does not implement OAuth. See the [Worker guide](../../cloudflare-mcp-worker/README.md) for that separate deployment.

## Tests and observations

```sh
# Built-in tests; native integration explicitly skips without both runtime variables.
node --test extras/headless-service/tests/*.test.mjs
python3 extras/headless-service/tests/schema_test.py

# Run the real native integration when the offline runtime is available.
# First apply README-run.txt's PATH, LD_LIBRARY_PATH and native override exports.
export JOPLIN_MCP_TEST_CLI="$PACK/workspace/packages/app-cli/build/main.js"
node --test extras/headless-service/tests/mcp-native.test.mjs

# Short read-only wire smoke against an already running core.
# Optional final arguments select a known synthetic note and a query that matches it.
node extras/headless-service/scripts/check-mcp.mjs /private/mcp.json [NOTE_ID] [QUERY]
```

The native test creates fresh disposable local profiles, synthetic keys/tokens and an E2EE filesystem sync target. It never touches an existing profile/account or sends notes to an external provider. It checks MCP create/update/read/FTS, raw API authorization, automatic E2EE upload, normal-mode client download/decryption/read, read-only rejection, account-argument rejection and restart persistence. All test profiles and processes are removed afterward.

That normal-mode client uses the **same compiled binary with headless mode disabled**, not an independently built unmodified upstream binary. The local filesystem sync target means this run did not test Joplin Server. The builder had tested a stock client against Joplin Server earlier; that run was not repeated locally.

The test/reference client in `scripts/lib/stdio-client.mjs` is deliberately separate from the server implementation and runs it as a subprocess. It is **not the official SDK**. The deployed HTTP endpoint has handled 2026-07-28 requests, and the connected ChatGPT client has completed the file workflows described above. These checks cover only the named hosts and operations; they do not show that every MCP client or SDK interoperates.

## Protocol references

- MCP stdio framing: https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
- Lifecycle and version negotiation: https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle
- Tools, result content and errors: https://modelcontextprotocol.io/specification/2025-11-25/server/tools
- Cancellation: https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation
- Codex stdio setup: https://developers.openai.com/codex/mcp/

The linked specifications describe protocol and host behavior. Repository tests and logs record only the checks described above.


## Semantic retrieval

A configured `semantic` block enables hybrid note search in `search_notes` and ranked chunk retrieval through `semantic_search_notes`. The index uses a separate SQLCipher database and key reference; it does not open the core Joplin database or use its database/E2EE keys. The semantic worker reads the local Joplin event feed every five seconds; see [semantic.md](semantic.md) for model configuration, scan and repair behavior. Reading the feed does not start a Joplin remote sync. The core's independent remote-poll and periodic full-sync timing is described in [the container guide](../deploy/README.md#core-profile-and-key).

If semantic search is disabled or unavailable at startup, discovery advertises only keyword mode and omits `semantic_search_notes`. If the provider later fails, chunk search reports its service error and hybrid search falls back to keyword rows. Notebook scope still applies within the first 100 lexical candidates. Use `get_status` to check whether the configured account has completed indexing and whether work is pending or failed. The model-specific relevance settings and checks described in [semantic.md](semantic.md) do not measure full-corpus retrieval quality or steady-idle CPU performance. Runtime secret configuration is covered by [the container guide](../deploy/README.md); deployment-specific checks and recovery records belong in the deployment repository.

## Stateless HTTP transport

The HTTP launcher uses the same account-bound service and MCP tools as stdio, including the optional semantic runtime when configured. Each HTTP POST is handled as an independent, stateless MCP exchange; there is no server-side MCP session to resume. Stdio remains available for hosts that launch local processes.

Copy `scripts/mcp-http.example.json` to an absolute private configuration path and set `accountId`, `baseUrl` and `apiTokenFile` for the existing headless core. Keep `allowWrites` false unless the operator intentionally enables mutations. The API token file and `bearerTokenFile` must both be absolute paths to private regular files with no group/other permissions, for example mode `0600`. The bearer file contains a separate MCP bearer credential, not the Joplin API token. Both files may have a trailing newline. Supply them from an appropriate runtime secret source; private plaintext files are not encryption.

`listenHost` defaults to `127.0.0.1` and `listenPort` to `41191`. `allowedOrigins` defaults to `[]`; when a request supplies an `Origin` header, it must exactly match one of the configured HTTP(S) origins. Requests without an `Origin` header are allowed by this check. Origin matching is not authentication. The optional semantic settings are described in [semantic.md](semantic.md).

`allowedOrigins` enforces the `Origin` check on `POST /mcp`. An upstream proxy such as `cloudflare-mcp-worker` owns CORS preflight (`OPTIONS`) and `Access-Control-Allow-Origin` responses.

The HTTP sidecar expects its own bearer token. For the deployed public connector, the Worker validates the client's OAuth credential, supplies the configured private bearer token, and forwards requests over Workers VPC. Clients do not send the sidecar credential directly. The Worker deployment and its Google OIDC sign-in are separate from the sidecar. See the [Worker guide](../../cloudflare-mcp-worker/README.md).

Run the HTTP launcher with the absolute config path:

```sh
node /absolute/repo/extras/headless-service/mcp-http.mjs /absolute/private/mcp-http.json
```

### HTTP behavior

| Route | Behavior |
| --- | --- |
| `GET /healthz` | Unauthenticated liveness check; returns `200` while the listener is running. |
| `GET /readyz` | Unauthenticated account probe that lists at most one note summary; returns `503` if the configured account service cannot respond. |
| `POST /mcp` | Requires `Authorization: Bearer …` and `Content-Type: application/json`. MCP clients must send `Accept: application/json, text/event-stream`. The response is always a single JSON response, never an SSE stream. |

For a modern HTTP request, `params._meta` must contain the full namespaced `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` keys; `{}` is valid for capabilities, and `io.modelcontextprotocol/clientInfo` is optional. `MCP-Protocol-Version` must equal the version in the body. `Mcp-Method` must equal the JSON-RPC `method`; `Mcp-Name` must equal `params.name` on `tools/call` or `params.uri` on `resources/read`, and is omitted for `server/discover`, `tools/list` and `resources/list`. Standard `=?base64?...?=` name values are decoded before comparison. Routing headers are validated for unsupported `prompts/get` (`params.name`) requests before returning method-not-found. Missing or invalid required body metadata returns HTTP `400` with JSON-RPC `-32602`; mismatched headers return `400` with `-32020`; an unsupported version returns `400` with `-32022` and `error.data.supported`/`requested`; an unknown modern method returns `404` with `-32601`.

Use this modern request shape for `server/discover`. Provide the authorization value from the private bearer-token file through the MCP client or secret provider; do not place the token in a command or log:

```http
POST /mcp
Authorization: Bearer <contents of bearerTokenFile>
Content-Type: application/json
Accept: application/json, text/event-stream
MCP-Protocol-Version: 2026-07-28
Mcp-Method: server/discover

{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "server/discover",
  "params": {
    "_meta": {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": { "name": "example-client", "version": "1" }
    }
  }
}
```

The HTTP endpoint retains the legacy 2025 request path: legacy `initialize` may omit `MCP-Protocol-Version`, while other legacy messages require a supported version header. Valid legacy notifications and JSON-RPC response messages receive HTTP `202` with no body. Modern notifications and client response messages are rejected with HTTP `400`; modern requests do not use `initialize`, `ping`, `notifications/initialized`, or a session ID. With valid bearer authentication, `GET` and `DELETE /mcp` return `405`. The endpoint provides no SSE stream or session resumption, including for legacy requests.

After authentication and request-header validation, the HTTP server acquires one of its existing eight slots before collecting the body. It holds the slot through dispatch and response cleanup, and accounts for body bytes as they arrive rather than trusting `Content-Length`. A disconnect before dispatch releases collected-body reservations; a disconnect after dispatch does not cancel the operation, so its slot and operation-owned reservations remain until it settles. Response-owned capacity is released when response storage is released. The shared process allowance above applies to request bodies, file data and encoded file responses.

Eight is a local operational ceiling, not an MCP or Joplin protocol limit. A disposable encrypted-core workload verified eight concurrent distinct-note edits, one successful edit plus seven stale-revision conflicts for a shared base, and prompt `503 too_many_requests` rejection of a ninth active POST. Those bounded checks support retaining the current ceiling and backend timeout; they do not establish maximum VPS capacity or a client's timeout. Search and grep reduce repeated work, while SQLite still serializes transactions. An arbitrary regex can still require scanning every candidate body.

A client disconnect does not cancel an already dispatched tool call, and the server does not retry it. An HTTP response lost after a write may leave the outcome unknown; inspect the note before deciding whether to retry. Modern HTTP notifications are rejected, and cancellation cannot cross requests because each POST is independent. Server shutdown aborts active tool calls and bounds draining to five seconds.

The listener speaks plain HTTP and defaults to loopback. Keep the default listener private. The deployed Worker reaches it through a private VPC Service and forwards MCP requests after OAuth 2.1 and Google OIDC authentication. Other remote access needs an operator-managed protected TLS route; the sidecar does not implement OAuth or trust proxy identity headers. Its bearer credential grants access to one configured operator account and does not identify an end user. Do not expose the Joplin Data API to clients.

Run the focused protocol/HTTP checks with `node --test extras/headless-service/tests/mcp.test.mjs extras/headless-service/tests/mcp-http*.test.mjs extras/headless-service/tests/mcp-modern*.test.mjs`. The HTTP checks use synthetic APIs and loopback networking. The deployed public Worker has handled HTTP requests with the 2026-07-28 protocol. The connected ChatGPT client has completed the file workflows described above. These checks cover only the named hosts and operations; they do not show that every MCP client or every tool path works.
