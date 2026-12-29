<div align="center">

# Collab Space AI

**A real-time collaborative workspace with a permission-aware AI assistant that cites its sources.**

Five sheet types · live co-editing with CRDTs · comments, mentions and tasks · version history with restore · workspace-scoped AI search and answers

[![CI](https://github.com/KVLMadhav/collab-spaceai/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/KVLMadhav/collab-spaceai/actions/workflows/ci.yml)
![Java](https://img.shields.io/badge/Java-21-b07219)
![Spring Boot](https://img.shields.io/badge/Spring%20Boot-3.5-6db33f)
![JavaScript](https://img.shields.io/badge/JavaScript-React%2019-f1e05a)

[Quick start](#quick-start) · [Screenshots](#screenshots) · [Architecture](docs/architecture.md) · [What is verified](#what-is-verified) · [Limitations](#honest-limitations) · [All docs](#documentation-map)

</div>

---

## Why this project is worth a look

Most "collaborative app" demos stop at a shared text box. This one goes after the hard parts:

- **Live co-editing on a Java server.** The browser uses Yjs CRDTs; the Spring Boot backend keeps a live
  document per sheet with its own implementation of the Yjs update format, checked against output recorded
  from the real `yjs` library. Edits are acknowledged only after they are stored in PostgreSQL.
- **Workspaces are really isolated.** One authorization layer (`Policy.authorize()`) guards REST, WebSockets,
  comments, notifications and AI search. Outsiders get the same `404` for real and guessed ids.
- **The AI cannot leak or invent.** Retrieval is filtered by the asker's permissions inside the SQL query,
  every citation is checked against the evidence, and AI-suggested tasks are never created without explicit
  confirmation.
- **Reliable notifications.** Business changes and notification events commit in one transaction (outbox);
  a leased, retrying worker delivers each notification once, with dead letters and a live stream.
- **Engineering hygiene.** Argon2id, rotating refresh tokens with reuse detection, strict CSP, 217 Java tests
  against real PostgreSQL and Redis (including database and Redis outages and a crash while people type),
  Prometheus metrics with 16 alert rules, browser workflows and container start-up in CI.

Built in daily milestones, each with a written report that labels every claim **PASS**, **FAIL** or
**NOT TESTED**.

## Screenshots

Captured from the local dev servers with the demo seed (`pnpm seed:demo`). The UI is deliberately plain and accessible; the work is in the behaviour behind it.

| Two users editing live (Ben's cursor and presence, seen from Ann's screen) | Assistant answer with a verified source link (fake provider, labelled as such) |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| ![Live co-editing with presence](docs/screenshots/live-collab.png)         | ![Assistant with cited source](docs/screenshots/assistant.png)                 |
| **Diagram sheet**                                                          | **Task board sheet**                                                           |
| ![Diagram sheet](docs/screenshots/sheet-diagram.png)                       | ![Task board sheet](docs/screenshots/sheet-task-board.png)                     |

## Features, milestone by milestone

| Day | Milestone                    | What it added                                                                                                                                                                                                                                          | Report                                                                            |
| --- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| 1   | Identity and workspaces      | Sign-up/login with Argon2id, HttpOnly cookies and refresh rotation; workspaces with Owner/Editor/Viewer roles; sheet catalog (create, rename, move, duplicate, archive, restore, delete); audit log                                                    | [Day 1](docs/day-1-report.md)                                                     |
| 2   | Sheet content                | Validated content for **rich text, table, task board, diagram and note**; editors for all five; optimistic concurrency; version history with restore; links and backlinks; focus view                                                                  | [Day 2](docs/day-2-report.md)                                                     |
| 3   | Real-time collaboration      | Yjs CRDT co-editing over authenticated WebSocket rooms; live cursors and presence; offline edits and reconnect; restore epochs so stale clients cannot overwrite a restore                                                                             | [Day 3](docs/day-3-report.md)                                                     |
| 4   | Discussion and notifications | Anchored comment threads, @mentions, task assignment history, invitations, ownership transfer; notifications through a transactional outbox with retrying workers, dead letters and a live stream                                                      | [Day 4](docs/day-4-report.md)                                                     |
| 5   | Workspace-aware AI           | Permission-filtered hybrid search (Postgres full text + vectors); cited answers, summaries, open-decision detection, task suggestions that need confirmation                                                                                           | [Day 5](docs/day-5-report.md)                                                     |
| 6   | Product quality              | Accessible workflows (axe-core: 17 views, 0 violations), two-user browser tests (also against the production containers), graceful shutdown and trusted-proxy rules in Java, Compose, CI, demo seed                                                    | [Day 6](docs/day-6-report.md)                                                     |
| 7   | Hardening and handover       | Prometheus metrics and 16 alert rules, fault injection (PostgreSQL and Redis cut), crash recovery under SIGKILL, abuse and two-instance tests, benchmarks and 1000-socket load runs, threat model, Google Cloud Terraform (validated, **not applied**) | [Day 7](docs/day-7-report.md) · [Verification](docs/final-verification-report.md) |

Days 1 to 7 run on the Java backend and the JavaScript web app. The Day 1 to Day 5 reports were written for the
first version of the project (a TypeScript API and web app, since replaced); each says so at the top. The Day 6
and Day 7 reports were written for the Java and JavaScript stack.

## Architecture

```mermaid
flowchart LR
  B[React SPA + Yjs provider<br/>JavaScript] -->|HTTPS + WebSocket| N[nginx<br/>strict CSP]
  N --> API[Spring Boot API, Java 21<br/>identity · workspace policy · sheets<br/>collaboration hub · discussion<br/>notifications + outbox worker · AI]
  API --> PG[(PostgreSQL 16<br/>data, CRDT log, outbox,<br/>full text + vectors)]
  API --> RD[(Redis 7<br/>rate limits, presence,<br/>pub/sub between instances)]
  API -.opt-in.-> LLM[Claude provider<br/>fake by default]
```

Full diagrams (components, data model, auth and sync sequences): [docs/architecture.md](docs/architecture.md). Threat model: [docs/threat-model.md](docs/threat-model.md).

## Tech stack

| Part           | Choice                                                                                                     | Why                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Backend        | Java 21, Spring Boot 3.5 (`backend-java`), JdbcTemplate, Flyway                                            | Plain SQL with real constraints; one deployable service                  |
| Database       | PostgreSQL 16, plain SQL migrations                                                                        | Constraints do real safety work (unique positions, same-workspace links) |
| Cache / limits | Redis 7                                                                                                    | Rate limits, presence (TTL), pub/sub between API instances               |
| Real time      | Yjs CRDT in the browser, a Java implementation of the Yjs update format on the server, Spring WebSocket    | Merges concurrent and offline edits                                      |
| Web            | React 19 + Vite + React Router in plain JavaScript (`apps/web`)                                            | Smallest real client                                                     |
| Shared rules   | Zod schemas, role table and CRDT document layout in `packages/shared` (JavaScript)                         | The browser validates with the same rules the server enforces            |
| AI             | Postgres full text + `real[]` vectors, fake providers by default, Claude via Anthropic's Java SDK (opt-in) | Search and permissions in one database; no paid calls unless enabled     |
| Passwords      | Argon2id                                                                                                   | OWASP's first recommendation                                             |

## What is verified

From the [verification report](docs/final-verification-report.md). **PASS** means the exact command ran and
passed; **NOT TESTED** means it did not run.

| Check                                                                                                                       | Result         |
| --------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Format and lint (`pnpm format:check && pnpm lint`)                                                                          | **PASS**       |
| Web and shared tests (`pnpm test`: shared 38, web 40) and production build                                                  | **PASS**       |
| Java backend tests against real PostgreSQL and Redis (`mvn verify`: 217 tests, including the AI evaluation set)             | **PASS**       |
| Same API contract as the removed TypeScript API (89 web-app calls compared)                                                 | **PASS**       |
| Browser workflows (Day 3 to Day 6, two users, axe-core accessibility scans) and container start-up against the Java backend | **PASS** (CI)  |
| Metrics scrape, alert rules (`promtool`) and Prometheus loading them                                                        | **PASS** (CI)  |
| Day 7 load runs: 1000 WebSockets in 100 rooms all converge, on one machine                                                  | **PASS**       |
| Alert delivery to a person                                                                                                  | **NOT TESTED** |
| Real AI model (Claude) answers and prompt-injection resistance                                                              | **NOT TESTED** |
| Cloud deployment                                                                                                            | **NOT TESTED** |
| Screen reader (NVDA / VoiceOver)                                                                                            | **NOT TESTED** |

## Honest limitations

This is a **local portfolio demo**, not a production service. Specifically:

- **No real AI model was ever called.** All AI behaviour is verified with deterministic fake providers. A Claude provider exists (`AI_CHAT_PROVIDER=anthropic`) but has never been run.
- **Never deployed.** The Google Cloud Terraform passes `terraform validate` but has never been applied.
- **Alerts go nowhere.** `/metrics` and 16 alert rules exist and are checked in CI, but no Alertmanager, dashboards or tracing are set up.
- **Load numbers are from one shared 4-vCPU machine** (API, database, Redis and load generator together), not a capacity claim.
- **Accessibility is automated-only.** axe-core checks run in the browser workflow; no screen-reader testing was done.
- **No data lifecycle.** No retention jobs, account deletion or data export, so it is not GDPR-ready.
- **No external security review.** The security tests were written by the same author as the code.

What may and may not be claimed about the project is spelled out in [docs/portfolio-claims.md](docs/portfolio-claims.md).

## Quick start

### Option 1: containers (recommended for a demo)

Needs Docker with Compose v2. Nothing secret is committed: you supply the JWT secret.

```bash
export JWT_SECRET=$(openssl rand -hex 32)
docker compose --profile app up -d --build --wait   # postgres, redis, api (Java), web
SEED_BASE=http://localhost:8080 node scripts/seed-demo.mjs   # optional demo data (needs Node 22 on the host)
open http://localhost:8080                             # sign in as ann@demo.local / "demo password 123"
docker compose --profile app logs -f api               # logs
docker compose --profile app down                      # stop (data kept in the pgdata/redisdata volumes)
docker compose --profile app down -v                   # stop and RESET all data
```

Port clashes with a local PostgreSQL/Redis: `PG_PORT=55432 REDIS_PORT=56379 docker compose ...`. Behind a
TLS-intercepting proxy, pass its CA for the image build: `EXTRA_CA_CERT=/path/ca.pem docker compose ... --build`.
The containers use Secure cookies; browsers accept those on `http://localhost` only, so any other host needs
HTTPS in front.

### Option 2: local development

Prerequisites: Java 21 and Maven 3.9+, Node 22+ and pnpm 10 (`corepack enable`), PostgreSQL 16 and Redis 7.

```bash
pnpm install
# Option A: data services in containers (needs Docker)
docker compose up -d postgres redis
# Option B: local services. Create role "collab" (password collab_local_dev) and database collab_space.

cp backend-java/.env.example backend-java/.env    # then set JWT_SECRET to a long random string
set -a && . backend-java/.env && set +a
pnpm format:check && pnpm lint && pnpm test && pnpm build   # JavaScript checks
pnpm test:java                                    # Java tests (Docker for Testcontainers, see backend-java/README.md)

pnpm dev:api                                      # Java API on http://127.0.0.1:4000 (migrates the database at startup)
pnpm dev:web                                      # http://localhost:5173 (proxies /api to the API)
pnpm seed:demo                                    # optional: demo team with all five sheet types (needs dev:api)
# browser checks, with dev:web running, Chrome installed and the jar built (cd backend-java && mvn -DskipTests package):
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e        # Day 1 flow (needs dev:api)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day2   # editors, history, restore, focus view (needs dev:api)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day3   # two users, live editing (starts its own API)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day4   # comments, mentions, notifications, invitations (starts its own API)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day5   # assistant: cited answer, refusal, task confirmation (starts its own API)
CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day6   # main two-user workflow + axe-core accessibility scans (starts its own API)
pnpm eval:ai                                      # AI evaluation set with the fake providers (Java)
node apps/web/scripts/load-collab.mjs             # small WebSocket load check against dev:api
```

## Backup, restore and reset

```bash
pg_dump --format=custom --no-owner postgres://collab:collab_local_dev@localhost:5432/collab_space > collab-$(date +%F).dump
createdb collab_space_restore && pg_restore --no-owner -d postgres://collab:collab_local_dev@localhost:5432/collab_space_restore collab-YYYY-MM-DD.dump
docker compose --profile app down -v                                   # reset the container stack
dropdb collab_space && createdb collab_space                           # reset a local database (the API migrates it at startup)
```

Cloud backups (Cloud SQL point-in-time recovery) and rollback: [`docs/deployment.md`](docs/deployment.md).

## Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and every pull request: format and lint; web and
shared tests plus the production build; the Java tests against PostgreSQL and Redis (Testcontainers) with
the AI evaluation set; the Day 3 to Day 6 browser workflows against the Java backend; the container stack
(`docker compose --profile app up --wait`); and Terraform validation. Failure evidence (Playwright traces,
screenshots, logs) is uploaded when a browser job fails.

## Documentation map

| Document                                                 | What you will find                                                                                                                                                                                                            |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Verification report](docs/final-verification-report.md) | Every check for the current Java + JavaScript stack with PASS / FAIL / NOT TESTED, and what is missing                                                                                                                        |
| [Java backend](backend-java/README.md)                   | What the backend does, how to run and test it, its limitations                                                                                                                                                                |
| [Architecture](docs/architecture.md)                     | Component, data-model and sequence diagrams                                                                                                                                                                                   |
| [Threat model](docs/threat-model.md)                     | Threats, controls and the Java test that covers each one                                                                                                                                                                      |
| [Observability](docs/observability.md)                   | Logs, health checks and runbook                                                                                                                                                                                               |
| [Deployment](docs/deployment.md)                         | Google Cloud Run + Cloud SQL + Memorystore plan, backups, rollback                                                                                                                                                            |
| [Portfolio claims](docs/portfolio-claims.md)             | What can honestly be claimed, and what must not be                                                                                                                                                                            |
| [Implementation plan](docs/implementation-plan.md)       | The day-by-day plan and its status                                                                                                                                                                                            |
| Daily reports                                            | [Day 1](docs/day-1-report.md) · [Day 2](docs/day-2-report.md) · [Day 3](docs/day-3-report.md) · [Day 4](docs/day-4-report.md) · [Day 5](docs/day-5-report.md) · [Day 6](docs/day-6-report.md) · [Day 7](docs/day-7-report.md) |
| [Agent instructions](AGENTS.md)                          | Rules for contributors and coding agents                                                                                                                                                                                      |

## Roadmap

1. Metrics (Micrometer + Prometheus) and alert rules for the Java backend.
2. Fault-injection, crash-recovery and two-instance tests for the Java backend, then a load test.
3. Data lifecycle: retention jobs, account deletion and export, with tests.
4. A staging deployment on Google Cloud, a real-model run of the AI evaluation with a spending cap, and
   screen-reader testing.

## Repository layout

```
backend-java/                 Java 21 / Spring Boot API (the only backend)
  src/main/java/com/collabspace/
    identity                  signup, login, refresh rotation, logout, Argon2id, JWT cookies
    workspace                 workspaces, members, Policy.java (the one authorization layer)
    sheets                    catalog, validated content, optimistic concurrency, revisions, restore, links
    collab                    WebSocket rooms, Java Yjs engine (collab/yjs), presence, persistence, epochs
    discussion                comment threads, mentions, resolve, assignment history
    notification              outbox, worker (retry/backoff/dead letter), inbox, SSE stream
    ai                        indexer, permission-filtered hybrid search, assistant, fake + real providers
    audit, health, ratelimit, common
  src/main/resources/db/migration   SQL migrations (Flyway)
  src/test/java               JUnit tests against real PostgreSQL and Redis
apps/web/                     React app in JavaScript: pages, editors for all five types, history,
                              comments, notifications, assistant; e2e/ browser workflows; scripts/load-collab.mjs
packages/shared/src           roles + permission table, sheet content schemas, API contracts,
                              collab/ (CRDT document layout, wire protocol, convergence tests)
deploy/gcp                    Terraform for Cloud Run + Cloud SQL + Memorystore (validated, not applied)
docker/                       nginx config and security headers for the web image
```

## Troubleshooting

| Symptom                                                     | Cause and fix                                                                                                                                   |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| API exits at start mentioning `JWT_SECRET`                  | Set `JWT_SECRET` to 32+ characters                                                                                                              |
| API exits at start with a Flyway validation error           | An existing migration file was edited. Restore it and add a new numbered migration instead                                                      |
| `port is already allocated` from compose                    | Local PostgreSQL/Redis on 5432/6379: `PG_PORT=55432 REDIS_PORT=56379 docker compose ...`                                                        |
| Image build fails with TLS errors behind a corporate proxy  | `EXTRA_CA_CERT=/path/ca.pem docker compose ... --build`                                                                                         |
| Signed in, but every request is 401 on a non-localhost host | Secure cookies need HTTPS; put TLS in front, or use `http://localhost`                                                                          |
| `/health/ready` is 503                                      | It names the dependency: `{"checks":{"database":"ok","redis":"unavailable"}}`. While Redis is down all REST requests fail closed (rate limiter) |
| Everyone gets rate limited behind a proxy                   | Set `SERVER_FORWARD_HEADERS_STRATEGY=native` and `SERVER_TOMCAT_REMOTEIP_INTERNAL_PROXIES` to your proxy's exact address (the containers do)    |
| Browser check fails with `csp violation`                    | New code used an inline `<style>`/`style` element or `eval`; see `apps/web/src/useDynamicCss.js`                                                |

## License

Copyright 2026 KVL Madhav. Licensed under the [Apache License 2.0](LICENSE).
Third-party dependencies keep their own licenses.
