# Observability and runbook (Day 7)

What the Java API exposes, how to look at it, when to be alerted and what to do first. The checks behind each
statement are named next to it; `docs/day-7-report.md` has the results.

**Not built or not tested:** delivery to a person's phone or mailbox (a real alert reached a local receiver, see
"Alert delivery"), traces (none are emitted, see "Traces"), and alerting against a real multi-instance deployment.

## Signals

### Logs (Spring Boot console logs)

- Every HTTP response carries `x-request-id`. A well-formed incoming `X-Request-Id` is reused (so a proxy or
  the browser can correlate), otherwise one is minted (`RequestIds`); error bodies include it too.
- Collaboration logs name the sheet and close reasons; the outbox worker logs event ids, attempts and retry
  delay; the AI indexer logs error classes only (provider or SQL messages could quote content).
- PostgreSQL and Redis outages are logged with the exception class only and answered with a retryable 503
  (`ResilienceTest`).
- Passwords, tokens and cookies are never logged. Questions, evidence and answers of the assistant are never
  logged (`AiTest.neverLogsQuestionsEvidenceOrAnswers`).
- Log level: `LOGGING_LEVEL_ROOT` (default `INFO`), or per package, e.g.
  `LOGGING_LEVEL_COM_COLLABSPACE_COLLAB=DEBUG`.

### Health

| Endpoint | Meaning | Used by |
| --- | --- | --- |
| `GET /health/live` | Process is up (no dependency calls) | liveness probe |
| `GET /health/ready` | PostgreSQL and Redis answer within 2 s; 503 with `{"checks":{"database":…,"redis":…}}` otherwise | readiness/startup probe, container `HEALTHCHECK` |

Both are exempt from the rate limiter (`MigrationAndHealthTest`), and both keep answering while PostgreSQL or
Redis is down (`ResilienceTest`).

### Metrics (`GET /metrics`, Prometheus text format)

Micrometer with the Prometheus registry (`backend-java/.../observability`). Actuator's own HTTP endpoints stay
off (`management.server.port=-1`); `/metrics` is a normal route with its own access rule:

- with `METRICS_TOKEN` set, a scrape must send `Authorization: Bearer <token>` (compared in constant time);
- without a token, only a loopback client (the same machine) gets an answer: local development, tests;
- everyone else gets the same 404 as an unknown route (`MetricsControllerTest`).

nginx proxies only `/api/`, so the route is never reachable through the web origin (checked in CI). It is
exempt from the rate limiter, so it keeps working while clients are limited or Redis is down
(`GlobalRateLimitTest`, `ResilienceTest`).

Label values come only from small fixed sets: HTTP method, **route template**
(`/api/v1/workspaces/{workspaceId}/sheets`, or `unmatched`), status class, error code, close reason, job result.
**Never** a user, workspace, sheet, task or request id, an e-mail address or a cookie (`MetricsTest` scrapes
after real traffic and checks).

| Metric | Type | Critical path |
| --- | --- | --- |
| `csa_http_requests_total{method,route,status}` | counter | API traffic and 5xx rate |
| `csa_http_request_duration_seconds{method,route}` | histogram | API latency |
| `csa_api_errors_total{code}` | counter | **authorization denials** (`UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`), rate limiting, validation, `SERVICE_UNAVAILABLE`, AI errors |
| `csa_collab_connections_active` | gauge | open WebSockets (per instance) |
| `csa_collab_rooms_active` | gauge | **active rooms** (sheets held in memory) |
| `csa_collab_connections_opened_total` | counter | successful joins |
| `csa_collab_connection_rejections_total{reason}` | counter | **connection failures** at setup (`NOT_FOUND`, `TOO_MANY_CONNECTIONS`, `BAD_MESSAGE`, `PROTOCOL_MISMATCH`, `SHUTTING_DOWN`) |
| `csa_collab_connection_closes_total{code}` | counter | close reasons (`normal`, `going_away`, `abnormal`, `timeout`, `access_revoked`, …) |
| `csa_collab_updates_total` | counter | update throughput |
| `csa_collab_update_errors_total{reason}` | counter | **update errors** (`read_only`, `rate_limited`, `bad_message`) |
| `csa_collab_persist_lag_seconds` | gauge | **persistence lag**: age of the oldest live edit not yet in the durable update log |
| `csa_collab_edit_save_duration_seconds` | histogram | **edit latency** on the server: edit received → committed and confirmed as saved. Includes the 100 ms batching delay |
| `csa_collab_persist_failures_total` | counter | failed update-log writes (retried every second) |
| `csa_collab_snapshot_failures_total{kind}` | counter | **snapshot failures** (`validation` or `error`) |
| `csa_outbox_jobs_total{result}` | counter | **job retries** (`retry`) and **dead letters** (`dead`) as they happen |
| `csa_outbox_dead_letters` / `csa_outbox_pending` | gauge | dead-letter count and backlog (database query, cached 10 s) |
| `csa_notification_delay_seconds` | histogram | **notification delay** (outbox event created → notification stored) |
| `csa_ai_index_lag_sheets` | gauge | **index lag** (sheets whose index is older than their content, capped at 1000, cached 10 s) |
| `csa_ai_index_runs_total{result}` | counter | indexing results (`indexed`, `skipped`, `failed`) |
| `csa_ai_requests_total{kind,result}` / `csa_ai_request_duration_seconds{kind}` | counter / histogram | **retrieval failures and model errors** by error code; assistant latency |
| `jvm_*`, `process_*`, `hikaricp_*` | Spring Boot defaults | heap, GC pauses, threads, CPU; database pool use and waiting requests |

Series the alert rules read are registered at zero on startup, so a rule sees "no failures yet" rather than "no
data".

### Traces

Not implemented. The request id is the correlation key between browser, API log lines and error bodies. If
tracing is added, Micrometer Tracing with OpenTelemetry covers the same paths (Spring MVC, JDBC, Lettuce).

## Running it locally

```bash
export JWT_SECRET=$(openssl rand -hex 32) METRICS_TOKEN=$(openssl rand -hex 24)
export ALERT_WEBHOOK_URL=http://host.docker.internal:9099/   # see "Alert delivery"
docker compose --profile app --profile observability up -d --build --wait
# http://localhost:3000 dashboard, http://localhost:9093 Alertmanager
# http://localhost:9090/alerts shows the rules from deploy/observability/alerts.yml
docker compose exec api curl -s -H "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:4000/metrics | head
```

With `pnpm dev:api` and no `METRICS_TOKEN`, `curl http://127.0.0.1:4000/metrics` works from the same machine.

Validate the rules and run their unit tests without installing Prometheus:

```bash
docker run --rm -v "$PWD/deploy/observability:/o:ro" --entrypoint promtool prom/prometheus:v3.5.0 check rules /o/alerts.yml
docker run --rm -v "$PWD/deploy/observability:/o:ro" --entrypoint promtool prom/prometheus:v3.5.0 test rules /o/alerts.test.yml
```

## Dashboard

Grafana (`observability` profile) loads one dashboard from `deploy/observability/grafana/dashboards/collab.json`:
open sockets and rooms, edit latency (p50, p95, p99), 5xx share, errors by code, close reasons, oldest unsaved
edit and firing alerts. It is read-only, needs no login and listens on 127.0.0.1 only. `MetricsTest` fails when
the dashboard names a `csa_` series the API does not export.

## Alert delivery

Prometheus sends alerts to Alertmanager, which posts them to `ALERT_WEBHOOK_URL`. The container refuses to start
without it, because an alert that goes nowhere looks like silence.

- **Local check:** `node scripts/alert-sink.mjs 9099` prints each delivery.
- **Phone:** `https://ntfy.sh/<long-random-topic>?template=alertmanager`, with the ntfy app subscribed to the
  topic. Anyone who knows the topic can read it. **NOT TESTED.**

**Fired on purpose on 2026-12-25:** the API container was stopped, and `ApiInstanceDown` arrived at the local
receiver (`docs/measurements/alert-delivery.txt`). CI sends a test alert through the same path on every run.

## Queries for the critical paths (PromQL)

```promql
# API: error ratio and p95 latency per route
sum by (route) (rate(csa_http_requests_total{status="5xx"}[5m])) / sum by (route) (rate(csa_http_requests_total[5m]))
histogram_quantile(0.95, sum by (le, route) (rate(csa_http_request_duration_seconds_bucket[5m])))
# Real time: connections, rooms, update throughput, persistence lag
sum(csa_collab_connections_active)          sum(csa_collab_rooms_active)
sum(rate(csa_collab_updates_total[1m]))      max(csa_collab_persist_lag_seconds)
sum by (code) (rate(csa_collab_connection_closes_total[5m]))
# Notifications: p95 delay, retries and dead letters
histogram_quantile(0.95, sum by (le) (rate(csa_notification_delay_seconds_bucket[10m])))
sum by (result) (rate(csa_outbox_jobs_total[10m]))     max(csa_outbox_dead_letters)
# Search and assistant
max(csa_ai_index_lag_sheets)    sum by (kind, result) (rate(csa_ai_requests_total[10m]))
# Security: authorization denials by code
sum by (code) (rate(csa_api_errors_total{code=~"UNAUTHENTICATED|FORBIDDEN|NOT_FOUND"}[5m]))
# JVM and database pool
max(rate(jvm_gc_pause_seconds_sum[5m]))     max(hikaricp_connections_pending)
```

Real-time latency end to end (sender → server → other client) is measured by `pnpm load:collab`, not by a
server metric: the server cannot see when the other browser applied an update.

## Alerts and runbook

Rules: `deploy/observability/alerts.yml` (16 rules). "Safe action" means it cannot lose data or widen access.

### ApiInstanceDown
Why: users on that instance lose live editing; edits not yet acknowledged as saved stay in their browsers. Safe
action: read the last log lines before the exit (crash, out of memory, failed readiness). Restarting is safe:
every edit acknowledged as saved is in PostgreSQL (`CrashRecoveryTest` kills the process with SIGKILL while two
people type), and browsers resend the rest when they reconnect.

### HighServerErrorRate
Why: usually a dependency. Safe action: `GET /health/ready` on an instance; it names the failed dependency.
If `redis: unavailable`: REST requests get a retryable 503 by design (the shared rate limiter fails closed);
restore Redis, do not disable the limiter. If `database: unavailable`: live editing continues in memory and
saves are retried every second; restore the database, then watch `csa_collab_persist_lag_seconds` fall to 0.

### ApiLatencyHigh
Why: saturation or a slow database. Safe action: check `hikaricp_connections_pending` and
`jvm_gc_pause_seconds` per instance; look for very large sheets (`sheet_contents.byte_size`) read in a loop.
Scaling out is safe (rooms relay through Redis).

### DatabasePoolExhausted
Why: every REST call and every live-edit save waits for a PostgreSQL connection and fails after 5 s. Safe
action: look for long-running queries (`SELECT pid, now() - query_start, state, left(query, 80) FROM
pg_stat_activity ORDER BY 2 DESC NULLS LAST;`) and the database's connection limit. Raise the pool size only if
the database has room for every instance times the pool size.

### JvmGcPressure
Why: the heap is too small for the work (every open room holds a Yjs document in memory). Safe action: compare
`csa_collab_rooms_active` with the instance's memory; give the container more memory or scale out.

### CollabPersistLag
Why: edits exist only in memory and in browsers. Safe action: check database health and connection count; do
**not** restart API instances while lag is high unless they are unhealthy (a restart drops the in-memory copy;
browsers still hold edits that were not acknowledged and resend them). When the database returns, the held
edits are written and acknowledged with no client action (`ResilienceTest`).

### CollabSnapshotRejected
Why: the live document could not be converted into valid content; REST, search and the assistant see an older
head for that sheet. Safe action: find the sheet in the API logs (`collab: snapshot of sheet ... rejected by validation`); the CRDT log
still holds every edit, so nothing is lost. File a bug; do not edit `sheet_contents` by hand.

### CollabAbnormalDisconnects
Why: a proxy idle timeout shorter than the heartbeat (`COLLAB_HEARTBEAT_MS`, 15 s), or crash loops. Safe action:
check the load balancer's WebSocket timeout (must exceed 15 s; Cloud Run allows up to 60 min) and instance
restarts.

### OutboxDeadLetters
Why: mentions or assignments that never reached anyone. Safe action:
`SELECT id, event_type, attempts, last_error FROM outbox_events WHERE status = 'failed' ORDER BY id;` then fix
the cause and requeue: `UPDATE outbox_events SET status = 'pending', attempts = 0, next_attempt_at = now() WHERE id = …;`
Delivery is idempotent (unique `(user_id, idempotency_key)`), so a requeue never duplicates notifications.

### NotificationBacklog
Why: no worker running, or failing deliveries backing off. Safe action: check that at least one instance runs
with `OUTBOX_WORKER_ENABLED=true`; overlapping workers are safe (`SKIP LOCKED` and leases).

### SearchIndexLag
Also covers SearchIndexFailures. Why: search and the assistant answer from older text (marked `older_version`;
permissions are still applied at query time, so lag never leaks). Safe action: read the indexer's
`ai index sheet failed` log lines (error class); the indexer retries each sheet with backoff.

### AssistantErrors
Why: provider outage, wrong model id, timeouts, or `AI_BUDGET_EXHAUSTED`. Safe action: set
`AI_REAL_CALLS_ENABLED=false` (the kill switch) if costs or errors are unexpected; search keeps working.

### AuthorizationDenialSpike
Why: sustained 401/403/404s suggest id guessing or a broken client. Safe action: find the requests by request id
in the logs and in the audit trail. Rate limits already slow guessing; block the source at the edge if abusive.

### RateLimitingActive
Why: credential stuffing, a looping client, or forwarded-header settings that make everyone share one address.
Safe action: check whether the limited requests come from one address or from the proxy's address
(`SERVER_TOMCAT_REMOTEIP_INTERNAL_PROXIES`, see `docs/deployment.md`).

## Database queries that answer common questions

```sql
-- Notification backlog and dead letters (outbox)
SELECT status, count(*) FROM outbox_events GROUP BY status;
-- Sheets whose search index is behind their content
SELECT count(*) FROM sheet_contents c LEFT JOIN ai_index_state s ON s.sheet_id = c.sheet_id
 WHERE s.sheet_id IS NULL OR s.content_version < c.version;
```
