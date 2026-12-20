# Altered Internal Current-Show Lookup — Isolated Design & Activation Prerequisites

> **Confidential — Internal Engineering & Operations Reference Only.**
> Do not publish externally, copy to static site paths, or infer a public API host from marketing domains, DNS CNAMEs, or service labels.

## Purpose & Scope Boundary

This private internal interface answers one operational question for an authorized Altered programming operator using an approved internal integration:

> *"Does my handoff sheet match the edition the portal currently lists?"*

- **Schedule-only caveat:** Confirms only the current on-air display edition number (`show.number`) and guide calendar date (`show.airDate`). It is **not** a public guide, station entitlement, download permission, or proof of broadcast.
- **Strict allowlist:** Returns only `{"show":{"number":"42","airDate":"2026-12-20"}}` (synthetic example) or `{"show":null}` when no published edition has reached its air date. Excludes title, summary, breaks, links, media, station/user data, agreements, internal metadata, other editions, and writes.
- **No selectors or overrides:** Query parameters, path segments, request bodies on `GET`, and MCP tool arguments are rejected. No previews, history, future editions, or latest-row fallbacks.

## Isolated Architecture

1. **Single Contract (`src/current-show-contract.js`)**
   - Drives REST response allowlisting, MCP `get_current_show` tool input/output schemas, `/api/v1/openapi.json` (OpenAPI 3.1, intentionally omitting `servers` so no host is inferred), and self-contained `/docs` HTML (zero external scripts/styles/fonts/assets, strict CSP).
2. **Shared Selection & Visibility Logic (`src/current-show.js`)**
   - Shares the portal's server-side visibility rule (`status === 'published'` and `air_date <= today` in `TIME_ZONE`, default `America/Chicago`) and latest-`air_date` selection rule with legacy `/api/current-show` and `/api/shows`.
   - Legacy `/api/current-show` retains its 60-second in-memory cache and `Cache-Control: public, max-age=10` unchanged.
   - New surfaces perform a fresh store lookup on every authorized request (no shared cache, no HTTP self-call, no `ETag`/`Last-Modified`/`304`, `Cache-Control: private, no-store` on all responses including errors and docs).
   - **Safe failure on ambiguity/incomplete data:** Because the legacy selector has no authoritative tie-breaker for multiple published shows sharing the winning `air_date`, same-date ties return a sanitized error (`500` on REST, `isError: true` on MCP) rather than choosing arbitrarily or returning `null`. Missing/malformed `air_date` on published shows, invalid display numbers, corrupt statuses, or store failures likewise fail safely without returning `null` or raw rows/exceptions.
3. **Dedicated Machine Authentication (`src/machine-auth.js`, `src/store.js`)**
   - Protects all new surfaces (`GET /api/v1/current-show`, `POST /api/mcp` including `initialize`, `GET /api/v1/openapi.json`, `GET /docs`) and never alters existing portal login/session/download auth.
   - Default deny when no keys are provisioned. No key issuance or admin HTTP endpoints exist in this service.
   - Distinct Altered token namespace (`alt_int_<keyId>.<secret>`), stored as one-way domain-separated SHA-256 digests (`digest_alg: "sha256-v1"`, `key_digest = sha256("altered:machine-key:v1:" + keyId + ":" + secret)`) in the dedicated Firestore collection `machine_keys` (reusing the existing Firestore client with no database migrations or new IAM roles).
   - Verified fresh from the store on every request using constant-time comparison: requires `namespace === "altered"`, `status === "approved"`, non-empty `integration_id`, not revoked (`revoked` must be `false`/omitted and `revoked_at` must be `null`/omitted; any non-false `revoked` value fails closed), not expired (`expires_at` must be `null`, a Firestore Timestamp, or an ISO-8601 string with explicit UTC/offset timezone), and explicit `scopes` containing `"current_show:read"` (no wildcards).
   - Missing/invalid/unapproved/expired/revoked credentials return HTTP `401`; valid credentials lacking `current_show:read` return HTTP `403`. Portal cookies, session tokens, FTP credentials, and staff sessions are never accepted.
4. **Transport Controls (`src/internal-api.js`, `src/mcp.js`)**
   - Mounted before legacy CORS middleware: no `Access-Control-Allow-Origin` is emitted (no widened CORS), and any browser `Origin` header is rejected with HTTP `403` per transport (preventing cross-origin access and DNS rebinding).
   - Dedicated per-IP rate limiting (60 requests/minute/IP).
   - Stateless Streamable HTTP MCP on `POST /api/mcp` only (`Allow: POST`), bounded `16 KB` JSON body, `Content-Type: application/json`, `Accept` JSON check, `MCP-Protocol-Version` validation, `initialize`, `notifications/initialized` (`202 Accepted`), `tools/list`, and `tools/call` with `structuredContent` parity.

## Machine Key Record Schema (Out-of-Band Provisioning Only)

Firestore collection: `machine_keys`, document ID = `<keyId>` (`^[a-z0-9][a-z0-9_-]{3,63}$`).

```json
{
  "id": "<synthetic-key-id>",
  "namespace": "altered",
  "integration_id": "<approved-internal-integration-id>",
  "status": "approved",
  "revoked": false,
  "revoked_at": null,
  "expires_at": null,
  "digest_alg": "sha256-v1",
  "key_digest": "<64-lowercase-hex-sha256-digest>",
  "scopes": ["current_show:read"]
}
```

- Secret entropy: generate at least 32 cryptographically random bytes encoded as base64url (no padding) out-of-band; store **only** `key_digest`, never the plaintext token or secret.
- Immediate revocation: set `revoked: true` and `revoked_at` (ISO timestamp), or set `status: "revoked"`, or delete the `machine_keys/<keyId>` document. Because every request reads fresh from the store, revocation takes effect immediately without restart.

## Remaining Activation Prerequisites (Gating Before Live Use)

This draft commit implements and tests the isolated service code only. Live activation remains gated on separate approvals and operations:

1. **Host & Routing Decision:** Owner/platform decision on private/internal API host and ingress policy (do not expose or infer from public marketing CNAME or service label).
2. **Legal Rights Review:** Legal confirmation for internal programmatic schedule-only consumption.
3. **QA & Security Review:** Independent review of the PR, Node 22 container/production-runtime test verification, and Firestore store integration test in a non-production environment.
4. **Out-of-Band Integration Approval & Provisioning:** Formally approve each internal integration, generate high-entropy credentials in an approved secret store, and write only the `sha256-v1` digest record to `machine_keys` (no live keys or env vars are provisioned by this change).
5. **Owner Release & Deployment Approval:** Explicit owner sign-off to merge, deploy, and document operational rotation/revocation ownership.
