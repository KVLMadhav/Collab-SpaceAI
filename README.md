<div align="center">

# Collab Space AI

**A real-time collaborative workspace with a permission-aware AI assistant that cites its sources.**

Five sheet types · live co-editing with CRDTs · comments, mentions and tasks · version history with restore · workspace-scoped AI search and answers

[![CI](https://github.com/kvlmadhav/collabspaceai/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kvlmadhav/collabspaceai/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)
![Node](https://img.shields.io/badge/Node-22-339933)
![Tests](https://img.shields.io/badge/tests-342%20passing-2ea44f)
![WCAG](<https://img.shields.io/badge/axe--core-0%20violations%20(17%20views)-6f42c1>)

[Quick start](#quick-start) · [Screenshots](#screenshots) · [Architecture](docs/architecture.md) · [What is verified](#what-is-verified) · [Limitations](#honest-limitations) · [All docs](#documentation-map)

</div>

---

## Why this project is worth a look

Most "collaborative app" demos stop at a shared text box. This one goes after the hard parts and shows the evidence:

- **No acknowledged edit is lost.** Edits are acknowledged only after they are stored. In 10 rounds of `SIGKILL`-ing the API while two clients typed, **0 acknowledged edits were lost** and every client converged.
- **Workspaces are really isolated.** One authorization layer (`policy.ts`) guards REST, WebSockets, comments, notifications and AI search. Outsiders get the same `404` for real and guessed ids.
- **The AI cannot leak or invent.** Retrieval is filtered by the asker's permissions before ranking, every citation is verified against the evidence, and AI-suggested tasks are never created without explicit confirmation.
- **Failure was tested on purpose.** Fault injection through a TCP proxy found a bug where a database failover would crash every API instance. It is fixed and has a regression test.
- **Engineering hygiene end to end.** Strict CSP, Argon2id, rotating refresh tokens with reuse detection, Prometheus metrics with 15 unit-tested alert rules, CI with real PostgreSQL/Redis, browser workflows and container start-up.

Built in seven daily milestones, each with a written report that labels every claim **PASS**, **FAIL** or **NOT TESTED**.

## Screenshots

Captured from the local dev servers with the demo seed (`pnpm seed:demo`). The UI is deliberately plain and accessible; the work is in the behaviour behind it.

| Two users editing live (Ben's cursor and presence, seen from Ann's screen) | Assistant answer with a verified source link (fake provider, labelled as such) |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| ![Live co-editing with presence](docs/screenshots/live-collab.png)         | ![Assistant with cited source](docs/screenshots/assistant.png)                 |
| **Diagram sheet**                                                          | **Task board sheet**                                                           |
| ![Diagram sheet](docs/screenshots/sheet-diagram.png)                       | ![Task board sheet](docs/screenshots/sheet-task-board.png)                     |

## Features, milestone by milestone

| Day | Milestone                    | What it added                                                                                                                                                                                       | Report                                                                            |
| --- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 1   | Identity and workspaces      | Sign-up/login with Argon2id, HttpOnly cookies and refresh rotation; workspaces with Owner/Editor/Viewer roles; sheet catalog (create, rename, move, duplicate, archive, restore, delete); audit log | [Day 1](docs/day-1-report.md)                                                     |
| 2   | Sheet content                | Validated content for **rich text, table, task board, diagram and note**; editors for all five; optimistic concurrency; version history with restore; links and backlinks; focus view               | [Day 2](docs/day-2-report.md)                                                     |
| 3   | Real-time collaboration      | Yjs CRDT co-editing over authenticated WebSocket rooms; live cursors and presence; offline edits and reconnect; restore epochs so stale clients cannot overwrite a restore                          | [Day 3](docs/day-3-report.md)                                                     |
| 4   | Discussion and notifications | Anchored comment threads, @mentions, task assignment history, invitations, ownership transfer; notifications through a transactional outbox with retrying workers, dead letters and a live stream   | [Day 4](docs/day-4-report.md)                                                     |
| 5   | Workspace-aware AI           | Permission-filtered hybrid search (Postgres full text + vectors); cited answers, summaries, open-decision detection, task suggestions that need confirmation                                        | [Day 5](docs/day-5-report.md)                                                     |
| 6   | Product quality              | Accessible workflows (axe-core: 17 views, 0 violations), two-user browser tests, Dockerfile + Compose, CI pipeline, demo seed                                                                       | [Day 6](docs/day-6-report.md)                                                     |
| 7   | Hardening and handover       | Fault injection, 13 security threat scenarios, Prometheus metrics and alerts, local benchmarks, Google Cloud Terraform (validated, **not applied**)                                                 | [Day 7](docs/day-7-report.md) · [Final report](docs/final-verification-report.md) |

## Architecture

```mermaid
flowchart LR
  B[React SPA + Yjs provider] -->|HTTPS + WebSocket| N[nginx<br/>strict CSP]
  N --> API[Fastify API<br/>identity · workspace policy · sheets<br/>collaboration hub · discussion<br/>notifications · AI]
  API --> PG[(PostgreSQL 16<br/>data, CRDT log, outbox,<br/>full text + vectors)]
  API --> RD[(Redis 7<br/>rate limits, presence,<br/>pub/sub between instances)]
  W[Worker<br/>outbox + indexer] --> PG
  API -.opt-in.-> LLM[Claude provider<br/>fake by default]
  P[Prometheus] --> API
```

Full diagrams (components, data model, auth and sync sequences): [docs/architecture.md](docs/architecture.md). Threat model: [docs/threat-model.md](docs/threat-model.md).

## Tech stack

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

## What is verified

From the [final verification report](docs/final-verification-report.md). **PASS** means the exact command ran and passed; **NOT TESTED** means it did not run.

| Check                                                                                                                                               | Result               |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Format, type check, lint                                                                                                                            | **PASS**             |
| Unit + integration tests (`pnpm test`: shared 38, web 40, api 264)                                                                                  | **PASS**             |
| Browser workflows Day 1–6, including two users and accessibility scans                                                                              | **PASS**             |
| Day 6 workflow against the containers under strict CSP (0 violations)                                                                               | **PASS**             |
| 13 security threat scenarios (revoked sessions, role bypass, guessed ids, forged rooms, prompt injection with the fake provider, forged citations…) | **PASS**             |
| Crash recovery: 10 `SIGKILL` rounds, 0 acknowledged edits lost                                                                                      | **PASS**             |
| PostgreSQL and Redis outages during live editing                                                                                                    | **PASS** after fixes |
| Backup and restore with `pg_dump` / `pg_restore`                                                                                                    | **PASS**             |
| Alert rules (`promtool`) and Terraform `validate`                                                                                                   | **PASS**             |
| Real AI model (Claude) answers and prompt-injection resistance                                                                                      | **NOT TESTED**       |
| Cloud deployment                                                                                                                                    | **NOT TESTED**       |
| Screen reader (NVDA / VoiceOver)                                                                                                                    | **NOT TESTED**       |

**Local measurements** (one shared 4-vCPU machine, not production capacity): 500 concurrent WebSocket clients at ~970 edits/s with p99 delivery 139 ms; at 1,000 clients it saturated (p99 1.2 s) but every room converged with no lost updates. Small REST reads p95 under 10 ms; hybrid search p95 19 ms. Raw data in [docs/measurements/](docs/measurements/).

## Honest limitations

This is a **local portfolio demo**, not a production service. Specifically:

- **No real AI model was ever called.** All AI behaviour is verified with deterministic fake providers. A Claude provider exists (`AI_CHAT_PROVIDER=anthropic`) but has never been run.
- **Never deployed.** The Google Cloud Terraform passes `terraform validate` but has never been applied.
- **Accessibility is automated-only.** axe-core reports 0 WCAG 2.2 AA violations across 17 views; no screen-reader testing was done.
- **One unexplained flaky test.** The Day 6 two-user browser workflow failed to converge once in about 12 runs. It has not been reproduced since and its cause is unknown.
- **No data lifecycle.** No retention jobs, account deletion or data export, so it is not GDPR-ready.
- **No external security review.** The security tests were written by the same author as the code.

What may and may not be claimed about the project is spelled out in [docs/portfolio-claims.md](docs/portfolio-claims.md).

## Quick start

Prerequisites: Docker with Compose v2 for containers; Node 22+, pnpm 10 (`corepack enable`), PostgreSQL 16 and Redis 7 for development; Chrome for browser checks.

### Option 1: containers (recommended for a demo)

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

### Option 2: local development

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

## Running the tests

```bash
pnpm format:check && pnpm typecheck && pnpm lint   # static checks
pnpm test                                          # unit + integration (needs PostgreSQL + Redis)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day6   # main two-user workflow + accessibility scans
pnpm eval:ai                                       # AI evaluation set with the fake providers
pnpm fault:crash 10                                # crash-recovery check
```

CI (`.github/workflows/ci.yml`) runs on every pull request: format, lint and type check; tests against PostgreSQL and Redis service containers plus build and the AI eval; the Day 5 and Day 6 browser workflows; the container stack; alert-rule and Terraform validation. Failure evidence (Playwright traces, screenshots, logs) is uploaded when a browser job fails.

## Documentation map

| Document                                                       | What you will find                                                                                                                                                                                                            |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Final verification report](docs/final-verification-report.md) | Every check with PASS / FAIL / NOT TESTED, defects found and fixed, benchmarks, go/no-go decision                                                                                                                             |
| [Architecture](docs/architecture.md)                           | Component, data-model and sequence diagrams                                                                                                                                                                                   |
| [Threat model](docs/threat-model.md)                           | Threats, controls and the test that covers each one                                                                                                                                                                           |
| [Observability](docs/observability.md)                         | Metrics, alert rules and runbook                                                                                                                                                                                              |
| [Deployment](docs/deployment.md)                               | Google Cloud Run + Cloud SQL + Memorystore plan, backups, rollback                                                                                                                                                            |
| [Portfolio claims](docs/portfolio-claims.md)                   | What can honestly be claimed, and what must not be                                                                                                                                                                            |
| [Implementation plan](docs/implementation-plan.md)             | The seven-day plan and its status                                                                                                                                                                                             |
| Daily reports                                                  | [Day 1](docs/day-1-report.md) · [Day 2](docs/day-2-report.md) · [Day 3](docs/day-3-report.md) · [Day 4](docs/day-4-report.md) · [Day 5](docs/day-5-report.md) · [Day 6](docs/day-6-report.md) · [Day 7](docs/day-7-report.md) |
| [Measurements](docs/measurements/)                             | Raw benchmark and real-time load output                                                                                                                                                                                       |
| [Agent instructions](AGENTS.md)                                | Rules for contributors and coding agents                                                                                                                                                                                      |

## Roadmap

1. Data lifecycle: retention jobs, account deletion and export, with tests.
2. A staging deployment on Google Cloud, verifying WebSockets and `TRUST_PROXY` behind the load balancer, with a load test there.
3. A real-model run of the AI evaluation and prompt-injection tests with a spending cap, plus byte-based compaction of the CRDT log.
4. Screen-reader testing and a root cause for the Day 6 convergence flake.

## Repository layout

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

## Java backend (partial port, Day 1 to Day 4)

`backend-java/` is a Java 21 / Spring Boot 3.5 port of the Day 1 to Day 4 API: Argon2id auth with
refresh-token rotation and reuse detection, workspaces and membership behind one authorization layer
(the same 404 for real and guessed IDs), sheets with validated content, version history and restore,
Redis rate limiting, the Day 3 real-time WebSocket (a Java port of the Yjs update format, checked
against recorded `yjs` output) with presence, and the Day 4 comments, mentions, outbox-driven
notifications with a live stream, invitations and ownership transfer. It reuses
`apps/api/src/db/migrations` through Flyway, keeps the same REST paths, JSON shapes and WebSocket
protocol, and its tests run against real PostgreSQL and Redis via Testcontainers (the `Java backend`
CI job).

It does **not** include Day 5 onward (AI search and assistant, metrics), and it has not been checked
end to end with the React app in a browser since Day 3 was added. Details, run steps and limitations:
[backend-java/README.md](backend-java/README.md).
