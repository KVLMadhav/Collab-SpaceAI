# Claim audit (2026-12-25)

Every line of `docs/portfolio-claims.md` was compared with the test or file it names. A claim is **kept** when
the test exists, asserts what the claim says, and passed in the baseline run of the same day (217 Java tests,
78 JavaScript tests).

| Claim | Checked against | Result |
| --- | --- | --- |
| Five sheet types, history, restore, links, comments | `SheetCatalogTest`, `SheetContentTest`, `Day4Test` | kept |
| Live co-editing, offline edits, reconnect, restore epochs | `Day3Test`, `CollabDocTest`, `YDocDifferentialTest`; offline and reconnect only in the CI Day 3 browser workflow | kept |
| Same 404 for real and guessed ids on REST, WebSocket, comments, AI | `AuthorizationTest`, `Day3Test`, `Day4Test`, `AiTest` | kept |
| Session security | `AuthTest`, `PasswordHasherTest`, `Day4Test` | kept |
| Outbox: idempotent, retrying, dead letters | `Day4Test` | kept |
| Permission-filtered search, verified citations | `AiTest`, `AiEvalTest` | kept, always with "fake provider" |
| 16 alert rules | `grep -c 'alert:' deploy/observability/alerts.yml` = 16 | kept |
| Crash recovery "repeated SIGKILL" | the test ran 3 rounds | **changed**: now 10 rounds, 3 of 3 runs passed |
| PostgreSQL and Redis outages | `ResilienceTest` | kept |
| Two instances converge | `MultiInstanceTest` | kept, on one machine |
| 1000 WebSockets, p50 13 to 20 ms, p95 104 to 204 ms | `docs/measurements/day7-java-realtime.json`, run `1000_sockets_10_generators` | kept; one generator alone measured p95 818 ms, so always name the 10 load processes |
| REST p95 28, 14 and 35 ms, 251 sheets indexed in 16 s | `docs/measurements/day7-java-bench.json` | kept |

## Documents that contradicted the tests

- `docs/threat-model.md` still said that foreign Origin, frame size, floods and a Redis outage were untested.
  `CollabAbuseTest` and `ResilienceTest` cover them. Corrected.
- `docs/deployment.md` said there is no two-instance test. `MultiInstanceTest` exists. Corrected.
- `deploy/observability/alerts.yml` quoted "under 10 ms" for small reads. The saved file says p95 28 to 29 ms. Corrected.
- `README.md` listed three roles (there are five) and two finished items in its roadmap. Corrected.

## Claims that had no proof on the first pass

| Claim | What the new test or scan showed | Now |
| --- | --- | --- |
| Cursor spoofing is prevented | Names were safe. **False across two servers:** a member could move or remove another person's cursor there | fixed, `AwarenessSpoofingTest` |
| Mentions cannot reveal outsiders | True | `Day4Test` |
| Logs never contain secrets | No password, token or cookie found. **Database errors quoted row values**, for example an email address | fixed, `LogSecrecyTest`; say "tested for the main paths" |
| No known vulnerable dependencies | **False:** 36 advisories in the Java libraries, none in JavaScript | patched and scanned in CI; ten advisories remain, for features that are not used |

Do not say "no known vulnerabilities". Say "scanned in CI; the open advisories are listed with reasons".
