# notification module (Day 4)

- `outbox.ts`: enqueue events in the same transaction as the business change.
- `worker.ts`: lease-based worker with retry, backoff, dead letter and idempotent notification rows.
- `service.ts`: list, unread count, mark read, preferences.
- `stream.ts`: authenticated Server-Sent Events stream with Last-Event-ID replay.
  See docs/day-4-report.md.
