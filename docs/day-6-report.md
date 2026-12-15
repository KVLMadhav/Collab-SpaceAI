# Day 6 report: Complete product experience and quality gates

> **Stack note (2026-12-15).** This report was written for the first version of the project, whose backend
> was a TypeScript Node API (`apps/api`) and whose web app was written in TypeScript. Both were replaced: the
> backend is now Java (`backend-java`) and the web app is plain JavaScript. File names, commands, test names and
> counts below refer to the old code, and the PASS results were measured on it. The Day 6 frontend work (editors, accessibility, browser tests, containers, CI) carried over to the
> JavaScript web app; the browser workflows now run against the Java backend in CI. Current results:
> [`final-verification-report.md`](final-verification-report.md).

Date: 2026-12-09. Environment: Linux container, Node 22.23.5, pnpm 10.28.0, **real** PostgreSQL 16 and Redis 7, headless
Google Chrome (Playwright), Docker Engine 29.9 + Compose 5.7 (a daemon was available today, unlike Days 1-5).
AI: **fake providers only** (no model was called).

Labels: **PASS** = the named command ran and passed. **FAIL** = it ran and failed. **NOT TESTED** = it did not run.

## 1. Starting point and audit

- Branch base: `claude/project-thread-x8orr2` (Day 5, PR 5, not merged). Baseline `pnpm typecheck && pnpm lint && pnpm test`:
  **PASS** (shared 38, web 31, api 248).
- First axe-core scan of the existing UI (sign-in, workspaces, overview, all 5 editors with comments and history open,
  members, assistant) found 7 rule types: no `h1` on any page; heading levels skipping (`h1` → `h3`/`h4`); a
  `textarea` with `role="combobox"` (mention box); an empty table header; `aria-pressed` on `role="tab"` (assistant);
  and, found later by the workflow test, two search landmarks without distinct names and a note label whose name
  included the note's own text.
- Other gaps found by reading the code: no skip link or route focus management; rename used `window.prompt`;
  dialogs did not trap or return focus; double-clicking "Create workspace"/"Add sheet" could submit twice; a 429 or
  outage on the session check sent a signed-in person to the sign-in page; no workspace switcher or search UI; task
  "move" was arrow buttons only; diagram shapes could only be moved by typing coordinates; no rate-limit wait time in
  errors; no CI; compose ran only the data services; Prettier was installed but 129 files were unformatted.

## 2. Results

| # | Check | Command | Result | Evidence |
| - | ----- | ------- | ------ | -------- |
| 1 | Format | `pnpm format:check` | **PASS** | whole repo formatted in a separate commit (no code changes) |
| 2 | Type check / lint | `pnpm typecheck && pnpm lint` | **PASS** | 0 errors (2 pre-existing `no-console` warnings in scripts) |
| 3 | Unit + integration tests | `pnpm test` | **PASS** | shared 38, web **40** (31 + 9 in `day6.test.tsx`), api **251** (248 + 3 in `proxy.test.ts`) |
| 4 | Production build | `pnpm build` | **PASS** | `index-*.js 580.1 kB (gzip 175.7 kB)`; Day 5: 565.3 kB |
| 5 | **Main two-user workflow + accessibility** (section 4) | `CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day6` | **PASS**, see section 8 for one unexplained failure | 16 steps, 17 views scanned by axe-core, 0 violations |
| 6 | Same workflow against the **containers** (nginx + production build) | `E2E_EXTERNAL_API=1 WEB_URL=http://localhost:8080 E2E_READY_URL=http://localhost:8080/healthz pnpm test:e2e:day6` | **PASS** | after fixing the shared rate limit (section 7) |
| 7 | Day 1-5 browser checks after the UI changes | `pnpm test:e2e`, `test:e2e:day2` … `day5` | **PASS** (each once) | smoke first FAILED on a now-ambiguous "Title" label (script); field renamed "Filter sheets" |
| 8 | Containers: build, start, health | `docker compose --profile app up -d --build --wait` | **PASS** | all healthy in 28 s; `migrate` printed `migrations applied: 5` |
| 9 | Graceful shutdown | `docker compose stop api worker` | **PASS** | both exited code 0 in 0.29 s; API logged `"signal":"SIGTERM","msg":"shutting down"` |
| 10 | Persistence and reset | `down` + `up`, then `down -v` + `up` | **PASS** | users 10 → 10 after restart (`migrate`: `database is up to date`); 0 after reset |
| 11 | Demo seed, idempotent | `pnpm seed:demo` twice | **PASS** | second run: `"Demo team" already exists … nothing to do` |
| 12 | GitHub Actions CI | PR 6 checks | **PASS** | all 4 jobs green, section 9 |
| 13 | Screen reader (NVDA, VoiceOver, JAWS) | – | **NOT TESTED** | none available; accessibility-tree review instead (section 5) |
| 14 | Real AI model, real embeddings | – | **NOT TESTED** | as on Day 5 |

### Workbook acceptance checks

| Acceptance check | Status | Evidence |
| --- | --- | --- |
| Every implemented sheet type works through the real backend and real-time layer | **PASS** | day6 steps 3-7: each type created from the UI, edited over the live connection, and the change read back from `GET …/content` (the database copy) |
| Core workflows pass keyboard and automated accessibility checks | **PASS** (automated + scripted keyboard); manual screen reader **NOT TESTED** | 17 axe-core scans with 0 violations (WCAG 2.0/2.1/2.2 A+AA + best practice); keyboard-only steps: Enter to submit, Ctrl+B, Alt+Arrow cell moves, Status menu, nudge buttons by Enter, dialog Tab trap, skip link |
| The main two-user scenario has a deterministic browser test | **PASS** | `apps/web/e2e/day6.mjs`; fixed content and titles, fresh accounts per run; 5 of 5 consecutive runs passed plus 6 more single runs (one earlier failure, section 8) |
| A new developer can start the stack using documented commands | **PASS** locally | README "Quick start with containers": build → healthy → workflow test passes against it. CI container job: section 9 |

## 3. What changed

**Shell** (`App.tsx`, `WorkspacePage.tsx`, `SearchPage.tsx`): skip link; `<main id="main">`; the sheet sidebar is a
named `navigation` landmark; workspace switcher in the top bar (navigates, so the URL stays the source of truth);
after an in-app navigation focus moves to the page's `h1` and the document title follows it; offline banner from
`navigator.onLine`; sheet title filter; workspace search page at `/w/:ws/search?q=` that uses the existing
permission-filtered hybrid search (no model call); every page has exactly one `h1` and no skipped levels.

**Editors.** Rich text: a formatting toolbar and Ctrl/Cmd+B, I, U, Shift+X, E. The edit goes through the shared text
(`CollabTextarea` gained `transform`/`editRef`), so formatting merges with a collaborator's typing like any keystroke,
and the selection stays anchored (`sheets/format.ts`, unit tested). Table: Alt+Arrow / Alt+Home / Alt+End move between
cells (plain arrows still move the caret), `aria-sort` on the sorted column, confirmation before deleting a column
that holds values. Task board: a "Status" menu per task (move without dragging), unique labels per task ("Due date of
…"), a "Comment" button that opens the comments panel with the task preselected, confirmation before deleting a
task. Diagram: move buttons (20 px) per shape, "Connected to …" text per shape, a Comment button, confirmation when a
shape with connections is deleted. Note: explicit label.

**States** (`Status.tsx`, `auth.tsx`, `common.tsx`): one `errorMessage()` for every screen: 429 shows the server's
`Retry-After`; stale version, network and 5xx messages say the input is kept; "Try again" on retryable load errors.
Only a 401 on the session check signs someone out; a 429/5xx/network failure shows an error with retry. Create
workspace / add sheet / rename are disabled while pending. `Dialog` (used by every modal) moves focus in, traps Tab,
closes on Escape and returns focus to the opener. `PromptDialog` replaces `window.prompt`. Sticky sheet header in
focus view. CSS: visible `:focus-visible` outline, `prefers-reduced-motion`, single-column layout below 900 px.

**API** (`config.ts`, `app.ts`): `TRUST_PROXY` (default `false`), see section 7.

**Containers** (`Dockerfile`, `docker-compose.yml`, `docker/nginx.conf`): image target `api` (also runs the worker
and migrations) with a readiness `HEALTHCHECK` on `/health/ready`, non-root user, no `.env` copied; target `web`
(production build served by nginx, which proxies `/api` and the WebSocket on the same origin). Compose profile `app`:
`migrate` (one-shot, API and worker start only after it succeeds, so instances never race to migrate) → `api` +
`worker` (outbox moved to the worker) → `web` (starts when the API is healthy). Named volumes for PostgreSQL and
Redis (AOF on), `stop_grace_period`, `init: true`, ports bound to 127.0.0.1. No secret is committed: `JWT_SECRET` must
be supplied; the API refuses to start without one. An optional build secret passes a CA bundle for TLS-intercepting
proxies without storing it in a layer.

**CI** (`.github/workflows/ci.yml`): `static` (format, lint, type check), `test` (PostgreSQL + Redis service
containers, migrate twice and check the second is a no-op, `pnpm test`, `pnpm build`, AI eval with results uploaded),
`browser` (Day 6 and Day 5 workflows, evidence uploaded only on failure), `containers` (build, `up --wait`,
readiness, `down -v`). pnpm store cached by `setup-node`; read-only token; no secrets used.

## 4. The main workflow (`apps/web/e2e/day6.mjs`)

Three isolated browser contexts (Ann owner, Ben editor, Vic viewer), 1366×768, real API, PostgreSQL, Redis:

1. Ann signs up, creates "Day 6 Team", signs out, signs in through the form, picks the workspace in the switcher.
2. Ann creates an invitation link (Members page); Ben opens it and accepts as EDITOR; Vic is added as VIEWER.
3. Ann creates all five sheet types from the sidebar form (Enter); each opens at `/w/<ws>/s/<sheet>`; focus lands on the `h1`.
4. Rich text: Ctrl+B on a selection → `**public**`; Ann and Ben type into the same block at the same time; both views
   and the database converge on `Note: Budget stays at 10k for Q1`. Focus view at 1366×768: sidebar gone, back
   link, save status and exit button stay on screen while scrolling; survives a reload.
5. Table: number column, Alt+Arrow navigation, sort announced with `aria-sort`, rows read back from the database.
6. Task board: assign Ben, due date, move to "Doing" with the Status menu; Ben's unread count goes up.
7. Diagram: two shapes connected from menus, moved 40 px with Enter on the move button; "Connected to Web".
8. Note: text with an action item and a link to the plan.
9. Ben comments on block 2 with `@Ann`; Ann's notification opens the highlighted thread.
10. Ann saves version "Before budget change", edits, previews it in History, restores it (Tab stays inside the
    dialog); Ben sees the restored text.
11. Assistant (fake provider): answer with an `[S1]` link; a suggested task exists only after Ann confirms it.
12. Search "pricing survey" finds the note; the query is in the URL.
13. Vic: "Live: read only", no edit controls, a forged `PUT` gets 403. Ben has no permanent delete. Unknown workspace 404.
14. Offline: banner; a line typed while offline is saved after reconnecting and read back from the database.
    Unknown sheet and unknown page show their states. Tab from the top reaches the skip link; Enter moves to `main`.
15. 683 px wide (1366 px at 200 % zoom): overview, rich text sheet and assistant have no horizontal scrolling.
16. No page errors or 5xx responses in any session.

Evidence on failure only: Playwright trace (`*-trace.zip`), full-page screenshot, console errors and 5xx requests
per user in `E2E_ARTIFACTS` (default `/tmp/day6-artifacts`). Set `A11Y_REPORT=file.json` for the list of scanned views.

## 5. Accessibility results

**Automated** (axe-core 4.x, tags `wcag2a wcag2aa wcag21a wcag21aa wcag22aa best-practice`, every rule, including
colour contrast): 0 violations on 17 views: workspaces (empty), overview, sign in, members with invitation, the five
editors, notifications panel, comments panel, history panel, restore dialog, assistant answer, assistant task
dialog, search results, read-only sheet. Before the fixes: 7 rule types (section 1).

**Keyboard** (scripted in the workflow): forms submit with Enter; formatting shortcuts; table cell movement; task
status without dragging; diagram moves; dialogs trap and return focus (also a component test); assistant tabs follow
the WAI-ARIA pattern (arrows, Home/End, roving tabindex); skip link.

**Manual pass (done by me in a headless browser, not with assistive technology):** I read the Playwright
accessibility tree of the seeded board and sidebar. Every control has a specific name ("Move Book the venue to next
column", "Status of Book the venue", "Rename Launch plan"). Found and fixed: every task's date field was named only
"Due" (now "Due date of …"); "To do (To do)" duplicated names. State is never colour-only: save status is text,
unread count is a number, peers and labels carry names. Reduced motion: the app has no animations; a
`prefers-reduced-motion` rule guards future ones. Zoom: checked at 200 % equivalent (step 15).

**Not done:** a screen-reader session (NVDA/VoiceOver/JAWS), high-contrast/forced-colours mode, 400 % zoom (320 px).
The diagram canvas itself is an SVG picture; the list under it is the accessible way to work with shapes.

## 6. Screenshots to capture for a demo

Not committed (they would contain run-specific ids). With the demo seed: (1) overview with sidebar and switcher,
(2) rich text with two carets in focus view, (3) task board with the Status menu open, (4) comment thread with a
mention and the notification panel, (5) history preview + restore dialog, (6) assistant answer with sources,
(7) a read-only sheet as Vic, (8) the offline banner. The workflow writes screenshots only when it fails.

## 7. Problems found and fixed during the day

- **Shared rate limit behind nginx (found by running the workflow against the containers).** Every request reached
  the API from nginx's address, so all users shared one per-IP limit; Vic got 429 and, because of the next bug, was
  sent to the sign-in page. Fix: `TRUST_PROXY` (list of proxy addresses/CIDRs or `uniquelocal`; compose uses
  `uniquelocal` because the API port is not published). Fastify **ignores hop counts** (fails closed), which I found
  when my first version (`TRUST_PROXY=1`) silently did nothing; numbers and `true` are now rejected at startup.
  Tests: separate limits per forwarded client; a client-prepended address does not count; without a trusted proxy
  `X-Forwarded-For` is ignored. FAIL → PASS.
- **Session check signed people out on 429/5xx.** Now only 401 does. FAIL → PASS (container run, step 13).
- **Development bundle in production builds.** Building with the API `.env` sourced (`NODE_ENV=development`) produced
  an 837 kB development React bundle. The web build now forces `NODE_ENV=production` (580 kB).
- **Route focus in development.** React StrictMode's double effect run counted as a navigation and stole focus on a
  full page load; the hook now tracks the last handled path.
- **Compose:** a required-variable check on `JWT_SECRET` blocked `docker compose up postgres redis` for developers
  (now the API reports it); `api`/`worker` tried to pull an image that only `migrate` built (found by CI);
  `/dev/null` as a default build secret is refused by newer Compose (found by CI). All fixed.
- **Workflow test timing:** the REST copy of live edits lags up to the snapshot delay (≤ 5 s), so database checks poll.

## 8. Remaining gaps and weak spots

- **One unexplained failure.** Early in the day one run failed with "timed out waiting for both editors to converge"
  in the concurrent-typing step, before the test printed what each side showed. It did not recur in 11 later runs
  (5 consecutive). It may be a test timing issue or a real convergence/caret bug in the textarea binding; I cannot
  tell which. The step now prints both texts if it fails again. Treat concurrent editing in one block as
  "usually works, one unexplained failure".
- **The rich text editor is block-based textareas with Markdown-like shorthand**, not a WYSIWYG editor. The toolbar and
  shortcuts insert markers; people see `**bold**` while editing and the formatted preview below.
- **Drag and drop does not exist** for tasks, rows, blocks or shapes; the keyboard/menu paths are the only ones.
- **Undo** exists only as version restore; there is no per-action undo.
- **Rate limit and offline**: the 429 message is unit-tested only (no browser test triggers a real 429 except the
  container run that found the bug). Offline is tested with Chrome's emulation, not a real network drop.
- **Accessibility**: no screen reader or forced-colours testing (section 5). axe finds roughly a third to a half of
  WCAG issues; 0 violations is not "accessible".
- **Containers**: run `tsx` from source in production (no compiled JS build; slower start, larger image); `pnpm
  install` includes dev dependencies in the image; no image scanning; secure cookies mean HTTPS is required for any
  host other than localhost; no TLS termination is provided. Not tested on macOS/Windows Docker Desktop or arm64.
- **CI**: the browser job runs the Vite dev server, not the production bundle (the container job covers the
  production build only by its health checks).
- **Bundle**: 580 kB in one chunk (Vite warns above 500 kB). No code splitting yet.
- Not done: data loading states for every panel were reviewed but not each tested; "stale version" is handled on
  restore (retry) and in messages but no browser test forces a 409.

## 9. CI

**PASS** on GitHub-hosted runners for commit `8b7c774` (PR 6): `Format, lint, type check`, `Unit and integration
tests, build`, `Browser workflows (two users, accessibility)` (Day 6 workflow all 17 steps, then Day 5) and
`Container images and stack start`. Earlier runs on this PR FAILED and were fixed: `containers` (compose pulled the
API image before building it; then newer Compose refused `/dev/null` as a build secret) and `browser` (a focus-view
race in the test: the URL changed before the sidebar left the page; then the accessibility report folder did not
exist).

## 10. Local startup and demo steps (new person)

```bash
# 1. Containers (Docker with Compose v2)
git clone https://github.com/KVLMadhav/CollabSpaceAI && cd CollabSpaceAI
export JWT_SECRET=$(openssl rand -hex 32)
docker compose --profile app up -d --build --wait       # about 30 s after the images are built
# 2. Demo data (Node 22 on the host)
SEED_BASE=http://localhost:8080 node scripts/seed-demo.mjs
# 3. Open http://localhost:8080 and sign in as ann@demo.local / "demo password 123".
#    In a private window sign in as ben@demo.local (editor) and vic@demo.local (viewer), same password.
# 4. Demo: open "Launch plan" in two windows and type in the same paragraph; comment with @Ann as Ben and watch
#    the bell; save a version, change text, restore from History; ask the Assistant "When is the public launch?";
#    open "Sprint board" as Vic (read only).
# 5. Stop: docker compose --profile app down   (add -v to wipe all data)
```

Development without containers: README "First run (development)".
