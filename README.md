# Collab Space AI

A secure collaborative workspace: multiple sheet types, real-time editing, comments, tasks,
permissions, version history and workspace-aware AI. Built milestone by milestone; see
[`docs/implementation-plan.md`](docs/implementation-plan.md) for status and
[`docs/final-verification-report.md`](docs/final-verification-report.md) for the verified evidence (daily
reports: [Day 1](docs/day-1-report.md), [2](docs/day-2-report.md), [3](docs/day-3-report.md),
[4](docs/day-4-report.md), [5](docs/day-5-report.md), [6](docs/day-6-report.md), [7](docs/day-7-report.md)).

**Current state: Day 7 (handover).** Safe for a **local** portfolio demo; not ready for public deployment (see
the final report, section 9). Architecture and flow diagrams: [`docs/architecture.md`](docs/architecture.md).
Security: [`docs/threat-model.md`](docs/threat-model.md). Operations: [`docs/observability.md`](docs/observability.md),
[`docs/deployment.md`](docs/deployment.md). What may be claimed: [`docs/portfolio-claims.md`](docs/portfolio-claims.md).

Feature history: Identity, workspaces, roles and the sheet catalog (Day 1); validated content for all five
sheet types, editors, version history with restore, links, focus view (Day 2); real-time co-editing with Yjs over
authenticated WebSocket rooms, live cursors and presence, reconnect with offline edits, restore epochs (Day 3);
anchored comment threads with mentions, task assignment history, invitations and ownership transfer, in-app
notifications through a transactional outbox, a retrying background worker and a live stream (Day 4);
a workspace-aware assistant with permission-filtered hybrid search, cited answers, summaries, unresolved-decision
detection and task suggestions that need explicit confirmation (Day 5). By default the AI uses deterministic
**fake** providers and never calls a paid model; a real Claude provider is opt-in and has not been run (see the
Day 5 report). Accessible workflows, CI and containers (Day 6). Fault injection, security tests, metrics and
alerts, local measurements and a Google Cloud configuration (Day 7, not deployed).

## Prerequisites

- Containers only: Docker with Compose v2 (and Node 22 on the host for the optional demo seed).
- Development: Node 22+, pnpm 10 (`corepack enable`), PostgreSQL 16, Redis 7; Chrome for the browser checks.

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

## Quick start with containers (recommended for a demo)

Needs Docker with Compose v2. Nothing secret is committed: you supply the JWT secret.

```bash
export JWT_SECRET=$(openssl rand -hex 32)
docker compose --profile app up -d --build --wait   # postgres, redis, migrate (one-shot), api, worker, web
SEED_BASE=http://localhost:8080 node scripts/seed-demo.mjs   # optional demo data (needs Node 22 on the host)
open http://localhost:8080                             # sign in as ann@demo.local / "demo password 123"
docker compose --profile app logs -f api               # logs
docker compose --profile app down                      # stop (data kept in the pgdata/redisdata volumes)
docker compose --profile app down -v                   # stop and RESET all data
# Day 7: with Prometheus and the alert rules on http://localhost:9090
export METRICS_TOKEN=$(openssl rand -hex 16)
docker compose --profile app --profile observability up -d --build --wait
```

Port clashes with a local PostgreSQL/Redis: `PG_PORT=55432 REDIS_PORT=56379 docker compose ...`. Behind a
TLS-intercepting proxy, pass its CA for the image build: `EXTRA_CA_CERT=/path/ca.pem docker compose ... --build`.
The containers run `NODE_ENV=production` with Secure cookies; browsers accept those on `http://localhost` only,
so any other host needs HTTPS in front.

## First run (development)

Prerequisites: Node 22+, pnpm 10 (`corepack enable`), PostgreSQL 16 and Redis 7.

```bash
pnpm install
# Option A: data services in containers (needs Docker)
docker compose up -d postgres redis
# Option B: local services. Create role "collab" (password collab_local_dev) and
# databases collab_space and collab_space_test.

cp apps/api/.env.example apps/api/.env     # then set JWT_SECRET to a long random string
set -a && . apps/api/.env && set +a
pnpm db:migrate                            # applies migrations; second run says "database is up to date"
pnpm format:check && pnpm typecheck && pnpm lint
pnpm test                                  # shared + web + api tests (api tests use collab_space_test and Redis DB 15)

pnpm dev:api                               # http://127.0.0.1:4000  (API docs at /docs)
pnpm dev:web                               # http://localhost:5173  (proxies /api to the API)
pnpm seed:demo                             # optional: demo team with all five sheet types (needs dev:api)
# browser checks, with dev:web running and Chrome installed:
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e        # Day 1 flow (needs dev:api)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day2   # editors, history, restore, focus view (needs dev:api)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day3   # two users, live editing (starts its own API)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day4   # comments, mentions, notifications, invitations (starts its own API)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day5   # assistant: cited answer, refusal, task confirmation (starts its own API)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day6   # main two-user workflow + axe-core accessibility scans (starts its own API)
# the same Day 6 workflow against the containers:
E2E_EXTERNAL_API=1 WEB_URL=http://localhost:8080 E2E_READY_URL=http://localhost:8080/healthz pnpm test:e2e:day6
pnpm eval:ai                                             # AI evaluation set v1 with the fake providers
pnpm worker                                              # optional standalone outbox worker (the API runs one by default)
pnpm load:collab                                         # WebSocket load test against dev:api
# Day 7 (both use the development database from apps/api/.env; fault:crash starts its own API processes):
pnpm fault:crash 10                                      # SIGKILL the API while clients type; checks no acknowledged edit is lost
pnpm bench                                               # local latency/throughput numbers (start the API with high limits, see the script header)
```

## Backup, restore and reset

```bash
pg_dump --format=custom --no-owner "$DATABASE_URL" > collab-$(date +%F).dump          # backup
createdb collab_space_restore && pg_restore --no-owner -d postgres://collab:collab_local_dev@localhost:5432/collab_space_restore collab-YYYY-MM-DD.dump
DATABASE_URL=postgres://collab:collab_local_dev@localhost:5432/collab_space_restore pnpm db:migrate   # "database is up to date"
docker compose --profile app down -v                                                    # reset the container stack
dropdb collab_space && createdb collab_space && pnpm db:migrate                         # reset a local database
```

Cloud backups (Cloud SQL point-in-time recovery) and rollback: [`docs/deployment.md`](docs/deployment.md).

## Troubleshooting

| Symptom                                                          | Cause and fix                                                                                                                                             |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API exits at start with `Invalid environment configuration`      | A variable is missing or weak (names only are printed). Set `JWT_SECRET` (32+ chars); in production `COOKIE_SECURE=true`; `METRICS_TOKEN` needs 16+ chars |
| `port is already allocated` from compose                         | Local PostgreSQL/Redis on 5432/6379: `PG_PORT=55432 REDIS_PORT=56379 docker compose ...`                                                                  |
| Image build fails with TLS errors behind a corporate proxy       | `EXTRA_CA_CERT=/path/ca.pem docker compose ... --build`                                                                                                   |
| Signed in, but every request is 401 on a non-localhost host      | Secure cookies need HTTPS; put TLS in front, or use `http://localhost`                                                                                    |
| `/health/ready` is 503                                           | It names the dependency: `{"checks":{"database":"ok","redis":"unavailable"}}`. While Redis is down all REST requests fail closed (rate limiter)           |
| Everyone gets rate limited behind a proxy                        | `TRUST_PROXY` must list the proxy (the containers use `uniquelocal`)                                                                                      |
| Browser check fails with `csp violation`                         | New code used an inline `<style>`/`style` element or `eval`; see `apps/web/src/useDynamicCss.ts`                                                          |
| Web tests report broken jest-dom types after a dependency change | `rm -rf node_modules && pnpm install`                                                                                                                     |

CI (`.github/workflows/ci.yml`) runs the same commands on every pull request: format, lint, type check; tests
against PostgreSQL and Redis service containers plus build and the AI eval; the Day 6 and Day 5 browser
workflows; and the container stack (`docker compose --profile app up --wait`). Failure evidence (Playwright
traces, screenshots, console and failed-request logs) is uploaded only when a browser job fails.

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
  modules/health         /health/live, /health/ready, /metrics (Day 7)
  lib/metrics.ts         Prometheus registry and low-cardinality metrics
  modules/collaboration  WebSocket rooms, Yjs sync, presence, persistence/compaction, epochs
  modules/discussion     comment threads, mentions, resolve, assignment history
  modules/notification   outbox, background worker (retry/backoff/dead letter), inbox, SSE stream
  modules/ai             indexer, permission-filtered hybrid search, assistant (answers, summary,
                         decisions, task proposals), fake + real providers
apps/web/src             login, workspace list, sheet sidebar, overview, focus view,
                         editors for all five types, history + restore
apps/api/test           integration tests; fault-proxy.ts + resilience.test.ts inject outages
apps/api/scripts        load-collab.mjs, bench.ts, crash-recovery.ts
deploy/observability    Prometheus config, alert rules and their unit tests
deploy/gcp              Terraform for Cloud Run + Cloud SQL + Memorystore (validated, not applied)
packages/shared/src      roles + permission table, sheet content schemas, API contracts,
                         collab/ (CRDT document layout, wire protocol, convergence tests)
```
