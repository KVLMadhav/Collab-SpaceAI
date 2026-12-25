# Threat model

Scope: the code in this repository (Java backend in `backend-java`, JavaScript web app in `apps/web`), run
locally or with the GCP configuration in `deploy/gcp` (not deployed). Labels: **PASS** = a named automated
test ran and passed in `mvn verify` (backend-java) or in the browser workflows. **NOT TESTED** = the control
is in the code but no automated test covers it. **GAP** = the control does not exist.

Test names below are Java test methods in `backend-java/src/test/java/com/collabspace`.

## Assets

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Account credentials | `users.password_hash` (Argon2id) | Account takeover |
| Sessions | `sessions` (refresh token hashes), cookies `csa_access` / `csa_refresh` | Acting as a user |
| Workspace content | `sheet_contents` (validated head), `sheet_crdt_*` (live log), `sheet_versions` (history) | The product's data; must never cross workspaces |
| Comments, mentions, notifications | `comment_*`, `notifications`, `outbox_events` | Contain quotes of content and names |
| Search index | `ai_chunks`, `ai_index_state` | A copy of content: leaks are as bad as content leaks |
| Secrets | env / Secret Manager: `JWT_SECRET`, `DATABASE_PASSWORD`, model keys | Forge sessions, read the database, pay for model calls |
| Audit trail | `audit_events` | Accountability for permission and destructive changes |

## Trust boundaries

```mermaid
flowchart LR
  B[Browser<br/>untrusted input] -- HTTPS, cookies --> LB[TLS edge<br/>nginx locally / Google LB]
  LB -- /api, WebSocket --> API[Java API<br/>Policy.authorize on every workspace access]
  LB -- static files, CSP --> WEB[nginx: SPA]
  API --> PG[(PostgreSQL)]
  API --> R[(Redis: limits, presence, pub/sub)]
  API -- evidence only, opt-in --> M[Model provider]
```

1. **Browser → API.** Everything from the browser is untrusted, including the WebSocket's Yjs updates
   (a modified client can send any bytes). Identity comes only from the access cookie, never from the body.
2. **API → PostgreSQL / Redis.** Trusted network, but every workspace query filters by `workspace_id` after
   `Policy.authorize()` (`backend-java/src/main/java/com/collabspace/workspace/Policy.java`). Outsiders get
   404, never 403.
3. **API → model provider.** Workspace text leaves the system. Off by default (fake providers,
   `AI_REAL_CALLS_ENABLED=false`); only permission-filtered evidence is sent, never e-mails or ids.
4. **Content → model → user.** Workspace text is data, not instructions (prompt injection boundary).
5. **Operators.** Logs never contain secrets. `/metrics` answers only the exact bearer token in
   `METRICS_TOKEN` (or loopback when no token is set); anyone else gets 404, and nginx does not publish it.
   Metric labels hold no user, workspace or sheet ids. The API has no API-docs endpoint.

## Attack paths, controls and evidence

| # | Scenario | Control | Evidence | Status |
| - | --- | --- | --- | --- |
| 1 | Revoked session reuse | Access token checked against `sessions` on every request; logout/reuse revokes | `AuthTest.logoutRevokesTheSessionImmediately`, `AuthTest.refreshRotatesAndReusingAnOldTokenRevokesTheWholeSession`; `Day4Test.theLiveStreamReplaysPushesAndClosesOnLogout` | **PASS** |
| 2 | Role bypass | One permission table (`Role.java`, mirrored in `packages/shared/src/roles.js` for the UI), checked server side | `AuthorizationTest.roleMatrixIsEnforcedByTheBackend`, `AuthorizationTest.adminsCannotEscalateAndTheLastOwnerStays`, `AuthorizationTest.removalAndRoleChangesApplyOnTheVeryNextRequest`; `Day3Test.viewersCannotEditAndStrangersCannotConnect`; Day 6 browser workflow (forged PUT as viewer → 403) | **PASS** |
| 3 | Cross-workspace guessed IDs | Path workspace + row workspace both checked; same 404 for real and random ids | `AuthorizationTest.outsidersGetTheSame404ForRealAndGuessedIds`, `AuthorizationTest.aSheetIdFromAnotherWorkspaceIsNotFoundThroughYourOwnWorkspace`; `SheetContentTest.linksAndBacklinksStayInsideTheWorkspace`; `AiTest.outsidersGet404OnEveryAiRoute` | **PASS** |
| 4 | Forged WebSocket rooms | Upgrade needs a session, browser Origin must equal `WEB_ORIGIN`, room loaded from the caller's membership | `Day3Test.viewersCannotEditAndStrangersCannotConnect` (no session: upgrade refused; non-member: NOT_FOUND close). `CollabAbuseTest.aForeignOriginCannotOpenASocketEvenWithTheSessionCookie`. Awareness client-ID spoofing is handled in `CollabHub` but has no test | **PASS** (session, membership, Origin) / **NOT TESTED** (awareness) |
| 5 | Oversized updates | WebSocket max frame size (close 1009), bounded send buffers, 512 KiB content limit, 1 MB body limit | `SheetContentTest.oversizedContentGets413`; `MigrationAndHealthTest.oversizedBodiesAndWrongContentTypesAreRejected`. `CollabAbuseTest.aFrameOverOneMegabyteIsRefusedWithCode1009`, `CollabAbuseTest.aMessageFloodIsCutOffByTheRateLimit` | **PASS** |
| 6 | Malicious rich text | Links restricted to http/https/mailto in the schema and when materializing the live document; React escapes text; strict CSP | `ContentSchemasTest.onlyHttpHttpsAndMailtoUrlsAreSafe`; `SheetContentTest.invalidContentIsRejectedForEveryType` (javascript: link refused); CSP headers checked in CI (`containers` job) | **PASS** |
| 7 | Mention enumeration | Mentions resolve only current members; unknown and outsider ids get the same answer | `Day4Test.commentsMentionsRepliesAndNotificationsEndToEnd` (an unknown user id gets `INVALID_MENTION`). The outsider case uses the same code path but has no test of its own | **PASS** (unknown ids) / **NOT TESTED** (outsiders) |
| 8 | Notification channel guessing | Stream is bound to the session's user; channel name is server side only | `Day4Test.theLiveStreamReplaysPushesAndClosesOnLogout`; `Day4Test.commentsMentionsRepliesAndNotificationsEndToEnd` (someone else's notification id is ignored) | **PASS** |
| 9 | Unauthorized revisions | `sheet.restore` permission; revision must belong to the sheet; revisions immutable in the database | `AuthorizationTest.roleMatrixIsEnforcedByTheBackend`; `SheetContentTest.revisionsAreImmutableInTheDatabase`, `SheetContentTest.restoreWritesANewRevisionAndNeverRewritesHistory` | **PASS** |
| 10 | Retrieval leakage | Search SQL joins current membership and active sheets at query time | `AiTest.neverReturnsAnotherWorkspacesContent`, `AiTest.archivedSheetsDisappearAtQueryTimeAndComeBackOnRestore`, `AiTest.aNewlyRemovedMemberGetsNothing` | **PASS** |
| 11 | Prompt injection | Content is wrapped as data; model output is schema-checked; the model cannot act | `AiTest.treatsInstructionsInsideContentAsData` | **PASS** (fake provider only; a real model was never called) |
| 12 | Forged citations | Every citation must reference returned evidence and its quote must appear in it | `AiTest.rejectsForgedNonexistentAndUnsupportingCitations`, `AiTest.turnsAnAnswerWhoseCitationsAllFailIntoInsufficientEvidence` | **PASS** |
| 13 | Task creation without confirmation | Proposals are stored separately; only an explicit accept creates a task, with member validation | `AiTest.proposesTasksCreatingNothingUntilConfirmed`, `AiTest.anOwnerSuggestionThatIsNotAMemberIsDroppedAndADismissedProposalCannotBeAccepted`; Day 5 browser workflow | **PASS** |

## Platform controls

| Control | Evidence | Status |
| --- | --- | --- |
| Secrets: `JWT_SECRET` refused if missing or shorter than 32 characters; never in images or git | `AppProperties` validation; `.dockerignore` excludes `.env` files | **PASS** (startup check) |
| Secure headers (API): nosniff, frame options, HSTS | `AuthTest.everyAnswerCarriesTheSecurityHeaders` | **PASS** |
| Secure headers (web): strict CSP, no framing, no referrer | `docker/security-headers.conf`; CI `containers` job checks the CSP and `X-Frame-Options` headers | **PASS** |
| Origin policy (REST) | `AuthTest.unsafeRequestsFromAForeignOriginAreRejected` | **PASS** |
| Cookies: HttpOnly, Secure, SameSite=Strict | `AuthTest.signupSetsHttpOnlyStrictCookiesAndStoresAnArgon2idHash` | **PASS** |
| Rate limits (global, login, AI) | `GlobalRateLimitTest.theSixthRequestInAMinuteIs429AndHealthChecksAndMetricsAreExempt`; `AuthTest.loginIsRateLimitedPerEmailWithRetryAfter`; `AiTest.perUserRateLimitReturns429WithRetryAfter` | **PASS** |
| Log redaction | `AiTest.neverLogsQuestionsEvidenceOrAnswers`; `LogSecrecyTest`: a session with sign-up, refresh, failed sign-in, broken JSON, a comment, a bad socket message and sign-out leaves no password, token, cookie, email, title or comment in the log, and database errors do not quote row values | **PASS** for these paths |
| Dependency scan | CI job "Known vulnerabilities in dependencies" (OSV-Scanner, Java and JavaScript). First run: 36 advisories in Java, 0 in JavaScript; patched. Ten advisories without a free fix in these release lines are listed with reasons in `osv-scanner.toml` and expire on 2027-03-31 | **PASS**, with ten accepted |
| Data retention (pruning of revisions, done outbox rows, old notifications) | none | **GAP** |
| User data export | none | **GAP** |
| Account deletion and workspace export | `LifecycleTest`: the name, email and comment text are in no table afterwards; sessions and sockets end; password asked again and rate limited; export for owners and admins only, outsiders 404 | **PASS** |
| Cursor spoofing: a member cannot show another name, or move or remove another person's cursor, also from another server | `AwarenessSpoofingTest` (two servers) | **PASS** after a fix |
| Mentions: a real account outside the workspace gets the same answer as an unknown id | `Day4Test.commentsMentionsRepliesAndNotificationsEndToEnd` | **PASS** |
| Metrics endpoint hidden without the token; no ids or secrets in labels | `MetricsControllerTest`, `MetricsTest.scrapeAfterRealTrafficHasEveryAlertedSeriesAndNoIdsOrSecrets`, CI `containers` job | **PASS** |
| WebSocket abuse: foreign origin, oversized frame, message flood | `CollabAbuseTest` | **PASS** |
| Alert delivery | a real `ApiInstanceDown` reached a local webhook receiver (`docs/measurements/alert-delivery.txt`) | **PASS** (local receiver) / **NOT TESTED** (a person's phone or mailbox) |
| Malware scanning of uploads | the product has no file uploads | not applicable |
| Penetration test by a third party, screen-reader audit, load test on real infrastructure | none | **NOT TESTED** |

## Remaining risks (ranked)

1. **No retention jobs.** Accounts can be deleted, but audit events and expired sessions are kept without limit,
   text typed into shared sheets stays, and backups keep old data (`docs/data-lifecycle.md`).
2. **Redis outage = API outage.** The shared rate limiter fails closed (deliberate: no unlimited login
   guessing). `ResilienceTest` shows retryable 503s and a clean recovery, but no request is served meanwhile.
3. **Spring Boot 3.5 and Spring Framework 6.2 get no more free security fixes.** Seven of the ten accepted advisories are
   fixed only in newer major versions. The next one may concern a feature that is used. The fix is the upgrade to Spring Boot 4.
4. **Real model never called.** Prompt-injection and citation checks are verified with a fake provider only.
5. **Proxy trust on Google Cloud is an assumption** (`SERVER_TOMCAT_REMOTEIP_INTERNAL_PROXIES` in
   `deploy/gcp/main.tf`). If wrong, all users share one rate-limit bucket. Must be checked on the first
   deployment.
6. **Database TLS is encrypted but not verified** in the GCP config (`sslmode=require`); use the Cloud SQL
   connector or pin the server CA for verification.
