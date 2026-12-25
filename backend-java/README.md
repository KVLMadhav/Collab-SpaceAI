# Collab Space AI: Java backend

The project's only backend: Java 21 / Spring Boot 3.5. It serves the REST API under `/api/v1`, the
real-time WebSocket, the notification stream and the AI routes for **Day 1 to Day 5**, and applies the SQL
migrations in `src/main/resources/db/migration` with Flyway at startup. The web app (`apps/web`, plain
JavaScript) talks only to this backend.

It replaced an earlier TypeScript API. Before that API was removed, every call the web app makes was sent to
both, with identical status codes, error codes and JSON shapes (see `docs/final-verification-report.md`).

## Scope

"Day 1 to Day 5" follows the project's day-by-day plan (the build workbook):

| Day | In the plan                                                                               | Here  |
| --- | ----------------------------------------------------------------------------------------- | ----- |
| 1   | Identity, sessions, workspaces, membership, roles, authorization, sheet catalog, audit    | Built |
| 2   | Sheet content schemas, optimistic concurrency, revisions and restore, links and backlinks | Built |
| 3   | Real-time editing (WebSocket, Yjs), presence                                              | Built |
| 4   | Comments and mentions, notifications and their live stream, invitations, ownership        | Built |
| 5   | Workspace-aware AI: search, cited answers, summary, decisions, task proposals             | Built |
| 6-7 | Product quality gates, metrics, security and scale checks, deployment                     | Built |

## Architecture

```mermaid
flowchart LR
  Web["React app (apps/web, JavaScript)"] -- "/api/v1 JSON + HttpOnly cookies" --> Edge
  subgraph API["Spring Boot app (backend-java)"]
    Edge["EdgeFilter: request id, security headers,<br/>per-IP Redis rate limit, origin check, body limit"]
    Edge --> Ctrl["Controllers: auth, workspaces,<br/>members, sheets, content, revisions"]
    Ctrl --> Auth["Auth: JWT access cookie + live session row"]
    Ctrl --> Svc["Services (@Transactional)"]
    Svc --> Policy["Policy.authorize(): one role table,<br/>non-member = 404"]
    Svc --> Schemas["ContentSchemas: strict per-type validation"]
    Svc --> Audit["AuditService (same transaction)"]
  end
  Svc -- "JdbcTemplate" --> PG[("PostgreSQL 16<br/>schema via Flyway migrations")]
  Edge -- "Lua INCR/EXPIRE" --> R[("Redis 7<br/>rate-limit counters")]
  Ctrl -- "login/signup limits" --> R
```

Request flow for an authorized sheet read: `EdgeFilter` (rate limit, origin) -> controller
validates path, query and body (400 `VALIDATION_ERROR`) -> `Auth.actor()` verifies the
`csa_access` JWT and that its session row is still live (401 `UNAUTHENTICATED`) ->
`Policy.authorize()` reads the caller's role from `workspace_members` (404 for non-members,
403 for members without the permission) -> a query that always filters by `workspace_id`.

## What is built

- **Auth.** Signup, login, refresh, logout, me. Argon2id (m=19456, t=2, p=1, PHC format; a hash
  written by another Argon2 library verifies here, covered by a test). Short-lived HS256 access JWT in an
  HttpOnly SameSite=Strict cookie; an opaque 256-bit refresh token of which only a SHA-256 is stored.
  Refresh rotates atomically; replaying an already-rotated token revokes the whole session and is
  audited. Logout takes effect on the next request (the session row is checked every time).
- **Workspaces and membership.** Create, list (cursor pagination), read, rename; members list, add by
  email, change role, remove, leave; last-owner protection; admins cannot grant OWNER or change
  owners/admins. Audit log endpoint with sanitized metadata.
- **Authorization layer.** One role table (OWNER, ADMIN, EDITOR, COMMENTER, VIEWER) and one
  `authorize()` entry point. A real workspace you do not belong to and a random UUID get the same 404
  body; a sheet ID from another workspace is "Sheet not found".
- **Sheets (catalog).** Create (all five types), list, read, rename, move (deterministic positions,
  deferred unique constraint), archive, restore, duplicate, permanent delete (archived only, OWNER/ADMIN).
- **Content and history.** Strict schemas for RICH_TEXT, TABLE, TASK_BOARD, DIAGRAM and NOTE
  (512 KiB limit), `baseVersion` optimistic concurrency (409 `STALE_VERSION`), ETag, checkpoints,
  autosave sealing, immutable revisions (enforced by the existing database trigger), revision list,
  preview, compare, and restore that always writes a new revision. Links and backlinks derived from
  content, limited to the same workspace. Day 1 (schemaVersion 1) snapshots are upgraded on read.
- **Redis rate limiting.** General per-IP limit (default 600/min, health checks exempt) plus login and
  signup limits per IP and per email, with `retry-after`. Fails closed if Redis is down.
- **Health.** `/health/live` and `/health/ready` (database and Redis checks, 503 when degraded).
- **Day 3: real-time editing.** WebSocket at `/api/v1/collab/workspaces/{ws}/sheets/{sheet}` with the
  protocol in `packages/shared/src/collab/protocol.js` (hello, Yjs sync steps 1 and 2, updates, awareness,
  control messages and close codes). The server keeps a live Yjs document per sheet using a Java
  implementation of the Yjs update format (`collab/yjs`), checked against the real `yjs` library on 40 recorded documents and on 60
  edit scenarios of the sheet mapping (`CollabDocTest`). Updates are appended to `sheet_crdt_updates`,
  compacted, and materialized into `sheet_contents` after a short debounce, so REST reads, history and
  links stay current. Rooms on several instances are joined through Redis pub/sub. Presence with expiry,
  checkpoints from the live document, read-only enforcement for viewers, permission rechecks that close
  a socket when access is removed, and restore resetting the collaboration epoch.
- **Day 4: discussion and notifications.** Comment threads anchored to a sheet, block, cell, task, node
  or edge; plain-text bodies with `<@userId>` mentions; `clientRequestId` idempotency; edit, soft delete
  with a moderation audit entry, resolve and reopen; task-assignment history. Business changes write
  outbox events in the same transaction; a leased worker turns them into notifications idempotently,
  with exponential backoff and a permanent failure after 8 attempts. Notification list, unread count,
  read and read-all, per-type preferences (permission changes cannot be muted), and a Server-Sent
  Events stream with `Last-Event-ID` replay, heartbeat and a per-user stream limit. Invitations by
  email (only a SHA-256 of the token is stored, 7-day expiry, single use, bound to the invited email)
  and ownership transfer (the previous owner becomes ADMIN).
- **Day 5: workspace-aware AI with source references** (`com.collabspace.ai`, routes under
  `/api/v1/workspaces/{id}/ai`). A background indexer chunks every sheet type and its comment threads
  (assignees and mentions by name, never e-mails or user ids), embeds the chunks and stores them in
  `ai_chunks`; a content fingerprint makes it idempotent and an advisory lock stops two instances from
  indexing one sheet twice. Search is hybrid (PostgreSQL full text plus cosine similarity, fused with
  reciprocal rank fusion) and filters by **current membership and active sheets inside the query**, so
  archived sheets and removed members drop out at once. `ask` answers only from retrieved evidence and
  checks every citation: an unknown, forged or unsupporting source is dropped and counted, and an answer
  with no valid source becomes `insufficient_evidence`. `summary`, `decisions` and `task-proposals` use
  the same evidence path; a proposal creates nothing until the person who received it accepts it, and the
  accept goes through the normal board validation and audit. Model output must match a strict schema
  (502 `AI_BAD_OUTPUT` otherwise); there is a kill switch (`AI_ENABLED`), a per-user rate limit, a time
  limit (504 `AI_TIMEOUT`), cancellation, and real-provider calls are off unless
  `AI_REAL_CALLS_ENABLED=true` and then capped per day. Instruction-like text in content is passed as
  data with a warning, and questions, evidence and answers are never logged. Providers: a deterministic
  fake (default), Anthropic's Java SDK (`AI_CHAT_PROVIDER=anthropic`, model `claude-opus-5-5` by default),
  a local Ollama embedding model (`AI_EMBEDDING_PROVIDER=ollama`) and an OpenAI-compatible HTTP embeddings endpoint. Every answer says which kind of provider wrote it.

## Run it

Needs Java 21, Maven 3.9+, PostgreSQL 16 and Redis 7.

```bash
# 1. Data services (from the repository root)
docker compose up -d postgres redis

# 2. Build and test (tests start their own throwaway containers, see below)
cd backend-java
mvn verify            # or from the root: pnpm test:java

# 3. Run on port 4000, where the web dev server proxies /api
cp .env.example .env  # then set JWT_SECRET to a long random string (openssl rand -hex 32)
set -a && . ./.env && set +a
java -jar target/collab-space-api-java-0.1.0.jar     # or from the root: pnpm dev:api

# 4. The web app (from the repository root, in another terminal)
pnpm install && pnpm dev:web   # http://localhost:5173
```

All settings are environment variables; `.env.example` lists every one with its default. Required:
`JWT_SECRET` (32+ characters, startup fails otherwise). The database is configured with
`JDBC_DATABASE_URL`, `DATABASE_USER` and `DATABASE_PASSWORD`. Behind a reverse proxy set
`SERVER_FORWARD_HEADERS_STRATEGY=native` and `SERVER_TOMCAT_REMOTEIP_INTERNAL_PROXIES` (a regular expression)
to the proxy's exact address, so the client address comes from the proxy's `X-Forwarded-For` (rate limits,
sessions and the audit log use it). Without the second setting Tomcat trusts every private and loopback
address, so a client on such a network can pick its own address and get a fresh rate limit per request.

On SIGTERM, `ShutdownDrain` runs first, while the web server still answers: collaboration sockets get close
code 1001 and every live room is written to the database, and notification streams are ended so Spring's
graceful shutdown does not wait for them.

## Tests

`mvn verify` runs JUnit 5 tests against **real PostgreSQL 16 and Redis 7 started by Testcontainers**
(needs a Docker daemon; no mocks of the database or Redis). The full application boots on a random
port and the tests call it over HTTP with cookies, like the browser does. Without Docker, point the
suite at running servers with `CSA_TEST_JDBC_URL`, `CSA_TEST_DB_USER`, `CSA_TEST_DB_PASSWORD` and
`CSA_TEST_REDIS_URL`.

| Suite                    | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AuthTest`               | cookies and hashing, same 401 for wrong password and unknown email, tampered tokens, refresh rotation and reuse detection, logout, login rate limit, origin check                                                                                                                                                                                                                                                                                                                                       |
| `PasswordHasherTest`     | verifies a hash produced by another Argon2 library (`@node-rs/argon2`)                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `AuthorizationTest`      | identical 404 for real and guessed IDs, cross-workspace sheet IDs, full role matrix, admin escalation limits, last owner, revocation on the next request                                                                                                                                                                                                                                                                                                                                                |
| `WorkspaceTest`          | create/rename/audit, cursor pagination, members by email                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SheetCatalogTest`       | all five types, move/archive/restore positions, rename validation, duplicate, delete rules, pagination                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SheetContentTest`       | save + ETag, stale conflict, invalid content per type, 413, checkpoints, compare, restore with sealing, immutability, links/backlinks, assignees, Day 1 upgrade                                                                                                                                                                                                                                                                                                                                         |
| `ContentSchemasTest`     | content schema unit tests (no database)                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `GlobalRateLimitTest`    | per-IP limit trips at the configured max, health exempt, `X-Forwarded-For` ignored without a configured proxy                                                                                                                                                                                                                                                                                                                                                                                           |
| `MigrationAndHealthTest` | every migration applies, health, 404 shape, request IDs, 413/415, JSON errors for event-stream clients                                                                                                                                                                                                                                                                                                                                                                                                  |
| `YDocDifferentialTest`   | the Java Yjs engine decodes, re-encodes and diffs 40 documents recorded from the real `yjs` library to the same bytes and content                                                                                                                                                                                                                                                                                                                                                                       |
| `YDocLocalEditsTest`     | local edits in Java produce updates that `yjs` accepts (recorded)                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `CollabDocTest`          | sheet content to Yjs mapping and back, 60 recorded edit scenarios across the five sheet types, concurrent replicas converge                                                                                                                                                                                                                                                                                                                                                                             |
| `Day3Test`               | two WebSocket clients sync live, concurrent edits converge, presence, checkpoint of the live doc, access removal closes the socket, restore resets the epoch, viewers are read-only, no session = no socket                                                                                                                                                                                                                                                                                             |
| `AiTest`                 | Day 5 against the fake providers: indexing of every type, idempotency, racing indexers, model change, delete cleanup; outsiders 404, no cross-workspace content, archive and removed members filtered in SQL, stale-index labelling; cited answers with stable links, insufficient evidence, forged citations, schema/size/timeout/cancel errors; injection as data, no content in logs, kill switch, rate limit, real-call budget; summary, decisions, proposals with accept/dismiss and member checks |
| `AiEvalTest`             | the versioned evaluation set (`day5-fixture-v1`, 15 cases): retrieval hit@5, answer source hit, citation validity and refusal correctness against fixed thresholds (fake providers only)                                                                                                                                                                                                                                                                                                                |
| `RetrievalEvalTest`      | recall@5 and MRR@10 of the old and new embeddings on a fixed corpus (new model only when an Ollama URL is given)                                                                                                                                                                                                                                                                                                                                                                                        |
| `RealProviderStubTest`   | what the Ollama and Claude providers send and which answers they refuse, against a local stub                                                                                                                                                                                                                                                                                                                                                                                                           |
| `LifecycleTest`          | account deletion erases the person from every table and keeps the team's work; workspace export and its roles                                                                                                                                                                                                                                                                                                                                                                                           |
| `AiUnitTest`             | chunking, the support check, injection flag, strict output schemas, fake embeddings, the HTTP embedder against a local stub server                                                                                                                                                                                                                                                                                                                                                                      |
| `ForwardedClientTest`    | behind a configured proxy: separate limits per forwarded client, an address the client prepends is ignored, an untrusted private address is not skipped, sessions and audit store the real address                                                                                                                                                                                                                                                                                                      |
| `GracefulShutdownTest`   | SIGTERM-style stop with graceful shutdown while a socket is editing and a notification stream is open: close code 1001, the live edit reaches the REST copy, the stream ends, the stop takes well under the grace period                                                                                                                                                                                                                                                                                |
| `Day4Test`               | invitations (single use, email bound, expiry, revoke), ownership transfer, threads, mentions, replies, edits, delete, resolve, outbox delivery and idempotency, backoff and permanent failure, preferences, read state, SSE replay, live push, stream limit and logout                                                                                                                                                                                                                                  |

The Yjs fixtures in `src/test/resources/yjs` were recorded with the scripts in `src/test/node`
(using the repository's `yjs` package and `packages/shared`); the Java tests only read them, so CI needs no
Node for this module. Regenerate the sheet-mapping fixtures with
`node backend-java/src/test/node/collab-doc-fixtures.mjs` from the repository root.

Last local run (2026-12-25): `mvn -B -ntp verify`, **234 tests, 0 failures, 0 errors, 0 skipped**, against
local PostgreSQL 16.15 and Redis 7.0.15 through the `CSA_TEST_*` variables. The evaluation set scored 1.0 on
all four metrics with the fake providers (that measures the fake pipeline, not answer quality). CI runs
`mvn verify` with Testcontainers in the `java` job of `.github/workflows/ci.yml`, and the `browser` job runs
the Day 3 to Day 6 browser workflows against this backend.

## Honest limitations

- **Yjs coverage.** The Java engine handles the content kinds this app's editors produce (maps, arrays,
  text, JSON values, deletions). Updates that carry Yjs `Embed`, `Format` or sub-document content are
  refused with a bad-message close instead of being stored. Compaction merges updates by union rather
  than with yjs's own `mergeUpdates`, so the stored bytes can differ from what the `yjs` library would
  write (they decode to the same document).
- **Cross-instance fan-out** subscribes to a Redis channel pattern per database; `MultiInstanceTest` runs two
  instances on one machine, never behind a real load balancer. Flushing a room before a checkpoint or restore waits for a running snapshot.
- **The notification stream notices a logout at its next recheck** (15 s by default), not immediately.
- **Day 7 (metrics, alert rules, fault-injection, crash-recovery, abuse and two-instance tests, benchmarks)** is
  built; see `docs/day-7-report.md` and `docs/observability.md`. Alerts reached a local receiver, never a person.
  **Not built:** OpenAPI docs.
- **No real Claude model was ever called.** The request and the stop reasons are tested against a local stub
  (`RealProviderStubTest`); the provider is off by default. Real embeddings (Ollama) were measured on a small
  pilot only (`docs/evaluation/README.md`).
- **Two instances may embed the same changed sheet twice.** The model runs outside any transaction, so no lock is held
  meanwhile. Only the newest result is stored.
- **Account deletion** keeps text typed into shared sheets, and there are no retention jobs
  (`docs/data-lifecycle.md`).
- **A closed browser tab does not cancel an AI call here.** The service supports cancellation (tested
  directly), but the routes do not yet wire a client disconnect to it, so the call runs until it
  finishes or reaches `AI_TIMEOUT_MS`.
- **Validation messages.** Error bodies have one shape (`{"error":{code,message,requestId,details}}`), and
  validation details list each `path` and `message`, but some messages are worded differently from the
  browser-side Zod schemas.
- **Load tested on one shared 4-vCPU machine only** (up to 1000 sockets, `docs/measurements/day7-java-realtime.json`); not security audited, never deployed.
