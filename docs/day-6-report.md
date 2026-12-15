# Day 6 report: Complete product experience and quality gates (Java and JavaScript)

Date: 2026-12-15. Stack: Java 21 / Spring Boot backend (`backend-java`), plain JavaScript web app (`apps/web`,
`packages/shared`). No TypeScript.

Labels: **PASS** = the named command ran and passed. **FAIL** = it ran and failed. **NOT TESTED** = it did not run.

The first Day 6 (2026-12-09) was built on the old TypeScript API. Its web app work (accessible editors, keyboard
paths, dialogs, error states, the two-user browser workflow) carried over to the JavaScript web app unchanged in
behaviour. That report is in git history: `git show 8c6aa47:docs/day-6-report.md`. This report covers what Day 6
needed on the Java backend and the evidence for all four acceptance checks on the current stack.

## 1. Starting point and audit

Baseline on `main` at `8c6aa47`: `pnpm format:check`, `pnpm lint`, `pnpm test` (shared 38, web 40), `pnpm build`
and `mvn verify` (201 tests) **PASS**; all six CI jobs green.

What the Java backend had not been checked for:

| Area | Finding before the fix |
| --- | --- |
| Shutdown with people online | Collaboration sockets were dropped (close code **1006**, abnormal) instead of told the server is going away (**1001**). An open notification stream counted as an in-flight request, so Spring's graceful shutdown waited its full **30 s** phase before anything was saved. Compose kills at 30 s and Cloud Run at 10 s, so the final save of live documents could be cut off. Measured by the new test with the fix switched off: 1006 and 36 s. |
| Client address behind nginx | Compose set `SERVER_FORWARD_HEADERS_STRATEGY=native` with Tomcat's default trust list: every private and loopback address. A request through nginx with a forged `X-Forwarded-For` was keyed on the forged address. Measured on the local stack: two requests with different forged addresses each got a fresh limit (`599, 599`), so any client could bypass the per-address and login rate limits. |
| Restarting only the API | nginx resolved `api` once at start. If the restarted API container got a new address, nginx kept sending to the old one. |
| Containers in CI | The job checked start-up and headers only. The browser workflows ran against the Vite dev server, never against the production bundle behind nginx. The demo seed, restart and graceful stop were not checked on the Java stack. |

## 2. What changed

**Java** (`backend-java`):

- `common/ShutdownDrain.java` (new): a `SmartLifecycle` with the highest phase, so on SIGTERM it runs first, while
  the web server still answers. It ends every notification stream (EventSource reconnects and replays from
  `Last-Event-ID`), closes every collaboration socket with 1001 and writes every live room to the database.
- `CollabHub.drain()` and `NotificationStreams.drain()`: the steps above, safe to repeat (the `@PreDestroy`
  hooks call them again). While draining, new sockets are refused with 1001 and new streams get **503** with
  `Retry-After: 3`.
- No change to the rate limiter itself: it keys on `request.getRemoteAddr()`, which is now right because of the
  proxy settings below.

**Containers:**

- `docker-compose.yml`: a fixed subnet `172.30.57.0/24`, nginx at `172.30.57.10`, and
  `SERVER_TOMCAT_REMOTEIP_INTERNAL_PROXIES='172\.30\.57\.10'`, so the API trusts `X-Forwarded-For` from nginx
  only. `RATE_LIMIT_MAX` can be passed through (default 600 per minute).
- `docker/nginx.conf`: Docker's DNS resolver with a variable upstream, so nginx looks the API up again after a
  restart (cached 10 s).

**Tests:**

| Test | What it proves |
| --- | --- |
| `GracefulShutdownTest` | The app runs with `server.shutdown=graceful`; a socket has an edit that is not yet in the REST copy (snapshots delayed 10 minutes) and a notification stream is open; then the app stops. Checks close code 1001, the stream ends, the edit is in `sheet_contents`, and the stop takes under 10 s. **Fails without the fix** (1006, 36 s). |
| `ForwardedClientTest` | With the proxy configured: two forwarded clients get separate limits; an address the client prepends is ignored; a private address that is not the proxy is not skipped; sessions and the audit log store the real client address. |
| `GlobalRateLimitTest` (extended) | Without a configured proxy, `X-Forwarded-For` is ignored. |
| `support/CollabClient` | The Java WebSocket test client moved out of `Day3Test` so both tests use it. |

**CI** (`containers` job, now "Containers, production build, restart and graceful stop"): after the stack is
healthy it checks that two requests with different forged `X-Forwarded-For` count against one address; seeds the
demo twice through nginx (the second run must change nothing); runs the **Day 6 two-user browser workflow
against the containers** (nginx, production bundle, Java API); stops the API with SIGTERM and checks the exit
code and both shutdown log lines; restarts it and checks the user count is unchanged and nginx still reaches it.

## 3. Results

| # | Check | Command | Result | Evidence |
| - | ----- | ------- | ------ | -------- |
| 1 | Format and lint | `pnpm format:check && pnpm lint` | **PASS** | local and CI |
| 2 | Web and shared tests | `pnpm test` | **PASS** | shared 38, web 40 (includes the 9 Day 6 component tests) |
| 3 | Production build | `pnpm build` | **PASS** | Vite chunk-size warning only |
| 4 | Java tests | `mvn -B -ntp verify` (local PostgreSQL 16 and Redis 7 through `CSA_TEST_*`) | **PASS** | **205** tests, 0 failed (201 + 4 new) |
| 5 | Shutdown test catches the bug | same test with `ShutdownDrain` switched off | **FAIL as expected** | close code 1006, 36 s |
| 6 | Container stack, local | `docker compose --profile app up -d --no-build --wait` | **PASS** | all four services healthy. Images were built from the locally built jar and web bundle with the same runtime base images, because this machine cannot build the repo's Dockerfile through its network proxy. The real Dockerfile is built in CI (row 12) |
| 7 | Forged `X-Forwarded-For`, local | `curl -H 'X-Forwarded-For: …'` twice through nginx | **PASS** | remaining `598, 597`, one Redis key `rl:global:172.30.57.1` (Docker's gateway, the real client here). Old setting: `599, 599` and one key per forged address |
| 8 | Demo seed twice, local | `SEED_BASE=http://localhost:8080 node scripts/seed-demo.mjs` ×2 | **PASS** | second run: `already exists`, nothing changed |
| 9 | Graceful stop with an open stream, local | `docker compose stop api` with a notification stream open through nginx | **PASS** | stop took 0.34 s; log: `shutdown: live connections closed and documents saved in … ms`, then `Graceful shutdown complete`; the stream ended at the same moment. Exit code **143** (the JVM's normal exit on SIGTERM after its shutdown hooks, not a crash) |
| 10 | Restart keeps data, local | `docker compose up -d --wait api` | **PASS** | users 3 → 3; `GET /api/v1/auth/me` through nginx answers 401 after the restart |
| 11 | Browser workflows (Day 6, 5, 3, 4) against the Java API | CI `browser` job | see section 5 | |
| 12 | Real Dockerfile, stack start, rows 7-10 and the **Day 6 workflow against the containers** | CI `containers` job | see section 5 | |
| 13 | Screen reader (NVDA, VoiceOver, JAWS) | – | **NOT TESTED** | none available |
| 14 | Real AI model, real embeddings | – | **NOT TESTED** | fake providers only, as on Day 5 |

### Acceptance checks

| Acceptance check | Status | Evidence |
| --- | --- | --- |
| 1. Every implemented sheet type works through the real backend and real-time layer | see section 5 | Day 6 workflow creates, edits live and reads back all five types from the database, against the Java API (CI `browser` and `containers`) |
| 2. Core workflows pass keyboard and automated accessibility checks | see section 5; screen reader **NOT TESTED** | axe-core scans and scripted keyboard steps in the Day 6 workflow |
| 3. The main two-user scenario has a deterministic browser test | see section 5 | `apps/web/e2e/day6.mjs`, now run twice per CI run: dev server and production containers |
| 4. CI and containers let a new developer start the stack with documented commands | see section 5 | README quick start = the CI `containers` job's commands |

## 4. Remaining gaps and weak spots

- **Not run on this machine:** any browser test (no Chrome here) and the repo's Dockerfile build (blocked by this
  machine's network proxy). Both run only in CI.
- **All browsers on one computer share one rate limit** in the local stack, because Docker shows them all as the
  gateway address (`172.30.57.1`). That is correct (it is one client address), but three demo users on one laptop
  share 600 requests per minute.
- **Cloud Run's grace period is 10 s; Spring's graceful phase waits up to 30 s** for ordinary requests (an AI call
  may take 20 s). Live documents are now saved first, so the risk is a slow request being cut off, not lost
  edits. `deploy/gcp` was not changed and has never been applied.
- **The fixed compose subnet** `172.30.57.0/24` can clash with a local network or VPN. Change the subnet and the
  nginx address together.
- **Sockets during a rolling deploy** reconnect with backoff and resync, but there is no test with two API
  instances behind one proxy.
- Carried over from the first Day 6: the rich text editor is block-based textareas with Markdown-like markers, not
  WYSIWYG; no drag and drop; undo only through version restore; 429 and offline states are tested with unit tests
  and Chrome's offline emulation, not a real network drop; axe-core finds only part of WCAG issues; one
  JavaScript chunk over 500 kB.
- Day 7 work (metrics, alert rules, fault injection, crash recovery, benchmarks) is still missing from the Java
  backend; see `final-verification-report.md`.

## 5. CI

GitHub Actions run **49502693811** on commit `65f5fab` (2026-12-15): all six jobs **PASS**.

| Job | Result | What it showed |
| --- | --- | --- |
| Format and lint (JavaScript) | **PASS** | |
| Web and shared tests, build | **PASS** | |
| Java backend tests and AI evaluation | **PASS** | 205 tests on Testcontainers PostgreSQL and Redis |
| Browser workflows against the Java backend | **PASS** | Day 3, 4, 5 and 6 workflows against the Vite dev server |
| Containers, production build, restart and graceful stop | **PASS** | real Dockerfile built; forged `X-Forwarded-For`: remaining `598, 597` (one address); seed twice, second run `already exists`; **Day 6 workflow against nginx and the production bundle: 17 PASS lines, 17 views scanned with axe-core, 0 violations, no page errors or 5xx**; SIGTERM: exit 143, `live connections closed and documents saved in 44 ms`, `Graceful shutdown complete`; users 6 before restart, 6 after |
| Deployment config | **PASS** | Terraform format and validate |

### Acceptance checks after CI

| Acceptance check | Status |
| --- | --- |
| 1. Every sheet type through the real backend and real-time layer | **PASS** (dev server and production containers) |
| 2. Keyboard and automated accessibility checks | **PASS** (17 views, 0 axe-core violations); screen reader **NOT TESTED** |
| 3. Deterministic two-user browser test | **PASS** (run twice per CI run) |
| 4. CI and containers start the stack with documented commands | **PASS** |

## 6. Local startup and demo steps (new person)

```bash
# 1. Containers (Docker with Compose v2)
git clone https://github.com/KVLMadhav/collab-spaceai && cd collab-spaceai
export JWT_SECRET=$(openssl rand -hex 32)
docker compose --profile app up -d --build --wait
# 2. Demo data (Node 22 on the host)
SEED_BASE=http://localhost:8080 node scripts/seed-demo.mjs
# 3. Open http://localhost:8080 and sign in as ann@demo.local / "demo password 123".
#    In a private window sign in as ben@demo.local (editor), same password.
# 4. Stop: docker compose --profile app down   (add -v to wipe all data)
```

If ports 5432 or 6379 are taken: `PG_PORT=55432 REDIS_PORT=56379 docker compose …`.
