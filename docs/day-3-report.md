# Day 3 report: Real-time editing, presence and recovery

> **Stack note (2026-12-15).** This report was written for the first version of the project, whose backend
> was a TypeScript Node API (`apps/api`) and whose web app was written in TypeScript. Both were replaced: the
> backend is now Java (`backend-java`) and the web app is plain JavaScript. File names, commands, test names and
> counts below refer to the old code, and the PASS results were measured on it. Current results:
> [`final-verification-report.md`](final-verification-report.md).

Date: 2026-12-08. Environment: Linux container (4-core Intel Xeon 2.30 GHz, 15.7 GiB RAM), Node 22.23.5, pnpm 10.28.0,
**real** PostgreSQL 16 and **real** Redis 7 running locally, headless Google Chrome for browser checks.
Docker daemon was not available, so `docker compose` was not run.

Labels: **PASS** = the named command ran and passed. **FAIL** = it ran and failed.
**NOT TESTED** = it did not run here.

> **What kind of evidence is what.** Section 2 keeps four kinds of evidence apart:
> (A) deterministic CRDT convergence tests (pure Yjs, seeded, no network);
> (B) integration tests against a real API, real WebSockets, real PostgreSQL and Redis;
> (C) real two-browser tests (two Chrome contexts, two users, real stack) that assert both browsers **and** the stored snapshot;
> (D) web component tests, which use a **mock** WebSocket server (real Yjs, fake transport) and prove only UI wiring.
> Screenshots are illustrations of (C), not evidence on their own.

## 1. Starting point

- Branch base: `claude/project-thread-o7fhvv` (Day 2, PR 2, not merged). `git status` clean.
- Baseline re-run before any change: `pnpm test` → shared 15, web 21, api 149 **PASS**; `pnpm typecheck` **PASS**; `pnpm lint` **PASS**.
- No real-time code existed (`modules/collaboration` was a placeholder README).

## 2. Results

| # | Kind | Check | Command | Result | Evidence |
| - | ---- | ----- | ------- | ------ | -------- |
| 1 | – | Migration 0003 applies on a DB with Day 2 data; re-run is a no-op | `pnpm db:migrate` twice | **PASS** | `applied 0003_collaboration.sql`, then `database is up to date`; `migrations.test.ts` also checks it |
| 2 | A | Deterministic convergence tests | `pnpm --filter @collab/shared test` | **PASS** | `Tests 38 passed (38)` (15 Day 2 + 23 new). Includes a seeded fuzz: 60 seeds × 3 replicas × 40 random edits per sheet type, with dropped, duplicated and reordered delivery, then a state-vector exchange; all replicas byte-equal and schema-valid |
| 3 | B | API + WebSocket integration tests | `pnpm --filter @collab/api test` | **PASS** | `Tests 174 passed (174)` (149 earlier + 25 in `collab.test.ts`); `collab.test.ts` also passed 3 repeated runs |
| 4 | D | Web component tests (**mock** WebSocket server) | `pnpm --filter @collab/web test` | **PASS** | `Tests 22 passed (22)`. They show the screens react to connection states; they do not prove the backend |
| 5 | – | Type check / lint | `pnpm typecheck && pnpm lint` | **PASS** | 0 errors, 0 problems |
| 6 | – | Production build | `pnpm --filter @collab/web build` | **PASS** | `index-*.js 522.7 kB (gzip 159.5 kB)`; grew from 413 kB, mostly Yjs (see risks) |
| 7 | C | Day 3 two-browser test, 10 steps (list in section 9) | `CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day3` | **PASS** (latest 5 of 5 runs, 10/10 steps each) | Earlier runs were flaky and are reported in section 8 with their fixes |
| 8 | C | Day 1 smoke and Day 2 browser check still pass | `pnpm test:e2e`, `pnpm test:e2e:day2` | **PASS** | 10/10 and 7/7. Day 2's conflict step now checks that two tabs **merge** instead of conflicting |
| 9 | B | Small load test (section 10) | `pnpm load:collab` | **PASS** | 100 clients, 10 rooms: all converged, all snapshots equal, 0 errors |
| 10 | – | No cookie or password values in API logs during checks 3 and 7 | asserted inside `collab.test.ts` ("no cookies in logs") | **PASS** | |
| 11 | – | `docker compose up` | – | **NOT TESTED** | no Docker daemon |
| 12 | – | Several API instances behind a load balancer, with browsers | – | **NOT TESTED** | two instances sharing Redis + PostgreSQL were tested in check 3 (relay, cross-instance downgrade, reload after compaction), not with browsers |
| 13 | – | Screen reader / accessibility audit of live cursors | – | **NOT TESTED** | remote carets are `aria-hidden`; the "People in this sheet" list is the accessible equivalent |

### Workbook acceptance checks

| Acceptance check | Status | Evidence |
| --- | --- | --- |
| Two clients converge after concurrent edits and after reconnecting | **PASS** | A: convergence + reconnect + fuzz tests. B: "convergence + snapshot", "reconnect with offline edits", "duplicates". C: steps 1-7 |
| Presence expires and is not in durable content or audit history | **PASS** | B: "awareness ... no DB/audit rows", "presence expiry". C: step 10 (dropped ~21 s after the browser closed) |
| A role change prevents further unauthorized updates | **PASS** | B: "role downgrade blocks the next update", "removal closes 4403", "cross-instance downgrade". C: step 8 (forged update from the downgraded tab refused) |
| Report separates deterministic tests from screenshots and mocks | **PASS** | this table, column "Kind" |

## 3. Protocol and editor choice

**CRDT: Yjs 13.6 + y-protocols 1.0** (MIT), over **@fastify/websocket 11** (ws 8).

- Why a CRDT and not OT: no central transform server to get right, offline edits merge, and duplicate or reordered
  delivery is harmless by construction. Why Yjs: the most used, maintained JS CRDT, with a compact binary format,
  state vectors for "send me what I miss", and relative positions for cursors. Automerge was the alternative; it is
  slower on text-heavy documents and has no equivalent of y-protocols' awareness.
- Why not Hocuspocus / y-websocket server: the workbook needs room authorization through our `authorize()`, epoch
  checks at the database, read-only probing and stable close codes. A small custom server (`hub.ts`, using the standard
  y-protocols sync and awareness messages) keeps all of that in one place we test.
- **Editor engine: the Day 2 block editor is kept**, not replaced with ProseMirror/TipTap. Each rich text block's
  shorthand source (`**bold**`, `_italic_`, links) is one `Y.Text`, so two people typing in the same block merge
  character by character. WYSIWYG via `y-prosemirror` is deferred: the document layout keeps one `Y.Text` per block, so a
  later swap changes the binding, not the stored data.

### Y.Doc layout (`packages/shared/src/collab/doc.ts`)

| Part | Yjs type | Notes |
| --- | --- | --- |
| `meta` | `Y.Map` | `schemaVersion`, table sort |
| `c:<collection>` (blocks, columns, rows, tasks, nodes, edges) | `Y.Map` itemId → `Y.Map` of fields | stable IDs from Day 2; order is a fractional-index key `o` (ties broken by id), so a concurrent move never duplicates an item |
| text fields (block source, task title, node label, cell text) | `Y.Text` | character merge |
| other fields (task column, diagram `pos {x,y}`, `size`, numbers) | plain values | last writer wins **per field**; position and size are written as one value so x and y never mix between two people |
| `t:text` (Note) | root `Y.Text` | |

Edits from the editors are applied with a three-way `reconcile(doc, base, desired)`: only what changed between what
the editor showed and what it wants now is written, so an edit made against slightly old content does not undo a
remote change. A deleted item stays deleted if someone else edited it at the same time (delete wins).

The shared document is turned back into Day 2 content by `materialize()`. Concurrent edits can produce combinations no
single person made (a task in a column someone deleted, an edge to a removed node). These are repaired the same way
on every client and on the server: dangling edges are dropped, orphan tasks go to the first column, unsafe links are
stripped, empty required names become "Untitled". The stored head content is always valid against the Day 2 schemas.

## 4. Room authorization and limits

- URL: `/api/v1/collab/workspaces/:workspaceId/sheets/:sheetId?protocol=1`. The room is the `(workspace_id, sheet_id)`
  pair **after** `authorize()` and a sheet lookup filtered by `workspace_id`; a client cannot name a room.
- Before the upgrade: foreign `Origin` → 403; no valid session cookie → 401. After the upgrade: not a member, other
  workspace's sheet or unknown sheet → close **4404** (no existence leak); wrong protocol → 4400.
- The client must send `hello {epoch}` within 10 s. Viewers and archived sheets join read-only.
- **Re-checks:** role change, member removal, archive, restore, delete and logout call `notifyAuthChange`, which re-runs
  `authorize()` on every affected connection on every instance (published through Redis). Result: close 4403
  (removed), 4401 (session gone), 4404 (sheet gone) or a live `permission` message (downgrade to read-only). A
  backstop re-check runs every `COLLAB_AUTH_RECHECK_MS` (30 s).
- A read-only connection's update is applied to a throw-away copy first; if it would change anything it is refused with
  `READ_ONLY`, the client gets a `reset`, and nothing is stored or relayed.
- Limits (all env-configurable): 1 MiB per frame (ws closes 1009), 60 messages/s with burst 240 per connection (4429),
  20 connections per user and 100 per room per instance, 2000 per instance (4430), at most 4 Yjs client IDs per
  connection (forged IDs rejected, 4422), ping every 15 s and terminate after 10 s without pong.

Close codes: 4401 UNAUTHENTICATED, 4403 ACCESS_REVOKED, 4404 NOT_FOUND, 4400 PROTOCOL_MISMATCH, 4409 EPOCH_CHANGED,
4429 RATE_LIMITED, 4430 TOO_MANY_CONNECTIONS, 4422 BAD_MESSAGE, 4408 TIMEOUT. 4403/4404/4400 are final; the client does
not retry them.

## 5. Persistence, compaction, epochs and schema migrations

Migration `0003_collaboration.sql` adds:

- `sheet_crdt_documents`: one row per sheet: `epoch`, `schema_version`, compacted `snapshot`, `state_vector`, `compacted_at`.
- `sheet_crdt_updates`: append-only log of Yjs updates (`epoch`, `data`, `created_by`), index `(sheet_id, epoch, id)`.

Flow: updates are batched (at most every 100 ms) into one row; the row is inserted only if its epoch is still the
sheet's epoch (`INSERT … SELECT … FOR SHARE`). After the insert the server sends `saved {n}` and the client shows
"Live: all changes saved". Duplicate updates are no-ops in Yjs, so redelivery after a reconnect adds nothing (tested:
no new row). After 200 rows, or when a room goes idle, the server folds snapshot + rows into a new snapshot and deletes
exactly the rows it folded.

The Day 2 head (`sheet_contents`) is updated from the CRDT state at most 1 s after the last edit and at most 5 s after
the first (`writeFromCollaboration`), so search, links, history and REST reads keep working. REST saves still work:
they are reconciled into the live document.

**Revisions** ("Save version") use `POST …/checkpoint`, which materializes the room's current CRDT state, so a revision
is always a consistent state, never a half-applied edit.

**Restore** starts a **new epoch** inside the restore transaction: the snapshot is rebuilt from the restored content,
old update rows stop counting, and every connected client is closed with 4409 and reloads. A client that was offline
during the restore and comes back with old edits sends `hello {epoch: old}`; the server replies `reset`, the client drops
its old document and shows a notice. Its offline edits are **discarded on purpose** so they cannot overwrite the
restore. If such an update ever reaches the database, the epoch guard refuses it (tested).

**Schema migrations of CRDT state:** the layout version is `COLLAB_SPEC.schemaVersion`. When the server loads a stored
document with another version, it does not try to migrate Yjs internals: it rebuilds the document from the validated
head content (which has its own Day 2 schema migrations) in a new epoch. Clients on the old layout are reset like
after a restore. Cost: edits not yet in the head (at most ~5 s) are lost for that sheet once, at deploy time.

## 6. Presence and cursors

- Awareness (y-protocols) carries `{user: {id, name, color}, cursor, focus}`. The **server overwrites `user`** from the
  session, so names cannot be spoofed and no email is ever sent. Cursors are Yjs relative positions, so they stay on
  the right character while others type.
- Throttled to one awareness message per 80 ms per client; removed when the socket closes.
- Workspace-wide "Online now" (sidebar, `GET /workspaces/:id/presence`, polled every 10 s) reads a Redis ZSET
  `presence:<workspaceId>` with members `user|sheet|connection`, scored by expiry (30 s TTL, refreshed by heartbeat). Only
  members get it (`authorize()`), and it returns names, not emails.
- Nothing about presence is written to PostgreSQL or audit events (tested: row counts unchanged).

## 7. Reconnect and offline

States shown to the user: **Connecting… / Live: all changes saved / Live: saving… / Live: read only / Reconnecting… /
Offline… / failed (with reason)**.

- Backoff: full jitter, base 500 ms, cap 15 s, reset after a successful sync.
- On reconnect the client sends `hello`, then sync step 1 (its state vector); both sides send only what the other lacks.
- 4401 → the client refreshes its session once, then reconnects. 4409 → reconnect at once with a fresh document.
- The browser `offline` event closes the socket at once (Chrome did not close it by itself; an earlier test that passed
  without this was vacuous, see section 8).
- **Offline path:** edits keep working in memory while disconnected and are sent on reconnect. They are **not** stored in
  IndexedDB, so closing the tab while offline loses them; the page warns (`beforeunload`) when edits are unacknowledged.

## 8. Problems found while testing, and fixes

- Caret jumped ("Bomiddle ab says nd Alice") when a local keystroke and a remote edit landed in the same render. Fixed by
  anchoring the local selection with Yjs relative positions, and mapping caret indices through any not-yet-rendered
  remote text before anchoring. A later run showed the same class of bug from the `select` handler ("…andAlice "); fixed
  the same way. Then 5/5 two-browser runs passed.
- Two-browser test hit the per-IP rate limit (600/min) because both browsers and the test's polling share 127.0.0.1;
  Bob's tab was stuck on "Reconnecting…". Made the limit configurable (`RATE_LIMIT_MAX`, default unchanged at 600) and the
  test's own API process uses 5000. This is a test-harness setting, not a fix for real users; see risks for offices
  behind one NAT address.
- React StrictMode created two providers (Alice saw herself as a peer): the provider is now created in an effect.
- Restore returned 409 STALE_VERSION because live snapshots move the head: the client retries with the new version.

## 9. Two-browser test steps (`apps/web/e2e/day3.mjs`, real API, PostgreSQL, Redis, two Chrome contexts, users Alice and Bob)

Each step waits until both browsers show identical content **and** the stored head equals it.

1. Both type in the same paragraph at once (30 ms per key): "Bob says middle and Alice".
2. Bob's caret and name are visible in Alice's browser; bold shorthand converges as a bold span.
3. Table: different cells (41 and 7) both kept; the same cell converges to one value.
4. Task board: Bob moves a task while Alice renames it: one task, new title, new column.
5. Diagram: Alice moves shape 1 while Bob moves shape 2: both moves kept.
6. API process killed with SIGKILL and restarted; both edit while it is down; all edits sync after reconnect.
7. Browser network offline/online: disconnect shown within ~10 ms; missed and offline edits exchanged.
8. Bob downgraded to viewer: his tab turns read-only live, still receives edits, and a forged update from his tab is refused.
9. Restore: new epoch; both browsers and the snapshot show the restored text.
10. Workspace presence shows Bob on the sheet he has open, and drops him after he closes his browser (~20-22 s, because
    the killed instance's entries expire by TTL rather than on close).

Screenshots (illustrations only): `/tmp/day3-shots/1-rich-text-cursor-alice-view.png`, `2-server-down-bob-view.png`,
`3-bob-read-only.png` (not committed).

## 10. Load test (`apps/api/scripts/load-collab.mjs`)

API, PostgreSQL, Redis and all clients on the same 4-core machine (numbers are a floor, not capacity planning).

| Setting | Edits | Deliveries | Latency p50 / p95 / p99 / max | Converged | Snapshots equal | Errors |
| --- | --- | --- | --- | --- | --- | --- |
| 10 rooms × 10 clients, 2 edits/s each, 20 s | 3,900 (195/s) | 35,100 / 35,100 | 4 / 17 / 25 / 33 ms | 10/10 | 10/10 | 0 |
| same, 5 edits/s each | 9,711 (485/s) | 87,399 / 87,399 | 4 / 33 / 93 / 243 ms | 10/10 | 10/10 | 0 |

100 sockets connected in 209 ms. After the rooms went idle, update rows were compacted.

## 11. From a keystroke to a remote screen and back after a crash

1. Alice types "x". The textarea's `onChange` computes the changed range against what it showed and applies it to the
   block's `Y.Text` (`applyTextChange`), which moves the splice past any remote text that arrived meanwhile. Her caret
   is re-anchored to a relative position.
2. Yjs emits an update (a few bytes). The provider sends it as a SYNC frame; status becomes "Live: saving…".
3. The server checks the frame size and rate, that the connection may write (read-only probe), and that the Yjs
   client ID belongs to this connection; applies it to the room's document; broadcasts it to the room's other sockets
   and publishes it on Redis for other instances.
4. Bob's provider applies it; `materialize()` produces content; React renders; his caret stays on its character
   because it is a relative position. Alice's awareness (cursor) arrives the same way, throttled.
5. Within ~100 ms the server inserts the batched update into `sheet_crdt_updates` (epoch-guarded) and sends
   `saved {n}`; Alice sees "Live: all changes saved". Within 1-5 s the head content is rewritten from the CRDT state.
6. If the server crashes before step 5, the edit is still in both browsers. On reconnect they send their state
   vectors and the server's document (rebuilt from snapshot + update rows) receives what it lacks. If the whole
   cluster restarts, the room is rebuilt from `sheet_crdt_documents` + `sheet_crdt_updates`.

## 12. Commands added

```bash
pnpm test:e2e:day3      # two-browser test; starts its own API on :4000, needs `pnpm dev:web` and CHROME_PATH
pnpm load:collab        # load test; needs `pnpm dev:api`; options: --rooms --clients --rate --seconds
```
New env (all optional, defaults in `apps/api/.env.example`): `RATE_LIMIT_MAX`, `COLLAB_MAX_CONNECTIONS`,
`COLLAB_MAX_CONNECTIONS_PER_USER`, `COLLAB_MAX_CONNECTIONS_PER_ROOM`, `COLLAB_SNAPSHOT_DEBOUNCE_MS`,
`COLLAB_SNAPSHOT_MAX_WAIT_MS`, `COLLAB_PERSIST_DELAY_MS`, `COLLAB_ROOM_IDLE_MS`, `COLLAB_COMPACT_AFTER_UPDATES`,
`COLLAB_HEARTBEAT_MS`, `COLLAB_AUTH_RECHECK_MS`.

## 13. Limitations and risks (known, not hidden)

- **Same table cell, same moment:** number and plain inputs have no caret merge. In 5 runs the same cell ended as 200,
  100 or 100200 (both typed into one `Y.Text`). Always converged and valid, but the result is not what either person
  meant. A per-cell "replace whole value" write would fix this for numbers.
- Plain inputs (task title, cell text) do not keep the local caret when a remote edit arrives; only rich text and note
  textareas do.
- No IndexedDB: offline edits are lost if the tab closes while offline (warned).
- Edits made by an offline client during a restore are discarded by design.
- Head content lags the live document by up to 5 s; REST readers (and Day 4 notifications) see that lag.
- Per-user connection limit is per instance, not cluster-wide.
- A crashed instance's presence lingers up to the 30 s TTL.
- The general rate limit is per IP. A team behind one NAT address could hit 600 requests/min; WebSocket messages do not
  count against it, but page loads and presence polls do. Revisit before production.
- Bundle size grew to 523 kB (159 kB gzip); code-splitting Yjs per sheet page is a follow-up.
- Rich text editing is a shorthand textarea, not WYSIWYG.

## 14. Changed files (main)

`packages/shared/src/collab/{text,doc,protocol,convergence.test}.ts`, `packages/shared/src/api.ts`;
`apps/api/src/db/migrations/0003_collaboration.sql`; `apps/api/src/modules/collaboration/{hub,store,routes}.ts`;
`apps/api/src/modules/sheets/content-service.ts` (collab hooks, `writeFromCollaboration`, restore epoch);
`apps/api/src/{app,config,types}.ts`; workspace, sheets and identity routes (`notifyAuthChange`);
`apps/api/test/{collab.test,collab-client}.ts`; `apps/api/scripts/load-collab.mjs`;
`apps/web/src/collab/{provider,useCollabSheet,CollabText}.tsx?`, `apps/web/src/pages/{SheetPage,WorkspacePage}.tsx`,
editors, `apps/web/src/test-collab.ts`, `apps/web/e2e/day3.mjs`.

## 15. What Day 4 needs to know

- Anchor comments to `(sheetId, itemId)`: item IDs are stable in the CRDT and survive moves and concurrent edits. For
  text ranges, Yjs relative positions are available (`Y.createRelativePositionFromTypeIndex`).
- Content now changes through two paths: collaboration snapshots (`writeFromCollaboration`) and REST saves. Anything
  that reacts to content (mentions, outbox, notifications) should hook the head write in `content-service.ts`, not the
  WebSocket path, and expect up to ~5 s lag.
- Any new permission-changing action must call `app.collab.notifyAuthChange`.
- Presence is not durable and must not be used for "who saw what".
