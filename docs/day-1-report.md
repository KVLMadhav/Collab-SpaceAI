# Day 1 report: Foundation, identity and workspace model

> **Stack note (2026-12-15).** This report was written for the first version of the project, whose backend
> was a TypeScript Node API (`apps/api`) and whose web app was written in TypeScript. Both were replaced: the
> backend is now Java (`backend-java`) and the web app is plain JavaScript. File names, commands, test names and
> counts below refer to the old code, and the PASS results were measured on it. Current results:
> [`final-verification-report.md`](final-verification-report.md).

Date: 2026-12-08. Environment: Linux container, Node 22.23.5, pnpm 10.28.0,
**real** PostgreSQL 16.15 and **real** Redis 7.0.15 running locally. Docker daemon was not available.

Labels: **PASS** = the named command ran and passed. **FAIL** = it ran and failed.
**NOT TESTED** = it did not run here.

## 1. What was there before

The repository (`KVLMadhav/CollabSpaceAI`) was empty: no commits, no `AGENTS.md`, README,
package files, migrations, tests or Docker files. There were no baseline checks to run.
The workbook's default stack was used (TypeScript monorepo, React, Node, PostgreSQL, Redis).
The WebSocket service is deliberately not added until Day 3.

## 2. Results

| # | Check | Command | Result | Evidence |
| - | ----- | ------- | ------ | -------- |
| 1 | Migrations apply to an empty DB | `pnpm db:migrate` (dev DB `collab_space`) | **PASS** | `applied 0001_foundation.sql` / `migrations applied: 1` |
| 2 | Migrations are a no-op on re-run | `pnpm db:migrate` again | **PASS** | `database is up to date` |
| 3 | Edited migration is refused | `pnpm test` → `migrations.test.ts` | **PASS** | throws `was modified after it was applied` |
| 4 | Backend tests on an isolated DB (`collab_space_test`, Redis DB 15, rebuilt from migrations each run) | `pnpm --filter @collab/api test` | **PASS** | `Test Files 4 passed (4)`, `Tests 92 passed (92)` |
| 5 | Shared contract tests | `pnpm --filter @collab/shared test` | **PASS** | `Tests 3 passed (3)` |
| 6 | Frontend component tests (stubbed `fetch`) | `pnpm --filter @collab/web test` | **PASS** | `Tests 8 passed (8)`. These prove UI states render, not that the backend works. |
| 7 | Type check, all packages | `pnpm typecheck` | **PASS** | no errors |
| 8 | Lint | `pnpm lint` | **PASS** | 0 problems |
| 9 | Frontend production build | `pnpm --filter @collab/web build` | **PASS** | `dist/assets/index-*.js 362 kB (gzip 111 kB)`, `built in 849ms` |
| 10 | Real HTTP flow through the Vite proxy (API + Postgres + Redis running) | curl script (below) | **PASS** | signup 201, workspace created, 3 sheets at positions 0,1,2, outsider 404, logout 204 then 401, 3 rows in DB |
| 11 | Real browser flow, headless Chrome against the running stack | `CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e` | **PASS** | 10/10 steps PASS: redirect to login, validation state, signup, empty state, create workspace, create 3 sheets, reorder, archive view, reload from DB, guessed ID shows not-found state, sign-out |
| 12 | API log contains no password or cookie values during the real run | `grep -c -E "correct horse\|csa_access=\|csa_refresh=" /tmp/api.log` | **PASS** | `0` |
| 13 | `docker compose up` | – | **NOT TESTED** | no Docker daemon in this environment |
| 14 | `Secure` cookies over real HTTPS in a browser | – | **NOT TESTED** | tests assert the `Secure` flag is set; local dev runs with `COOKIE_SECURE=false` over HTTP |
| 15 | Rate limits shared across several API instances | – | **NOT TESTED** | Redis-backed by design, only one instance ran |
| 16 | CI pipeline | – | **NOT TESTED** | no CI yet (Day 6) |

### What the 92 backend tests cover

- **Unauthenticated access:** 4 routes return 401 `UNAUTHENTICATED` without a session; a tampered JWT gets 401.
- **Every role:** an 11-action × 5-role matrix (55 tests) for OWNER, ADMIN, EDITOR, COMMENTER, VIEWER.
- **Cross-workspace guessed IDs:** an outsider gets an identical 404 for a real and a random workspace ID;
  cannot list, read, create, rename or archive sheets there; a member of A cannot reach B's sheet by
  putting its ID under A's path; workspace lists contain only the caller's workspaces.
- **Revoked sessions:** after logout, the still-unexpired access token gets 401 on workspace routes and the refresh token gets 401.
- **Refresh rotation:** old refresh token stops working; reusing a rotated token revokes the whole session.
- **Rate limiting:** 3 bad logins allowed, then 429 with `Retry-After`, even for the right password.
- **Identity from credentials only:** `createdBy`/`userId`/`role` smuggled in a body are ignored.
- **Membership rules:** ADMIN cannot grant/alter OWNER; the last OWNER cannot be demoted or leave;
  a role downgrade applies on the very next request; removal locks the user out (404).
- **Sheet catalog:** all 5 types create a validated version-1 content snapshot; bounded pagination
  (limit 1-100, bad cursor → 400) walks the full list in order; moves keep positions unique, including
  8 concurrent creates + 8 concurrent moves; archive/restore returns the sheet to its old slot.
- **Database constraints:** a cross-workspace `sheet_links` row and a duplicate position are rejected by Postgres itself.
- **Secrets:** passwords stored only as `$argon2id$`, refresh tokens only as SHA-256; logs contain no
  password, token, cookie or Authorization value; audit metadata contains none either.
- **Platform:** `X-Request-Id` echoed or minted; `/health/live`, `/health/ready` (checks DB + Redis); `/docs/json` OpenAPI; foreign `Origin` on a POST → 403.

### Smoke script output (check 10)

```
1 signup alice: 201
2 created workspace 76fb3246-25e3-48bf-8e51-98f1c40e5acb
3 create RICH_TEXT: 201
3 create TABLE: 201
3 create NOTE: 201
4 list sheets: [(0, 'RICH_TEXT', 'RICH_TEXT sheet'), (1, 'TABLE', 'TABLE sheet'), (2, 'NOTE', 'NOTE sheet')]
5 bob (outsider) lists alice's sheets: {"error":{"code":"NOT_FOUND","message":"Workspace not found","requestId":"97ff999d-..."}} 404
6 logout alice: 204; after logout list: 401
db rows: sheets=3
```

## 3. Changed files

Everything is new (the repository was empty).

- Root: `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.base.json`, `eslint.config.js`,
  `docker-compose.yml`, `scripts/create-test-db.sql`, `.gitignore`, `.nvmrc`, `README.md`, `AGENTS.md`
- `docs/implementation-plan.md`, `docs/day-1-report.md`
- `packages/shared/src/`: `roles.ts` (roles + permission table), `sheet-content.ts` (per-type content schemas), `api.ts` (request/response contracts), `index.ts`, `roles.test.ts`
- `apps/api/src/`: `config.ts`, `app.ts`, `server.ts`, `types.ts`, `db/{pool,migrate,migrate-cli}.ts`,
  `db/migrations/0001_foundation.sql`, `lib/{errors,redis,pagination}.ts`,
  `modules/identity/{service,tokens,routes,auth-plugin}.ts`, `modules/workspace/{policy,service,routes}.ts`,
  `modules/sheets/{service,routes}.ts`, `modules/audit/service.ts`, `modules/health/routes.ts`,
  placeholder READMEs for `collaboration`, `discussion`, `notification`, `ai`; `.env.example`
- `apps/api/test/`: `auth.test.ts`, `authorization.test.ts`, `sheets.test.ts`, `migrations.test.ts`, `helpers.ts`, `env.ts`, `global-setup.ts`
- `apps/web/`: `vite.config.ts`, `index.html`, `src/{main,App,auth}.tsx`, `src/api.ts`, `src/useLoad.ts`,
  `src/pages/{AuthPage,WorkspacesPage,WorkspacePage}.tsx`, `src/components/Status.tsx`, `src/styles.css`,
  `src/ui.test.tsx`, `e2e/smoke.mjs`

## 4. Schema (migration `0001_foundation.sql`)

| Table | Key columns | Constraints and indexes |
| ----- | ----------- | ----------------------- |
| `users` | id, email (citext), display_name, password_hash, timestamps | email unique (case-insensitive) |
| `sessions` | id, user_id, refresh_token_hash, previous_refresh_token_hash, expires_at, revoked_at, last_used_at, user_agent, ip | refresh hash unique; index on user_id; partial index on previous hash |
| `workspaces` | id, name, created_by, timestamps | name length 1-120 |
| `workspace_members` | (workspace_id, user_id) PK, role `workspace_role` | index on user_id; one role per member |
| `sheets` | id, workspace_id, type, title, position, status, created_by, last_edited_by, current_version_id, timestamps, archived_at | `UNIQUE (workspace_id, position)` deferrable; `UNIQUE (workspace_id, id)`; status/archived_at consistency check; index (workspace_id, status, position, id) |
| `sheet_versions` | id, sheet_id, version, schema_version, content jsonb, created_by | `UNIQUE (sheet_id, version)`; content must be a JSON object; content validated by the type's Zod schema before insert |
| `sheet_links` | id, workspace_id, source_sheet_id, target_sheet_id | composite FKs to `sheets(workspace_id, id)` so cross-workspace links are impossible; no self-links; unique pair |
| `audit_events` | id, workspace_id, actor_user_id, action, target_type, target_id, metadata, request_id, ip, created_at | indexes (workspace_id, id desc), (actor_user_id, id desc) |
| `schema_migrations` | name, checksum, applied_at | created by the runner |

Sheet types: `RICH_TEXT`, `TABLE`, `TASK_BOARD`, `DIAGRAM`, `NOTE`. Content lives behind
`SHEET_CONTENT_REGISTRY` in `packages/shared/src/sheet-content.ts`: each type has a strict, versioned
schema and an `empty()` factory. Unknown keys and wrong schema versions are rejected.

## 5. Role matrix (enforced in `apps/api/src/modules/workspace/policy.ts`, tested in `authorization.test.ts`)

| Action | OWNER | ADMIN | EDITOR | COMMENTER | VIEWER | Outsider |
| ------ | :---: | :---: | :----: | :-------: | :----: | :------: |
| Read workspace, members, sheets | ✅ | ✅ | ✅ | ✅ | ✅ | 404 |
| Create / rename / move sheet | ✅ | ✅ | ✅ | 403 | 403 | 404 |
| Archive / restore sheet | ✅ | ✅ | ✅ | 403 | 403 | 404 |
| Comment (permission defined; feature is Day 4) | ✅ | ✅ | ✅ | ✅ | ❌ | 404 |
| Rename workspace | ✅ | ✅ | 403 | 403 | 403 | 404 |
| Add / change / remove members | ✅ | ✅ (not OWNERs) | 403 | 403 | 403 | 404 |
| Grant OWNER, change an OWNER | ✅ | 403 | 403 | 403 | 403 | 404 |
| Read audit log | ✅ | ✅ | 403 | 403 | 403 | 404 |
| Leave workspace | ✅ (not last owner) | ✅ | ✅ | ✅ | ✅ | – |

## 6. Important choices in plain language

- **Modular monolith.** One API process, with each area (identity, workspace, sheets, audit) in its own folder.
  Easy to run and deploy now; a module can be split out later if it needs to scale on its own.
- **Sessions.** Login creates a `sessions` row. The browser gets two HttpOnly, SameSite=Strict cookies:
  a 15-minute signed access token (JWT) and a 30-day random refresh token. Only a SHA-256 of the refresh
  token is stored. Every request also checks the session row is not revoked, so logout is instant
  (cost: one indexed query per request). Refresh rotates the token; reusing an old one revokes the session.
- **Outsiders get 404, members without permission get 403.** An outsider cannot tell whether a guessed ID exists.
- **Sheet ordering.** Each sheet holds a unique integer position (database-enforced). A move reshuffles the
  positions active sheets already hold, under a workspace row lock, so concurrent writes cannot collide
  and archived sheets keep their slot.
- **Cross-site protection.** SameSite=Strict cookies, JSON-only bodies, and POST/PATCH/DELETE with a foreign
  `Origin` header get 403.
- **Local-development exception.** `COOKIE_SECURE=false` lets cookies work on `http://localhost`.
  Startup fails if it is false in production.

## 7. Limitations (known, not hidden)

1. Signup says "email already exists", and adding a member by email says "user not found". Both reveal whether an
   account exists. Invitations (Day 4) should replace add-by-email.
2. No email verification, password reset or MFA.
3. The per-email login limit lets someone temporarily block another user's login for one window (60 s by default).
4. `trustProxy` is off. Behind a load balancer every client would share the proxy's IP for rate limiting;
   configure it at deployment (Day 7).
5. The member list is capped at 1000 rows and not paginated.
6. Sheets only have an empty version-1 snapshot; editing content and revisions are Day 2. `sheet_links` has
   schema and DB constraints but no API yet.
7. No JWT key rotation; changing `JWT_SECRET` logs everyone out.
8. Audit events are append-only by convention, not tamper-evident.
9. `helmet`'s Content-Security-Policy is off on the API (JSON only). The web app needs its own CSP when it is
   served in production (Day 6/7).
10. Only `esbuild`'s install script is allowed to run (`pnpm.onlyBuiltDependencies` in `package.json`);
    pnpm blocks all other dependency install scripts by default.

## 8. Next steps (Day 2)

1. Re-run this report's checks 1-12 first.
2. Add `sheet_versions` write paths with optimistic concurrency (`baseVersion` → 409 on stale writes).
3. Expand the five content schemas, add revision history and restore-as-new-revision.
4. Add the `sheet_links` API and focus view, both checked through `authorize()`.

## 9. Exact first-run commands

```bash
pnpm install
docker compose up -d        # or local PostgreSQL 16 + Redis 7 (see README)
cp apps/api/.env.example apps/api/.env   # set JWT_SECRET
set -a && . apps/api/.env && set +a
pnpm db:migrate
pnpm test && pnpm typecheck && pnpm lint
pnpm dev:api    # terminal 1 → http://127.0.0.1:4000/docs
pnpm dev:web    # terminal 2 → http://localhost:5173
```

## 10. Request flow: from login to an authorized sheet list

1. The browser posts email and password to `/api/v1/auth/login` (through the Vite proxy, so same origin).
2. The API checks two Redis rate-limit counters (per IP, per email), then loads the user and verifies the
   Argon2id hash. Unknown emails still spend the same hashing time.
3. It inserts a `sessions` row holding only the SHA-256 of a new refresh token, signs a 15-minute JWT
   containing the user ID and session ID, and sets both as HttpOnly, SameSite=Strict cookies.
   An `auth.login` audit event is written in the same transaction.
4. The browser calls `GET /api/v1/workspaces/:id/sheets`. The cookie travels automatically; JavaScript never sees it.
5. `requireAuth` verifies the JWT signature, issuer, audience and expiry, then confirms the session row is not
   revoked or expired. The user ID comes only from this verified token.
6. `authorize(userId, workspaceId, 'sheet.read')` reads the caller's role from `workspace_members`.
   No row → 404 "Workspace not found". Role without `sheet.read` → 403.
7. The sheet query filters by `workspace_id` and status, orders by `(position, id)` and returns at most
   `limit` (≤ 100) rows plus a `nextCursor`.
8. Every response carries `X-Request-Id`; the same ID appears in the JSON logs and in any audit event.
