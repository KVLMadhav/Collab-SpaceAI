# Observability and runbook (Day 7)

What exists, how to look at it, when to be alerted and what to do first. Verified locally on Day 7: the API
exposes the metrics below, the container stack's Prometheus scraped them during the Day 6 workflow, the
15 alert rules load (`promtool check rules`) and 3 of them have unit tests (`promtool test rules`).
**Not tested:** paging/notification delivery (no Alertmanager configured), dashboards in a real Grafana,
traces (none are emitted, see "Traces").

## Signals

### Logs (structured JSON, pino)

- Every request log line carries `requestId`. A well-formed incoming `X-Request-Id` is reused (so a proxy or
  the browser can correlate), otherwise one is minted; the response echoes it in `x-request-id`, and error
  bodies include it.
- Collaboration logs carry `sheetId` and close reasons; the outbox worker logs `eventId`, attempts and retry
  delay; the indexer logs error *codes* only (provider or SQL messages could quote content).
- Redacted by configuration (`LOG_REDACT_PATHS` in `apps/api/src/app.ts`): authorization and cookie
  headers, `set-cookie`, every `password`, `token`, `accessToken`, `refreshToken`, `apiKey` field. Tests check
  that real login, refresh and WebSocket traffic leave no secrets in the logs. Questions, evidence and answers of
  the assistant are never logged.
- Day 7: PostgreSQL and Redis connection errors are logged (message only) instead of crashing the process or
  printing outside the structured log.

### Health

| Endpoint | Meaning | Used by |
| --- | --- | --- |
| `GET /health/live` | Process is up (no dependency calls) | liveness probe |
| `GET /health/ready` | PostgreSQL and Redis answer within 2 s; 503 with `{checks:{database,redis}}` otherwise | readiness/startup probe, compose `HEALTHCHECK` |

Both are exempt from the rate limiter (Day 7 fix: before, a Redis outage made readiness answer 500 instead
of a 503 naming Redis).

### Metrics (`GET /metrics`, Prometheus text format)

Served when `METRICS_TOKEN` is set (scrapes send `Authorization: Bearer <token>`), or without a token only
outside production. nginx does not proxy it. Label values come only from small fixed sets: HTTP method,
**route template** (`/api/v1/workspaces/:workspaceId/sheets`), status class, error code, close reason, job
result. **Never** a user, workspace, sheet, task or request id (enforced by `security.test.ts`).

| Metric | Type | Critical path |
| --- | --- | --- |
| `csa_http_requests_total{method,route,status}` | counter | API traffic and 5xx rate |
| `csa_http_request_duration_seconds{method,route}` | histogram | API latency |
| `csa_api_errors_total{code}` | counter | **authorization denials** (`UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`), rate limiting, validation, `STALE_VERSION`, AI errors |
| `csa_collab_connections_active` | gauge | open WebSockets (per instance) |
| `csa_collab_rooms_active` | gauge | **active rooms** (sheets in memory) |
| `csa_collab_connections_opened_total` | counter | successful joins |
| `csa_collab_connection_rejections_total{reason}` | counter | **connection failures** at setup (`NOT_FOUND`, `TOO_MANY_CONNECTIONS`, `BAD_MESSAGE`) |
| `csa_collab_connection_closes_total{code}` | counter | close reasons (`abnormal`, `timeout`, `access_revoked`, …) |
| `csa_collab_updates_total` | counter | update throughput |
| `csa_collab_update_errors_total{reason}` | counter | **update errors** (`read_only`, `rate_limited`, `bad_message`) |
| `csa_collab_persist_lag_seconds` | gauge | **persistence lag**: age of the oldest update not yet in PostgreSQL |
| `csa_collab_persist_failures_total` | counter | failed update-log writes (retried) |
| `csa_collab_snapshot_failures_total{kind}` | counter | **snapshot failures** (`validation` or `error`) |
| `csa_outbox_jobs_total{result}` | counter | **job retries** (`retry`) and **dead letters** (`dead`) as they happen |
| `csa_outbox_dead_letters` / `csa_outbox_pending` | gauge | dead-letter count and backlog (database query at scrape time) |
| `csa_notification_delay_seconds` | histogram | **notification delay** (outbox event created → notification stored) |
| `csa_ai_index_lag_sheets` | gauge | **index lag** (sheets whose index is older than their content, capped at 1000) |
| `csa_ai_index_runs_total{result}` | counter | indexing failures |
| `csa_ai_requests_total{kind,result}` / `csa_ai_request_duration_seconds{kind}` | counter / histogram | **retrieval failures and model errors** by error code; assistant latency |
| `csa_nodejs_*`, `csa_process_*` | default | event-loop lag, heap, CPU, file descriptors |

### Traces

Not implemented. The request id is the correlation key between browser, API log lines and error bodies. If
tracing is added, OpenTelemetry's Fastify, pg and ioredis instrumentations cover the same critical paths.

## Running it locally

```bash
export JWT_SECRET=$(openssl rand -hex 32) METRICS_TOKEN=$(openssl rand -hex 16)
docker compose --profile app --profile observability up -d --build --wait
open http://localhost:9090/alerts       # the 15 rules from deploy/observability/alerts.yml
curl -H "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:4000/metrics   # from inside the api container network, or dev:api
```

With `pnpm dev:api` (development), `curl http://127.0.0.1:4000/metrics` works without a token.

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
```

Real-time latency end to end (sender → server → other client) is measured by `pnpm load:collab`, not by a
server metric: the server cannot see when the other browser applied an update.

## Alerts and runbook

Rules: `deploy/observability/alerts.yml`. "Safe action" means it cannot lose data or widen access.

### ApiInstanceDown
Why: users on that instance lose live editing; their unsaved edits stay in their browsers. Safe action: check
the platform's instance logs for the last lines before exit (crash vs. OOM vs. failed readiness). Restarting is
safe: on restart, clients reconnect and resend unacknowledged edits (verified by `crash-recovery.ts`).

### HighServerErrorRate
Why: usually a dependency. Safe action: `GET /health/ready` on an instance; it names the failed dependency.
If `redis: unavailable`: every request fails closed by design (rate limiter); restore Redis, do not disable
the limiter. If `database: unavailable`: live editing continues in memory, saves are retried; restore the
database, then watch `csa_collab_persist_lag_seconds` fall to 0.

### ApiLatencyHigh

See EventLoopBlocked below; both usually have the same cause.

### EventLoopBlocked
Why: one blocked event loop delays every WebSocket on that instance. Safe action: compare
`csa_nodejs_eventloop_lag_p99_seconds` per instance; scale out (more instances are safe, rooms relay through
Redis); look for very large sheets (`sheet_contents.byte_size`) being read in a loop.

### CollabPersistLag
Why: edits exist only in memory and browsers. Safe action: check database health and connection count; do
**not** restart API instances while lag is high unless they are unhealthy (a restart drops the in-memory
copy; browsers still hold their edits and resend them, but peers' unsaved edits depend on their browsers
staying open). When the database returns, retries store the edits and the head snapshot (Day 7 fix).

### CollabSnapshotRejected
Why: the live document could not be converted into valid content; REST, search and the assistant see an
older head for that sheet. Safe action: find the sheet in the API logs (`collab: snapshot rejected by
validation`, with `sheetId` and `code`); the CRDT log still holds every edit, so nothing is lost. File a bug
with the code; do not edit `sheet_contents` by hand.

### CollabAbnormalDisconnects
Why: a proxy idle timeout shorter than the heartbeat (`COLLAB_HEARTBEAT_MS`, 15 s), or crash loops. Safe
action: check the load balancer's WebSocket timeout (must exceed 15 s; Cloud Run allows up to 60 min) and
instance restarts.

### OutboxDeadLetters
Why: mentions or assignments that never reached anyone. Safe action:
`SELECT id, event_type, attempts, last_error FROM outbox_events WHERE status = 'failed' ORDER BY id;` — fix the
cause, then requeue: `UPDATE outbox_events SET status = 'pending', attempts = 0, next_attempt_at = now() WHERE id = …;`
Delivery is idempotent (unique `(user_id, idempotency_key)`), so a requeue never duplicates notifications.

### NotificationBacklog
Why: no worker running, or failing deliveries backing off. Safe action: check that at least one process has
`OUTBOX_WORKER_ENABLED=true` or `pnpm worker` running; overlapping workers are safe (SKIP LOCKED + leases).

### SearchIndexLag

Also covers SearchIndexFailures.

Why: search and the assistant answer from older text (marked `older_version`; permissions are still applied
at query time, so lag never leaks). Safe action: check the indexer's `ai index sheet failed` log codes
(provider rate limit, wrong embedding dimension, database). The indexer retries with backoff per sheet.

### AssistantErrors
Why: provider outage, wrong model id, timeouts, or `AI_BUDGET_EXHAUSTED`. Safe action: switch
`AI_REAL_CALLS_ENABLED=false` (the kill switch) if costs or errors are unexpected; search keeps working.

### AuthorizationDenialSpike
Why: sustained 401/403/404s suggest id guessing or a broken client. Safe action: look up the requests by
`requestId` in the logs (client address is logged; ids are in the URL path) and the audit trail. Rate limits
already slow guessing; block the source at the edge if it is abusive.

### RateLimitingActive
Why: credential stuffing, a looping client, or `TRUST_PROXY` wrong so everyone shares one address (Day 6
bug). Safe action: check whether the limited requests come from one address or from the proxy's address.
