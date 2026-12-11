# Collab Space AI: Java backend (Day 1 + Day 2 port)

A Java 21 / Spring Boot 3.5 port of the **Day 1 and Day 2** parts of the TypeScript API in
`apps/api`. It serves the same REST paths, JSON shapes, cookies and error codes for those days,
on the same database schema (Flyway runs the existing SQL migrations unchanged).

It is a partial port. Everything from Day 3 onward, including the real-time WebSocket relay, is
**not built** here. See "What is not built" before you point the React app at it.

## Scope

"Day 1 and Day 2" follows the project's day-by-day plan (the build workbook):

| Day | In the plan                                                                               | In this port  |
| --- | ----------------------------------------------------------------------------------------- | ------------- |
| 1   | Identity, sessions, workspaces, membership, roles, authorization, sheet catalog, audit    | Built         |
| 2   | Sheet content schemas, optimistic concurrency, revisions and restore, links and backlinks | Built         |
| 3   | Real-time editing (WebSocket, Yjs), presence                                              | **Not built** |
| 4-7 | Comments, notifications, invitations, AI, metrics, deployment                             | **Not built** |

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
`REVISION_AUTOSAVE_INTERVAL_SECONDS`. The database is configured with `JDBC_DATABASE_URL`,
`DATABASE_USER` and `DATABASE_PASSWORD` (JDBC does not take the `postgres://` URL).

## Tests

`mvn verify` runs JUnit 5 tests against **real PostgreSQL 16 and Redis 7 started by Testcontainers**
(needs a Docker daemon; no mocks of the database or Redis). The full application boots on a random
port and the tests call it over HTTP with cookies, like the browser does. Without Docker, point the
suite at running servers with `CSA_TEST_JDBC_URL`, `CSA_TEST_DB_USER`, `CSA_TEST_DB_PASSWORD` and
`CSA_TEST_REDIS_URL`.

| Suite                    | Covers                                                                                                                                                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AuthTest`               | cookies and hashing, duplicate email, same 401 for wrong password and unknown email, tampered tokens, refresh rotation and reuse detection, logout, login rate limit, origin check, malformed JSON                                       |
| `PasswordHasherTest`     | verifies a hash produced by the TypeScript API's `@node-rs/argon2`                                                                                                                                                                       |
| `AuthorizationTest`      | identical 404 for real and guessed IDs on 7 routes, cross-workspace sheet IDs, full role matrix, admin escalation limits, last owner, revocation on the next request, body cannot choose the user                                        |
| `WorkspaceTest`          | create/rename/audit, cursor pagination, members by email                                                                                                                                                                                 |
| `SheetCatalogTest`       | all five types, move/archive/restore positions, rename validation, duplicate, delete rules, pagination                                                                                                                                   |
| `SheetContentTest`       | save + ETag, stale conflict, invalid content per type, 413 size limit, checkpoints, compare, pagination, restore with sealing, autosave rule, DB-level immutability, links/backlinks scope, assignees, Day 1 upgrade, archived read-only |
| `ContentSchemasTest`     | schema port unit tests (no database)                                                                                                                                                                                                     |
| `GlobalRateLimitTest`    | per-IP limit trips at the configured max, health exempt                                                                                                                                                                                  |
| `MigrationAndHealthTest` | the five existing migrations apply unchanged, health, 404 shape, request IDs, 413/415                                                                                                                                                    |

Last local run: `mvn clean verify`, **56 tests, 0 failures, 0 errors, 0 skipped** (Docker 29,
Testcontainers 1.21.4). There is no CI job for this module yet: the repository's workflow
(`.github/workflows/ci.yml`) only runs the TypeScript checks.

## Honest limitations

- **No WebSocket, so the unchanged React app cannot edit sheet content against this backend.** The web
  app loads and edits sheet content through the Day 3 real-time connection. Checked with a Playwright
  run against this backend: signup, workspace creation, adding sheets, moving, archiving and restoring
  in the sidebar, and the version-history panel work; the sheet editor stays on "Reconnecting… /
  Loading content…". The REST content endpoints themselves work (covered by `SheetContentTest`).
- **The opaque relay was not built.** The requested design (store each binary Yjs update in Postgres,
  acknowledge after commit, fan out through Redis pub/sub, no server-side CRDT merge) belongs to Day 3
  and is out of this port's scope. Note for whoever builds it: an opaque relay cannot validate content or
  materialize `sheet_contents` from Yjs updates the way the TypeScript server does, so REST reads, history
  and link extraction would go stale unless the client also saves snapshots.
- **Not ported (Day 3+):** comments, notifications and their stream, invitations, ownership transfer,
  presence, search and AI, `/metrics`, OpenAPI docs at `/docs`, task-assignment history and outbox
  events. The web app calls some of these on every page and gets 404s.
- **Restore does not reset the collaboration epoch** (`sheet_crdt_documents`), because nothing here
  writes those tables. Do not run this backend and the TypeScript real-time server on one database.
- **Contract differences.** Zod validation messages are reproduced in shape (`path`, `message`) but not
  word for word. Framework-level errors use the standard error shape with codes `INVALID_JSON`,
  `BODY_TOO_LARGE` and `UNSUPPORTED_MEDIA_TYPE`, which may differ from Fastify's codes. `TRUST_PROXY` is
  not ported: the client address is always the socket address, so behind a proxy every user shares one
  rate limit. URL safety checking approximates the WHATWG URL parser rather than reusing it.
- **Not load tested, not security audited, never deployed.**
