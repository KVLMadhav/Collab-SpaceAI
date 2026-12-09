# Final verification report (Day 7)

Date: 2026-12-09. Branch `claude/project-thread-vkguek` (based on Day 6, `d5d7235`). Labels: **PASS** = the
exact command ran here and passed; **FAIL** = it ran and failed; **NOT TESTED** = it did not run. A document
or an unexecuted command is never counted as proof.

## 1. Environment and baseline

| Item | Value |
| --- | --- |
| Machine | Linux container, 4 vCPU (Intel Xeon @ 2.30 GHz), 15 GiB RAM. Load generator, API, PostgreSQL and Redis share it |
| Tools | Node 22.23.5, pnpm 10.28.0, PostgreSQL 16.15, Redis 7.0.15, Docker 29.9.3 + Compose 5.7.1, Chrome for Testing 158, Terraform 1.17.3 (container image), Prometheus/promtool 3.5.0 |
| Services | real PostgreSQL and Redis (local), Docker daemon (images and compose stack), no cloud account, no model API key |
| Test data | generated per run (`@example.test` accounts, lorem-style words); no private data |
| AI | **fake providers only** (deterministic). No real model or embedding service was called on any day |

Baseline before Day 7 changes: `pnpm format:check && pnpm typecheck && pnpm lint && pnpm test` → **PASS**
(shared 38, web 40, api 251 tests).

## 2. Final regression (after all Day 7 changes)

| Check | Command | Result | Observed |
| --- | --- | --- | --- |
| Format, types, lint | `pnpm format:check && pnpm typecheck && pnpm lint` | **PASS** | 0 errors; 2 pre-existing `no-console` warnings in `scripts/seed-demo.mjs` |
| Unit + integration | `pnpm test` | **PASS** | shared **38**, web **40**, api **264** (251 + 5 resilience + 8 security), 0 failed |
| Production build | `pnpm build` | **PASS** | `index-*.js 580.5 kB (gzip 175.8 kB)` |
| AI evaluation (fake) | `pnpm eval:ai` | **PASS** | 1 test file, 1 passed |
| Browser, Day 1–6 vs dev servers | `pnpm test:e2e`, `test:e2e:day2` … `day6` (dev:web + dev:api / own API) | **PASS** | every step PASS; Day 6: 17 views, 0 axe violations |
| Browser, Day 6 vs containers (strict CSP) | `E2E_EXTERNAL_API=1 WEB_URL=http://localhost:8080 E2E_READY_URL=http://localhost:8080/healthz pnpm test:e2e:day6` | **PASS** (after 2 FAIL runs that found CSP defects, section 5) | 0 CSP violations, 0 page errors, 0 5xx |
| Containers | `docker compose --profile app --profile observability up -d --build --wait` | **PASS** | migrate, api, worker, web, prometheus healthy |
| Clean new-developer setup | fresh `git clone` → `pnpm install --frozen-lockfile` → copy `.env.example` → static checks → `pnpm test` | **PASS** | same counts; note: the pnpm store was already warm, so install time (1 s) is not representative |
| Alert rules | `promtool check rules` / `promtool test rules` (see `deploy/observability`) | **PASS** | 15 rules; 3 alert unit tests |
| Deployment config | `terraform fmt -check`, `terraform init -backend=false -plugin-dir=…`, `terraform validate` | **PASS** | "Success! The configuration is valid." (providers fetched from releases.hashicorp.com because the registry host was blocked here) |
| Cloud deployment | – | **NOT TESTED** | no credentials or authorization |

## 3. Security scenarios

Full map with test names: `docs/threat-model.md`. Commands: `pnpm test` (all listed tests are in it).

| Scenario | Result | Evidence |
| --- | --- | --- |
| Revoked sessions | **PASS** | auth, authorization, collab, notification tests (5 tests) |
| Role bypass | **PASS** | role matrix + live downgrade; Day 6 e2e forged PUT → 403 |
| Cross-workspace guessed IDs | **PASS** | identical 404s across REST, WebSocket, comments, AI |
| Forged WebSocket rooms | **PASS** | no session → 401; foreign Origin refused; guessed rooms → same NOT_FOUND close |
| Oversized updates | **PASS** | 1009 close for large frames; 413 for content > 512 KiB and bodies > 1 MB (new) |
| Malicious rich text | **PASS** | new: `javascript:` link typed into the live CRDT is dropped for peers and the stored head; REST refuses `javascript:`/`data:`/`vbscript:` |
| Mention enumeration | **PASS** | same answer for outsiders and unknown ids |
| Notification channel guessing | **PASS** | stream bound to the session user |
| Unauthorized revisions | **PASS** | viewer cannot restore; foreign revision 404; DB refuses UPDATE/DELETE |
| Retrieval leakage | **PASS** | other workspace, archived sheets, removed members: nothing returned |
| Prompt injection | **PASS (fake provider)** | content treated as data; real model **NOT TESTED** |
| Forged citations | **PASS** | forged/nonexistent/unsupporting citations rejected |
| Task creation without confirmation | **PASS** | nothing created until accept; dismissed cannot be accepted |
| Headers, origin, cookies, rate limits, log redaction | **PASS** | see threat model "Platform controls" |
| Dependency scan | **PASS** | `pnpm audit` and `pnpm audit --prod`: "No known vulnerabilities found" |
| Secrets in git history | **PASS** | `git grep`/`git log -p` for key patterns over all 20 commits: 0 hits |
| Data retention, export, account deletion | **GAP** | not implemented |

## 4. Collaboration failure and recovery

Injected faults are marked **[injected]**. Defects that appeared during ordinary runs are marked **[ordinary]**.

| Scenario | Command | Result | Observed |
| --- | --- | --- | --- |
| PostgreSQL down during live editing [injected] | `pnpm --filter @collab/api exec vitest run test/resilience.test.ts` | **PASS after fix** | readiness 503; peers keep seeing each other's edits; nothing acknowledged while down; REST answers JSON 5xx; after restore the edits are stored and the head snapshot updates |
| DB connections reset [injected] | same file | **PASS after fix** | first run: **the test process crashed** with an unhandled `pg` pool error (section 5, D1) |
| Redis down [injected] | same file | **PASS after fix** | readiness 503 `redis: unavailable` (was 500, D3); open sockets keep editing and saving on one instance; REST fails closed (5xx, by design); recovery automatic |
| Graceful server restart + stale offline client | same file | **PASS** | old client's offline edit arrives through the new server; clients converge |
| Duplicate and reordered updates | same file | **PASS** | update 2 sent before update 1, update 1 twice: server holds the pending struct, merges, stores once |
| Hard crash (SIGKILL) while two clients type [injected] | `pnpm fault:crash 10` (needs `apps/api/.env`) | **PASS** | 10 rounds, 25–47 edits each, killed after 0.5–1 s: **0 acknowledged edits lost**; 0–5 unacknowledged edits per round came back when the old clients reconnected; all clients converged every round |
| Snapshot recovery and compaction | `collab.test.ts` "compaction folds the update log…" | **PASS** | a second server instance reloads the identical state |
| Stale offline client after restore | `collab.test.ts` "restore starts a new epoch…"; Day 3 e2e | **PASS** | old-epoch edits cannot overwrite the restored document |
| Presence expiry | `collab.test.ts` "presence entries expire…"; Day 3 e2e (dropped ~20 s after close) | **PASS** | |
| Role change during a connection | `collab.test.ts` (downgrade, removal, cross-instance downgrade) | **PASS** | |
| Two instances converge | `collab.test.ts` "two API instances (Redis relay)" | **PASS** | |
| Redis down for a NEW connection | – | **NOT TESTED** | expected: upgrade refused (rate limiter fails closed) |
| Network partition without TCP reset (black hole) | – | **NOT TESTED** | `connectionTimeoutMillis: 5000` now bounds checkouts; queries already in flight have no timeout |

Previously reported and still open: Day 6 saw one unexplained convergence failure in the browser workflow
(1 of ~12 runs). Not reproduced in the 3 Day 6 runs today; root cause unknown.

## 5. Defects found and fixed on Day 7

| # | Severity | Found by | Defect | Fix | Regression evidence |
| - | --- | --- | --- | --- | --- |
| D1 | **P1** | [injected] DB reset | An idle PostgreSQL connection dropping (DB restart, failover, network reset) emitted an unhandled pool `error` → **the whole API process exited**. Every instance would die on a database failover | `pool.on('error')` + logging; `connectionTimeoutMillis: 5000` (`db/pool.ts`) | `resilience.test.ts` "the process survives the database dropping idle connections" |
| D2 | P2 | [injected] DB outage | A head snapshot that failed for a transient reason was never retried: REST reads, search and the assistant saw old content until the next edit (CRDT log was intact) | retry through the snapshot scheduler (`hub.ts`) | `resilience.test.ts` PostgreSQL test (timed out before the fix) |
| D3 | P2 | [injected] Redis outage | `/health/ready` answered 500 (rate limiter could not count) instead of 503 naming Redis | health routes exempt from rate limiting | `resilience.test.ts` Redis test; `security.test.ts` health exempt |
| D4 | P2 | [ordinary] fast app start/stop in tests | Redis `subscribe()` promises without a handler → unhandled rejection (Node exits on those by default) | `.catch` + log (`hub.ts`, `stream.ts`) | 3 clean runs of `security.test.ts` |
| D5 | P3 | [injected] Redis outage | ioredis printed "Unhandled error event" lines outside the structured log | error listeners on every client | no stray lines in later runs |
| D6 | P2 (hardening) | review | The web app shell had no CSP, framing protection or referrer policy | strict CSP + headers in nginx (`docker/security-headers.conf`) | `curl -I`; CI `containers` job greps the header |
| D7 | P3 | [ordinary] Day 6 workflow under the new CSP | Two app behaviours violated the CSP: inline `<style>` elements for peer focus outlines (outlines and caret labels lost their styling → axe colour-contrast failure), and zod's `new Function` probe | constructable stylesheet hook (`useDynamicCss.ts`); zod `jitless` set before any schema is built (`packages/shared/src/csp.ts`) | Day 6 vs containers: 0 violations; Day 5 e2e still sees the linked-item outline |
| D8 | P3 | review | Swagger UI served in production | off in production unless `API_DOCS_ENABLED=true` | `security.test.ts` "production exposure" |

## 6. Performance (LOCAL measurements only)

Same 4-vCPU machine for everything; numbers are for this data size and must not be read as production
capacity. Raw output: `docs/measurements/day7-bench.json` and `day7-realtime.json`.

**Data:** 50 workspaces, 251 sheets (all five types, notes with ~60 words), one 1,000-row table (211,584 bytes).
**Commands:** API started with `RATE_LIMIT_MAX=1000000 AI_RATE_LIMIT_PER_MINUTE=100000 LOG_LEVEL=warn node --import tsx src/server.ts`;
`pnpm bench` (REQUESTS=1000, CONCURRENCY=10); `node apps/api/scripts/load-collab.mjs <rooms> 10 2 <seconds>`.

| Measurement | n | p50 | p95 | p99 | Errors | Throughput |
| --- | --- | --- | --- | --- | --- | --- |
| List sheets (REST, 10 concurrent) | 1000 | 4.8 ms | 7.5 ms | 8.8 ms | 0 | 1,977 req/s |
| Read small sheet content | 1000 | 5.4 ms | 8.2 ms | 9.7 ms | 0 | 1,805 req/s |
| Read 1,000-row table (212 KB) | 200 | 38.8 ms | 64.2 ms | 72.2 ms | 0 | 243 req/s |
| REST save (sequential) | 100 | 2.2 ms | 2.8 ms | 5.5 ms | 0 | |
| Named revision (checkpoint, sequential) | 50 | 3.5 ms | 5.2 ms | 7.2 ms | 0 | |
| Search (hybrid, 10 concurrent) | 300 | 11.5 ms | 18.9 ms | 26.6 ms | 0 | 825 req/s |
| Assistant ask, **fake** provider | 50 | 14.6 ms | 18.8 ms | 22.1 ms | 0 | (no model latency included) |
| Notification delay (comment POST → unread count) | 30 | 15.9 ms | 18.6 ms | 19.2 ms | 0 | in-process worker kicked immediately |
| Indexing 251 sheets after setup | 1 | 22.1 s until all indexed | | | 0 | fake embeddings, 2 s poll |

**Real-time** (`load-collab.mjs`, 10 clients per room, 2 edits/s per client, real WebSockets and Yjs; latency =
sender transaction → server → every other client):

| Sockets | Rooms | Duration | Edits sent | Delivered / expected | p50 | p95 | p99 | max | Converged | Stored = clients | Errors |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 10 | 20 s | 3,900 (195/s) | 35,100 / 35,100 | 3 ms | 15 ms | 27 ms | 34 ms | 10/10 | 10/10 | 0 |
| 500 | 50 | 30 s | 29,138 (970/s) | 262,242 / 262,242 | 9 ms | 85 ms | 139 ms | 211 ms | 50/50 | 50/50 | 0 |
| 1,000 | 100 | 30 s | 46,683 (1,511/s, target 2,000) | 420,147 / 420,147 | 97 ms | 793 ms | 1,167 ms | 2,153 ms | 100/100 | 100/100 | 0 |

Reading: on this shared machine one API process stays interactive at 500 sockets (p99 139 ms) and saturates
near 1,000 (the generator could not reach the target edit rate and p95 approached 0.8 s). Nothing was lost or
diverged at any level.

**Snapshot growth:** one note edited 1,000 times (text kept near 2 KB). The update log reached **934 KB in
190 rows** before compaction (each edit rewrote the start of the text); compaction folded it into a **2.1 KB**
snapshot; the validated head stayed ~2 KB. Risk: compaction triggers on row count (200), not bytes, so a sheet
with large rewrites can hold ~1 MB of log between compactions.

Not measured: connection count limits beyond 1,000, multi-instance throughput, real model latency, real
embedding indexing speed, anything on cloud hardware.

## 7. Observability

`/metrics` (Prometheus) with 21 application metrics covering every critical path in the workbook, no
identifiers in labels (tested); 15 alert rules with reasons and runbook actions (`docs/observability.md`);
local Prometheus in compose scraped the API during the Day 6 workflow (PromQL returned connections, updates,
error codes, p95 latency 13.8 ms). **NOT TESTED:** alert delivery (no Alertmanager), Grafana dashboards,
tracing (not implemented).

## 8. Backup and restore

| Check | Command | Result | Observed |
| --- | --- | --- | --- |
| Logical backup | `pg_dump --format=custom --no-owner "$DATABASE_URL" > /tmp/collab.dump` | **PASS** | 3.6 MB in 0.6 s |
| Restore into a new database | `pg_restore --no-owner -d …/collab_space_restore /tmp/collab.dump` | **PASS** | row counts identical for users (137), sheets (1,207), sheet_versions (1,387), CRDT documents (201), ai_chunks (3,241) |
| Migrations on the restored copy | `DATABASE_URL=…restore pnpm db:migrate` | **PASS** | "database is up to date" (checksums match) |
| Cloud SQL point-in-time restore | – | **NOT TESTED** | documented in `docs/deployment.md` |

## 9. Decision

**Safe for a local portfolio demo: yes**, under these conditions: run with `docker compose --profile app`
(or the dev servers) on your own machine, keep the fake AI providers, use demo data only, and do not expose
the port to the internet. Why: every security scenario in the workbook has a passing automated test, the
strict CSP and headers hold under the full browser workflow, a crash or dependency outage loses no
acknowledged edit, and the whole suite passes from a fresh clone.

**Not ready for a public deployment.** Must be fixed or verified first:

1. Data lifecycle: retention/pruning (revisions, done outbox rows, notifications), account deletion, export.
2. A real deployment to a staging project: verify `TRUST_PROXY` behind Google's front end, WebSockets through
   the load balancer, database TLS verification, and a private metrics scrape path.
3. A real model run of the AI evaluation set and the prompt-injection tests, with the spending cap on.
4. Screen-reader testing (NVDA/VoiceOver), and the open Day 6 convergence flake.
5. An external security review; the tests here were written by the same author as the code.

## 10. Delivered files (Day 7)

Code: `apps/api/src/lib/metrics.ts`, `modules/health/metrics-routes.ts`, fixes in `db/pool.ts`,
`lib/redis.ts`, `collaboration/hub.ts`, `notification/stream.ts`, `health/routes.ts`, `config.ts`, `app.ts`;
`apps/web/src/useDynamicCss.ts`, `packages/shared/src/csp.ts`. Tests: `apps/api/test/resilience.test.ts`,
`security.test.ts`, `fault-proxy.ts`. Scripts: `apps/api/scripts/crash-recovery.ts`, `bench.ts`. Ops:
`docker/security-headers.conf`, `deploy/observability/*`, `deploy/gcp/*`, CI `ops` job. Docs:
`threat-model.md`, `observability.md`, `deployment.md`, `architecture.md`, `portfolio-claims.md`, this
report, `day-7-report.md`, `measurements/`.

**Next three tasks:** (1) data lifecycle (retention job, account deletion, export) with tests; (2) staging
deployment on GCP with the checks in `docs/deployment.md` and a load test there; (3) real-model evaluation
run with the budget cap, plus a byte-based compaction trigger for the update log.
