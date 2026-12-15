# Day 2 report: Sheet types, content and version history

> **Stack note (2026-12-15).** This report was written for the first version of the project, whose backend
> was a TypeScript Node API (`apps/api`) and whose web app was written in TypeScript. Both were replaced: the
> backend is now Java (`backend-java`) and the web app is plain JavaScript. File names, commands, test names and
> counts below refer to the old code, and the PASS results were measured on it. Current results:
> [`final-verification-report.md`](final-verification-report.md).

Date: 2026-12-08. Environment: Linux container, Node 22.23.5, pnpm 10.28.0, **real** PostgreSQL 16 and
**real** Redis 7 running locally, headless Google Chrome for browser checks. Docker daemon was not available.

Labels: **PASS** = the named command ran and passed. **FAIL** = it ran and failed.
**NOT TESTED** = it did not run here.

> **Collaboration status.** Day 2 adds durable content, conflict detection and history. It does **not** add
> real-time collaborative editing. Two people editing the same sheet get a `409 STALE_VERSION` conflict and choose
> "load theirs" or "keep mine"; nothing is merged. Live collaboration remains unverified until Day 3.

## 1. Starting point

- Branch base: `day-1-foundation` (PR #1, not merged yet). `git status` clean.
- Day 1 acceptance checks re-run before any change, on a fresh container (role and databases recreated as in the README):
  `pnpm test` → shared 3, web 8, api 92 tests **PASS**; `pnpm typecheck` **PASS**; `pnpm db:migrate` twice → applied, then "up to date" **PASS**.
- `pnpm lint` reported **1 warning** (`no-console` in `apps/web/e2e/smoke.mjs`), although the Day 1 report said 0 problems.
  Fixed by allowing `console` in `apps/web/e2e/**` (CLI scripts).
- `apps/api/dump.rdb` (a Redis snapshot) had been committed on Day 1. Removed and added `dump.rdb` to `.gitignore`.
- **Editor and data-grid libraries: none existed.** Only React 19, React Router 7 and Zod 4 (all MIT). No editor library was
  added on Day 2 (see section 7 for why and how to replace the editors later). No new runtime dependencies at all.

## 2. Results

| # | Check | Command | Result | Evidence |
| - | ----- | ------- | ------ | -------- |
| 1 | Migration 0002 applies on a DB holding Day 1 data (a schema-v1 rich-text sheet inserted first) | `pnpm db:migrate` (dev DB) | **PASS** | `applied 0002_sheet_content_history.sql`; head row back-filled (`version 1, schema_version 1`), revision 1 got checksum + `reason=created` |
| 2 | Re-run is a no-op | `pnpm db:migrate` | **PASS** | `database is up to date` |
| 3 | Shared contract tests (schemas, upgrade v1→v2, diff, inline formatting round-trip over 300 random cases) | `pnpm --filter @collab/shared test` | **PASS** | `Tests 15 passed (15)` |
| 4 | Backend tests on the isolated test DB | `pnpm --filter @collab/api test` | **PASS** | `Test Files 5 passed (5)`, `Tests 149 passed (149)` (92 Day 1 + 57 new) |
| 5 | Frontend component tests (stubbed fetch) | `pnpm --filter @collab/web test` | **PASS** | `Tests 21 passed (21)`. They prove the screens send the right requests and show the right states, not that the backend works. |
| 6 | Type check | `pnpm typecheck` | **PASS** | no errors |
| 7 | Lint | `pnpm lint` | **PASS** | 0 problems |
| 8 | Production build | `pnpm --filter @collab/web build` | **PASS** | `index-*.js 413 kB (gzip 125 kB)` |
| 9 | Day 1 browser smoke still works on the new UI (real stack) | `CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e` | **PASS** | 10/10 steps. Two selectors changed: the workspace heading now uses `exact: true` because the overview adds a second heading containing the name. |
| 10 | Day 2 browser check (real stack) | `CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day2` | **PASS** | 7/7 steps, listed in section 5 |
| 11 | HTTP trace: edit → validated stored revision; stale save; restore (real stack) | `bash scripts/day2-trace.sh` (curl + psql, output in section 9) | **PASS** | see section 9 |
| 12 | No password/cookie values in the API log during checks 9-11 | `grep -c -E "correct horse\|csa_access=\|csa_refresh=" /tmp/api.log` | **PASS** | `0`; also `0` error-level log lines |
| 13 | Two **different users** editing at once in two real browsers | – | **NOT TESTED** | the conflict path was tested with two tabs of one user (check 10) and 6 parallel API writers (check 4). Real-time co-editing is Day 3. |
| 14 | `docker compose up` | – | **NOT TESTED** | no Docker daemon |
| 15 | Accessibility audit (axe or screen reader) of the editors | – | **NOT TESTED** | controls have labels and keyboard paths; automated a11y checks are Day 6 |
| 16 | Performance with large sheets (thousands of rows/blocks) | – | **NOT TESTED** | only the 512 KiB size limit is tested |

### Workbook acceptance checks

| Day 2 acceptance check | Result | Proof |
| --- | --- | --- |
| All five sheet types persist validated content with stable internal IDs | **PASS** | `content.test.ts` "validated content persists with its stable item IDs" × 5 types (API + direct DB read); web tests for each editor |
| A stale update returns a conflict instead of silently overwriting newer content | **PASS** | `content.test.ts` "stale baseVersion gets 409" and "of two simultaneous saves… exactly one wins" (6 parallel writers → `[200,409×5]`); browser step 6 |
| Restore creates a new revision and preserves earlier history | **PASS** | `content.test.ts` "restore creates a new revision, keeps all earlier history byte-for-byte" (compares id, number, checksum, created_at of every earlier row); DB trigger test; browser step 4 |
| Focus view and cross-sheet links enforce workspace permissions | **PASS** | API: foreign-workspace link rejected exactly like a random ID; outsider 404 on links/content/revisions; role matrix rows. UI: focus view + not-found state tests (web and browser) |

## 3. Content contracts (`packages/shared/src/sheet-content.ts`)

Every type has a strict, versioned Zod schema (`schemaVersion: 2`). Unknown keys, unknown node types, wrong versions,
duplicate IDs, non-UUID IDs and dangling internal references are rejected. The same schemas run in the browser (before
saving) and on the server (authoritative).

| Type | Shape | Stable IDs on | Extra rules |
| --- | --- | --- | --- |
| RICH_TEXT | `blocks[]`: `heading` (level 1-3), `paragraph`, `bulleted_list_item` / `numbered_list_item` (indent 0-5), `quote`, `code` (language, text), `divider`. Text blocks hold `spans[]` `{text, marks?, link?}`; marks: bold, italic, underline, strike, code | blocks | links: `{kind:'url', href}` (http/https/mailto only; `javascript:` rejected) or `{kind:'sheet', sheetId}` |
| TABLE | `columns[]` `{id, name, type: text\|number\|boolean\|date\|select, options?}`, `rows[]` `{id, cells: {columnId: value}}`, `sort: {columnId, direction} \| null` | columns, rows, select options | each cell must fit its column type (`YYYY-MM-DD` real dates, option IDs for select); cells for unknown columns rejected; **no formulas** |
| TASK_BOARD | `columns[]` `{id, name, category: todo\|in_progress\|done}`, `labels[]` `{id, name, color}`, `tasks[]` `{id, columnId, title, description, assigneeIds[], dueDate, labelIds[]}` | columns, labels, tasks | a task's status = its column's category; order = array order within the column; assignees must be **current workspace members** (server check) |
| DIAGRAM | `nodes[]` `{id, type: rectangle\|ellipse\|diamond\|text\|sticky, label, x, y, width, height}`, `edges[]` `{id, type: arrow\|line, from, to, label}` | nodes, edges | coordinates ±100 000, sizes 10-5 000, edges must reference existing nodes |
| NOTE | `{text, links: sheetId[]}` | – (the note is one item) | up to 100 unique links |

- **Attachments:** there is no file storage yet, so no schema has an attachment node; `{type:'attachment'}` is rejected (tested).
- **Schema versions:** Day 1 stored `schemaVersion: 1`. Those snapshots are upgraded to v2 **on read** (`upgradeSheetContent`);
  writes must be v2. Tested in shared and API tests. (Day 1 only ever stored empty documents, so no real data needed upgrading.)
- **"Several logical sheets":** read as several TABLE sheets in one workspace, each with its own typed columns (already
  supported by the catalog). One table sheet does not have internal tabs.

### Limits

| Limit | Value | Error |
| --- | --- | --- |
| Content size (UTF-8 bytes of the JSON sent) | 512 KiB | `413 CONTENT_TOO_LARGE` with `limitBytes`/`actualBytes` |
| Content route body limit | 2 MB (Fastify) | larger bodies get Fastify's 413 before the API check |
| Database backstop | `octet_length(content::text) <= 1 MiB` | constraint violation |
| Per-type item caps | blocks 5 000, columns 200, rows 10 000, tasks 5 000, nodes 5 000, edges 10 000, spans per block 1 000 | `400 INVALID_CONTENT` with up to 20 `{path, message}` |

## 4. Storage and revision rules

Three places, on purpose (migration `0002_sheet_content_history.sql`):

| Table | Holds | Mutable? |
| --- | --- | --- |
| `sheets` | metadata: title, type, position, status, `current_version_id` (latest revision) | yes |
| `sheet_contents` | the head content, `version` (edit counter used for conflicts), generated `checksum` and `byte_size` | yes |
| `sheet_versions` | revisions: `version` (revision number), `reason`, `label`, `content_version`, `restored_from_id`, generated `checksum` and `byte_size`, author, time | **no**: a trigger rejects UPDATE and DELETE (except the cascade when the whole sheet is permanently deleted) |

Day 3's real-time state (CRDT updates) should get its own table rather than living in any of these.

- **Checksum:** SHA-256 of PostgreSQL's canonical `jsonb` text (key order and whitespace normalised), computed by the database
  (`content_checksum()` generated columns). Equal content always has the same checksum (visible in the trace: revisions 1 and 3,
  2 and 4).
- **Optimistic concurrency:** `PUT …/content` requires `baseVersion`. Saves, restores, archive and delete take a row lock on the
  sheet, so the version check and the write are atomic. Mismatch → `409 STALE_VERSION {currentVersion, baseVersion}`.
  Responses carry `ETag: "<version>"`. Saving identical content is a no-op (`unchanged: true`, version kept).
- **Snapshot frequency** (`REVISION_AUTOSAVE_INTERVAL_SECONDS`, default 600): every save updates the head; a full revision is
  written only when (1) the sheet is created or duplicated, (2) the user clicks "Save version" (optional name), (3) a revision is
  restored, or (4) a save would overwrite head content that is not in history yet **and** a different person wrote it or the
  latest revision is ≥ 10 minutes old. Case 4 seals the *old* head, credited to its author (`reason: autosave`). The browser
  autosaves 1.2 s after the last keystroke, so cursor movement and typing never create revisions on their own.
- **Retention (first version):** keep every revision forever, no pruning. Growth is bounded per sheet by the rules above
  (≈ 6 autosaves per editor-hour at most) × 512 KiB. A pruning job is deferred (Day 7).
- **Restore:** `POST …/revisions/:id/restore {baseVersion}` needs `sheet.update`, an ACTIVE sheet and a current base version. It seals
  un-historied head content first, writes the old content as a **new** head version and a **new** `restore` revision
  (`restored_from_id` set), re-derives links, and writes a `sheet.revision_restored` audit event. Nothing is deleted.
- **Compare:** `GET …/revisions/:id/compare?to=current|<revisionId>` returns added / removed / changed / reordered item IDs per
  collection, changed top-level fields, `checksumEqual` and `byteSizeDelta`.

## 5. API added (all through `authorize()`; every query filters by `workspace_id`)

| Route | Permission | Notes |
| --- | --- | --- |
| `GET /workspaces/:w/sheets/:s/content` | sheet.read | head content (upgraded), version, checksum, latest revision, `headInHistory` |
| `PUT /workspaces/:w/sheets/:s/content` | sheet.update | `{baseVersion, content, checkpoint?, label?}`; archived → 409 `SHEET_ARCHIVED` |
| `GET …/revisions` (cursor paged, newest first), `GET …/revisions/:r`, `GET …/revisions/:r/compare` | sheet.read | a revision ID from another sheet → 404 |
| `POST …/revisions/:r/restore` | sheet.update | see above |
| `GET …/links` | sheet.read | outgoing links + backlinks |
| `POST …/duplicate {title?}` | sheet.create | copies head content, item IDs and links; placed directly after the source; new history starts at revision 1 (`duplicate`) |
| `DELETE /workspaces/:w/sheets/:s` | **sheet.delete** (new; OWNER/ADMIN) | only for ARCHIVED sheets (else 409 `SHEET_NOT_ARCHIVED`); cascades content, revisions, links; `sheet.deleted` audit event survives |

Audit events added: `sheet.checkpoint_created`, `sheet.revision_restored`, `sheet.duplicated`, `sheet.deleted`
(archive/restore/rename/move from Day 1 unchanged). Plain content saves are **not** audited (revisions record them).

**Cross-sheet links** are derived from content on each save: RICH_TEXT span links of kind `sheet`, and NOTE `links`. A **new**
reference must point to a sheet in the same workspace; a sheet in another workspace and a random UUID get the identical
`400 INVALID_SHEET_REFERENCE` (no existence leak). Self-links are rejected. References already present are tolerated if their
target was deleted later (shown struck-through in the UI). Every member with `sheet.read` can see every sheet in the workspace
(there are no per-sheet permissions), so workspace scoping is the visibility check for each target. The composite foreign keys
from Day 1 reject a cross-workspace link row even if application code were wrong.

Role matrix additions (`authorization.test.ts`): read content/revisions/links → all roles; save content, restore, duplicate →
OWNER/ADMIN/EDITOR (COMMENTER/VIEWER 403); permanent delete → OWNER/ADMIN (EDITOR/COMMENTER/VIEWER 403); outsider 404 on all.

## 6. UI added (`apps/web/src`)

- Routes: `/w/:id` (sidebar + overview cards), `/w/:id/s/:sheetId` (sidebar + one sheet). `?focus=1` = **focus view** (sidebar
  hidden, wider page); `?history=1` = history panel open. Both live in the URL, so a refresh keeps them.
- Back to overview: visible "← Workspace overview" link and the **Escape** key (ignored while typing in a field or a dialog).
  **Ctrl/Cmd+S** saves now.
- Editors: rich text (block list with type/level/indent/move/delete, inline shorthand `**bold**`, `*italic*`, `__underline__`,
  `~~strike~~`, `` `code` ``, `[text](https://…)`, "Insert link" to another sheet, live preview); table (typed columns, select
  options, typed cell inputs, add/delete rows and columns, sort metadata); task board (columns with status category, tasks with
  title, description, assignees from the member list, due date, labels, ↑↓ within a column, ←→ between columns); diagram (SVG
  canvas, shapes with type/position/size, connections); note (text + linked sheets).
- Save state chip: "All changes saved (edit N)", "Unsaved changes", "Saving…", "Not saved: …". Invalid content is caught in the
  browser with the shared schema and never sent. On 409 a banner offers "Load their version (discard mine)" or "Keep mine (overwrite)".
- Viewers/commenters and archived sheets get a read-only view. Links panel shows "Links to" and "Linked from (backlinks)".
- History panel: list, read-only preview, comparison summary, "Restore this version" → in-page confirmation dialog
  (Cancel/Restore). Restore is disabled while there are unsaved edits.
- Sidebar: Duplicate (active sheets) and Delete permanently (archived sheets, OWNER/ADMIN, with confirmation).

### Day 2 browser check output (check 10)

```
PASS created a table and a rich-text sheet; the new sheet opens in the main area
PASS a formatted heading autosaves and comes back from the database after reload
PASS a link to another sheet is stored, and the target shows a backlink
PASS history preview + confirmed restore brings old content back as a new revision; history kept
PASS focus view hides the sidebar, survives reload, and Escape returns to the overview
PASS a stale save from a second tab gets a conflict instead of overwriting; loading theirs shows tab A content
PASS a guessed sheet ID shows the not-found state with a way back
```

## 7. Choices in plain language

- **No editor library yet.** ProseMirror/TipTap (MIT) or Lexical (MIT) would give true WYSIWYG editing, but the right pick depends on
  Day 3's CRDT choice (for example Yjs has bindings for ProseMirror and Lexical). Adding one now would likely be replaced. The stored
  format is already structured blocks and spans with stable IDs, so a future editor maps onto it. To replace: write a converter
  between the editor's document and `RichTextContent`, keep block IDs, and swap `RichTextEditor.tsx`.
- **Head + revisions instead of "a revision per save".** Saving often is cheap and safe; history stays readable.
- **Database-computed checksums** so equal content always matches, whoever wrote it.
- **Links derived from content**, never edited separately, so the link table cannot drift from what the document says.

## 8. Limitations (known, not hidden)

1. **No real-time collaboration or merging.** Concurrent editors get conflicts; "keep mine" replaces the other edit in the head.
   When the other edit came from a different person, it is first sealed into an autosave revision, so it can be restored. When it
   came from the same person in another tab, it is only kept if the 10-minute rule seals it.
2. Rich text is a block editor with inline shorthand, not WYSIWYG. An unclosed marker formats to the end of the block; `\` escapes.
3. Head content newer than the latest revision is durable (it is in `sheet_contents`) but not yet a revision until the next boundary.
4. Unlimited retention; no pruning job; large sheets × many revisions will grow the database.
5. Links only come from rich text and notes (not table cells, tasks or diagram shapes). No per-sheet permissions exist, so
   "may the user see the target" equals "is the user a member of the workspace".
6. Restore brings back content only, not the title, type or position.
7. Duplicated sheets reuse item IDs (unique per sheet, not per workspace). Day 4/5 anchors must always be `(sheetId, itemId)`.
8. The history panel shows the newest 50 revisions (the API pages further). Lists of sheets in pickers are capped at 100 per status.
9. Day 1 limitations still apply (see `docs/day-1-report.md` section 7).

## 9. Traces

### Trace A: a rich-text edit becomes a validated stored revision (real API + DB, from `trace.sh`)

```
--- 1. read head
{"version":1,"schemaVersion":2,"content":{"schemaVersion":2,"blocks":[]},"latestRevision":{"number":1,"reason":"created"}}
--- 2. invalid edit (javascript: link)
{"code":"INVALID_CONTENT","details":[{"path":"blocks.0.spans.0.link.href","message":"Only http, https and mailto links are allowed"}]}
--- 3. valid edit + checkpoint
{"version":2,"headInHistory":true,"revisionsCreated":[{"number":2,"reason":"checkpoint","label":"First spec","contentVersion":2,"checksum":"0691b869f114"}]}
etag: "2"
--- 4. stale save (baseVersion 1)
{"error":{"code":"STALE_VERSION",...,"details":{"currentVersion":2,"baseVersion":1}}} 409
 version |   reason   |   label    | content_version |   checksum   | byte_size
       1 | created    |            |               1 | f0d4863ad7bd |        34
       2 | checkpoint | First spec |               2 | 0691b869f114 |       176
```

Step by step:
1. The browser edits blocks locally (`RichTextEditor`), converts the text box's shorthand to spans (`markdownToSpans`), and validates
   the whole document with the shared schema (`validateDraft`). Invalid content is never sent.
2. 1.2 s after the last keystroke (or on "Save now", Ctrl+S or "Save version"), it sends `PUT …/content {baseVersion, content}`.
3. The API checks the session (`requireAuth`), then `authorize(user, workspace, 'sheet.update')` (outsider 404, viewer 403).
4. In one transaction it locks the sheet row (scoped by `workspace_id`; archived → 409), compares `baseVersion` with the head
   (stale → 409), checks the size limit (413), validates with the type's Zod schema (400 with paths), and checks that new sheet
   links point into this workspace and new assignees are members.
5. It applies the snapshot rule (seal the old head if needed), updates `sheet_contents` (`version + 1`), re-derives `sheet_links`,
   and on "Save version" inserts an immutable `sheet_versions` row. PostgreSQL computes checksum and size.
6. Commit; the response returns the new `version` (also as `ETag`) which the browser uses as its next `baseVersion`.

### Trace B: an authorized restore

```
--- 5. later edit (head only)
{"version":3,"headInHistory":false,"revisionsCreated":[]}
--- 6. compare First spec vs current
{"identical":false,"byteSizeDelta":-142,"collections":[{"name":"blocks","added":[],"removed":["be70a5a7-…"],"changed":[],"reordered":false}]}
--- 7. restore
{"version":4,"content":{…"Spec ","v1" bold…},"revisionsCreated":[{"number":3,"reason":"autosave"},{"number":4,"reason":"restore","restoredFromRevisionId":"e2bc9b36-…"}]}
 version |   reason   |   label    | content_version |   checksum   | restored
       1 | created    |            |               1 | f0d4863ad7bd | f
       2 | checkpoint | First spec |               2 | 0691b869f114 | f
       3 | autosave   |            |               3 | f0d4863ad7bd | f
       4 | restore    |            |               4 | 0691b869f114 | t
 sheet.created            | {"type": "RICH_TEXT", "title": "Spec"}
 sheet.checkpoint_created | {"label": "First spec", "contentVersion": 2}
 sheet.revision_restored  | {"contentVersion": 4, "newRevisionNumber": 4, "restoredRevisionId": "e2bc9b36-…", "restoredRevisionNumber": 2}
```

1. The person opens History, picks a revision (preview via `GET …/revisions/:r`, summary via `…/compare?to=current`), clicks
   "Restore this version" and confirms in the dialog. The button is disabled while unsaved edits exist.
2. `POST …/revisions/:r/restore {baseVersion}` → `requireAuth` → `authorize(…, 'sheet.update')`.
3. In one transaction: lock the sheet (must be ACTIVE), load the revision **by `sheet_id`** (a revision of another sheet is 404),
   check `baseVersion`, seal the un-historied head (revision 3 above, so the edit made after "First spec" is not lost), write the
   old content as head version 4, add revision 4 (`restore`, `restored_from_id` = revision 2), re-derive links, write the audit event.
4. Revisions 1-3 are untouched (the DB trigger forbids changing them); identical content has identical checksums.

## 10. Changed files

- New: `apps/api/src/db/migrations/0002_sheet_content_history.sql`, `apps/api/src/modules/sheets/{content-service,rows}.ts`,
  `apps/api/test/content.test.ts`, `packages/shared/src/{rich-text-inline,content.test}.ts`, `apps/web/src/pages/SheetPage.tsx`,
  `apps/web/src/sheets/{common,ContentView,HistoryPanel,LinksPanel}.tsx`, `apps/web/src/sheets/useSheetContent.ts`,
  `apps/web/src/sheets/editors/{RichText,Table,TaskBoard,Diagram,Note}Editor.tsx`, `apps/web/src/sheets.test.tsx`,
  `apps/web/e2e/day2.mjs`, `docs/day-2-report.md`
- Changed: `packages/shared/src/{sheet-content,api,roles,index,roles.test}.ts`, `apps/api/src/{app,config}.ts`,
  `apps/api/src/lib/errors.ts`, `apps/api/src/modules/sheets/{service,routes}.ts`, `apps/api/test/{authorization,sheets,migrations}.test.ts`,
  `apps/api/.env.example`, `apps/web/src/{App,api}.tsx|ts`, `apps/web/src/pages/WorkspacePage.tsx`, `apps/web/src/styles.css`,
  `apps/web/e2e/smoke.mjs`, `eslint.config.js`, `package.json`, `.gitignore`, `README.md`, `docs/implementation-plan.md`
- Removed: `apps/api/dump.rdb`

## 11. Next steps (Day 3)

1. Re-run checks 1-12 first.
2. Keep `PUT …/content` + `baseVersion` as the non-real-time path; put CRDT state in a **new** table, and decide how a CRDT
   snapshot becomes a `sheet_contents` head and a revision (the snapshot rules in section 4 should still apply).
3. The content schemas are the validation boundary for whatever the CRDT produces: validate before persisting snapshots.
4. Stable item IDs already exist in every collection; keep them as CRDT map keys.
