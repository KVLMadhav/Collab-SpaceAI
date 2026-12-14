# Collab Space AI: Java backend (Day 1 to Day 5 port)

A Java 21 / Spring Boot 3.5 port of the **Day 1 to Day 5** parts of the TypeScript API in
`apps/api`. It serves the same REST paths, JSON shapes, cookies, error codes and WebSocket protocol
for those days, on the same database schema (Flyway runs the existing SQL migrations unchanged).

It is a partial port. Day 6 and Day 7 (browser and accessibility gates, metrics, deployment) are
**not built** here. See "Honest limitations" before you point the React app at it.

## Scope

"Day 1 to Day 5" follows the project's day-by-day plan (the build workbook):

| Day | In the plan                                                                               | In this port  |
| --- | ----------------------------------------------------------------------------------------- | ------------- |
| 1   | Identity, sessions, workspaces, membership, roles, authorization, sheet catalog, audit    | Built         |
| 2   | Sheet content schemas, optimistic concurrency, revisions and restore, links and backlinks | Built         |
| 3   | Real-time editing (WebSocket, Yjs), presence                                              | Built         |
| 4   | Comments and mentions, notifications and their live stream, invitations, ownership        | Built         |
| 5   | Workspace-aware AI: search, cited answers, summary, decisions, task proposals             | Built         |
| 6-7 | Product quality gates, metrics, security and scale checks, deployment                     | **Not built** |

## Architecture

```mermaid
flowchart LR
  Web["React app (apps/web, unchanged)"] -- "/api/v1 JSON + HttpOnly cookies" --> Edge
  subgraph API["Spring Boot app (backend-java)"]
    Edge["EdgeFilter: request id, security headers,<br/>per-IP Redis rate limit, origin check, body limit"]
    Edge --> Ctrl["Controllers: auth, workspaces,<br/>members, sheets, content, revisions"]
    Ctrl --> Auth["Auth: JWT access cookie + live session row"]
    Ctrl --> Svc["Services (@Transactional)"]
    Svc --> Policy["Policy.authorize(): one role table,<br/>non-member = 404"]
    Svc --> Schemas["ContentSchemas: strict per-type validation"]
    Svc --> Audit["AuditService (same transaction)"]
  end
  Svc -- "JdbcTemplate" --> PG[("PostgreSQL 16<br/>schema = apps/api migrations via Flyway")]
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
  written by the TypeScript API verifies here, covered by a test). Short-lived HS256 access JWT in an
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
  TypeScript server's protocol (hello, Yjs sync steps 1 and 2, updates, awareness, control messages and
  close codes). The server keeps a live Yjs document per sheet using a Java port of the Yjs update
  format (`collab/yjs`), checked against the real `yjs` library on 40 recorded documents and on 60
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
  and an OpenAI-compatible HTTP embeddings endpoint. Every answer says which kind of provider wrote it.

## Run it

Needs Java 21, Maven 3.9+, PostgreSQL 16 and Redis 7.

```bash
# 1. Data services (from the repository root)
docker compose up -d postgres redis
docker compose exec postgres createdb -U collab collab_space_java

# 2. Build and test (tests start their own throwaway containers, see below)
cd backend-java
mvn verify

# 3. Run on port 4000, where the React dev server proxies /api
JDBC_DATABASE_URL=jdbc:postgresql://localhost:5432/collab_space_java \
REDIS_URL=redis://localhost:6379 \
JWT_SECRET=$(openssl rand -hex 32) \
COOKIE_SECURE=false \
java -jar target/collab-space-api-java-0.1.0.jar

# 4. Optional: the unchanged web app (from the repository root, in another terminal)
pnpm install && pnpm dev:web   # http://localhost:5173
```

Use a **separate database** (`collab_space_java` above). The TypeScript API records migrations in
`schema_migrations`, Flyway in `flyway_schema_history`, so pointing both at one database makes Flyway
try to create tables that already exist. Stop the TypeScript API first: both listen on port 4000.

Configuration uses the TypeScript API's variable names where they exist: `PORT`, `HOST`,
`REDIS_URL`, `JWT_SECRET` (required, 32+ characters, startup fails otherwise),
`ACCESS_TOKEN_TTL_SECONDS`, `REFRESH_TOKEN_TTL_DAYS`, `WEB_ORIGIN`, `COOKIE_SECURE`,
`RATE_LIMIT_MAX`, `LOGIN_RATE_LIMIT_MAX`, `LOGIN_RATE_LIMIT_WINDOW_SECONDS`,
`REVISION_AUTOSAVE_INTERVAL_SECONDS`, the `COLLAB_*` settings (connection limits, snapshot debounce,
heartbeat, auth recheck), `OUTBOX_WORKER_ENABLED`, `OUTBOX_POLL_MS`, `OUTBOX_LEASE_MS`,
`OUTBOX_BACKOFF_BASE_MS`, `OUTBOX_BACKOFF_MAX_MS`, the `NOTIFY_STREAM_*` settings and the Day 5
`AI_*` settings and `ANTHROPIC_API_KEY` (same names and defaults as `apps/api/.env.example`). The database is configured with `JDBC_DATABASE_URL`,
`DATABASE_USER` and `DATABASE_PASSWORD` (JDBC does not take the `postgres://` URL).

## Tests

`mvn verify` runs JUnit 5 tests against **real PostgreSQL 16 and Redis 7 started by Testcontainers**
(needs a Docker daemon; no mocks of the database or Redis). The full application boots on a random
port and the tests call it over HTTP with cookies, like the browser does. Without Docker, point the
suite at running servers with `CSA_TEST_JDBC_URL`, `CSA_TEST_DB_USER`, `CSA_TEST_DB_PASSWORD` and
`CSA_TEST_REDIS_URL`.

| Suite                    | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AuthTest`               | cookies and hashing, same 401 for wrong password and unknown email, tampered tokens, refresh rotation and reuse detection, logout, login rate limit, origin check                                                                                                                                                                                                                                                                                                                                       |
| `PasswordHasherTest`     | verifies a hash produced by the TypeScript API's `@node-rs/argon2`                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `AuthorizationTest`      | identical 404 for real and guessed IDs, cross-workspace sheet IDs, full role matrix, admin escalation limits, last owner, revocation on the next request                                                                                                                                                                                                                                                                                                                                                |
| `WorkspaceTest`          | create/rename/audit, cursor pagination, members by email                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SheetCatalogTest`       | all five types, move/archive/restore positions, rename validation, duplicate, delete rules, pagination                                                                                                                                                                                                                                                                                                                                                                                                  |
| `SheetContentTest`       | save + ETag, stale conflict, invalid content per type, 413, checkpoints, compare, restore with sealing, immutability, links/backlinks, assignees, Day 1 upgrade                                                                                                                                                                                                                                                                                                                                         |
| `ContentSchemasTest`     | schema port unit tests (no database)                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GlobalRateLimitTest`    | per-IP limit trips at the configured max, health exempt                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MigrationAndHealthTest` | the existing migrations apply unchanged, health, 404 shape, request IDs, 413/415, JSON errors for event-stream clients                                                                                                                                                                                                                                                                                                                                                                                  |
| `YDocDifferentialTest`   | the Java Yjs engine decodes, re-encodes and diffs 40 documents recorded from the real `yjs` library to the same bytes and content                                                                                                                                                                                                                                                                                                                                                                       |
| `YDocLocalEditsTest`     | local edits in Java produce updates that `yjs` accepts (recorded)                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `CollabDocTest`          | sheet content to Yjs mapping and back, 60 recorded edit scenarios across the five sheet types, concurrent replicas converge                                                                                                                                                                                                                                                                                                                                                                             |
| `Day3Test`               | two WebSocket clients sync live, concurrent edits converge, presence, checkpoint of the live doc, access removal closes the socket, restore resets the epoch, viewers are read-only, no session = no socket                                                                                                                                                                                                                                                                                             |
| `AiTest`                 | Day 5 against the fake providers: indexing of every type, idempotency, racing indexers, model change, delete cleanup; outsiders 404, no cross-workspace content, archive and removed members filtered in SQL, stale-index labelling; cited answers with stable links, insufficient evidence, forged citations, schema/size/timeout/cancel errors; injection as data, no content in logs, kill switch, rate limit, real-call budget; summary, decisions, proposals with accept/dismiss and member checks |
| `AiEvalTest`             | the versioned evaluation set (`day5-fixture-v1`, 15 cases): retrieval hit@5, answer source hit, citation validity and refusal correctness against fixed thresholds (fake providers only)                                                                                                                                                                                                                                                                                                                |
| `AiUnitTest`             | chunking, the support check, injection flag, strict output schemas, fake embeddings, the HTTP embedder against a local stub server                                                                                                                                                                                                                                                                                                                                                                      |
| `Day4Test`               | invitations (single use, email bound, expiry, revoke), ownership transfer, threads, mentions, replies, edits, delete, resolve, outbox delivery and idempotency, backoff and permanent failure, preferences, read state, SSE replay, live push, stream limit and logout                                                                                                                                                                                                                                  |

The Yjs fixtures in `src/test/resources/yjs` were recorded with the scripts in `src/test/node`
(using the repository's `yjs` package); the Java tests only read them, so CI needs no Node for this module.

Last local run (Day 5): `mvn verify`, **201 tests, 0 failures, 0 errors, 0 skipped**, against local
PostgreSQL 16.15 and Redis 7.0.15 through the `CSA_TEST_*` variables (no Docker in that environment, so
Testcontainers was not used this time; the Day 4 run of 165 tests used Docker 29 and Testcontainers
1.21.4). The evaluation set scored 1.0 on all four metrics with the fake providers. CI runs `mvn verify`
in the `Java backend` job of `.github/workflows/ci.yml`.

## Honest limitations

- **Not checked with the React app in a browser since Day 3 was added.** The REST and WebSocket
  protocol are covered by the tests above, but no end-to-end browser run against this backend has been
  done for live editing, comments or notifications.
- **Yjs coverage.** The Java engine handles the content kinds this app's editors produce (maps, arrays,
  text, JSON values, deletions). Updates that carry Yjs `Embed`, `Format` or sub-document content are
  refused with a bad-message close instead of being stored. Compaction merges updates by union rather
  than with yjs's own `mergeUpdates`, so the stored bytes can differ from what the TypeScript server
  would write (they decode to the same document).
- **Cross-instance fan-out** subscribes to a Redis channel pattern per database; it is exercised in tests
  on one instance only. Flushing a room before a checkpoint or restore waits for a running snapshot.
- **The notification stream notices a logout at its next recheck** (15 s by default), not immediately.
- **Not ported (Day 6+):** `/metrics` (including the AI call and index-run metrics), OpenAPI docs at
  `/docs`.
- **Day 5 was tested with the fake providers only.** No call to a real Claude model and no real
  embeddings service was made; the Anthropic provider compiles against the SDK and is off by default.
  The evaluation numbers measure the fake pipeline, not answer quality.
- **A closed browser tab does not cancel an AI call here.** The service supports cancellation (tested
  directly), but the routes do not yet wire a client disconnect to it, so the call runs until it
  finishes or reaches `AI_TIMEOUT_MS`.
- **Contract differences.** Zod validation messages are reproduced in shape (`path`, `message`) but not
  always word for word. Framework-level errors use the standard error shape with codes `INVALID_JSON`,
  `BODY_TOO_LARGE` and `UNSUPPORTED_MEDIA_TYPE`, which may differ from Fastify's codes. `TRUST_PROXY` is
  not ported: the client address is always the socket address, so behind a proxy every user shares one
  rate limit.
- **Do not run this backend and the TypeScript API on one database** (different migration tables, and
  both would run real-time rooms and outbox workers for the same sheets).
- **Not load tested, not security audited, never deployed.**
