# Day 4 report: Comments, mentions, tasks and notifications

> **Stack note (2026-12-15).** This report was written for the first version of the project, whose backend
> was a TypeScript Node API (`apps/api`) and whose web app was written in TypeScript. Both were replaced: the
> backend is now Java (`backend-java`) and the web app is plain JavaScript. File names, commands, test names and
> counts below refer to the old code, and the PASS results were measured on it. Current results:
> [`final-verification-report.md`](final-verification-report.md).

Date: 2026-12-08. Environment: Linux container, Node 22.23.5, pnpm 10.28.0, **real** PostgreSQL 16 and **real** Redis 7
running locally, headless Google Chrome for browser checks. No Docker daemon, so `docker compose` was not run.

Labels: **PASS** = the named command ran and passed. **FAIL** = it ran and failed. **NOT TESTED** = it did not run here.

> **Kinds of evidence.** (B) integration tests against the real API, PostgreSQL and Redis (real HTTP, real SSE stream,
> real WebSocket); (C) the two-browser test (two Chrome contexts, two users, real stack, in-process worker);
> (D) web component tests with a **stubbed fetch**, which prove only rendering and request shapes;
> (T) the HTTP/SQL trace in section 12. Screenshots are illustrations only.

## 1. Starting point

- Branch base: `claude/project-thread-n8q7xe` (Day 3, PR 3, not merged). `git status` clean.
- Baseline before any change: `pnpm test` → shared 38, web 22, api 174 **PASS**; `pnpm typecheck` **PASS**; `pnpm lint` **PASS**.
- Stable anchors available from Day 2/3 (all UUIDs that never change for an item): rich text **block** `id`; table
  **row** `id` × **column** `id` (cell = `rowId:columnId`); task board **task** `id`; diagram **node** and **edge** `id`;
  the **sheet** `id` for whole-sheet comments. NOTE sheets have no item ids, so only whole-sheet comments.
- Day 3 notes followed: comments attach to these ids; assignment history and notifications hook into the ONE shared
  write path in `content-service.ts` (REST saves, live snapshots and restores all pass through it); every action that
  changes someone's access calls `app.collab.notifyAuthChange`.

## 2. Results

| # | Kind | Check | Command | Result | Evidence |
| - | ---- | ----- | ------- | ------ | -------- |
| 1 | – | Migration 0004 applies on a DB with Day 3 data; re-run is a no-op | `pnpm db:migrate` twice | **PASS** | `applied 0004_discussion_notifications.sql`, then up to date; `migrations.test.ts` updated |
| 2 | B | API, worker and stream tests | `pnpm --filter @collab/api test` | **PASS** | `Tests 217 passed (217)` = 174 earlier + 43 new (`discussion` 19, `notifications` 17, `membership` 7). The 3 new files passed 3 more repeated runs (43/43 each) |
| 3 | – | Shared tests | `pnpm --filter @collab/shared test` | **PASS** | 38/38 (unchanged) |
| 4 | D | Web component tests (**stubbed fetch**) | `pnpm --filter @collab/web test` | **PASS** | 27/27 (22 + 5 new: HTML in a body renders as text, mention encode/decode, notification text, detached thread view, comment request shape) |
| 5 | – | Type check / lint | `pnpm typecheck && pnpm lint` | **PASS** | 0 errors, 0 problems |
| 6 | – | Production build | `pnpm --filter @collab/web build` | **PASS** | `index-*.js 551.2 kB (gzip 167.5 kB)`; Day 3 commit built the same way: 525.6 kB. One earlier build in this session printed 796 kB; two later builds gave 551 kB and I could not reproduce it |
| 7 | C | Day 4 two-browser test, 12 steps (section 11) | `CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day4` | **PASS** (3 of 3 runs of the final script, 12/12 steps; one earlier pass before the exact-text check was added) | the first three runs FAILED: two on the script's own selectors, one exposed two UI bugs; all in section 10 |
| 8 | C | Day 1, 2, 3 browser checks still pass | `pnpm test:e2e`, `test:e2e:day2`, `test:e2e:day3` | **PASS** | 10/10, 7/7, 10/10. Day 1 smoke **FAILED once** when run straight after the Day 4 runs (per-IP rate limit, section 10); passed on re-run |
| 9 | T | Trace: mention → stored notification; duplicate delivery harmless | `bash scripts/day4-trace.sh` (API with `OUTBOX_WORKER_ENABLED=false`) | **PASS** | section 12 |
| 10 | – | `docker compose up` | – | **NOT TESTED** | no Docker daemon |
| 11 | – | Two API instances with browsers / a separate `pnpm worker` process under load | – | **NOT TESTED** | the Redis pub/sub path of the stream is exercised in tests (publish goes through Redis), but with one instance. `pnpm worker` ran only in the trace |
| 12 | – | Screen reader check of the bell, mention picker, comments panel | – | **NOT TESTED** | ARIA roles are set (combobox/listbox, dialog, live regions); no assistive-technology run |
| 13 | – | Real email or chat delivery | – | **NOT BUILT** | deliberately; see section 9 |

### Workbook acceptance checks

| Acceptance check | Status | Evidence |
| --- | --- | --- |
| Comments remain understandable when their original anchor is deleted | **PASS** | B: "keeps a thread readable when its block is deleted (detached + original quote), and reattaches on undo". C: step 7 |
| Mentions and assignments accept only authorized workspace members | **PASS** | B: "accepts only current members; outsiders and unknown ids get the same answer", "forged assignee ids are refused", "a member removed before delivery is not notified". C: steps 2, 8 |
| Business changes and notification events commit atomically | **PASS** | B: "commits the business change and its event in ONE transaction (same xmin)", "a failed business change leaves no event". T: step 1 (`comment_tx = outbox_tx`) |
| Duplicate worker delivery does not create duplicate notifications (plan check 4) | **PASS** | B: "duplicate delivery is harmless", "worker dies after claiming (lease)", "worker crash before commit". T: step 5 |

## 3. Schema (`apps/api/src/db/migrations/0004_discussion_notifications.sql`)

| Table | Purpose | Key rules |
| --- | --- | --- |
| `comment_threads` | one discussion attached to a sheet or an item | `(workspace_id, sheet_id)` FK to `sheets` (cross-workspace impossible); `anchor_kind` enum + `anchor_id` (UUID or `row:col`), CHECK that whole-sheet threads have no id; `anchor_quote` (≤300 chars) captured **by the server**; `resolved_at` / `resolved_by` |
| `comments` | messages in a thread | plain text 1..5000 chars; `UNIQUE (author_id, client_request_id)` makes create retry-safe; soft delete (`deleted_at`) |
| `comment_mentions` | who a comment mentions | written from server-validated ids only |
| `task_assignment_events` | assignment history | `assigned` / `unassigned`, actor, source `live` / `rest` / `restore`, content version |
| `workspace_invitations` | invite by email | only `sha256(token)` stored; role ≠ OWNER; one open invitation per email (partial unique index); 7-day expiry |
| `notifications` | in-app inbox | `bigint` id (monotonic, also the stream cursor); `UNIQUE (user_id, idempotency_key)` |
| `notification_preferences` | per user, per type | missing row = on; `email` flag stored but unused |
| `outbox_events` | transactional outbox | `idempotency_key UNIQUE`; status `pending → processing → done` or `failed`; `attempts`, `max_attempts` (8), `next_attempt_at`, lease `locked_until` / `locked_by`, `last_error` |

**Anchors and their fallback.** On create, the server looks the anchor up in the sheet (the live document on this
instance if the room is loaded, else the stored head), refuses unknown ids (`ANCHOR_NOT_FOUND`) or kinds that do not fit
the sheet type (`INVALID_ANCHOR`), and stores the item's text as the quote. On every read it looks the anchor up again:
found → current label ("Block 2 (paragraph)", "Row 1 · Item", "Task “…”"); missing → `detached: true` and the UI shows
"Detached" with the original quote. Moving an item keeps the thread attached (ids are stable); undoing a delete
re-attaches it. Nothing is rewritten in the database when content changes.

**Bodies.** Plain text, CR normalised, trimmed, 1..5000 chars, control and bidi-override characters refused, ≤20
mentions. Mentions are `<@user-uuid>` tokens. The client renders bodies as React text nodes (no `innerHTML`), so
`<img onerror=…>` shows as text (tested in D and C).

## 4. Permission matrix

Roles come from `authorize()` (read from the database on every call). Outsiders and wrong-workspace ids get **404**.

| Action | OWNER | ADMIN | EDITOR | COMMENTER | VIEWER |
| --- | --- | --- | --- | --- | --- |
| Read threads, assignment history | ✓ | ✓ | ✓ | ✓ | ✓ |
| Open thread / reply (active sheet) | ✓ | ✓ | ✓ | ✓ | 403 |
| Edit a comment | own | own | own | own | 403 |
| Delete a comment | any (audited as moderation) | any (audited) | own | own | 403 |
| Resolve / reopen | ✓ | ✓ | ✓ | only threads they started | 403 |
| Mention someone | current members only (else 400 `INVALID_MENTION`, same answer for outsiders and random ids) |||||
| Assign a task (via content) | members only (400 `INVALID_ASSIGNEE` on REST; dropped from live edits) |||| (viewers cannot edit) |
| Invite (link) | any role but OWNER | up to ADMIN | 403 | 403 | 403 |
| Change role / remove member | anyone | EDITOR and below only (**new**: not other admins) | 403 | 403 | 403 |
| Transfer ownership | ✓ (becomes ADMIN) | 403 | 403 | 403 | 403 |
| Leave | ✓ unless last owner | ✓ | ✓ | ✓ | ✓ |
| Archived sheet | comments readable; create, reply and edit → 409 `SHEET_ARCHIVED` |||||
| Own notifications, preferences, stream | the caller only; no route takes a user id |||||

The final owner can never be removed, demoted or leave (409 `LAST_OWNER`, rows locked). **Behaviour change:** on Day 1
an ADMIN could demote or remove another ADMIN; that now needs an owner ("destructive membership changes require an
owner").

**Access revocation.** Role change, removal, ownership transfer and invitation acceptance call `notifyAuthChange`, so open
sheet sockets are rechecked at once (removal closes them with 4403; tested in `membership.test.ts` and C step 10).
Logout closes the user's notification streams on this instance; streams on other instances close at their next session
recheck (≤15 s). A removed member's stream is not closed (it is per user, not per workspace) but receives nothing more
from that workspace: delivery and listing both filter by current membership.

## 5. Event types

| Outbox event | Written by (same transaction) | Notifications created | Idempotency key of each notification |
| --- | --- | --- | --- |
| `comment.created` | create thread / reply | `mention` to each mentioned member; on replies `comment_reply` to the thread starter and earlier authors who were not mentioned; never to the author | `mention:<commentId>`, `reply:<commentId>` |
| `comment.edited` | edit that **adds** mentions | `mention` to newly added members still in the body | `mention:<commentId>` (so add/remove/add notifies once) |
| `task.assigned` | shared content write (REST save or live snapshot), per newly assigned member, not for self-assignment or restores | `assignment` | `assignment:<assignmentEventId>` |
| `member.permission_changed` | add, role change, removal, ownership transfer (both people), invitation accepted (to the inviter) | `permission_change` (cannot be muted) | `permission:<event key>` |
| `sheet.restored` | revision restore | `sheet_restored` to the sheet's creator, revision authors, live editors and commenters, except the actor | `restored:<revisionId>` |

Audit events added: `invitation.created`, `invitation.revoked`, `invitation.accepted`, `workspace.ownership_transferred`,
`notification.preferences_updated`, `comment.deleted_by_moderator` (plus existing `member.added`, `member.role_changed`,
`member.removed`). The invitation token is never in audit metadata (tested).

## 6. Worker and retry rules (`apps/api/src/modules/notification/worker.ts`)

- **Claim:** `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)` takes due events (`pending` and `next_attempt_at ≤
  now`, or `processing` with an expired lease), sets a 30 s lease and `attempts + 1`.
- **Deliver:** one transaction marks the event `done` **only if this worker still holds the lease**, then inserts the
  notifications with `ON CONFLICT (user_id, idempotency_key) DO NOTHING`, then commits. If the lease was lost, it rolls
  back. So a duplicate claim, a crash, or two workers racing can never create a second notification.
- **Recipient filter at delivery time:** muted types are skipped; workspace notifications go only to people who pass
  `authorize(…, 'sheet.read')` at that moment; permission changes are always delivered.
- **After commit:** publish `{userId, id}` on Redis for live streams. A crash here loses only the push; the row is
  stored and appears on reconnect replay or in the list.
- **Failure:** `delay = min(base · 2^(attempt−1), max) · (0.5 + 0.5·random)` with base 1 s, max 5 min; after
  `max_attempts` (8) the event becomes `failed` (dead letter) with `last_error` and is never retried automatically.
- **Clock:** all times come from an injected clock passed into SQL, so tests advance time instead of sleeping.
- **Where it runs:** inside each API process (`OUTBOX_WORKER_ENABLED=true`, poll 1 s plus an immediate kick after a
  commit), or alone with `pnpm worker`. Several workers at once are safe (SKIP LOCKED + lease + unique keys).

Tested (all B, controlled clock): exact delays 1000/2000/4000 ms and "1 ms early is not due"; dead letter after 4 of 4
attempts and not retried an hour later; crash inside the delivery transaction → nothing kept → retry delivers once;
worker dies after claiming → second worker takes over after the lease → the first worker's late attempt is refused;
crash after commit → stored, replayed once on reconnect; three workers racing → one row; event reset to pending → still
one row.

## 7. Live notifications

- `GET /api/v1/notifications/stream` (Server-Sent Events, cookie session). No user id anywhere in the request: the
  channel is the authenticated user. A `?userId=` parameter is ignored (tested: another user's mention never reaches it).
- Reconnect reconciliation: the server **subscribes first**, then replays rows with `id > Last-Event-ID` (EventSource
  sends it automatically; `?after=` for a manual reopen) up to 1000, then forwards live events with `id >` the last one
  sent. Tested: 3 missed notifications replayed once and in order, a duplicate pub/sub message ignored, then live
  events continue; 4 events, 4 unique ids. The web client also re-reads the list on every `ready` event.
- `unread` events carry the count; heartbeat every 25 s; session recheck every 15 s; at most 10 streams per user per
  instance (429 beyond).
- REST: list newest first (`limit` ≤100, `before` cursor), unread count, mark read (ids, own rows only), mark all read
  (optional `upTo`), preferences (get / put; `permission_change` cannot be turned off).
- Comment changes reach people who have the sheet open through the existing real-time room: a new control message
  `{t:'comments', threadId}` (a signal only; clients re-read over REST where `authorize()` runs), relayed through Redis
  to other instances. A 30 s poll is the fallback.

## 8. Web UI

- **Comments panel** (sheet toolbar → "Comments"): Open / Resolved tabs, "Comment on" picker listing every
  commentable item of the live document (preselects the item you last focused), `@` mention picker (keyboard: arrows,
  Enter/Tab, Escape), reply, edit own, delete, resolve/reopen. Detached threads show a badge and the quote. Retries
  reuse the same `clientRequestId`.
- **Notification bell** (top bar): unread badge, live list, click → marks read and opens the sheet with the thread
  highlighted, "Mark all read", "Load older", link to settings.
- **Members page** (sidebar "N members"): roles, remove, transfer ownership, leave, invitation links (token in the URL
  fragment `#token=…`, which browsers do not send to servers), pending invitations with revoke.
- **Invite page** `/invite#token=…` and **notification settings** `/settings/notifications`.
- Assignment history has an API (`GET …/assignment-history?taskId=`) but **no screen yet**.

## 9. Deferred external integrations

- **Email / chat delivery: not built.** Preferences store an `email` flag so the choice survives, but no transport
  exists and nothing is ever sent. To add one: a delivery channel inside the worker that sends with the notification's
  idempotency key as the provider's idempotency key (most email APIs accept one), so a retry after a crash does not send
  twice. Do not enable it without explicit authorization and a sandbox account.
- **Invitations are links, not emails.** The inviter copies the link. Acceptance requires the token **and** a signed-in
  account with the invited email. Day 1 signup does not verify email ownership, so the token is the real secret; email
  verification is a Day 7 item.

## 10. Problems found while building, and fixes

- **Day 1 bug: the audit log was sorted as text.** `SELECT id::text … ORDER BY id DESC` sorted by the text alias, so
  event "8" came before "15" and pagination was wrong once a workspace had 10+ events. Found by a Day 4 test; fixed
  (`ORDER BY audit_events.id`) with a regression test.
- **Mention picker caret race (found by C):** after choosing "@Ben", fast typing landed before the caret was moved
  ("@Ben ease checkpl"). The caret is now restored in a layout effect before the next keystroke; C asserts the exact text
  and the stored `<@id>` body.
- **Linked thread pinned the tab:** opening a thread from a notification kept forcing its tab on every refresh; now only
  once per link.
- **Shared per-IP rate limit in tests:** the new API test files pushed the suite past 600 requests/min from 127.0.0.1,
  failing later files with 429. Day 4 test files raise their own limit and clear the shared counters afterwards;
  production limits are unchanged. Running the Day 1 smoke check right after several Day 4 browser runs hit the same
  limit once (FAIL), and passed on re-run. This is the known Day 3 weak spot, not fixed.
- Two early runs of the Day 4 browser test failed on the test's own selectors (an ambiguous "Role" label; checking a
  hidden `<option>`); fixed in the script and the members page (`aria-label="Invite as"`). The third failed because of
  the tab-pinning bug above, and its screenshot showed the caret race.

## 11. Two-browser test (`apps/web/e2e/day4.mjs`, users Ann and Ben, real API with in-process worker)

1. Ann creates an invitation link for Ben as commenter on the members page; Ben opens it and accepts; Ann's badge goes up ("accepted").
2. Ann comments on block 2 and mentions Ben with the `@` picker; Ben's badge goes up live; exact text and stored `<@id>` checked.
3. Ben clicks the notification: marked read, sheet opens with the thread highlighted and the block quote shown.
4. Ben replies; the reply appears in Ann's open panel without reload; Ann gets a reply notification.
5. Ben has no Resolve button on Ann's thread and a forged resolve request gets 403; Ann resolves; Ben's tabs update live.
6. A comment containing `<img onerror>` and `<b>` shows as literal text in Ben's browser; no element, no script.
7. Ann deletes the commented block; Ben sees the thread as "Detached" with the original quote and the replies.
8. Ann ticks Ben as assignee in the live task board; history shows `assigned / live`; Ben is notified; a forged assignee is refused.
9. Ann makes Ben a viewer: his comment box disappears live, he is notified, and a direct comment request gets 403.
10. Ann removes Ben: he gets the removal notice live; his other notifications from that workspace are hidden; comments return 404.
11. "Mark all read" clears Ben's badge.
12. The audit log contains `invitation.created`, `invitation.accepted`, `member.role_changed`, `member.removed`.

## 12. Traces (observed output of `scripts/day4-trace.sh`, API started with `OUTBOX_WORKER_ENABLED=false`)

**From a comment mention to a stored notification**

```
--- 1. comment with a mention (business change + outbox event, one transaction)
{"id":"61477913-…","comment":{"body":"Please review <@99d084c9-…>","mentions":[{"userId":"99d084c9-…","displayName":"Vera"}]}}
 comment_tx | outbox_tx | event |   event_type    | status  | attempts
       6356 |      6356 |    50 | comment.created | pending |        0
--- 2. retry of the same request (same clientRequestId)
HTTP 200          comments = 1          events = 1
--- 3. worker run (pnpm worker for 3 s)
 status done | attempts 1 | processed t
 id 42 | mention | mention:b6887ded-… | "Please review @Vera" | read_at NULL
--- 4. the viewer reads it
{"unreadCount":2,"items":[{"id":"42","type":"mention","actorName":"Author","excerpt":"Please review @Vera"},{"id":"41","type":"permission_change",…}]}
```

Path: `POST …/threads` → `authorize(sheet.comment)` → sheet and anchor lookup → mention ids checked against
`workspace_members` → one transaction inserts the thread, the comment, its mention rows and the `comment.created` outbox
row (same `xmin`) → commit → room signal + worker kick → worker claims (lease) → loads the comment, checks Vera can still
read the workspace and has not muted mentions → in one transaction marks the event done and inserts the notification
with key `mention:<commentId>` → commit → Redis publish → Vera's stream re-reads the row with the visibility rule and
sends it.

**Duplicate delivery stays harmless**

```
--- 5. duplicate delivery: force the event back to pending and run the worker again
 status done | attempts 2
 notifications_for_thread = 1
```

The second run claimed the event (attempt 2) and tried to insert the same `(user_id, 'mention:<commentId>')`; the
unique constraint turned it into a no-op. The API tests cover the other duplicate paths (racing workers, lease expiry,
crash before and after commit).

## 13. Commands added

```bash
pnpm worker              # standalone outbox worker (use with OUTBOX_WORKER_ENABLED=false on the API, or alongside it)
pnpm test:e2e:day4       # two-browser test; starts its own API on :4000; needs `pnpm dev:web` and CHROME_PATH
bash scripts/day4-trace.sh   # needs an API started with OUTBOX_WORKER_ENABLED=false, plus curl, jq, psql
```
New env (optional, defaults in `apps/api/.env.example`): `OUTBOX_WORKER_ENABLED`, `OUTBOX_POLL_MS`, `OUTBOX_LEASE_MS`,
`OUTBOX_BACKOFF_BASE_MS`, `OUTBOX_BACKOFF_MAX_MS`, `NOTIFY_STREAM_HEARTBEAT_MS`, `NOTIFY_STREAM_RECHECK_MS`,
`NOTIFY_STREAM_MAX_PER_USER`.

## 14. Failure states and known limits

- **Assignment notifications from live editing lag by up to 5 s** (they come from the head snapshot) and are credited
  to the last person who edited the board in that window. If two people change assignees on one board within 5 s, the
  actor name can be wrong. Exact attribution needs per-update authorship from the CRDT layer.
- **Anchors created in the last ~5 s on another API instance** may be refused with `ANCHOR_NOT_FOUND` (the head has not
  caught up and the room is not loaded here). Same instance: the live document is used, so this does not happen.
- **Comments are not part of the CRDT**: no offline commenting; a comment fails if the server is unreachable (the
  same request id makes the retry safe).
- **Duplicate display names** in the mention picker: the last picked one wins for identical names.
- **Dead letters** have no admin screen; inspect `outbox_events WHERE status = 'failed'` and reset to `pending` by hand.
- **Done outbox rows and old notifications are never pruned** yet (add a retention job before real use).
- **The per-IP limit (600/min)** still applies to people behind one NAT address (Day 3 weak spot, unchanged).
- Day 3 weak spots also unchanged: same-cell digit merge, offline edits lost if the tab closes.
- Not built: comment reactions, attachments, comment search, assignment history screen, email digests.

## 15. Changed files (main)

`apps/api/src/db/migrations/0004_discussion_notifications.sql`; `apps/api/src/modules/discussion/{service,routes}.ts`;
`apps/api/src/modules/notification/{outbox,worker,service,stream,routes}.ts`; `apps/api/src/worker.ts`;
`apps/api/src/modules/sheets/content-service.ts` (assignment history + outbox in the shared write, restore event);
`apps/api/src/modules/workspace/{service,routes}.ts` (invitations, ownership transfer, admin rule, outbox events, audit
sort fix); `apps/api/src/modules/collaboration/hub.ts` (comment signal, live content for anchors);
`apps/api/src/{app,config,types}.ts`; `packages/shared/src/discussion.ts`, `collab/protocol.ts`;
`apps/api/test/{discussion,notifications,membership}.test.ts`, `day4-helpers.ts`;
`apps/web/src/sheets/CommentsPanel.tsx`, `components/NotificationBell.tsx`, `pages/MembersPage.tsx`, `SheetPage.tsx`,
`App.tsx`, `api.ts`, `collab/provider.ts`, `day4.test.tsx`; `apps/web/e2e/day4.mjs`; `scripts/day4-trace.sh`.

## 16. What Day 5 needs to know

- AI retrieval must go through `authorize()` and filter by `workspace_id` like everything else. Comment threads are
  `comment_threads` + `comments` (skip `deleted_at`), anchored by stable item ids, so an answer can cite "comment on
  Row 3 · Budget" with a link `/w/:ws/s/:sheet?comments=1&thread=:id`.
- "Unresolved decisions" = threads with `resolved_at IS NULL`; detached threads still carry `anchor_quote`.
- Task suggestions must not assign anyone silently: assignment happens only through content writes, which already
  validate members and produce history + notifications. A suggestion should be a proposal the user applies.
- New notification types need an enum value (new migration), a worker case, UI text, and a preference default.
