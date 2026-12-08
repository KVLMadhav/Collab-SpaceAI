# Collab Space AI

A secure collaborative workspace: multiple sheet types, real-time editing, comments, tasks,
permissions, version history and workspace-aware AI. Built milestone by milestone; see
[`docs/implementation-plan.md`](docs/implementation-plan.md) for status and
[`docs/day-2-report.md`](docs/day-2-report.md) for the latest verified evidence ([Day 1](docs/day-1-report.md)).

**Current state: Day 2.** Identity, workspaces, roles and the sheet catalog (Day 1); validated content for all five
sheet types, editors, conflict detection on stale saves, immutable version history with restore, cross-sheet links and
backlinks, focus view (Day 2). Real-time collaboration, comments and AI are not built yet: two people editing the same
sheet get a conflict, not a merge.

## Stack

| Part | Choice | Why |
| --- | --- | --- |
| Monorepo | pnpm workspaces, TypeScript | One language and shared types front to back |
| API | Node 22 + Fastify 5 (`apps/api`) | Fast, schema-first, good plugin ecosystem |
| Validation | Zod schemas in `packages/shared` | Same rules in browser and server; also generates OpenAPI |
| Database | PostgreSQL 16, plain SQL migrations | Constraints do real safety work (unique positions, same-workspace links) |
| Cache / limits | Redis 7 | Login rate limits now; presence and pub/sub on Day 3 |
| Web | React 19 + Vite + React Router (`apps/web`) | Smallest real client |
| Passwords | Argon2id (`@node-rs/argon2`) | OWASP's first recommendation |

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
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day2   # editors, history, restore, focus view, conflicts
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
  modules/{collaboration,discussion,notification,ai}   placeholders for Days 3-5
apps/web/src             login, workspace list, sheet sidebar, overview, focus view,
                         editors for all five types, history + restore
packages/shared/src      roles + permission table, sheet content schemas, API contracts
```
