# Altered Internal Current-Show Lookup — Isolated Design & Activation Prerequisites

> **Confidential — Internal Engineering & Operations Reference Only.**
> Confidential internal interface. Do not publish externally or infer a public host from marketing domains or service labels.
> Confers no rights or licence to Program content or station access; do not republish, redistribute externally, or use outside internal handoff verification.

## Purpose & Scope Boundary

This private internal interface answers one operational question for an authorized Altered programming operator using an approved internal integration:

> *"Does my handoff sheet match the edition the portal currently lists?"*

- **Schedule-only caveat:** Compares a handoff sheet against the latest eligible portal edition whose `status === 'published'` (a reversible portal admin designation) and whose guide calendar air date is on or before today in the server `TIME_ZONE` (default `America/Chicago`; guide date, not viewer time). Returns only `show.number` — Display edition number as a string (schedule label only; not a station, asset, or download entitlement identifier) — and `show.airDate`. It is **not** a public guide, station entitlement, download permission, or proof of broadcast. Confers no rights or licence to Program content or station access; do not republish, redistribute externally, or use outside internal handoff verification.
- **Strict allowlist:** Returns only `{"show":{"number":"42","airDate":"2026-12-20"}}` (synthetic example) or `{"show":null}` when no eligible published edition exists. Excludes title, summary, breaks, links, media, station/user data, agreements, internal metadata, other editions, and writes.
- **No selectors or overrides:** Query parameters, path segments, request bodies on `GET`, and MCP tool arguments are rejected. No previews, history, future editions, or latest-row fallbacks.

## Dormancy by Default & Merge Holds

- **Off by default (fail-closed):** The four new routes (`GET /api/v1/current-show`, `GET /api/v1/openapi.json`, `GET /docs`, `POST /api/mcp`) are **not mounted** by a normal server boot. `createApp` in `src/app.js` defaults `enableInternalCurrentShowApi` to `false` and requires strict `enableInternalCurrentShowApi === true` via explicit in-process wiring (used only in synthetic test harnesses). `src/index.js` omits this option so production startup leaves the routes dormant; there is no environment-variable, HTTP, or database toggle and no auth bypass.
- **Disabled behavior:** While dormant, requests to all four paths (including trailing slashes, case-insensitive aliases, subpaths, query strings, and all HTTP methods) return a generic HTTP `404` (`{"error":"Not found."}`, empty body for `HEAD`) with `X-Robots-Tag: noindex, nofollow`, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, no `WWW-Authenticate` challenge, no branding, no CORS widening, and zero store reads. Unrelated legacy routes are unchanged.
- **Separate future reviewed activation:** Activating these routes in a live deployment requires a separate, reviewed code and release change after all activation gates below are satisfied.
- **Merge holds (do NOT assume deployment safety from repo files alone):**
  - The repository alone cannot prove that external Cloud Build, Cloud Run, or webhook deploy triggers are absent or paused.
  - The repository contains root static site files and `CNAME` without repo-tracked GitHub Pages workflows or exclusion config; therefore, the repository alone cannot prove that GitHub Pages is off or excludes `server/` (including `server/docs/current-show-internal-api.md`). Confirm external deploy triggers and Pages configuration out-of-band before merging.

## Isolated Architecture

1. **Single Contract (`src/current-show-contract.js`)**
   - Drives REST response allowlisting, MCP `get_current_show` tool input/output schemas, MCP `initialize` instructions, `/api/v1/openapi.json` (OpenAPI 3.1, intentionally omitting `servers` so no host is inferred), and self-contained `/docs` HTML (zero external scripts/styles/fonts/assets, strict CSP).
   - Shared caveat and `CONTRACT.confidentialityNotice` appear consistently across MCP `initialize` instructions, MCP `tools/list` description, OpenAPI descriptions, and `/docs`.
2. **Shared Selection & Visibility Logic (`src/current-show.js`)**
   - Shares the portal's server-side visibility rule (`status === 'published'`, a reversible portal admin designation, and `air_date <= today` in server `TIME_ZONE`, default `America/Chicago`; guide date, not viewer time) and latest-`air_date` selection rule with legacy `/api/current-show` and `/api/shows`.
   - Legacy `/api/current-show` retains its 60-second in-memory cache and `Cache-Control: public, max-age=10` unchanged.
   - New surfaces perform a fresh store lookup on every authorized request (no shared cache, no HTTP self-call, no `ETag`/`Last-Modified`/`304`, `Cache-Control: private, no-store`, and `X-Robots-Tag: noindex, nofollow` on all responses including errors, denials, and docs).
   - **Null vs. failure:** Valid lookups with no eligible published edition return `{"show":null}` (HTTP `200`; MCP `isError: false`, `structuredContent: {"show":null}`). Because the legacy selector has no authoritative tie-breaker for multiple eligible published editions sharing the winning `air_date`, same-date ties return a sanitized error (`500` on REST, `isError: true` on MCP) rather than choosing arbitrarily or returning `null`. Missing/malformed `air_date` on published rows, invalid display numbers, corrupt statuses, or store failures likewise fail safely without returning `null` or raw rows/exceptions.
3. **Dedicated Machine Authentication (`src/machine-auth.js`, `src/store.js`)**
   - Protects all new surfaces when enabled (`GET /api/v1/current-show`, `POST /api/mcp` including `initialize`, `GET /api/v1/openapi.json`, `GET /docs`) and never alters existing portal login/session/download auth.
   - Default deny when no keys are provisioned. No key issuance or admin HTTP endpoints exist in this service.
   - Distinct Altered token namespace (`alt_int_<keyId>.<secret>`), stored as one-way domain-separated SHA-256 digests (`digest_alg: "sha256-v1"`, `key_digest = sha256("altered:machine-key:v1:" + keyId + ":" + secret)`) in the dedicated Firestore collection `machine_keys` (reusing the existing Firestore client with no database migrations or new IAM roles).
   - Verified fresh from the store on every request using constant-time comparison: requires `namespace === "altered"`, `status === "approved"`, non-empty `integration_id`, not revoked (`revoked` must be `false`/omitted and `revoked_at` must be `null`/omitted; any non-false `revoked` value fails closed), not expired (`expires_at` must be `null`, a Firestore Timestamp, or an ISO-8601 string with explicit UTC/offset timezone), and explicit `scopes` containing `"current_show:read"` (no wildcards).
   - Missing, invalid, unapproved, expired, or revoked machine key returns HTTP `401`. Valid machine key lacking `current_show:read` scope (or disallowed Origin) returns HTTP `403`. Portal cookies, session tokens, FTP credentials, and staff sessions are never accepted.
4. **Transport Controls (`src/internal-api.js`, `src/mcp.js`)**
   - Mounted before legacy CORS middleware: no `Access-Control-Allow-Origin` is emitted (no widened CORS), `X-Robots-Tag: noindex, nofollow` is set before any handler on all four routes (enabled and disabled, all methods, aliases/trailing slashes, errors/denials), and any browser `Origin` header is rejected with HTTP `403` per transport (preventing cross-origin access and DNS rebinding).
   - Dedicated per-IP rate limiting (60 requests/minute/IP).
   - Stateless Streamable HTTP MCP on `POST /api/mcp` only (`Allow: POST`), bounded `16 KB` JSON body, `Content-Type: application/json`, `Accept` JSON check, `MCP-Protocol-Version` validation, `initialize`, `notifications/initialized` (`202 Accepted`), `tools/list`, and `tools/call` with `structuredContent` parity.

## Machine Key Record Schema (Out-of-Band Provisioning Only)

Firestore collection: `machine_keys`, document ID = `<keyId>` (`^[a-z0-9][a-z0-9_-]{3,63}$`). Note: show documents in Firestore may use `String(n)` as the document ID; `show.number` is returned strictly as a display edition number string (schedule label only; not a station, asset, or download entitlement identifier).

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

This draft implements dormant, isolated service code and synthetic tests only. Live activation remains gated on separate approvals, verification, and a separate reviewed activation change:

1. **Explicit Owner & Rights-Holder Authorization:** Written authorization from the owner and rights-holder for each named internal integration and its schedule-only internal handoff verification use.
2. **Confidential State & Private Ingress:** Confirmed confidential status and private ingress / host & routing decision (do not expose publicly or infer a host from marketing domains, DNS CNAMEs, or service labels), plus verified external deploy trigger and GitHub Pages exclusion/off status.
3. **Audited Key Lifecycle & Sanitized Access/Denial Logging:** Out-of-band key issuance, rotation, and revocation runbook plus audited access/denial logging without sensitive data (no bearer tokens, digests, or raw show/user records; neither key provisioning nor audit logging is implemented in this fix).
4. **Non-Production Firestore QA & Container Verification:** End-to-end verification in a non-production environment against Firestore and the actual `node:22-bookworm-slim` container build.
5. **Security Review Last & Separate Activation Release:** Final Security sign-off after all prior gates, followed by a separate reviewed PR to enable the routes and explicit owner release approval.
