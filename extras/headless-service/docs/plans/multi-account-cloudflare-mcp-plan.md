# Multi-Account Cloudflare MCP Worker & Headless Podman Deployment Plan

**Status:** Ready for Implementation (Synchronized with `cf-unlock-worker` `/srv/joplin-vault` layout)
**Repositories / Paths Covered:**
- `extras/cloudflare-mcp-worker/` (Cloudflare OAuth + multi-account VPC routing Worker)
- `extras/headless-service/deploy/README.md` (multi-account container/VPC & at-rest checklist; **zero runtime code changes** to `extras/headless-service/` or `packages/`)
- `/Users/ming/Scripts/vps/joplin-headless-quadlet/` & `/Users/ming/Scripts/vps/joplin-quadlet/scripts/joplin-backup.sh` (rootless Podman Quadlet multi-account provisioning & Restic backup on `vps-husg1`)

---

## 1. Goal & Settled Decisions

Run multiple personal Joplin accounts on `vps-husg1` behind a **single** `extras/cloudflare-mcp-worker` deployment, routing strictly by verified Google OIDC email while allowing simultaneous connection of multiple Joplin accounts inside the same MCP client (ChatGPT, Codex, Gemini) and keeping the existing `personal` stack and active `/mcp` OAuth grants working with zero re-login.

| Decision Area | Settled Choice |
| --- | --- |
| **VPS Runtime** | Rootless Podman 5.4.2 + user systemd Quadlets (`extras/headless-service/deploy/` image), one isolated pod per account. Zero changes to `extras/headless-service` runtime code. |
| **Identity Mapping** | Strictly 1:1 (`verified Google Email A -> Account A`, `verified Google Email B -> Account B`). |
| **Worker URL Structure** | Support **both** `/mcp` (auto-routes by verified login email) and per-account `/mcp/<id>` (enforces login email matches `<id>`) so clients that key OAuth tokens by URL can connect multiple accounts simultaneously. |
| **Existing `/mcp` Grants** | Preserve active `/mcp` clients and OAuth grants in `OAUTH_KV` with **zero re-login** during rollout. |
| **OAuth Login UX & Privacy** | Always pass `prompt=select_account` to Google; render the `<id>` slug on consent for `/mcp/<id>`; **omit `login_hint`** to prevent unauthenticated pre-auth email disclosure. |
| **Cloudflare -> VPS Routing** | Multiple Cloudflare VPC Service bindings in the same Worker (one VPC binding/port per account; no extra VPS reverse proxy). Use `--ipv4 127.0.0.1 --http-port <port>` to eliminate `[::1]` loopback mismatch errors. |
| **Worker Config & Secrets** | Unified multi-account config only: native JSON array `vars.MCP_ACCOUNTS` in `wrangler.sops.json` + JSON string secret `JOPLIN_MCP_BEARER_TOKENS` in `.sops.env` (no legacy dual-config fallback). |
| **Worker Quotas** | Keep existing `OAuthWriteBudget` (100 pre-sign-in KV writes/UTC day) and `MCP_RATE_LIMITER` (20 req/60s per IP). |
| **VPS Pod Naming & Vault Layout** | Keep existing `personal` unit names (`joplin-headless.{pod,service}`), `.sops.env`, port `41191`, and monitor `#44` intact; house all accounts' host directories inside the encrypted `/srv/joplin-vault/{config,data}/<id>` LUKS2 vault (paired with `cf-unlock-worker`), adding new accounts as suffixed pods (`joplin-headless-<id>.pod`, ports `41192+`). |
| **Account Sync & Semantic Defaults** | Default additional accounts to the same self-hosted `joplin-server` (`http://joplin-server:22300`, separate Joplin user) and shared OVMS embedding endpoint (with separate per-account SQLCipher DBs & secrets), with sync target and semantic search configurable/toggleable per account. |
| **Docs, Backup & At-Rest Checklist** | Update `/Users/ming/Scripts/vps/joplin-headless-quadlet/` + `joplin-backup.sh` (deployed via `deploy-backup.sh`, plus monitoring note), and add a concise multi-account VPC + VPS at-rest checklist to `extras/headless-service/deploy/README.md`. |

---

## 2. Target Architecture & Request Flow

```mermaid
flowchart LR
    ClientA["MCP Client (ChatGPT / Codex / Gemini)\nConnector 1: /mcp/personal\nConnector 2: /mcp/work\n(or legacy single: /mcp)"]
    AS["Cloudflare Worker\nOAuthAuthorizationServer\n/authorize, /token, /register\nGoogle OIDC (prompt=select_account)"]
    RS_Gen["OAuthResourceServer (matched lazily)\nresource: PUBLIC_URL/mcp\nroute by ctx.props.email"]
    RS_P["OAuthResourceServer (matched lazily)\nresource: PUBLIC_URL/mcp/personal\nenforce email == personal.email"]
    RS_W["OAuthResourceServer (matched lazily)\nresource: PUBLIC_URL/mcp/work\nenforce email == work.email"]
    VPC_P["CF VPC Binding: JOPLIN_MCP\n--ipv4 127.0.0.1 --http-port 41191"]
    VPC_W["CF VPC Binding: JOPLIN_MCP_WORK\n--ipv4 127.0.0.1 --http-port 41192"]
    PodP["vps-husg1: joplin-headless.pod\n127.0.0.1:41191 -> mcp (41191)\ninternal 127.0.0.1:41190 -> core"]
    PodW["vps-husg1: joplin-headless-work.pod\n127.0.0.1:41192 -> mcp (41192)\ninternal 127.0.0.1:41190 -> core"]

    ClientA --> AS
    ClientA --> RS_Gen
    ClientA --> RS_P
    ClientA --> RS_W
    RS_Gen --> VPC_P
    RS_Gen --> VPC_W
    RS_P --> VPC_P
    RS_W --> VPC_W
    VPC_P --> PodP
    VPC_W --> PodW
```

### Why Split `OAuthAuthorizationServer` + Per-Resource `OAuthResourceServer` Is Required
Verified against `@cloudflare/workers-oauth-provider@1.2.3` (`dist/oauth-provider.js` & `.d.ts`):
- Combined `OAuthProvider` supports only one protected resource (`resourceMetadata.resource`), returns `404` on `/.well-known/oauth-protected-resource/mcp/<id>`, rejects `resource=${PUBLIC_URL}/mcp/<id>` with `invalid_target` (its covering-resource check only matches query parameters, never subpaths), and provides no cross-resource token isolation.
- Split `OAuthAuthorizationServer` + matched per-resource `OAuthResourceServer` (`${PUBLIC_URL}/mcp` and `${PUBLIC_URL}/mcp/<id>`):
  1. Serves exact RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-protected-resource/mcp/<id>`, each configured with `requiredScopes: [MCP_SCOPE]` and `resourceMetadata: { resource, authorization_servers: [publicUrl], resource_name }` so `scopes_supported: ["mcp"]` and `401 WWW-Authenticate ... scope="mcp"` are preserved identically to today.
  2. Enforces exact token audience matching per resource (`authorizationServer.validateToken(resource, token, env)`). Tokens issued for `/mcp` are rejected (`401`) at `/mcp/<id>`, and tokens issued for `/mcp/personal` are rejected (`401`) at `/mcp/work`.
  3. **Preserves existing `/mcp` grants in `OAUTH_KV` with zero re-login** because it uses the exact same KV schema and crypto (`client:`, `grant:`, `token:`, `transaction:`), provided we configure:
     - `issuer: env.PUBLIC_URL`
     - `authorizeEndpoint: "${env.PUBLIC_URL}/authorize"`
     - `tokenEndpoint: "${env.PUBLIC_URL}/token"` (explicit; default is `/oauth/token`)
     - `clientRegistrationEndpoint: "${env.PUBLIC_URL}/register"`
     - `resources: ["${env.PUBLIC_URL}/mcp", ...accounts.map(a => "${env.PUBLIC_URL}/mcp/${a.id}")]`
     - `defaultResource: "${env.PUBLIC_URL}/mcp"`
     - `legacyGrantResource: "${env.PUBLIC_URL}/mcp"`
  4. Keeps grants isolated across resources for the same `(userId, clientId)` because `completeAuthorization` scopes `revokeExistingGrants: true` to `(userId, clientId, effectiveResource)`.

---

## 3. Component 1: `extras/cloudflare-mcp-worker/`

### 3.1 Configuration & Secret Schema

**`vars.MCP_ACCOUNTS`** — stored as a **native JSON array** in `wrangler.sops.json` (and matching single-binding placeholder in tracked `wrangler.jsonc`; Wrangler deploys non-string `vars` as `type: "json"`, so at runtime `env.MCP_ACCOUNTS` is a JS `Array`, and `wrangler types` emits `object[]` in `worker-configuration.d.ts`):
```jsonc
// Example multi-account configuration in wrangler.sops.json:
"vars": {
  "PUBLIC_URL": "https://mcp.example.com",
  "MCP_ACCOUNTS": [
    { "id": "personal", "email": "alice@example.com", "binding": "JOPLIN_MCP", "port": 41191 },
    { "id": "work", "email": "bob@example.com", "binding": "JOPLIN_MCP_WORK", "port": 41192 }
  ]
}
```
- Keeping `"binding": "JOPLIN_MCP"` for `"personal"` avoids recreating or renaming the existing Cloudflare VPC Service binding during rollout.
- Tracked `wrangler.jsonc`'s placeholder `vars.MCP_ACCOUNTS` references **only** bindings declared in `wrangler.jsonc`'s `vpc_services` (single placeholder entry referencing `JOPLIN_MCP`), so copying the template never fails startup validation on an unbound `JOPLIN_MCP_WORK`.

**`JOPLIN_MCP_BEARER_TOKENS`** — Workers secret (string in `.sops.env`) containing an **unquoted single-line JSON object** keyed by account `id`:
```env
JOPLIN_MCP_BEARER_TOKENS={"personal":"<existing-bearer-token>","work":"<new-bearer-token>"}
```
- **Dotenv format note:** Do **not** wrap the JSON value in double quotes (`"{\"personal\":...}"`) because Wrangler's bundled `dotenv@16.3.1` does not unescape `\"` inside double-quoted values, and avoid unquoted `#` or `$` inside tokens (`dotenv@16.3.1` truncates unquoted `#`, and `wrangler dev --env-file` runs `dotenv-expand@12.x` on `$`; random hex tokens from `secrets.token_hex(32)` are unaffected). Document this explicitly in `extras/cloudflare-mcp-worker/README.md`.

### 3.2 New Module: `src/accounts.ts`
Encapsulate config parsing, startup validation, and routing lookup in one focused module:
- **Types:**
  - `AccountRoute`: `{ id: string; email: string; bindingName: string; binding: Fetcher; port: number; bearerToken: string; resource: string; pathname: string; metadataPathname: string }`
  - `AccountRegistry`: `{ accounts: readonly AccountRoute[]; byId: ReadonlyMap<string, AccountRoute>; byEmail: ReadonlyMap<string, AccountRoute>; byResource: ReadonlyMap<string, AccountRoute>; byPathname: ReadonlyMap<string, AccountRoute>; byMetadataPathname: ReadonlyMap<string, AccountRoute>; genericResource: string; resources: readonly string[] }`
- **Validation invariants (`parseAccountRegistry(env, publicUrl)`):**
  1. Accepts `env.MCP_ACCOUNTS` as `unknown`: validates directly when `Array.isArray(raw)` (Wrangler's native JSON binding), and also accepts a JSON string via `JSON.parse` if supplied via CLI `--var`; rejects everything else. Requires `1 <= length <= 32`.
  2. Each entry is a plain object with exact required fields (`id`, `email`, `binding`, `port`):
     - `id`: matches `/^[a-z0-9][a-z0-9-]{0,31}$/` (lowercase URL-safe slug; unique across accounts).
     - `email`: non-empty string, normalized via `trim().toLowerCase()`, contains `@` and no whitespace, **unique** across accounts (enforces 1:1 mapping).
     - `binding`: non-empty string (`/^[A-Za-z_][A-Za-z0-9_]*$/`), **unique** across accounts, excluding prototype keys (`__proto__`, `constructor`, `prototype`), and `(env as unknown as Record<string, unknown>)[binding]` resolves to an object with `typeof fetch === 'function'` (avoiding `Object.hasOwn(env, binding)` in case `workerd` exposes bindings via prototype getters).
     - `port`: integer `1..65535`, **unique** across accounts.
  3. `JOPLIN_MCP_BEARER_TOKENS` is a non-empty string that parses as a plain JSON object (not `null` or `Array`):
     - Every account `id` has a non-empty string token with no whitespace (`!/\s/.test(token)`).
     - No unknown keys outside configured account `id`s (catches typos/stale secrets early).
     - No duplicate bearer token values across accounts (enforces distinct per-account credentials).
  4. **Secret-safe error reporting:** Thrown validation errors carry only non-secret structural reasons (e.g., `duplicate_account_email`, `duplicate_bearer_token`, `missing_bearer_token`) and **never** echo email addresses or bearer token values. External HTTP responses on misconfiguration remain fail-closed `503 Service unavailable.` (matching existing `src/index.ts:241` and `test/worker.test.mjs:534`), with the non-secret reason logged server-side via `log.error('worker_config_invalid', { reason })`.
- **Lookup helper (`resolveAuthorizedAccount(registry, resource, email)`):**
  - Guards `typeof email === 'string'` (returns `null` cleanly rather than throwing `TypeError` on malformed `props`).
  - Normalizes `normalized = email.trim().toLowerCase()`.
  - If `resource === registry.genericResource`: returns `registry.byEmail.get(normalized) ?? null`.
  - Otherwise looks up `target = registry.byResource.get(resource)`; returns `target` only if `target && target.email === normalized`, else `null`.

### 3.3 `src/env.ts`, `wrangler.jsonc`, `worker-configuration.d.ts`
- Update `wrangler.jsonc` `vars` (`PUBLIC_URL`, native JSON array `MCP_ACCOUNTS` with one placeholder entry referencing `JOPLIN_MCP`) and template `vpc_services` (`JOPLIN_MCP`), then regenerate `worker-configuration.d.ts` via `npm run types`.
- Update `src/env.ts`:
  - Do **not** redeclare `MCP_ACCOUNTS: string` on `Bindings` (inherit Wrangler's `object[]` type from `Cloudflare.Env`).
  - Replace `JOPLIN_MCP_BEARER_TOKEN` with `JOPLIN_MCP_BEARER_TOKENS: string` alongside `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`.
  - **Delete** the `Env extends Bindings { OAUTH_PROVIDER: OAuthHelpers }` interface (since neither `OAuthAuthorizationServer` nor `OAuthResourceServer` injects `env.OAUTH_PROVIDER`), ensuring TypeScript catches any lingering `env.OAUTH_PROVIDER` read at compile time.

### 3.4 `src/auth-handler.ts`
- Pass explicit runtime context `{ accounts: AccountRegistry; publicUrl: string; oauthHelpers: OAuthHelpers }` instead of reading `env.OAUTH_PROVIDER` or `env.ALLOWED_GOOGLE_EMAIL`.
- **`GET /authorize` (`authorize`):**
  - `oauthHelpers.parseAuthRequest(request)` validates and returns `authRequest.resource` (`${PUBLIC_URL}/mcp` or `${PUBLIC_URL}/mcp/<id>`).
  - If `authRequest.resource` maps to a specific account `<id>`, render `"Connect to Joplin (<id>)"` on the consent page (plain slug escaped via `escapeHtml`, never the email). Otherwise render `"Connect to Joplin"`.
- **`POST /authorize` (`submitConsent`):**
  - Always set `googleAuthUrl.searchParams.set('prompt', 'select_account')`.
  - **Do not** set `login_hint` (prevents leaking the configured Gmail address in unauthenticated `302` redirects).
- **`GET /oauth/google/callback` (`googleCallback`):**
  - Verify Google `id_token` (`verifyGoogleIdToken` with `email_verified === true`).
  - Resolve account via `resolveAuthorizedAccount(registry, resumed.request.resource, identity.email)`.
  - If `null` (unknown email on `/mcp`, or wrong Google account selected for `/mcp/<id>`), log `google_account_rejected` and return **`redirect(authorizationErrorRedirect(resumed.request, 'access_denied'), resumed.headers)`** (matching existing `auth-handler.ts:199-202`). This issues no grant, reveals no expected email, clears `__Host-oauth-upstream-<hash>` via `resumed.headers`, and returns an RFC 6749 `error=access_denied` redirect so CLI/browser OAuth clients recover cleanly instead of hanging.
  - Otherwise call `oauthHelpers.completeAuthorization({ request: resumed.request, userId: identity.sub, metadata: { name: identity.name }, scope: resumed.request.scope, props: { ...identity, clientName } })`.

### 3.5 `src/mcp-forwarder.ts` & `src/logger.ts`
- Add `account_id?: string` to `LogFields` in `src/logger.ts`.
- Replace hardcoded `MCP_ENDPOINT`, `incomingUrl.pathname !== '/mcp'`, `env.JOPLIN_MCP`, and `env.JOPLIN_MCP_BEARER_TOKEN` with explicit arguments:
  - `expectedPathname: string` (`'/mcp'` or `'/mcp/<id>'`)
  - `upstream: { accountId: string; binding: Fetcher; endpoint: string; bearerToken: string }` where `endpoint = "http://localhost:${account.port}/mcp"` (matches `src/mcp/http.mjs`'s `localhost:<listenPort>` allowlist and works with both `--ipv4 127.0.0.1` and `--hostname localhost` VPC services).
- Include non-secret `account_id: upstream.accountId` in `mcp_forwarding_failure` logs (`log.error`) so `wrangler tail` immediately identifies which account's tunnel or bearer token failed (never logging emails or tokens).
- Preserve all existing security and forwarding semantics:
  - Exact pathname check (`404 not_found`), `POST`-only check (`405 method_not_allowed`, `Allow: POST`).
  - Header allowlist (`REQUEST_HEADERS`), client-spoofed `x-mcp-oauth-*` stripping, authoritative `x-mcp-oauth-client-id` / `x-mcp-oauth-client-name` injection, `Authorization: Bearer ${upstream.bearerToken}`, `redirect: 'manual'`, upstream `401 -> 502 {"error":"upstream_unavailable"}`, no retries.

### 3.6 `src/index.ts`
- Replace `new OAuthProvider` with `OAuthAuthorizationServer` + a lazy factory `createResourceServer(authorizationServer, registry, account | null, oauthHelpers)` that instantiates **only the single matched `OAuthResourceServer`** for the current request (avoiding allocating all `N + 1` instances on every request).
- **Preserved options on `OAuthAuthorizationServer`:** Carry over `scopesSupported: [MCP_SCOPE]`, `allowPrivateUseRedirectUris: true`, `accessTokenTTL`, `refreshTokenTTL`, `refreshTokenIdleTTL`, `clientRegistrationTTL`, and `onError` unchanged from `src/index.ts:169-209` alongside `issuer`, explicit `/authorize`/`/token`/`/register` endpoints, `resources`, `defaultResource`, and `legacyGrantResource`.
- **Required options on every `OAuthResourceServer`:**
  - `handler: { fetch(request, env, ctx) { ... } }` (note: `OAuthResourceServer` uses `handler`, not `apiHandler`, and has no `onError` option; missing or invalid bearer tokens return an empty-body RFC 6750 `401` with `WWW-Authenticate` + CORS).
  - `requiredScopes: [MCP_SCOPE]`
  - `resourceMetadata: { resource, authorization_servers: [origin.origin], resource_name: account ? \`Joplin MCP (${account.id})\` : 'Joplin MCP' }`
  - `validateToken: (bindings) => (resource, token) => authorizationServer.validateToken(resource, token, bindings)`
  - Note: `OAuthAuthorizationServer` exposes configured `/mcp/<id>` URIs in `protected_resources` at `/.well-known/oauth-authorization-server`, so operators should keep account `<id>` slugs non-PII (never emails).
- **Keep `OAuthWriteBudget` inside `OAuthAuthorizationServer`'s `clientRegistrationCallback`:**
  - `guardedRegistration` handles **only** `POST` `MCP_RATE_LIMITER`, `Content-Type: application/json`, and the 16 KiB body cap (unchanged from `src/index.ts:116-142`).
  - `clientRegistrationCallback` validates `BLOCKED_REDIRECT_URI_SCHEMES` first, then calls `reserveOAuthWrite(env.OAUTH_WRITE_BUDGET)` and returns `{ code: 'temporarily_unavailable', description: 'Daily OAuth write budget exhausted.', status: 429 }` wrapped with `withRetryAfter` on the Worker response (preserving zero budget burn on malformed/blocked registrations and preserving the RFC 7591 `429` JSON contract).
- **Exact request dispatch order in `default.fetch`:**
  1. Validate `PUBLIC_URL`, Google OAuth secrets, and `AccountRegistry` (on failure: `log.error('worker_config_invalid', { reason })` and return `503 Service unavailable.`).
  2. Enforce exact origin: `requestUrl.origin === origin.origin` (else `404`).
  3. **Protected Resource Metadata (`/.well-known/oauth-protected-resource/...`):**
     - Exact match `registry.byMetadataPathname.get(pathname)` -> instantiate and call that account's `OAuthResourceServer.fetch(...)`.
     - Exact match `'/.well-known/oauth-protected-resource/mcp'` -> instantiate and call the generic `/mcp` `OAuthResourceServer.fetch(...)`.
     - Any other `/.well-known/oauth-protected-resource*` -> `404`.
  4. **MCP Endpoints (`/mcp` and `/mcp/<id>`):**
     - Exact match `registry.byPathname.get(pathname)` -> instantiate and call that account's `OAuthResourceServer.fetch(...)` (checked **before** `/mcp`).
     - Exact match `'/mcp'` -> instantiate and call the generic `/mcp` `OAuthResourceServer.fetch(...)`.
     - Any other `pathname.startsWith('/mcp/')` -> `404` JSON (`not_found`) so `OAuthResourceServer`'s descendant matcher never lets unknown subpaths fall through to `/mcp`.
  5. **Authorization & Google Callback (`/authorize`, `/oauth/google/callback`):**
     - Apply `MCP_RATE_LIMITER` on `/authorize`.
     - Obtain `oauthHelpers = authorizationServer.getOAuthApi(env)` and pass `{ accounts: registry, publicUrl: origin.origin, oauthHelpers }` into `authHandler`.
  6. **AS Protocol Endpoints (`/.well-known/oauth-authorization-server`, `/token`, `/register`):**
     - Apply `guardedRegistration` on `/register`.
     - Apply `MCP_RATE_LIMITER` on `/token`.
     - Delegate to `authorizationServer.fetch(request, env, ctx)` (wrapping `429` with `withRetryAfter` when `clientRegistrationCallback` exhausted the write budget).
  7. Everything else -> `404`.
- **Inside each `OAuthResourceServer` handler (preserving exact check order):**
  1. Check `identity = ctx.props as AuthorizedProps | undefined` and `account = resolveAuthorizedAccount(registry, expectedResource, identity?.email)` **first** -> `403 Access denied.` if `null` (so a revoked user is rejected immediately rather than prompted to step-up re-authorize).
  2. Check `ctx.auth` exists (`403`) and `ctx.auth.scope.includes(MCP_SCOPE)` (else `insufficientScope(ctx.auth, [MCP_SCOPE])`).
  3. Resolve `clientName` (from `identity.clientName` or cached `oauthHelpers.lookupClient(clientId)` for legacy grants).
  4. Forward via `mcpForwarder(...)` to `{ accountId: account.id, binding: account.binding, endpoint: "http://localhost:${account.port}/mcp", bearerToken: account.bearerToken }`.
- **Inside `tokenExchangeCallback({ props, resource })`:**
  - Re-verify `resolveAuthorizedAccount(registry, resource, (props as AuthorizedProps | undefined)?.email)` on both `authorization_code` and `refresh_token` exchanges; throw `new OAuthError('invalid_grant', { description: 'Account is not authorized' })` on mismatch/removal.
- **Note on older clients omitting RFC 8707 `resource`:** MCP OAuth 2025-06-18+ clients (ChatGPT, Codex, Gemini) discover `/.well-known/oauth-protected-resource/mcp/<id>` and pass `resource=${PUBLIC_URL}/mcp/<id>`. Clients that omit `resource` fall back to `defaultResource` (`${PUBLIC_URL}/mcp`) and work on `/mcp`.

### 3.7 Worker Tests & Docs
- Add `test/accounts.test.ts` (unit tests for `parseAccountRegistry` with both native `Array` and JSON `string` `MCP_ACCOUNTS`, duplicate emails/bindings/ports/bearer tokens, invalid slugs/ports/bindings, missing/extra bearer token keys, secret-free error reasons, and `resolveAuthorizedAccount` including non-string/missing emails).
- Update `test/mcp-forwarder.test.ts` for parameterized `expectedPathname` and `upstream` (`accountId`, `binding`, `endpoint`, `bearerToken`), asserting `account_id` appears in failure logs without leaking emails/tokens.
- Update & expand `test/worker.test.mjs` (Miniflare `workerd` integration tests, binding `MCP_ACCOUNTS` with **`{ type: 'json', value: [...] }`** to match Wrangler production):
  - RFC 9728 PRM discovery on `/mcp`, `/mcp/personal`, `/mcp/work` verifying `scopes_supported: ["mcp"]`, distinct `resource_name`, `401 WWW-Authenticate ... scope="mcp"`, and `404` on `/mcp/unknown` + `/.well-known/oauth-protected-resource/mcp/unknown`.
  - OAuth consent renders `"Connect to Joplin (work)"` (no email) for `/mcp/work`, `"Connect to Joplin"` for `/mcp`; Google redirect includes `prompt=select_account` and omits `login_hint`.
  - `/mcp` routes Email A -> Binding A (`:41191`, Token A) and Email B -> Binding B (`:41192`, Token B).
  - Simultaneous tokens for the same `clientId` on `/mcp/personal` (Email A) and `/mcp/work` (Email B) coexist without revoking each other.
  - Mismatched email on `/mcp/work` returns an RFC 6749 `error=access_denied` redirect back to `redirect_uri` with upstream cookie cleanup (`Set-Cookie`) and issues no grant; `/mcp` token is rejected (`401`) at `/mcp/work`; `/mcp/personal` token is rejected (`401`) at `/mcp/work`.
  - Removing or changing an account's email immediately blocks active access tokens (`403`, before scope check) and refresh tokens (`invalid_grant`).
  - Existing registration budget test (`temporarily_unavailable` `429` JSON + `Retry-After`, zero budget burn on malformed JSON / blocked URI scheme) and misconfiguration test (`503 Service unavailable.`) continue passing.
  - **Backward-compat regression test:** Pre-seeded legacy KV grant/token (both with `resource: "${PUBLIC_URL}/mcp"` and pre-resource `undefined`) succeeds on `POST /mcp` and `/token` refresh without re-login.
- Update `extras/cloudflare-mcp-worker/README.md` with multi-account `MCP_ACCOUNTS` / `JOPLIN_MCP_BEARER_TOKENS` config (including the unquoted single-line JSON dotenv rule for `.sops.env`), `--ipv4 127.0.0.1` VPC service creation commands (`--config wrangler.local.jsonc`), and client URL usage (`/mcp` vs `/mcp/<id>`).

---

## 4. Component 2: `/Users/ming/Scripts/vps/joplin-headless-quadlet/` & Backup (`vps-husg1`)

### 4.1 Preserve `personal` Unit Names & Port; Unify All Accounts Under `/srv/joplin-vault`
> **Cross-plan alignment (`cf-unlock-worker`):** All Joplin headless config and data directories live inside the 10 GB sparse LUKS2 `ext4` vault mounted at `/srv/joplin-vault` (`/srv/joplin-vault/config/<id>` and `/srv/joplin-vault/data/<id>`, parent `config/` and `data/` owned `ming:ming 0700`; mountpoint `/srv/joplin-vault` set `chattr +i` when unmounted). Adding a new account requires zero root mount changes.

- **Strict `--account personal` normalization (preserving `personal` units, port, and monitor `#44`):**
  - Whenever `--account` is omitted **or** `--account personal` is passed across `setup-secrets.sh`, `deploy.sh`, and `remote.sh`, normalize to the unsuffixed `personal` unit/secret layout (never creating `.sops.personal.env` or `joplin-headless-personal.pod`):
    - Secrets file: `.sops.env`
    - Quadlets: `joplin-headless.pod`, `joplin-headless-core.container`, `joplin-headless-mcp.container` (updated once to mount `/srv/joplin-vault/{config,data}/personal` and add `ConditionPathIsMountPoint=/srv/joplin-vault` in `[Unit]` on all three units)
    - Pod/Container/Service names: `joplin-headless`, `joplin-headless-core`, `joplin-headless-{pod,core,mcp}.service`
    - Host dirs (inside LUKS vault): `/srv/joplin-vault/config/personal`, `/srv/joplin-vault/data/personal`
    - Port: `41191` (`PublishPort=127.0.0.1:41191:41191`), Uptime Kuma monitor #44 (`http://127.0.0.1:41191/readyz`)
- **For each additional account `<id>`** (validated against `/^[a-z0-9][a-z0-9-]{0,31}$/`, `<id> != personal`):
  - **`.sops.yaml`:** Broaden `path_regex` from `^\.sops\.env$` to `^\.sops(\.[a-z0-9][a-z0-9-]*)?\.env$` so `.sops.<id>.env` encrypts with the same age key, and add an explicit creation rule `^luks-joplin-keyfile\.sops\.json$` (same age recipient) for the offline `/srv/joplin-vault` LUKS2 recovery keyfile from `cf-unlock-worker`.
  - **`setup-secrets.sh`:**
    - Accept optional `--account <id>` and `--port <port>`.
    - For `personal` (omitted `--account` or `--account personal`): reject `--port` unless omitted or `41191`, targeting `.sops.env`.
    - For `<id> != personal`: target `.sops.<id>.env`; **require** `--port <port>` (integer `1..65535`, rejecting `41190` and `41191`) **only when `.sops.<id>.env` does not yet exist**, pre-populating `ACCOUNT_ID=<id>` and `MCP_LISTEN_PORT=<port>` in the generated JSON template before encrypting. If `.sops.<id>.env` already exists and `--port` is passed, fail with a clear error directing the user to edit `MCP_LISTEN_PORT` inside `sops edit` (preventing silently ignored flags).
    - End with `cd -- "$script_dir" && exec sops edit "$(basename -- "$secrets_file")"`.
  - **`render-secrets.py`:**
    - Supports backward-compatible defaults (`ACCOUNT_ID="personal"`, `MCP_ALLOW_WRITES="true"`, `SYNC_TARGET="9"`, `SEMANTIC_ENABLED="true"`).
    - **SOPS dotenv type parsing & port/ID collision guards:** `--template` serializes every field as a JSON string (`str(port)`, `"9"`, `"true"`, `"[]"`) so `sops encrypt --input-type json --output-type dotenv` produces clean string dotenv entries, and the renderer's parsers accept both SOPS-emitted strings and native JSON `int`/`bool` (since `sops 3.13.3` preserves `type:int`/`type:bool` if present): parse `MCP_LISTEN_PORT` and `SYNC_TARGET` from integer strings or non-`bool` `int`s (rejecting `bool`), and parse `SEMANTIC_ENABLED` / `MCP_ALLOW_WRITES` from native `bool` or case-insensitive `"true"`/`"false"` strings. Validate `ACCOUNT_ID` slug; default `MCP_LISTEN_PORT` to `41191` **only** when `ACCOUNT_ID == "personal"` (failing loudly if missing or empty for `ACCOUNT_ID != "personal"`); reject `MCP_LISTEN_PORT == 41190` always (internal core Data API port); reject `MCP_LISTEN_PORT == 41191` when `ACCOUNT_ID != "personal"`; require `MCP_LISTEN_PORT == 41191` when `ACCOUNT_ID == "personal"`.
    - **Sync target contract (`SYNC_TARGET`):**
      - `SYNC_TARGET=9` (default, self-hosted `joplin-server`): require `JOPLIN_SERVER_URL`, `JOPLIN_USERNAME`, `JOPLIN_PASSWORD`; treat `JOPLIN_SERVER_HOST` as optional and **always emit** `"sync.9.headlessHost": joplin_server_host` (defaulting to `""` when unset or empty, because `core config --import-file` only writes present keys and omitting it would leave a stale `jopl.006726.xyz` override in `database.sqlite`).
      - `SYNC_TARGET=0` (sync disabled): emit `"sync.target": 0`, skip all `sync.9.*` checks/keys.
      - Other positive integer `SYNC_TARGET` (e.g. `10` Joplin Cloud, `6` WebDAV): emit `"sync.target": <int>` and **require** non-empty `SYNC_SETTINGS_JSON` (plain JSON object validated to contain only `sync.*` keys other than `sync.target`) merged into `core-settings.json`.
    - **Consistent `SEMANTIC_ENABLED` contract (`"true"` or `"false"`, case-insensitive):**
      - Reject `SEMANTIC_ENABLED=false` when `ACCOUNT_ID == "personal"` locally before SSH (because `personal`'s untouched static `joplin-headless-mcp.container` hardcodes `/run/secrets/semantic-database-key` and `/run/secrets/ovms-embedding-api-token` bind mounts).
      - `SEMANTIC_ENABLED=true` (default): require `SEMANTIC_DATABASE_KEY` (64 hex) and `OVMS_API_KEY` (non-empty); write `semantic-database-key` and `ovms-embedding-api-token` (`0600`); emit full `semantic: { enabled: true, ... }` plus `semanticDatabasePath: "/data/semantic/<id>.sqlite"` and `semanticKeyRef: "<id>/semantic"` in `mcp-http.json`.
      - `SEMANTIC_ENABLED=false` (suffixed accounts only): skip requiring `SEMANTIC_DATABASE_KEY` and `OVMS_API_KEY`; do **not** write `semantic-database-key` or `ovms-embedding-api-token` into staging; write `"semantic": { "enabled": false }` in `mcp-http.json` (verified accepted by `extras/headless-service/src/mcp/config.mjs:90` and `src/semantic/runtime.mjs:23`).
  - **Rendered Quadlets for suffixed `<id>`** (generated into staging during `deploy.sh --account <id>`, keeping fixed `--memory=2g --memory-swap=3g --cpus=1` limits matching `joplin-headless.pod`, and adding `ConditionPathIsMountPoint=/srv/joplin-vault` in `[Unit]` on **all three** units so boot before unlock skips cleanly without flapping):
    - `joplin-headless-<id>.pod`: `[Unit]` `ConditionPathIsMountPoint=/srv/joplin-vault`, `PodName=joplin-headless-<id>`, `Network=joplin-proxy.network`, `NetworkAlias=joplin-headless-<id>`, `PublishPort=127.0.0.1:<port>:<port>`, `PodmanArgs=--memory=2g --memory-swap=3g --cpus=1`.
    - `joplin-headless-<id>-core.container`: `[Unit]` `ConditionPathIsMountPoint=/srv/joplin-vault`, `ContainerName=joplin-headless-<id>-core`, `Pod=joplin-headless-<id>.pod`, mounts `/srv/joplin-vault/data/<id>:/data` and `/srv/joplin-vault/config/<id>/database-key:/run/secrets/database-key:ro`. Internal core Data API remains `127.0.0.1:41190`.
    - `joplin-headless-<id>-mcp.container`: `[Unit]` `ConditionPathIsMountPoint=/srv/joplin-vault`, `ContainerName=joplin-headless-<id>-mcp`, `Pod=joplin-headless-<id>.pod`, `HealthCmd` probing `http://127.0.0.1:<port>/readyz`, always mounting `/srv/joplin-vault/config/<id>/{mcp-http.json,joplin-api-token,joplin-mcp-bearer}` and `/srv/joplin-vault/data/<id>/telemetry:/data/telemetry:rw`. **Conditionally** includes `semantic-database-key`, `ovms-embedding-api-token`, and `/srv/joplin-vault/data/<id>/semantic:/data/semantic:rw` `Volume=` lines **only when `semantic.enabled == true`** (so Podman never fails on absent secret files).
  - **`deploy.sh`:**
    - Accept optional `--account <id>` and `--skip-image-push`.
    - Assert rendered `mcp-http.json`'s `accountId == <id>` and read its `listenPort` and `semantic.enabled` before generating suffixed Quadlets, running `chmod 600` on present staged files only, and building `PAYLOAD_FILES` conditionally (omitting `semantic-database-key` / `ovms-embedding-api-token` when `semantic.enabled == false`).
    - Propagate `--account "$ACCOUNT_ID"` to **all three** `remote.sh` invocations (`install`, `bootstrap`, and `activate`).
    - Under `--skip-image-push`: skip local `docker image inspect` and `docker save | podman load` (local Docker daemon not required), and verify `podman image exists localhost/joplin-headless:local` on `vps-husg1` **before** running `remote.sh install` / stopping services.
  - **`remote.sh` (installed at `~/scripts/joplin-headless-remote.sh`):**
    - Accept optional `--account <id>` and `--port <port>` before subcommand (`install <staging-dir> | bootstrap | activate | status`), defaulting to unsuffixed `personal` units, `/srv/joplin-vault/{config,data}/personal`, and port `41191` when `--account` is omitted or `personal`. When `--port` is supplied explicitly, enforce the same collision guards as `setup-secrets.sh` / `render-secrets.py` (`41191` required for `personal`; `1..65535` excluding `41190` and `41191` for `<id> != personal`).
    - **Vault mount guard:** Before `stop_runtime` / `install` / `bootstrap` / `activate`, verify `mountpoint -q /srv/joplin-vault || fail 'Joplin vault /srv/joplin-vault is not mounted'` so deploying while locked fails fast.
    - Parameterize **every** account-scoped identifier (`POD_NAME`, `CORE_CONTAINER`, `POD_UNIT`, `CORE_UNIT`, `MCP_UNIT`, `POD_SERVICE`, `CORE_SERVICE`, `MCP_SERVICE`, `CONFIG_DIR=/srv/joplin-vault/config/<id>`, `DATA_DIR=/srv/joplin-vault/data/<id>`) so `stop_runtime` (`podman pod exists/stop "$POD_NAME"`) and `require_core_stopped` (`podman container exists/inspect "$CORE_CONTAINER"`) never interfere with `personal` or sibling accounts.
    - **Port resolution on `activate` / `status`:** Never fall back to `41191` for non-`personal` accounts. If `--port` is omitted for `<id> != personal`, parse `PublishPort=127.0.0.1:<port>:<port>` from `$QUADLET_DIR/$POD_UNIT` (mode `0644`, no `podman unshare` needed) and fail loudly if missing or unparseable.
    - **Conditional semantic files in `install_runtime`:** Determine whether semantic is enabled by checking `grep -q '/run/secrets/semantic-database-key' "$staging_dir/$MCP_UNIT"` (1:1 match with container mounts, zero extra host dependencies). Only require, `cmp -s` key-check, `mkdir` `$DATA_DIR/semantic`, and install `semantic-database-key` + `ovms-embedding-api-token` when enabled; never delete a preexisting `$CONFIG_DIR/semantic-database-key` if semantic is toggled off.
    - **Conditional sync in `bootstrap_runtime`:** Because `install_private_file` installs `$CONFIG_DIR/core-settings.json` as mode `0600` owned by subordinate UID `1000`, inspect it **through `podman unshare`** before enabling `set -E` / `trap ERR`:
      ```bash
      skip_sync=0
      if podman unshare grep -Eq '^[[:space:]]*"sync\.target"[[:space:]]*:[[:space:]]*0[[:space:]]*,?[[:space:]]*$' "$CONFIG_DIR/core-settings.json"; then
          skip_sync=1
      fi
      ```
      Then run `import_core_settings` (which deletes `core-settings.json`) and skip `run_core sync` when `skip_sync == 1`.

### 4.2 Backup (`joplin-backup.sh`), Monitoring & VPC IPv4 Loopback Fix
- **`/Users/ming/Scripts/vps/joplin-quadlet/scripts/job-report.sh` & `joplin-backup.sh`:**
  - Add `'headless config'` to both closed stage `case` whitelists in `job-report.sh` (`report_stage` line 28 and `report_message` line 214) so `report_stage 'headless config'` is accepted and surfaced cleanly in Uptime Kuma alerts.
  - In `joplin-backup.sh`, set `report_stage 'headless config'` and check `mountpoint -q /srv/joplin-vault` before staging headless credentials; if unmounted, print a clear error and exit non-zero so Uptime Kuma alerts immediately.
  - Keep `personal`'s archive path unchanged (`$TMP/headless-config`, reading `/srv/joplin-vault/config/personal/*`, plus `joplin-headless.{pod,-core.container,-mcp.container}` and `~/scripts/joplin-headless-remote.sh`).
  - Scan `/srv/joplin-vault/config/*` safely under `set -euo pipefail`: enable `shopt -s nullglob` (restored after scan), match directory basenames `<id>` where `<id>` matches `/^[a-z0-9][a-z0-9-]{0,31}$/` and `<id> != personal`, stage into `$TMP/headless-config-<id>/`:
    - Always require and copy (via `podman unshare cat`): `database-key`, `joplin-api-token`, `joplin-mcp-bearer`, `mcp-http.json`, plus require host Quadlets `joplin-headless-<id>.{pod,-core.container,-mcp.container}`.
    - If `joplin-headless-<id>-mcp.container` mounts `/run/secrets/semantic-database-key`, require both `semantic-database-key` and `ovms-embedding-api-token`; otherwise back up either file if present on disk (`[ -e ... ]`).
  - Pass suffixed backup paths to `restic_joplin` using `${extra_paths[@]+"${extra_paths[@]}"}` (where each discovered `<id>` appends `"$TMP/headless-config-<id>"` plus the three direct host Quadlet paths `"$HOME/.config/containers/systemd/joplin-headless-<id>.{pod,-core.container,-mcp.container}"`) so `set -u` never fails when zero suffixed accounts exist. Never back up `/var/lib/cf-unlock/joplin-vault.img` or `/etc/cf-unlock/*`.
  - Deploy the updated script to `~/.local/bin/joplin-backup` on `vps-husg1` using `/Users/ming/Scripts/vps/joplin-quadlet/deploy-backup.sh`.
- **Monitoring & `SYNC_TARGET=0` backup notes (`/Users/ming/Scripts/vps/joplin-headless-quadlet/README.md`):**
  - Document adding a companion Uptime Kuma HTTP probe to `http://127.0.0.1:<port>/readyz` (HTTP 200) per additional account, mirroring monitor #44.
  - Note that `joplin-backup.sh` excludes `/srv/joplin-vault/data/*` because profiles are assumed sync-derived; any account configured with `SYNC_TARGET=0` (sync disabled) has no upstream server copy and is not backed up by `joplin-backup.sh`.
- **Cloudflare VPC IPv4 loopback fix:**
  - Provision every new account's VPC Service with `--ipv4 127.0.0.1 --http-port <port> --config wrangler.local.jsonc` (instead of `--hostname localhost`) so `cf-tunnel` (`Network=host`) connects strictly over IPv4 and never logs refused `[::1]:<port>` retries.
  - Document in-place IPv4 migration for existing `personal` via `npx wrangler vpc service update <PERSONAL_SERVICE_ID> --name joplin-headless-mcp --type http --tunnel-id <ID> --ipv4 127.0.0.1 --http-port 41191 --config wrangler.local.jsonc`.

---

## 5. Component 3: `extras/headless-service/deploy/README.md`

Keep all `extras/headless-service` runtime code untouched. Add two short, actionable sections to `extras/headless-service/deploy/README.md`:
1. **Multi-account container & Cloudflare VPC topology:**
   - One isolated `core` + `mcp` pod/stack per account with separate profile/semantic/secret directories and unique credentials.
   - Internal `core` is configured with `api.port: 41190` on `127.0.0.1` inside each pod (matching existing `deploy/README.md`); each `mcp` sets a distinct `listenPort` (`41191`, `41192`, ...) matching its published host loopback port and Cloudflare VPC `--http-port` so `src/mcp/http.mjs`'s `Host` allowlist (`localhost:<listenPort>`, `127.0.0.1:<listenPort>`) succeeds without modifying runtime code.
   - Create one Cloudflare VPC Service per account with `--ipv4 127.0.0.1 --http-port <port>` to prevent `[::1]` loopback mismatch errors.
2. **VPS at-rest encryption checklist:**
   - What SQLCipher protects: `database.sqlite` (notes, FTS, revisions, cached E2EE password, sync password, `api.token`, explicitly running `PRAGMA cipher_plaintext_header_size = 0`) and `semantic.sqlite` (vectors + 320-char excerpts, using SQLCipher 4 defaults via `PRAGMA cipher_compatibility = 4`, which also keeps a zero-byte plaintext header).
   - Key-storage boundary: SQLCipher provides offline at-rest protection **only** if `/run/secrets/*` key files are not stored on the same unencrypted persistent disk (use an ephemeral `tmpfs` mount populated from an external secret manager at startup, or host full-disk/LUKS encryption).
   - Attachments boundary: `<profile>/resources/` files are stored plaintext once downloaded/decrypted (`sync.resourceDownloadMode: "manual"` reduces exposure; full at-rest protection requires host volume encryption).
   - Live-host boundary: while running, VPS root access can read unlocked memory, mounted secrets, and decrypted notes.

---

## 6. Rollout & Verification Sequence (Zero-Disruption Cutover)

1. **Implement & test `extras/cloudflare-mcp-worker/`:**
   - Run `npm run types`, `npm run typecheck`, `npm test`, and `npm run test:worker` (Miniflare `workerd` suite covering native JSON `MCP_ACCOUNTS`, single/multi-account routing, simultaneous clients, RFC 9728 scopes, `access_denied` callback redirect, write-budget behavior, and legacy `/mcp` KV grant compatibility).
2. **Update `extras/headless-service/deploy/README.md`:**
   - Document multi-account container/VPC wiring and VPS at-rest checklist.
3. **Update `/Users/ming/Scripts/vps/joplin-headless-quadlet/` & `joplin-backup.sh` (local edits & tests only — do NOT run `deploy-backup.sh` or `deploy.sh` yet):**
   - Verify no regressions for default `personal` invocation (`setup-secrets.sh`, `render-secrets.py`, `deploy.sh`, `remote.sh`, `joplin-backup.sh`), plus test suffixed account rendering with `SEMANTIC_ENABLED=true/false` and `SYNC_TARGET=9/0/other`.
   - Note: Steps 1–3 are local code/script/test work and can complete before live VPS changes.
4. **Prerequisite gate — Complete `cf-unlock-worker` `vps-husg1` vault cutover first (`cf-unlock-worker-design-plan.md` Section 6 Step 4), then provision second account & VPC on `vps-husg1` (operator execution step):**
   - **Hard prerequisite:** Complete `cf-unlock-worker-design-plan.md` Section 6 Step 4 on `vps-husg1` first (create and mount `/srv/joplin-vault`, migrate `personal` via `podman unshare rsync -aHAX`, install updated `personal` Quadlets + `cf-unlock@husg1-joplin.service`, run `/Users/ming/Scripts/vps/joplin-quadlet/deploy-backup.sh` *after* mounting `/srv/joplin-vault`, and verify `personal` backup, readiness, and reboot unlock). Do **not** run `deploy-backup.sh` or `deploy.sh` before `/srv/joplin-vault` is mounted and `personal` is migrated, or scheduled backups and `remote.sh` will immediately fail.
   - Once `/srv/joplin-vault` is live and verified, provision the second account: run `setup-secrets.sh --account <id> --port 41192`, fill Joplin credentials, E2EE password, and `OVMS_API_KEY` (or set `SEMANTIC_ENABLED=false`), run `deploy.sh --account <id> --skip-image-push`, and verify `http://127.0.0.1:41192/readyz` returns `200`.
   - Run `npm run config:restore` in `extras/cloudflare-mcp-worker/`, then create the second Cloudflare VPC Service:
     `npx wrangler vpc service create joplin-headless-mcp-<id> --type http --tunnel-id <ID> --ipv4 127.0.0.1 --http-port 41192 --config wrangler.local.jsonc`
   - Optionally migrate `personal`'s VPC Service in-place to IPv4:
     `npx wrangler vpc service update <PERSONAL_SERVICE_ID> --name joplin-headless-mcp --type http --tunnel-id <ID> --ipv4 127.0.0.1 --http-port 41191 --config wrangler.local.jsonc`
   - Update `/Users/ming/Scripts/vps/joplin-quadlet/docs/DISASTER-RECOVERY.md` after cutover so recovery paths reflect `/srv/joplin-vault`.
5. **Cut over `cloudflare-mcp-worker` config, deploy & clean up legacy secret:**
   - Update `wrangler.sops.json` (native JSON array `vars.MCP_ACCOUNTS` + second `vpc_services` binding; keep existing `JOPLIN_MCP` binding for `personal`) and `.sops.env` (`JOPLIN_MCP_BEARER_TOKENS` JSON preserving `personal`'s existing bearer token + adding `<id>`'s token).
   - Deploy Worker (`npm run deploy`); confirm existing `/mcp` clients continue working **without re-login**, then connect `/mcp/personal` and `/mcp/<id>` side-by-side in ChatGPT/Codex/Gemini and verify `get_status` returns the matching `accountId` (and `accountEmail` when `sync.target` is `9`, `10`, or `11`; `null` for `0`/WebDAV) on each connector.
   - Once verified, delete the retired single-account secret on Cloudflare:
     `npx wrangler secret delete JOPLIN_MCP_BEARER_TOKEN --config wrangler.local.jsonc`
