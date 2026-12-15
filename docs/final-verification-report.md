# Verification report: Java backend and JavaScript web app (Days 1 to 6)

Date: 2026-12-15. Labels: **PASS** = the exact command ran and passed; **FAIL** = it ran and failed;
**NOT TESTED** = it did not run. A document or an unexecuted command is never counted as proof.

This report covers the change that made the project Java and JavaScript only: the TypeScript API
(`apps/api`) was removed, the Java backend (`backend-java`) became the only backend, and the web app and
shared package were converted from TypeScript to JavaScript. The earlier Day 7 report for the TypeScript
version is in git history; its PASS results do not carry over.

## 1. Environment

| Item | Value |
| --- | --- |
| Machine | Linux cloud container, 4 vCPU, shared by every process |
| Tools | OpenJDK 21.0.13, Maven 3.9.11, Node 22.23.5, pnpm 10.28.0, PostgreSQL 16.15, Redis 7.0.15 |
| Not available here | Docker daemon (no container or Testcontainers runs), Chrome (no browser runs). Those checks run in CI |
| AI | **fake providers only** (deterministic). No real model or embedding service was called |

## 2. Before removing the TypeScript API

| Check | How | Result | Observed |
| --- | --- | --- | --- |
| Same API contract | A script made every API call the web app makes (89 steps: sign-up, workspaces, members, all five sheet types, content saves and conflicts, history and restore, links, comments, mentions, notifications and the live stream, invitations, ownership transfer, AI search, ask, summary, decisions, task proposals, logout) against both APIs on separate databases | **PASS** | identical status codes, error codes and JSON shapes for all 89; the only difference was SSE `retry: 3000` vs `retry:3000`, both valid |
| Real-time under light load | `node apps/web/scripts/load-collab.mjs` against the Java API (3 rooms × 4 clients, 8 s) | **PASS** | 540/540 deliveries, p95 16 ms, 3/3 rooms converged, 3/3 stored snapshots equal, 0 server errors |

## 3. After the change (local)

| Check | Command | Result | Observed |
| --- | --- | --- | --- |
| No TypeScript left | `git ls-files '*.ts' '*.tsx' '*.mts' '*.cts' 'tsconfig*'` | **PASS** | no files |
| Format and lint | `pnpm format:check && pnpm lint` | **PASS** | 0 errors, 0 warnings |
| Web and shared tests | `pnpm test` | **PASS** | shared 38, web 40, 0 failed |
| Production build | `pnpm build` | **PASS** | chunk-size warning only |
| JavaScript CRDT code matches the recorded fixtures | `node backend-java/src/test/node/collab-doc-fixtures.mjs` | **PASS** | regenerated `collab-doc-fixtures.json` is byte-identical to the one recorded from the TypeScript code |
| Java backend tests | `mvn -B -ntp verify` in `backend-java` with `CSA_TEST_JDBC_URL` / `CSA_TEST_REDIS_URL` pointing at local PostgreSQL 16 and Redis 7 | **PASS** | 201 tests, 0 failed (includes the AI evaluation set with the fake providers) |
| Notification trace | `bash scripts/day4-trace.sh` against the Java API | **PASS** | mention stored once, delivered, read; forced redelivery left one notification |
| Load script after porting it to Node's built-in WebSocket | `node apps/web/scripts/load-collab.mjs` (2 rooms × 3 clients) | **PASS** | 2/2 converged, 2/2 snapshots equal, 0 errors |
| Terraform format and validate | `terraform fmt -check`, `terraform validate` in `deploy/gcp` | **PASS** | `fmt` here; `validate` in GitHub Actions run 49488578975 (`deploy-config` job) |
| Browser workflows (Day 3, 4, 5, 6) | `pnpm test:e2e:day3` … `day6` | **PASS** | GitHub Actions run 49488578975, `browser` job, against the Java backend (not run here: no Chrome) |
| Containers | `docker compose --profile app up --build --wait` | **PASS** | GitHub Actions run 49488578975, `containers` job (not run here: no Docker) |

## 4. Defect found and fixed

- `Day3Test.twoEditorsSyncLiveAndACheckpointSavesTheLiveDocument` failed once ("expected `>> hello world!|`,
  got `>> hello world|`"). Cause: a race in the test, not the server. The second client rewrote the paragraph
  from a stale copy while the first client's live edit was still arriving. Fixed by having the test edit the
  text its own replica holds at that moment (`Client.editParagraph`). The full suite then passed.

## 5. What the Java backend does not have (removed with the TypeScript API)

| Item | Status |
| --- | --- |
| Prometheus metrics and the 15 alert rules | **GAP** (no `/metrics`; `deploy/observability` removed) |
| Fault-injection tests (PostgreSQL and Redis outages through a TCP proxy) | **GAP** |
| Crash-recovery script (SIGKILL while clients type) | **GAP**; the Day 3 browser workflow still kills and restarts the API once |
| Benchmarks (`docs/measurements` holds the old TypeScript numbers only) | **GAP** |
| Test with two API instances relaying through Redis | **GAP** |
| WebSocket abuse tests (frame size, floods, foreign Origin, awareness spoofing) | **NOT TESTED** (handled in code) |
| OpenAPI docs page | **GAP** |

## 6a. Day 6 on the Java backend (2026-12-15)

Details in `docs/day-6-report.md`. Two defects found and fixed: a graceful stop dropped collaboration sockets
(close code 1006) and an open notification stream held shutdown for 30 s; and the compose setup trusted any
private address as a proxy, so a client could forge `X-Forwarded-For` to get a fresh rate limit. Java tests:
**205** (4 new). GitHub Actions run **49502693811**: all six jobs **PASS**, including the Day 6 two-user workflow
against the production containers (17 views, 0 axe-core violations) and a graceful stop and restart with no data
lost.

## 6. Still not tested (unchanged)

Real AI model, cloud deployment, screen readers, data retention, account deletion and export.

## 7. Decision

Fit for a **local demo** of Days 1 to 6 on Java and JavaScript. All six CI jobs passed on 2026-12-15 (Days 1 to 5: run 49488578975; Day 6: run 49502693811).
Not fit for production: see section 5 and `docs/threat-model.md`.
