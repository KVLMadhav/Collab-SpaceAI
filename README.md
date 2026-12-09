# Collab Space AI

A secure collaborative workspace: multiple sheet types, real-time editing, comments, tasks,
permissions, version history and workspace-aware AI. Built milestone by milestone; see
[`docs/implementation-plan.md`](docs/implementation-plan.md) for status and
[`docs/day-5-report.md`](docs/day-5-report.md) for the latest verified evidence ([Day 1](docs/day-1-report.md), [Day 2](docs/day-2-report.md), [Day 3](docs/day-3-report.md), [Day 4](docs/day-4-report.md)).

**Current state: Day 5.** Identity, workspaces, roles and the sheet catalog (Day 1); validated content for all five
sheet types, editors, version history with restore, links, focus view (Day 2); real-time co-editing with Yjs over
authenticated WebSocket rooms, live cursors and presence, reconnect with offline edits, restore epochs (Day 3);
anchored comment threads with mentions, task assignment history, invitations and ownership transfer, in-app
notifications through a transactional outbox, a retrying background worker and a live stream (Day 4);
a workspace-aware assistant with permission-filtered hybrid search, cited answers, summaries, unresolved-decision
detection and task suggestions that need explicit confirmation (Day 5). By default the AI uses deterministic
**fake** providers and never calls a paid model; a real Claude provider is opt-in and has not been run (see the
Day 5 report).

## Stack

| Part           | Choice                                                                                                    | Why                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Monorepo       | pnpm workspaces, TypeScript                                                                               | One language and shared types front to back                              |
| API            | Node 22 + Fastify 5 (`apps/api`)                                                                          | Fast, schema-first, good plugin ecosystem                                |
| Validation     | Zod schemas in `packages/shared`                                                                          | Same rules in browser and server; also generates OpenAPI                 |
| Database       | PostgreSQL 16, plain SQL migrations                                                                       | Constraints do real safety work (unique positions, same-workspace links) |
| Cache / limits | Redis 7                                                                                                   | Rate limits, presence (TTL), pub/sub between API instances               |
| Real time      | Yjs CRDT + WebSockets (`@fastify/websocket`)                                                              | Merges concurrent and offline edits; see Day 3 report                    |
| Web            | React 19 + Vite + React Router (`apps/web`)                                                               | Smallest real client                                                     |
| AI             | Postgres full text + `real[]` vectors, fake providers by default, Claude via `@anthropic-ai/sdk` (opt-in) | Search and permissions in one database; no paid calls unless enabled     |
| Passwords      | Argon2id (`@node-rs/argon2`)                                                                              | OWASP's first recommendation                                             |

## First run

Prerequisites: Node 22+, pnpm 10 (`corepack enable`), PostgreSQL 16 and Redis 7.

```bash
pnpm install
# Option A: containers (needs Docker)
docker compose up -d
# Option B: local services. Create role "collab" (password collab_local_dev) and
# databases collab_space and collab_space_test.

cp apps/api/.env.example apps/api/.env     # then set JWT_SECRET to a long random string
set -a && . apps/api/.env && set +a
pnpm db:migrate                            # applies migrations; second run says "database is up to date"
pnpm test                                  # shared + web + api tests (api tests use collab_space_test and Redis DB 15)
pnpm typecheck && pnpm lint

pnpm dev:api                               # http://127.0.0.1:4000  (API docs at /docs)
pnpm dev:web                               # http://localhost:5173  (proxies /api to the API)
# optional, with both servers running and Chrome installed:
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e        # Day 1 flow
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day2   # editors, history, restore, focus view
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day3   # two users, two browsers, live editing (starts its own API; needs dev:web)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day4   # comments, mentions, notifications, invitations (starts its own API)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day5   # assistant: cited answer, refusal, task confirmation (starts its own API)
pnpm eval:ai                                             # AI evaluation set v1 with the fake providers
pnpm worker                                              # optional standalone outbox worker (the API runs one by default)
pnpm load:collab                                         # WebSocket load test against dev:api
```

## Layout

```
apps/api/src/
  config.ts              env validation (refuses weak/missing secrets)
  app.ts                 errors, correlation IDs, logging redaction, docs, rate limits
  db/                    pool, migration runner, migrations/NNNN_*.sql
  modules/identity       signup, login, refresh rotation, logout, requireAuth
  modules/workspace      workspaces, members, policy.ts (the one authorization layer)
  modules/sheets         catalog (create, rename, move, duplicate, archive, restore, delete),
                         content + optimistic concurrency, revisions, restore, links
  modules/audit          audit events (secrets stripped)
  modules/health         /health/live, /health/ready
  modules/collaboration  WebSocket rooms, Yjs sync, presence, persistence/compaction, epochs
  modules/discussion     comment threads, mentions, resolve, assignment history
  modules/notification   outbox, background worker (retry/backoff/dead letter), inbox, SSE stream
  modules/ai             indexer, permission-filtered hybrid search, assistant (answers, summary,
                         decisions, task proposals), fake + real providers
apps/web/src             login, workspace list, sheet sidebar, overview, focus view,
                         editors for all five types, history + restore
packages/shared/src      roles + permission table, sheet content schemas, API contracts,
                         collab/ (CRDT document layout, wire protocol, convergence tests)
```
