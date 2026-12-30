# Joplin MCP OAuth proxy

This Worker protects one or more personal Joplin accounts behind a single public OAuth endpoint using Google sign-in. Each account maps 1:1 from a verified Google email address to its own Cloudflare Workers VPC Service binding, loopback port, and sidecar bearer token. None of the private sidecars expose a public hostname or HTTP route.

The Worker splits `@cloudflare/workers-oauth-provider` into `OAuthAuthorizationServer` and lazily instantiated per-request `OAuthResourceServer` instances. Consent and upstream transactions bind sign-in and Google callbacks to the initiating browser with one-time KV records. Google ID tokens are verified against Google's signing keys, issuer, client audience, expiry, nonce, and `email_verified` claim. Email comparison ignores case and trims whitespace; it does not normalize Gmail dots or aliases. Google access and refresh tokens are not retained.

## Routes and behavior

| Route | Purpose |
| --- | --- |
| `/.well-known/oauth-authorization-server` | OAuth server discovery (lists all configured `/mcp` and `/mcp/<id>` URIs in `protected_resources`) |
| `/.well-known/oauth-protected-resource/mcp` | Protected resource discovery for auto-routed `/mcp` |
| `/.well-known/oauth-protected-resource/mcp/<id>` | Protected resource discovery for account `<id>` |
| `/register` | Dynamic MCP client registration, with a 16 KiB JSON body limit and request limiting |
| `/authorize` | Client consent, followed by Google sign-in (`prompt=select_account`, no `login_hint`) |
| `/oauth/google/callback` | Browser-bound Google callback and account authorization check |
| `/token` | MCP authorization-code exchange, refresh, and provider-supported revocation |
| `/mcp` | Authenticated forwarder that auto-routes by verified Google email |
| `/mcp/<id>` | Authenticated forwarder locked to account `<id>` (must match `<id>`'s email) |

Use `/mcp/<id>` when connecting multiple Joplin accounts side-by-side inside the same MCP client (ChatGPT, Codex, Gemini), because each URL keeps its own isolated OAuth token audience and grant. Use `/mcp` for single-account connectors, legacy clients that omit RFC 8707 `resource`, or existing `/mcp` grants preserved across rollout (`defaultResource` and `legacyGrantResource` both point at `${PUBLIC_URL}/mcp`). Unknown `/mcp/*` subpaths and unknown `/.well-known/oauth-protected-resource/*` paths return `404`. Because `OAuthAuthorizationServer` publishes configured `/mcp/<id>` URIs in `protected_resources` at `/.well-known/oauth-authorization-server`, keep account `<id>` slugs non-PII (never emails).

The provider validates client redirect URIs, public-client PKCE, and exact canonical resource audience. Tokens issued for `/mcp` are rejected with `401` at `/mcp/<id>`, and tokens issued for one account slug are rejected with `401` at another. Native desktop and mobile MCP clients using RFC 8252 private-use app schemes (`allowPrivateUseRedirectUris: true`) are accepted alongside HTTPS and loopback HTTP callbacks. Registration rejects obvious system and network schemes, including FTP, SMB, telephone and messaging handlers, SSH and WebSocket protocols, browser-internal schemes, and `ms-*` or `search-ms` handlers.

Protected resource metadata and `401 WWW-Authenticate` challenges advertise the single required `mcp` scope (`requiredScopes: ['mcp']`). Authorization rejects any client-requested scope outside `mcp`, displays `mcp` on consent, grants `mcp`, and protected routes reject tokens missing `mcp` with `403 insufficient_scope` (after checking account authorization first so removed accounts receive `403 Access denied.`). Consent displays `"Connect to Joplin (<id>)"` for `/mcp/<id>` (never the email address) and `"Connect to Joplin"` for `/mcp`. It warns that any app registered for a custom URI scheme can receive that callback, and that any local process can receive a loopback callback. Mismatched or unknown Google emails receive an RFC 6749 `error=access_denied` redirect with upstream cookie cleanup and no grant issued.

Access tokens last 24 hours. New refresh grants expire after 365 days without a successful refresh; each successful refresh rotates the refresh token and slides the grant expiry another 365 days. Dynamic client registrations use a 730-day TTL (`clientRegistrationTTL`, twice the idle grant window) so the provider's half-TTL renewal always keeps the registration alive ahead of any active sliding grant; inactive registration records can be retained for up to 730 days. Existing unexpired grants adopt the sliding window at their next successful refresh; expired grants remain expired.

Forwarding uses the matched account's configured VPC binding and the URL `http://localhost:<port>/mcp`. The VPC Service maps that request to `127.0.0.1:<port>` through a Cloudflare Tunnel. The Worker preserves MCP version/method/name headers, content metadata, Accept, Origin, and sanitized `User-Agent`, strips client-spoofed `x-mcp-oauth-*` headers, injects authoritative `x-mcp-oauth-client-id` and `x-mcp-oauth-client-name`, and replaces the client's OAuth credential with that account's bearer token from `JOPLIN_MCP_BEARER_TOKENS`. Client cookies and OAuth credentials are not sent to the sidecar. Responses stream with `Cache-Control: no-store`. If the sidecar returns `401` (for example, after bearer-token drift), the Worker logs `mcp_forwarding_failure` with `status: 401` and `account_id`, and returns `502 {"error":"upstream_unavailable"}` so MCP clients do not mistake a gateway credential mismatch for an expired OAuth token. Redirects are not followed and failed requests are not retried, because a note write might already have completed. A client disconnect does not abort the sidecar fetch.

Browser-origin policy (`allowedOrigins`) remains owned by each private sidecar (`extras/headless-service/src/mcp/http.mjs`). Although the Worker reflects `Origin` on `OPTIONS` CORS preflight responses, `POST` forwards the browser's `Origin` header to the sidecar, which rejects unlisted browser origins with `403`. Browser-based MCP clients (such as MCP Inspector) therefore must have their origin configured on the sidecar.

`MCP_RATE_LIMITER` allows 20 requests per 60 seconds for each of `/register`, `/authorize`, and `/token`, per Cloudflare client IP on the canonical `PUBLIC_URL` origin. Route-prefixed keys keep their counters separate; set the existing binding to 20 requests per 60 seconds in `wrangler.sops.json` with `sops edit wrangler.sops.json` before deploying. Authenticated `/mcp` and `/mcp/<id>` forwarding has no application-level per-minute limit. A shared SQLite Durable Object (`OAuthWriteBudget`) caps pre-sign-in OAuth KV writes at 100 per Worker per UTC day; exhausted budgets return `429` with `Retry-After` until midnight UTC. Cloudflare rate limits are approximate and local to a Cloudflare location. Invocation logging is disabled because callback URLs contain codes and state; application logs use fixed events with non-secret slugs (`account_id`, `reason`) and never log tokens, email addresses, or request bodies.

Forwarding failures emit `mcp_forwarding_failure` with `account_id`, the failed layer, elapsed milliseconds, HTTP status when available, and sanitized exception details (including workerd stack locations). Configuration validation failures emit `worker_config_invalid` with a fixed non-secret `reason` and respond with `503 Service unavailable.`. Tool-level errors returned in a successful MCP HTTP response are logged by the sidecar; the Worker streams that response without inspecting its body. Before any manual Wrangler command from this package, run `npm run config:restore` to recreate the ignored local config. Then use `npx wrangler tail --config wrangler.local.jsonc --format json` to observe Worker events. Inspect the container logs on the host running the sidecar for backend request failures.

## Cloudflare and Google setup

The tracked `wrangler.jsonc` is a generic template with a single placeholder account entry referencing `JOPLIN_MCP`. The tracked encrypted `wrangler.sops.json` contains the complete deployment configuration and uses the same age recipient as `.sops.env`. Restore it into the ignored, owner-only `wrangler.local.jsonc` from this package directory:

```sh
npm run config:restore
```

Edit the encrypted source with `sops edit wrangler.sops.json`; `npm run dev` and `npm run deploy` regenerate the ignored local file before running their existing SOPS `.sops.env` command. Changes made only to `wrangler.local.jsonc` are temporary because the next restore, development start, or deployment replaces them. If configuration decryption fails, the command stops and leaves the previous local file intact.

Keep the public origin in `PUBLIC_URL` as an origin without `/mcp`. Configure `vars.MCP_ACCOUNTS` as a native JSON array of account objects (1 to 32 entries), with unique `id` (`/^[a-z0-9][a-z0-9-]{0,31}$/`), `email`, `binding`, and `port` (`1..65535`):

```jsonc
"vars": {
  "PUBLIC_URL": "https://joplin-mcp.example.com",
  "MCP_ACCOUNTS": [
    { "id": "personal", "email": "alice@example.com", "binding": "JOPLIN_MCP", "port": 41191 },
    { "id": "work", "email": "bob@example.com", "binding": "JOPLIN_MCP_WORK", "port": 41192 }
  ]
}
```

The Google OAuth client must allow `${PUBLIC_URL}/oauth/google/callback` as a redirect URI. The Worker requests only the `openid`, `email`, and `profile` identity scopes.

`OAUTH_KV` stores OAuth provider state and one-time transaction data. Each account's VPC binding (`JOPLIN_MCP`, `JOPLIN_MCP_WORK`, ...) connects to an HTTP VPC Service targeting `127.0.0.1:<port>` through a Cloudflare Tunnel. Use `--ipv4 127.0.0.1` instead of `--hostname localhost` so `cloudflared` does not retry refused `[::1]:<port>` loopback connections. To create the resources, use your local configuration and replace `TUNNEL_ID` with the tunnel you manage:

```sh
npx wrangler kv namespace create joplin-mcp-oauth --config wrangler.local.jsonc
npx wrangler vpc service create joplin-headless-mcp \
  --type http \
  --tunnel-id TUNNEL_ID \
  --ipv4 127.0.0.1 \
  --http-port 41191 \
  --config wrangler.local.jsonc
npx wrangler vpc service create joplin-headless-mcp-work \
  --type http \
  --tunnel-id TUNNEL_ID \
  --ipv4 127.0.0.1 \
  --http-port 41192 \
  --config wrangler.local.jsonc
```

To migrate an existing `--hostname localhost` VPC Service to IPv4 in place:

```sh
npx wrangler vpc service update PERSONAL_SERVICE_ID \
  --name joplin-headless-mcp \
  --type http \
  --tunnel-id TUNNEL_ID \
  --ipv4 127.0.0.1 \
  --http-port 41191 \
  --config wrangler.local.jsonc
```

Save returned IDs in the corresponding bindings through `sops edit wrangler.sops.json`, then run `npm run config:restore` before further manual Wrangler commands. Creating a VPC Service requires the account's Connectivity Directory Admin permission; binding an existing VPC Service requires Connectivity Directory Bind. Workers VPC requires the tunnel to use QUIC and `cloudflared` 2025.7.0 or later. Outbound UDP port `7844` must be allowed. Sidecars need no public DNS hostname, tunnel ingress rule, or reverse-proxy route. See Cloudflare's [Workers VPC tunnel requirements](https://developers.cloudflare.com/workers-vpc/configuration/tunnel/) and [VPC Service configuration](https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/), plus the [Wrangler VPC Service command reference](https://developers.cloudflare.com/workers/wrangler/commands/vpc/).

## Secrets and local development

Install SOPS locally and use Node.js 22 or later for tooling. Dependency versions are pinned in this package and its lockfile, independently of the parent repository.

The committed encrypted file `.sops.env` contains these Worker secrets:

| Secret | Value |
| --- | --- |
| `GOOGLE_OAUTH_CLIENT_ID` | Google web application's client ID |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Google web application's client secret |
| `JOPLIN_MCP_BEARER_TOKENS` | Unquoted single-line JSON object mapping each account `id` to its unique sidecar bearer token |

Format `JOPLIN_MCP_BEARER_TOKENS` as an **unquoted single-line JSON object**:

```env
JOPLIN_MCP_BEARER_TOKENS={"personal":"<existing-bearer-token>","work":"<new-bearer-token>"}
```

Do not wrap the JSON value in double quotes (`"{\"personal\":...}"`) because Wrangler's bundled `dotenv@16.3.1` does not unescape `\"` inside double-quoted values. Avoid unquoted `#` or `$` inside tokens (`dotenv@16.3.1` truncates unquoted `#`, and `wrangler dev --env-file` runs `dotenv-expand@12.x` on `$`); random hex tokens are unaffected. Every configured account `id` must have a unique, non-empty, whitespace-free token, and unknown keys are rejected.

The repository-root `.sops.yaml` selects the public age recipient for this file and for `wrangler.sops.json`. From this package directory, edit either encrypted source with SOPS:

```sh
sops edit .sops.env
sops edit wrangler.sops.json
```

Copy each matching MCP bearer token from the native deployment's SOPS editor into `JOPLIN_MCP_BEARER_TOKENS`. Keep token values out of shell arguments, command history, and plaintext files. Keep the matching age private key private. SOPS uses `~/.config/sops/age/keys.txt` by default; set `SOPS_AGE_KEY_FILE` when your identity is stored elsewhere.

`npm run dev` restores `wrangler.local.jsonc`, decrypts `.sops.env` to a temporary dotenv file, and starts Wrangler with local HTTPS. VPC bindings are marked `remote: true`, so MCP forwarding depends on provisioned Cloudflare VPC Services and account access. `npm run deploy` restores the same local config, uploads the secrets, and deploys the Worker.

The generic tracked `wrangler.jsonc` still supports `npm run types`, `npm run typecheck`, `npm test`, `npm run test:worker`, and `npm run build` without the age key.

For recovery on a fresh laptop, clone the repository, install Node.js 22 or later and SOPS, and restore the age identity from its independent backup (by default at `~/.config/sops/age/keys.txt`, or at the path set by `SOPS_AGE_KEY_FILE`). After installing dependencies with `npm ci`, run the normal package commands. The identity decrypts the configuration and secrets; Cloudflare account access and provisioned resources remain external prerequisites. For a full native-service redeployment, also recover its deployment scripts and encrypted settings, VPS access, and server data.

Someone configuring a separate deployment can create their own encrypted `wrangler.sops.json` from the generic `wrangler.jsonc` and encrypt it for their own age key.

## Local checks

From this directory:

```sh
npm ci
npm run types
npm run typecheck
npm test
npm run test:worker
```

`npm test` covers signed Google identity verification, account registry validation and resolution, and parameterized forwarding. `npm run test:worker` builds with Wrangler's dry-run command and runs representative flows in its bundled workerd runtime: single- and multi-account consent, Google PKCE/OIDC (`prompt=select_account`, no `login_hint`), client PKCE exchange, simultaneous tokens for the same `clientId`, RFC 9728 scope discovery, cross-resource audience isolation, `access_denied` callback redirects with cookie cleanup, write-budget behavior, misconfiguration `503` handling, legacy `/mcp` KV grant compatibility (bound and pre-resource), and authenticated forwarding. Google and sidecar responses are synthetic; no real credentials or external services are used. Local runtime checks require permission to open loopback sockets.

`npm run build` only bundles with `wrangler deploy --dry-run`; it does not deploy. For manual browser sign-in during local development, use HTTPS and keep `PUBLIC_URL` and the registered Google redirect URI aligned, because the provider uses Secure `__Host-` cookies. `npm run dev` starts Wrangler with HTTPS.
