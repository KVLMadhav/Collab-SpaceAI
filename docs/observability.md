# Observability and runbook

What the Java API exposes today, how to look at it and what to do first when something breaks.

**Not built:** metrics (there is no `/metrics` endpoint), alert rules, dashboards and traces. The Prometheus
metrics and alert rules written for the earlier TypeScript API were removed with it. Adding Micrometer with a
Prometheus registry to `backend-java` is the obvious next step.

## Signals

### Logs (Spring Boot console logs)

- Every HTTP response carries `x-request-id`. A well-formed incoming `X-Request-Id` is reused (so a proxy or
  the browser can correlate), otherwise one is minted (`RequestIds`); error bodies include it too.
- Collaboration logs name the sheet and close reasons; the outbox worker logs event ids, attempts and retry
  delay; the AI indexer logs error codes only (provider or SQL messages could quote content).
- Passwords, tokens and cookies are never logged. Questions, evidence and answers of the assistant are never
  logged (`AiTest.neverLogsQuestionsEvidenceOrAnswers`).
- Log level: `LOGGING_LEVEL_ROOT` (default `INFO`), or per package, e.g.
  `LOGGING_LEVEL_COM_COLLABSPACE_COLLAB=DEBUG`.

### Health

| Endpoint | Meaning | Used by |
| --- | --- | --- |
| `GET /health/live` | Process is up (no dependency calls) | liveness probe |
| `GET /health/ready` | PostgreSQL and Redis answer within 2 s; 503 with `{"checks":{"database":…,"redis":…}}` otherwise | readiness/startup probe, container `HEALTHCHECK` |

Both are exempt from the rate limiter (`MigrationAndHealthTest.liveAndReadyAnswerAndAreNotRateLimited`).

### Database queries that answer common questions

```sql
-- Notification backlog and dead letters (outbox)
SELECT status, count(*) FROM outbox_events GROUP BY status;
SELECT id, event_type, attempts, last_error FROM outbox_events WHERE status = 'failed' ORDER BY id DESC LIMIT 20;
-- Sheets whose search index is behind their content
SELECT count(*) FROM sheet_contents c LEFT JOIN ai_index_state s ON s.sheet_id = c.sheet_id
 WHERE s.sheet_id IS NULL OR s.content_version < c.version;
```

## Runbook (first steps)

| Symptom | First checks | Likely cause and action |
| --- | --- | --- |
| `/health/ready` is 503 | The body names the dependency | PostgreSQL or Redis down or unreachable. While Redis is down, REST requests fail closed (rate limiter); fix Redis first |
| Everyone is rate limited behind a proxy | Do request logs show one client address? | `SERVER_FORWARD_HEADERS_STRATEGY` / `SERVER_TOMCAT_REMOTEIP_INTERNAL_PROXIES` do not match the proxy (see `docs/deployment.md`) |
| Edits do not reach other users | API logs for WebSocket closes; Redis reachable from every instance? | Cross-instance relay uses Redis pub/sub; clients reconnect and resync on their own |
| Notifications stop | `outbox_events` by status | Worker disabled (`OUTBOX_WORKER_ENABLED`), or events failing: read `last_error`, fix, then retry with `UPDATE outbox_events SET status = 'pending', attempts = 0, next_attempt_at = now() WHERE id = ...` |
| Assistant answers "insufficient evidence" for new content | Index lag query above | Indexer disabled (`AI_INDEXER_ENABLED`) or failing: check logs for its error code |
| API will not start | First lines of the log | `JWT_SECRET` missing or shorter than 32 characters, or Flyway refused an edited migration |
