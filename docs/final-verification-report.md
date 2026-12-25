# Verification report: Java backend and JavaScript web app (Days 1 to 7)

Date: 2026-12-15, Day 7 added 2026-12-16. Labels: **PASS** = the exact command ran and passed; **FAIL** = it ran and failed;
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

## 5. Day 7 work rebuilt in Java (2026-12-16)

These were missing after the TypeScript API was removed. Details and numbers in `docs/day-7-report.md`.

| Item | Command | Result | Observed |
| --- | --- | --- | --- |
| Prometheus metrics (`GET /metrics`, token or loopback only) | `MetricsTest`, `MetricsControllerTest` (in `mvn verify`) | **PASS** | every alerted series present after real traffic; no ids, emails, secrets or content in the scrape; 404 without the token |
| 16 alert rules with runbook | `promtool check rules`, `promtool test rules` (CI `deploy-config`) | see `day-7-report.md` section 5 | not run here: no promtool |
| Fault injection: PostgreSQL and Redis cut through a TCP proxy | `ResilienceTest` | **PASS** | live edits held unsaved during the database cut and saved on restore; 503 (not 500) during both cuts; health and metrics stay up |
| Crash recovery (SIGKILL while two people type) | `CrashRecoveryTest` | **PASS** | kills landed with about half the edits acknowledged; 0 acknowledged edits lost |
| Two API instances relaying through Redis | `MultiInstanceTest` | **PASS** | both converge |
| WebSocket abuse (foreign Origin, frame over 1 MB, flood) | `CollabAbuseTest` | **PASS** | refused, closed with 1009, closed by the rate limit; a valid 300 KB edit is joined and saved |
| Benchmarks | `pnpm bench` | **PASS** | `docs/measurements/day7-java-bench.json`, 0 errors |
| Real-time load, 100/500/1000 sockets | `pnpm load:collab` | **PASS** | `docs/measurements/day7-java-realtime.json`; all rooms converged, all snapshots equal, 0 server errors |
| Java tests | `mvn -B -ntp verify` | **PASS** | **217** tests, 0 failed |
| OpenAPI docs page | – | **GAP** (not built) | |

Defects found and fixed on Day 7: 500 with a stack trace per request during a Redis or PostgreSQL outage (now
503); the persist-lag gauge read 0 while a write hung; out of memory at 500 sockets (1 MB buffer per socket,
now 64 KB with messages joined up to 1 MB); the JVM stayed up but deaf after that error (now
`-XX:+ExitOnOutOfMemoryError`); the load tool's Node built-in WebSocket client added about 200 ms per delivery
(replaced by `apps/web/scripts/ws-client.mjs`, so the 2 rooms × 3 clients row in section 3 used the old client).

## 6a. Day 6 on the Java backend (2026-12-15)

Details in `docs/day-6-report.md`. Two defects found and fixed: a graceful stop dropped collaboration sockets
(close code 1006) and an open notification stream held shutdown for 30 s; and the compose setup trusted any
private address as a proxy, so a client could forge `X-Forwarded-For` to get a fresh rate limit. Java tests:
**205** (4 new). GitHub Actions run **49502693811**: all six jobs **PASS**, including the Day 6 two-user workflow
against the production containers (17 views, 0 axe-core violations) and a graceful stop and restart with no data
lost.

## 6b. Improvement roadmap (2026-12-25)

Status per phase: `docs/progress.md`. Machine: 4 vCPU Intel Xeon 2.30 GHz, 15 GB RAM, Docker available.

| Check | Command | Result | Observed |
| --- | --- | --- | --- |
| Format, lint, JavaScript tests, build | `pnpm format:check && pnpm lint && pnpm test && pnpm build` | **PASS** | shared 38, web 49, 0 failed (`docs/measurements/checks-2026-12-25.txt`) |
| Java tests | `mvn -B -ntp verify` (Testcontainers) | **PASS** | **234** tests, 0 failed, 0 skipped (run in two parallel parts) |
| Crash recovery, 10 rounds | `CrashRecoveryTest`, three runs | **PASS** | 3 of 3, 0 acknowledged edits lost |
| Retrieval pilot, old and new embeddings | `pnpm eval:retrieval` with Ollama | **PASS** (runs) | recall@5 0.563 and 0.938 on 16 pilot questions; not the evaluation set |
| Assistant with a real model | `pnpm eval:ai:real` | **NOT TESTED** | paid run not approved |
| Fresh clone, three README commands | see `docs/measurements/fresh-clone.txt` | **PASS** | cloned from GitHub; needed a CA file for this machine's proxy |
| HTTPS single-server stack | `docker-compose.vm.yml`, `DOMAIN=localhost`, Day 6 workflow | **PASS** (local) | two browsers converged, 17 views, 0 axe-core violations |
| Alert delivery | API stopped, Alertmanager to a local receiver | **PASS** (local) | `docs/measurements/alert-delivery.txt` |
| Prometheus, Alertmanager and rule files | `promtool check config`, `promtool test rules`, `amtool check-config` | **PASS** | 16 rules |
| Notification stream closed by the browser | `Day4Test#aBrowserThatDisappearsIsNotAServerError` | **PASS** after a fix | failed first: each closed tab was logged and counted as `INTERNAL_ERROR` (14 in one browser run); found on the new dashboard |
| GitHub Actions on the branch | run **51753377226** | **PASS** | all seven jobs; earlier runs failed on real faults, listed in `docs/measurements/checks-2026-12-25.txt` |
| `MetricsTest` stability | 14 local runs after the fix | **PASS**, explained | the one failure came from a `METRICS_TOKEN` in the shell that ran it; the test profile now ignores such settings; see `docs/measurements/checks-2026-12-25.txt` |
| Cursor spoofing on two servers | `AwarenessSpoofingTest` | **PASS** after a fix | failed first: a cursor could be removed from the other server |
| Log secrecy | `LogSecrecyTest` | **PASS** after a fix | failed first: a database error quoted an email address |
| Indexer holds no transaction while the model runs | `AiTest` | **PASS** after a fix | an older result never replaces a newer one |
| Caret during a remote edit | `apps/web/src/caret.test.jsx`; 40 rounds in Chrome with two people | **PASS** after a fix | failed first; it explains a rare failure of the Day 6 workflow (about 1 in 12 runs) |
| Dependency scan | OSV-Scanner in CI | **PASS** after patches | 36 advisories at first; ten accepted advisories in `osv-scanner.toml` |
| Public deployment | none | **NOT TESTED** | skipped: the owner decided against a public demo for now (2026-12-25) |

## 6. Still not tested

Real AI model, retrieval on 30 independent questions, public deployment, screen readers, alert delivery to a
person, traces and data retention jobs. The Day 7 run in sections 1 to 6a left promtool, Docker and browsers to CI; section 6b ran them locally.

## 7. Decision

Fit for a **local demo** of Days 1 to 7 on Java and JavaScript. All six CI jobs passed on 2026-12-15 (Days 1 to 5: run 49488578975; Day 6: run 49502693811); Day 7 CI: see `day-7-report.md` section 5.
Not fit for production: no cloud deployment has been tried, the real AI model has never been called, alerts
reach only a local receiver, and there are no retention jobs (section 6 and
`docs/threat-model.md`).
