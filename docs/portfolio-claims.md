# Portfolio claims

What can honestly be said about this project, with the evidence behind each claim. Use the wording in the
first two sections as written; do not upgrade "local" to "production" or "tested" to "proven".

Stack: Java 21 / Spring Boot 3.5 backend (`backend-java`), React 19 + Vite web app in plain JavaScript
(`apps/web`, `packages/shared`), PostgreSQL 16, Redis 7.

## 1. Verified implementation (code exists and an automated check passes)

| Claim | Evidence |
| --- | --- |
| Built a collaborative workspace with five sheet types (rich text, table, task board, diagram, note), version history with restore, links and comments | `mvn verify` in `backend-java` (201 tests against real PostgreSQL and Redis), `pnpm test` (78 web and shared tests), CI browser workflows |
| Real-time co-editing with Yjs CRDTs over authenticated WebSockets, served by a Java implementation of the Yjs update format, with offline edits, reconnect and restore epochs | `Day3Test`, `CollabDocTest` (Java output checked against recorded `yjs` output), CI Day 3 browser workflow |
| Workspace isolation in one authorization layer; outsiders get the same 404 for real and guessed ids, across REST, WebSocket, comments and AI search | `AuthorizationTest`, `Day3Test`, `Day4Test`, `AiTest` |
| Session security: Argon2id, HttpOnly/Secure/SameSite=Strict cookies, refresh-token rotation with reuse detection, logout that ends live notification streams | `AuthTest`, `PasswordHasherTest`, `Day4Test` |
| Notifications through a transactional outbox with idempotent, retrying workers and dead letters | `Day4Test` |
| Permission-filtered hybrid search and an assistant whose citations are verified against the evidence; task suggestions are never created without confirmation | `AiTest`, `AiEvalTest`, CI Day 5 browser workflow (fake provider) |
| Strict Content-Security-Policy on the web app | `docker/security-headers.conf`; checked by the CI `containers` job |
| WCAG 2.2 AA automated checks with axe-core on the main two-user workflow | CI Day 6 browser workflow |
| CI with lint and format checks, JavaScript tests and build, Java tests against real PostgreSQL/Redis, browser workflows against the Java backend, container start and Terraform validation | `.github/workflows/ci.yml` |

## 2. Local measurements

A small WebSocket load run against the Java API on one shared cloud container (3 rooms, 4 clients each,
8 seconds): 540 of 540 expected deliveries, p95 delivery latency 16 ms, all rooms converged and stored
snapshots matched. This is a correctness check under light load, not a capacity figure. No larger load test
or REST benchmark has been run against the Java backend.

## 3. Proposed work (designed or configured, NOT done)

- Deployment to Google Cloud Run with Cloud SQL, Memorystore, Secret Manager and a TLS load balancer:
  Terraform is written and `terraform validate` runs in CI; **it has never been applied**.
- Horizontal scaling: instances relay through Redis pub/sub in code; no test runs two Java instances yet.
- Metrics and alerting (Micrometer + Prometheus), fault-injection and crash-recovery tests for the Java
  backend, load tests, data retention, account deletion and export.

## 4. Claims that must NOT be made

- "Production-ready", "deployed", "in production", "used by N users", or any uptime figure. It was never deployed.
- "Scales to thousands of users" or any capacity figure.
- "AI-powered answers with Claude" as a verified feature: **no real model was ever called**; all AI evidence
  uses deterministic fake providers, and fake-provider evaluation scores say nothing about real answer quality.
  Say "designed for Claude, verified with a deterministic fake provider".
- "Secure" or "penetration tested" without qualification: tests were written by the same author as the code;
  no external review. Point to `docs/threat-model.md`, which also lists what is NOT TESTED.
- "Accessible" without qualification: no screen-reader testing was done. Say "passes automated WCAG 2.2 AA checks".
- "GDPR compliant": there is no account deletion, export or retention policy.
- "Zero data loss" or crash-recovery figures: no crash-recovery test exists for the Java backend.
- "Monitored": there are no metrics or alerts.
