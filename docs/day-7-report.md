# Day 7 report: Security, scale, deployment and handover

> **Stack note (2026-12-15).** This report was written for the first version of the project, whose backend
> was a TypeScript Node API (`apps/api`) and whose web app was written in TypeScript. Both were replaced: the
> backend is now Java (`backend-java`) and the web app is plain JavaScript. File names, commands, test names and
> counts below refer to the old code, and the PASS results were measured on it. The Java backend does NOT include this day's metrics, alert rules, fault-injection and
> crash-recovery tests or benchmarks; they were removed with the TypeScript API. Current results:
> [`final-verification-report.md`](final-verification-report.md).

Date: 2026-12-09. Branch base: `claude/project-thread-vw33rs` (Day 6, PR 6, not merged). Same environment as
Day 6 (Linux container, Node 22.23.5, real PostgreSQL 16 and Redis 7, Docker, headless Chrome). AI: **fake
providers only**. No cloud account was available.

Labels: **PASS** = the named command ran and passed. **FAIL** = it ran and failed. **NOT TESTED** = it did not run.

The complete evidence (every scenario, command, observation, measurement and remaining risk) is in
[`final-verification-report.md`](final-verification-report.md). This report is the summary of the day.

## Workbook acceptance checks

| Acceptance check | Status | Evidence |
| --- | --- | --- |
| Every PASS has an exact command and observed evidence | **PASS** | final report sections 2–8: each row names its command and what was observed |
| Security and collaboration recovery scenarios have clear results and remaining risks | **PASS** | 13 security scenarios mapped to passing tests (`threat-model.md`); 11 recovery scenarios run, 2 marked NOT TESTED; risks ranked in both documents |
| Measurements include environment and data context, not scale claims | **PASS** | final report section 6 + `measurements/*.json` (machine, data size, client count, command, duration, percentiles, errors) |
| The final report states whether the project is safe for a local demo and what remains untested | **PASS** | final report section 9: yes for a local demo (with conditions), not for public deployment, 5 blockers |

## What changed

1. **Fault injection** (`apps/api/test/fault-proxy.ts`, `resilience.test.ts`): a TCP proxy between the API
   and PostgreSQL/Redis that the test cuts and restores. Five scenarios, all passing after fixes.
2. **Crash test** (`pnpm fault:crash [rounds]`, `apps/api/scripts/crash-recovery.ts`): SIGKILL of a real API
   process while two clients type; checks that every acknowledged edit survives and clients converge.
3. **Defects fixed** (details in the final report, section 5): an unhandled PostgreSQL pool error that
   **killed the API process** on any connection reset (P1); head snapshot not retried after a transient
   failure; readiness 500 instead of 503 during a Redis outage; unhandled Redis subscribe rejections; Redis
   error noise outside the structured log; inline `<style>` and an `eval` probe that broke under a strict CSP.
4. **Security hardening and tests** (`security.test.ts`): live-CRDT `javascript:` links, REST link schemes,
   API headers, 1 MB body limit, health checks exempt from rate limits, production hides `/docs` and
   unauthenticated `/metrics`, metrics contain no identifiers. nginx now sends a strict CSP and other headers.
5. **Observability**: `GET /metrics` (21 application metrics + Node defaults, token-protected in production),
   15 alert rules with runbook (`docs/observability.md`), Prometheus under `docker compose --profile observability`.
6. **Performance** (`pnpm bench`, `load-collab.mjs`): REST, saves, revisions, indexing, search, fake assistant,
   notification delay, snapshot growth, and 100/500/1000 WebSocket clients.
7. **Deployment** (`deploy/gcp`, `docs/deployment.md`): Terraform for Cloud Run + Cloud SQL + Memorystore +
   Secret Manager + HTTPS load balancer, migrations job, backups/PITR; release, rollback, restore and cost notes.
   Validated with `terraform validate`; **not applied**.
8. **Documentation**: `threat-model.md`, `architecture.md` (10 diagrams), `portfolio-claims.md`, README.
9. **CI**: the container job checks the CSP header; a new `ops` job runs `promtool` and `terraform validate`.

## Results

| Check | Command | Result |
| --- | --- | --- |
| Baseline before changes | `pnpm format:check && pnpm typecheck && pnpm lint && pnpm test` | **PASS** (38 / 40 / 251) |
| Final static checks and tests | same | **PASS** (38 / 40 / **264**) |
| Build, AI eval | `pnpm build`, `pnpm eval:ai` | **PASS** |
| Browser workflows Day 1–6 (dev servers) | `pnpm test:e2e` … `test:e2e:day6` | **PASS** |
| Day 6 workflow against containers with strict CSP | see README | **FAIL ×2 → PASS** (the failures were the CSP defects, now fixed) |
| Crash recovery | `pnpm fault:crash 10` | **PASS** (0 acknowledged edits lost) |
| Alert rules | `promtool check rules`, `promtool test rules` | **PASS** |
| Terraform | `terraform fmt -check`, `terraform validate` | **PASS** |
| Backup → restore → migrate | `pg_dump` / `pg_restore` / `pnpm db:migrate` | **PASS** |
| Fresh clone setup | clone → install → checks → tests | **PASS** (warm pnpm store) |
| Dependency audit | `pnpm audit` | **PASS** (0 known) |
| Cloud deployment, real model, screen reader, alert delivery, tracing | – | **NOT TESTED** |

## Known weak spots (honest list)

- **Redis is a hard dependency for REST**: the shared rate limiter fails closed, so a Redis outage means every
  API request returns 5xx (open WebSockets keep working). Deliberate, but it makes Redis availability as
  important as PostgreSQL's.
- **Compaction is row-based**: one sheet accumulated 934 KB of update log before compaction in the benchmark.
- **The 1,000-socket run saturated** this shared 4-vCPU machine (p99 1.2 s). Capacity on real hardware is unknown.
- **GCP specifics are assumptions** until deployed: `TRUST_PROXY` ranges, WebSockets through the load
  balancer, database TLS verification (currently `no-verify`), private metrics scraping.
- **No data lifecycle**: no retention, export or account deletion.
- **Day 6 convergence flake** (1 of ~12 runs) still unexplained; not reproduced today.
- **Real model never called**: AI safety evidence is with the fake provider.
- The bench and crash scripts write to the development database (`apps/api/.env`); they create their own
  accounts and workspaces but never delete them.
