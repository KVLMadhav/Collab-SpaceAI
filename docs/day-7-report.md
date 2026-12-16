# Day 7 report: Security, scale, deployment and handover (Java and JavaScript)

Date: 2026-12-16. Stack: Java 21 / Spring Boot backend (`backend-java`), plain JavaScript web app (`apps/web`,
`packages/shared`). No TypeScript.

Labels: **PASS** = the named command ran and passed. **FAIL** = it ran and failed. **NOT TESTED** = it did not run.

The first Day 7 (2026-12-09) was built on the old TypeScript API. Its metrics, alert rules, fault-injection and
crash tests and benchmarks were removed with that API on 2026-12-15. That report is in git history:
`git show 7ba2fca:docs/day-7-report.md`. This report covers rebuilding that work in Java and the evidence for the
four acceptance checks on the current stack. The full evidence is in
[`final-verification-report.md`](final-verification-report.md).

## 1. Starting point

Baseline on `main` at `7ba2fca`: 205 Java tests and all CI jobs green, but the Java backend had no `/metrics`
route, no alert rules, no fault-injection, crash-recovery, abuse or two-instance tests, and
`docs/measurements` held only the TypeScript numbers.

## 2. What changed

**Metrics** (`backend-java/.../observability`, new): Micrometer with the Prometheus registry
(`spring-boot-starter-actuator` and `micrometer-registry-prometheus`, versions from the Spring Boot BOM).

- `GET /metrics`: Prometheus text format. With `METRICS_TOKEN` set, only `Authorization: Bearer <token>` gets
  an answer (constant-time compare); without a token, only a loopback client does. Everyone else gets 404.
  Actuator's own endpoints stay off (`management.server.port=-1`). The scrape is exempt from the rate limiter.
- 21 application metrics: HTTP requests and latency (by route template, never the raw path), API error codes,
  live connections, rooms, opens, closes and rejections by reason, updates, update errors, persist lag and
  failures, snapshot failures, outbox jobs, pending and dead letters, notification delay, AI requests, index
  runs and index lag. Plus JVM, process and connection-pool (HikariCP) metrics. Labels are fixed words or route
  templates: no ids, emails, tokens or content (`MetricsTest` checks the whole scrape).
- `deploy/observability/alerts.yml`: 16 alert rules, each with a runbook entry in `docs/observability.md`;
  `alerts.test.yml` (promtool unit tests); `prometheus.yml`; a `prometheus` service under
  `docker compose --profile observability`; `METRICS_TOKEN` in compose and `.env.example`.

**Defects found and fixed:**

| Defect | Found by | Fix |
| --- | --- | --- |
| Redis down: every REST request got **500** with a stack trace per request | `ResilienceTest` | the rate limiter answers **503** `SERVICE_UNAVAILABLE` and logs the exception class only |
| PostgreSQL down: **500** with a stack trace per request | `ResilienceTest` | `GlobalExceptionHandler` maps connection failures to **503** with a one-line log |
| The persist-lag gauge read **0** while a database write was hanging | `ResilienceTest` | `Room` counts the batch in flight as well as the pending one |
| **Out of memory at 500 sockets** with a 1 GB heap: Tomcat allocates the binary message buffer up front for every socket, and it was 1 MB | load test | 64 KB frame buffer; larger messages arrive in parts and are joined up to the 1 MB limit, above which the socket is closed with 1009 (`CollabAbuseTest`) |
| After that out-of-memory error **the JVM stayed up but answered nothing** (its acceptor and poller threads had died) | load test | `-XX:+ExitOnOutOfMemoryError` in the `Dockerfile`, so the container restarts |
| The load tool reported about **50 times** the real latency: Node's built-in WebSocket client handed edits to the script about 200 ms after the server sent them (timing inside the server showed each edit sent within 4 ms) | timing inside the server and the client | `apps/web/scripts/ws-client.mjs`, a small RFC 6455 client used by `load-collab.mjs` and `bench.mjs`. The TypeScript numbers were taken with the `ws` package, so the comparison is fair again |
| Parallel load runs collided on sign-up emails | load test | random part in the email |

**Tests (Java, 12 new):**

| Test | What it proves |
| --- | --- |
| `MetricsTest` | After real traffic (REST, live edits, AI, notifications) every series an alert uses is present, and the scrape has no ids, emails, secrets or content |
| `observability/MetricsControllerTest` (3) | token rule, loopback rule, close codes map to a fixed label set |
| `ResilienceTest` (2) | PostgreSQL and Redis are reached through `support/FaultProxy` (a TCP proxy the test cuts and restores). Database cut: live edits keep flowing between people but are not acknowledged as saved, persist lag rises, REST gets 503, health stays up; on restore the edits are saved and acknowledged. Redis cut: retryable 503s, the process and `/metrics` stay up, recovery without a restart |
| `CrashRecoveryTest` | The API runs as a separate JVM. Two people type, it is killed with SIGKILL partway through, restarted, and every edit it had acknowledged as saved is in the document; repeated over rounds |
| `CollabAbuseTest` (4) | a foreign `Origin` cannot open a socket even with the session cookie; a valid 300 KB edit (bigger than the frame buffer) is joined and saved; a frame over 1 MB is refused with 1009; a message flood is closed by the per-connection rate limit |
| `MultiInstanceTest` | two API instances on one database and Redis: edits on each relay through Redis and both converge |
| `GlobalRateLimitTest` (extended) | the metrics scrape is not rate-limited, and it counts the 429 |

**Scripts:** `apps/web/scripts/bench.mjs` (new: REST, saves, revisions, indexing, search, fake assistant,
notification delay, save acknowledgement, storage growth), `load-collab.mjs` (100/500/1000 sockets),
`pnpm bench`, `pnpm load:collab`.

**CI:** the `containers` job sets `METRICS_TOKEN`, checks that `/metrics` answers 404 without the token or with
a wrong one, finds the alerted series with it, checks nginx does not publish it, and checks that Prometheus
scrapes the API and loaded every alert rule. The `deploy-config` job runs `promtool check rules`,
`promtool test rules` and `promtool check config`.

## 3. Results

| # | Check | Command | Result | Evidence |
| - | ----- | ------- | ------ | -------- |
| 1 | Format and lint | `pnpm format:check && pnpm lint` | **PASS** | local and CI |
| 2 | Web and shared tests | `pnpm test` | **PASS** | shared 38, web 40 |
| 3 | Production build | `pnpm build` | **PASS** | Vite chunk-size warning only |
| 4 | Java tests | `mvn -B -ntp verify` (local PostgreSQL 16 and Redis 7 through `CSA_TEST_*`) | **PASS** | **217** tests, 0 failed (205 + 12 new) |
| 5 | Crash recovery | `CrashRecoveryTest` | **PASS** | kills landed with 6 of 12 edits per person acknowledged; 0 acknowledged edits lost |
| 6 | Benchmarks | `pnpm bench` | **PASS** | `docs/measurements/day7-java-bench.json`, 0 errors (section 4) |
| 7 | Real-time load 100/500/1000 sockets | `pnpm load:collab` | **PASS** | `docs/measurements/day7-java-realtime.json`, every room converged, every stored snapshot equal (section 4) |
| 8 | Alert rules and Prometheus config | `promtool check rules`, `promtool test rules`, `promtool check config` | see section 5 | promtool is not installed here; CI only |
| 9 | `/metrics` and Prometheus in the container stack | CI `containers` job | see section 5 | no Docker here |
| 10 | Alert delivery, dashboards, traces | – | **NOT TESTED** | no Alertmanager, Grafana or tracing |
| 11 | Cloud deployment | – | **NOT TESTED** | `deploy/gcp` has never been applied |
| 12 | Real AI model, screen reader | – | **NOT TESTED** | fake providers only; no screen reader available |

## 4. Measurements (this machine only, not a capacity claim)

One 4-vCPU Xeon (2.1 GHz) cloud container, 15.7 GB, running the API (`java -Xmx1g`), PostgreSQL 16, Redis 7 and
the load generator together. Synthetic data only.

`pnpm bench` (50 workspaces, 251 sheets, a 1000-row table of 202 KB, 1000 requests at concurrency 10):

| Measure | p50 | p95 |
| --- | --- | --- |
| List sheets | 14.7 ms | 28.4 ms |
| Small content | 14.9 ms | 29.3 ms |
| Large table (202 KB) | 84.6 ms | 148.6 ms |
| REST save / checkpoint revision | 7.0 / 8.5 ms | 14.3 / 12.4 ms |
| Search / fake assistant ask | 18.0 / 27.2 ms | 35.4 / 39.9 ms |
| Mention to unread count | 26.4 ms | 36.5 ms |
| Live edit to "saved" (100 ms write batching) | 51.9 ms | 112.5 ms |
| All 251 sheets indexed | 16.2 s | |

One note edited 1000 times: the update log reached 179 rows (14.7 KB), was folded into a 2 KB CRDT snapshot by
compaction, and went to 0 rows when the room unloaded.

`load-collab.mjs` (10 people per room, 2 edits per second each; latency is from the sender's edit to another
person's copy):

| Sockets | Load processes | p50 | p95 | p99 | Converged | Old TypeScript API (one process) |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | 1 | 4 ms | 18 ms | 52 ms | 10/10 | 3 / 15 / 27 ms |
| 500 | 1 | 28 ms | 503 ms | 723 ms | 50/50 | 9 / 85 / 139 ms |
| 500 | 5 | 6 to 8 ms | 45 to 46 ms | 116 to 171 ms | 50/50 | |
| 1000 | 1 | 184 ms | 818 ms | 1003 ms | 100/100 | 97 / 793 / 1167 ms |
| 1000 | 10 | 13 to 20 ms | 104 to 204 ms | 174 to 344 ms | 100/100 | |

Every expected delivery was measured, every stored snapshot equalled the clients' text, 0 server errors. With one
load process at 500 and 1000 sockets the generator itself was the limit: at 1000 it sent 41,396 of the 60,000
edits asked for. Splitting the same load over several processes gives the fairer server number; the TypeScript
numbers were taken with one process only, so the one-process rows are the like-for-like comparison.

## 5. CI

GitHub Actions run **49739534580** on commit `a43f853` (started by `workflow_dispatch`, because the push
did not start a run): all six jobs **PASS**.

| Job | Result | Day 7 evidence |
| --- | --- | --- |
| Format and lint (JavaScript) | **PASS** | |
| Web and shared tests, build | **PASS** | shared 38, web 40 |
| Java backend tests and AI evaluation | **PASS** | `Tests run: 217, Failures: 0, Errors: 0, Skipped: 0` |
| Browser workflows against the Java backend | **PASS** | |
| Containers, production build, restart and graceful stop | **PASS** | `/metrics` is 404 without the token and with a wrong one, nginx does not publish it, Prometheus targets are up and every alert rule is loaded |
| Deployment config | **PASS** | `promtool`: 16 rules found, rule unit tests pass, scrape config valid; Terraform valid |

## 6. Acceptance checks

| Acceptance check | Status | Evidence |
| --- | --- | --- |
| 1. Every PASS in the final report has an exact command and observed evidence | **PASS** | final report: each row names its command and what was observed |
| 2. Security and collaboration-recovery scenarios have clear results and remaining risks | **PASS** | `ResilienceTest`, `CrashRecoveryTest`, `CollabAbuseTest`, `MultiInstanceTest`, `threat-model.md`; risks in section 7 |
| 3. Measurements include environment and data context, with no unsupported scale claims | **PASS** | section 4 and `docs/measurements/day7-java-*.json` (machine, data size, clients, duration, percentiles, errors) |
| 4. The final report says whether the project is safe for a local demo and what is untested | **PASS** | final report, "Decision" |

## 7. Known weak spots

- **One-process load at 500 sockets is slower than the old TypeScript API** (p95 503 ms against 85 ms). With the
  load spread over five processes it is 45 ms, so most of the gap is the load generator, but the Java server's
  share of it was not separated further.
- **Tail latency at 1000 sockets** (p99 up to 344 ms with ten load processes) on a machine shared with the
  database, Redis and the load generator. Capacity on real hardware is unknown.
- **Redis is a hard dependency for REST**: the shared rate limiter fails closed, so a Redis outage means 503 on
  every API request (open sockets keep working). Deliberate, but Redis availability matters as much as
  PostgreSQL's.
- **Edits typed after the last "saved" before a crash** are kept only by the browser, which resends them on
  reconnect. The crash test checks the server's promise (every acknowledged edit survives), not the browser's
  resend.
- **The AI indexer** logged one lock timeout under the 1000-socket load and retried it; index lag has an alert.
- **Not run on this machine:** promtool, Docker, browsers. They run only in CI.
- Carried over: no OpenAPI page; the real AI model, a cloud deployment, screen readers, alert delivery, data
  retention, export and account deletion are untested or not built.
