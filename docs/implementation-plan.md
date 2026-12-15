# Collab Space AI: Implementation plan

This plan tracks seven milestones. A milestone is marked **complete** only when
every acceptance check under it has a named command that ran and passed
(see the matching `docs/day-N-report.md`). "Planned" means no code exists yet.

Status legend: `COMPLETE` (all checks PASS), `PARTIAL` (some checks NOT TESTED or FAIL),
`PLANNED` (not started).

## Starting point (recorded before Day 1)

- The repository was empty: no files, no git history, no `AGENTS.md`, no README,
  no package files, migrations, tests or Docker files. There was nothing to run as a
  baseline check, so the baseline result is "no checks exist" rather than PASS.
- The stack is a Java 21 / Spring Boot backend, a React frontend in plain JavaScript, PostgreSQL,
  Redis, and a WebSocket real-time service inside the backend (arrives on Day 3). No TypeScript.
  (The first version of Days 1 to 7 used a TypeScript Node API and a TypeScript web app; both were
  replaced. See "Stack change" below.)

## Architecture in one paragraph

One deployable Java service (`backend-java`, Spring Boot) organised as a **modular
monolith** with packages `identity`, `workspace`, `sheets`, `audit`, `collab`, `discussion`,
`notification` and `ai` (Days 1 to 5). Flyway applies the SQL migrations at startup. `apps/web` is a React
(Vite) client in JavaScript. `packages/shared` holds the Zod schemas, role/permission tables, sheet content
contracts and the Yjs document layout the browser uses; the Java backend has its own copies of these rules
(`ContentSchemas`, `Role`, `CollabDoc`); the Yjs layout is checked against fixtures recorded from the shared
code (`CollabDocTest`). PostgreSQL is the system of
record; Redis backs rate limiting, presence and pub/sub between instances.

## Milestones

### Day 1: Foundation, identity and workspace model (status in `docs/day-1-report.md`)
Acceptance checks:
1. Flyway applies all migrations to an empty PostgreSQL database (`MigrationAndHealthTest.flywayAppliesEveryMigration`).
2. `pnpm test:java` passes backend tests covering: unauthenticated access (401), every role
   (OWNER, ADMIN, EDITOR, COMMENTER, VIEWER), cross-workspace guessed IDs (404 with no
   existence leak), revoked sessions (401), refresh rotation, login rate limiting (429),
   and that secrets never appear in logs or audit events.
3. `pnpm format:check` and `pnpm lint` pass.
4. `pnpm --filter @collab/web build` passes and the frontend lists sheets from the real API.
5. A real user can sign up, log in, create a workspace, create/rename/reorder/archive/restore
   sheets, and cannot open a workspace they are not a member of (manual or scripted HTTP check).

### Day 2: Sheet types, content and version history (status in `docs/day-2-report.md`: all four checks PASS; live multi-user editing NOT TESTED, by design until Day 3)
Acceptance checks:
1. All five sheet types (RICH_TEXT, TABLE, TASK_BOARD, DIAGRAM, NOTE) persist validated content with stable internal IDs.
2. A stale update (old base version) returns 409 Conflict instead of overwriting.
3. Restoring a revision creates a new revision and keeps earlier history.
4. Focus view and cross-sheet links enforce workspace permissions (tests for cross-workspace links).

### Day 3: Real-time editing, presence and recovery (status in `docs/day-3-report.md`: all four checks PASS; docker compose and multi-instance with browsers NOT TESTED)
Acceptance checks:
1. Two clients converge after concurrent edits and after reconnecting (deterministic CRDT convergence tests).
2. Presence expires and never enters durable content or audit history.
3. A role change immediately blocks further unauthorized real-time updates.
4. The report separates deterministic convergence tests from screenshots and mocks.

### Day 4: Comments, mentions, tasks and notifications (status in `docs/day-4-report.md`: all four checks PASS; email delivery not built by design; docker compose, multi-instance with browsers and screen reader NOT TESTED)
Acceptance checks:
1. Comments stay understandable when their anchor is deleted.
2. Mentions and assignments accept only authorized workspace members.
3. Business changes and notification events commit atomically (outbox pattern).
4. Duplicate worker delivery does not create duplicate notifications (idempotency keys).

### Day 5: Workspace-aware AI with source references (status in `docs/day-5-report.md`: all four checks PASS with the fake providers; real model, real embeddings and local model NOT TESTED)
Acceptance checks:
1. Every answer source is authorized, valid, and links to a real workspace item.
2. Unsupported questions get a clear insufficient-evidence response.
3. Task conversion proposes an action and never silently creates or assigns it.
4. Fake-provider and real-provider evidence are labelled separately.

### Stack change (Days 1 to 5 on Java and JavaScript)
The TypeScript API (`apps/api`) was removed after the Java backend was checked against it call by call
(every web-app API call: same status codes, error codes and JSON shapes) and the web app and shared code were
converted to JavaScript. The day reports below were written for the TypeScript version; their PASS results
were measured on that code. Current results: `docs/final-verification-report.md`.

### Day 6: Complete product experience and quality gates (status in `docs/day-6-report.md`, Java and JavaScript: all four checks PASS; screen-reader testing NOT TESTED)
Acceptance checks:
1. Every implemented sheet type works through the real backend and real-time layer.
2. Core workflows pass keyboard and automated accessibility checks.
3. The main two-user scenario has a deterministic browser test.
4. CI and containers let a new developer start the stack with documented commands.

### Day 7: Security, scale, deployment and handover (status in `docs/day-7-report.md`: PASS on the TypeScript version. The Java backend does not yet include the Day 7 metrics, alert rules, fault-injection, crash-recovery and benchmark work: PARTIAL)
Acceptance checks:
1. Every PASS in the final report has an exact command and observed evidence.
2. Security and collaboration-recovery scenarios have clear results and remaining risks.
3. Measurements include environment and data context, with no unsupported scale claims.
4. The final report says whether the project is safe for a local demo and what is untested.
