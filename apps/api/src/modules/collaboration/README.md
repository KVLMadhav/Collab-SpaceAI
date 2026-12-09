# collaboration module (Day 3)

Real-time editing over WebSockets with Yjs. Full design and evidence: `docs/day-3-report.md`.

| File        | What it does                                                                                                                                                                                                                                                                                                                           |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routes.ts` | `GET /api/v1/collab/workspaces/:workspaceId/sheets/:sheetId?protocol=1` (WebSocket upgrade; foreign `Origin` → 403 and no session → 401 before the upgrade), `GET /api/v1/workspaces/:workspaceId/presence`, `POST /api/v1/workspaces/:workspaceId/sheets/:sheetId/checkpoint`                                                         |
| `hub.ts`    | Rooms (one per sheet, keyed by the authorized `workspace_id` + `sheet_id` from the URL, never by a client-chosen name), connection limits, token-bucket rate limit, heartbeat, auth re-checks, awareness sanitizing, Redis relay between instances, presence in a Redis ZSET with TTL, batched persistence, head snapshots, compaction |
| `store.ts`  | PostgreSQL: `sheet_crdt_documents` (compacted snapshot + state vector + epoch) and `sheet_crdt_updates` (append-only update log guarded by the epoch)                                                                                                                                                                                  |

Rules for anyone changing it:

- Every join and every re-check goes through `authorize()` in `modules/workspace/policy.ts`. Outsiders and unknown sheets get close code 4404, never 4403.
- Anything that changes who may write (role change, removal, archive, delete, logout) must call `app.collab.notifyAuthChange(...)`.
- Presence and cursors live only in memory and Redis with a TTL. Never write them to PostgreSQL or audit events, and never include an email.
- A restore starts a new epoch (`resetEpoch`); updates from an older epoch are refused at the database (`appendUpdate` returns `false`).
- CRDT document layout changes need a new `COLLAB_SPEC` schema version: on load, a stored document with another version is rebuilt from the validated head content in a new epoch (see report section 5).
