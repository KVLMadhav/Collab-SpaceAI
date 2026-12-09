# Threat model (Day 7)

Scope: the code in this repository as of Day 7, run locally or with the GCP configuration in `deploy/gcp`
(not deployed). Labels: **PASS** = a named automated test or command ran and passed on Day 7.
**NOT TESTED** = no automated check. **GAP** = the control does not exist.

## Assets

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Account credentials | `users.password_hash` (Argon2id) | Account takeover |
| Sessions | `sessions` (refresh token hashes), cookies `csa_access` / `csa_refresh` | Acting as a user |
| Workspace content | `sheet_contents` (validated head), `sheet_crdt_*` (live log), `sheet_versions` (history) | The product's data; must never cross workspaces |
| Comments, mentions, notifications | `comment_*`, `notifications`, `outbox_events` | Contain quotes of content and names |
| Search index | `ai_chunks`, `ai_index_state` | A copy of content: leaks are as bad as content leaks |
| Secrets | env / Secret Manager: `JWT_SECRET`, `DATABASE_URL`, `METRICS_TOKEN`, model keys | Forge sessions, read the database, pay for model calls |
| Audit trail | `audit_events` | Accountability for permission and destructive changes |

## Trust boundaries

```mermaid
flowchart LR
  B[Browser<br/>untrusted input] -- HTTPS, cookies --> LB[TLS edge<br/>nginx locally / Google LB]
  LB -- /api, WebSocket --> API[Fastify API<br/>authorize() on every workspace access]
  LB -- static files, CSP --> WEB[nginx: SPA]
  API --> PG[(PostgreSQL)]
  API --> R[(Redis: limits, presence, pub/sub)]
  API -- evidence only, opt-in --> M[Model provider]
  P[Prometheus] -- bearer token --> API
```

1. **Browser → API.** Everything from the browser is untrusted, including the WebSocket's Yjs updates
   (a modified client can send any bytes). Identity comes only from the access cookie, never from the body.
2. **API → PostgreSQL / Redis.** Trusted network, but every workspace query filters by `workspace_id` after
   `authorize()` (`apps/api/src/modules/workspace/policy.ts`). Outsiders get 404, never 403.
3. **API → model provider.** Workspace text leaves the system. Off by default (fake providers,
   `AI_REAL_CALLS_ENABLED=false`); only permission-filtered evidence is sent, never e-mails or ids.
4. **Content → model → user.** Workspace text is data, not instructions (prompt injection boundary).
5. **Operators.** `/metrics` and `/docs` are not public in production; logs never contain secrets.

## Attack paths, controls and evidence

| # | Scenario (workbook list) | Control | Evidence | Status |
| - | --- | --- | --- | --- |
| 1 | Revoked session reuse | Access token checked against `sessions` on every request; logout/reuse revokes | `auth.test.ts` "logout revokes the session…", "reusing a rotated refresh token revokes the whole session"; `authorization.test.ts` "a revoked session cannot use its still-unexpired access token"; `collab.test.ts` "logging out closes sockets"; `notifications.test.ts` "logout closes the stream" | **PASS** |
| 2 | Role bypass | One permission table (`packages/shared/src/roles.ts`), checked server side | `authorization.test.ts` role matrix (every role × action); `collab.test.ts` "a viewer … cannot change the document", "a role downgrade blocks the very next update"; Day 6 e2e step 13 (forged PUT as viewer → 403) | **PASS** |
| 3 | Cross-workspace guessed IDs | Path workspace + row workspace both checked; same 404 for real and random ids | `authorization.test.ts` "workspace boundary" (4 tests); `discussion.test.ts` "cross-workspace access is 404 everywhere"; `content.test.ts` link tests; `ai.test.ts` "outsiders get 404 on every AI route" | **PASS** |
| 4 | Forged WebSocket rooms | Upgrade needs a session, Origin = `WEB_ORIGIN`, room loaded from the caller's membership | `collab.test.ts` "an upgrade without a session gets HTTP 401", "a foreign browser Origin is refused", "outsiders, guessed IDs and sheets of another workspace all get the same NOT_FOUND close", "a connection cannot speak for another connection's awareness client ID" | **PASS** |
| 5 | Oversized updates | WebSocket `maxPayload`, per-connection message rate, 512 KiB content limit, 1 MB body limit | `collab.test.ts` "a frame over the size limit closes the socket (1009)", "flooding messages closes the socket"; `content.test.ts` "rejects content over the size limit"; `security.test.ts` "a JSON body over 1 MB is refused with 413" | **PASS** |
| 6 | Malicious rich text | Links restricted to http/https/mailto in the schema AND when materializing the live document; React escapes text; strict CSP | `security.test.ts` "a javascript: link typed into the live document is dropped", "the REST save path refuses a javascript: or data: link"; `discussion.test.ts` "stores bodies as plain text"; Day 6 e2e against containers: 0 CSP violations | **PASS** |
| 7 | Mention enumeration | Mentions resolve only current members; unknown and outsider ids get the same answer | `discussion.test.ts` "accepts only current members; outsiders and unknown ids get the same answer" | **PASS** |
| 8 | Notification channel guessing | Stream is bound to the session's user; channel name is server-side only | `notifications.test.ts` "delivers only the caller's notifications; a user id in the URL is ignored", "role removal during an active session" | **PASS** |
| 9 | Unauthorized revisions | `sheet.restore` permission; revision must belong to the sheet; revisions immutable in the database | `content.test.ts` "viewers can read history but cannot restore; a revision of another sheet is not found", "the database refuses to update or delete a revision directly" | **PASS** |
| 10 | Retrieval leakage | Search SQL joins current membership and active sheets at query time | `ai.test.ts` "never returns another workspace's content", "archived sheets disappear…", "a newly removed member gets nothing" | **PASS** |
| 11 | Prompt injection | Content is wrapped as data; model output is schema-checked; the model cannot act | `ai.test.ts` "treats instructions inside content as data: warns, sends no secrets, cannot act" | **PASS** (fake provider only; a real model was never called) |
| 12 | Forged citations | Every citation must reference returned evidence and its quote must appear in it | `ai.test.ts` "rejects forged, nonexistent and unsupporting citations", "turns an answer whose citations all fail into insufficient evidence" | **PASS** |
| 13 | Task creation without confirmation | Proposals are stored separately; only an explicit accept creates a task, with member validation | `ai.test.ts` "proposes tasks …, creating nothing until confirmed", "a dismissed proposal cannot be accepted"; Day 5/6 e2e | **PASS** |

## Platform controls

| Control | Evidence | Status |
| --- | --- | --- |
| Secrets: refused if missing/weak/placeholder; never in images or git | `config.ts` checks; `Dockerfile` removes `.env`; `git grep` for key patterns across all 20 commits: 0 hits | **PASS** |
| Secure headers (API) | `security.test.ts` "API responses carry security headers" (nosniff, frame options, HSTS) | **PASS** |
| Secure headers (web): strict CSP, no framing, no referrer | `docker/security-headers.conf`; `curl -I http://localhost:8080/`; Day 6 workflow against containers with a CSP-violation listener: 0 violations | **PASS** |
| Origin policy | `auth.test.ts` "rejects state-changing requests from a foreign Origin"; collab Origin test | **PASS** |
| Cookies: HttpOnly, Secure, SameSite=Strict | `auth.test.ts` first test; production refuses `COOKIE_SECURE=false` | **PASS** |
| Rate limits (global, login, AI, WebSocket) | `auth.test.ts` login 429; `ai.test.ts` 429; `collab.test.ts` flood; `security.test.ts` health exempt | **PASS** |
| Dependency scan | `pnpm audit` and `pnpm audit --prod`: "No known vulnerabilities found" (2026-12-09) | **PASS** (point in time) |
| Log redaction | `auth.test.ts` "never writes passwords, tokens or cookies"; `collab.test.ts` upgrade logs; `ai.test.ts` "never logs questions, evidence or answers" | **PASS** |
| Metrics carry no identifiers | `security.test.ts` "no metric label contains an id, e-mail or token" | **PASS** |
| `/metrics` and `/docs` closed in production | `security.test.ts` "production exposure" (2 tests); container check `/docs` → 404 | **PASS** |
| Data retention (pruning of revisions, done outbox rows, old notifications) | none | **GAP** |
| User data export | none | **GAP** |
| Account deletion | none (sheets can be permanently deleted by managers; audited) | **GAP** |
| Malware scanning of uploads | the product has no file uploads | not applicable |
| Penetration test by a third party, screen-reader audit, load test on real infrastructure | none | **NOT TESTED** |

## Remaining risks (ranked)

1. **No retention or account deletion.** Personal data (names, e-mails in `users`, comment text) has no
   deletion path. Required before any public deployment with real users (GDPR-style obligations).
2. **Redis outage = API outage.** The shared rate limiter fails closed (deliberate: no unlimited login
   guessing), so every API request answers 500 while Redis is down; open WebSockets keep working. Measured in
   `resilience.test.ts`. A managed Redis with a replica (`redis_tier = STANDARD_HA`) reduces this.
3. **Real model never called.** Prompt-injection and citation checks are verified with a fake provider only.
4. **`TRUST_PROXY` on Google Cloud is an assumption** (`deploy/gcp/main.tf`). If wrong, all users share one
   rate-limit bucket (the Day 6 container bug). Must be checked on the first deployment.
5. **Database TLS is encrypted but not verified** in the GCP config (`sslmode=no-verify`); use the Cloud SQL
   connector or pin the server CA for verification.
6. **No CSP on the API's `/docs` page** (helmet CSP is off for Swagger UI); `/docs` is disabled in production.
