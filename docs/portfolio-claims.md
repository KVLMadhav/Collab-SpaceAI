# Portfolio claims (Day 7)

What can honestly be said about this project, with the evidence behind each claim. Use the wording in the
first two sections as written; do not upgrade "local" to "production" or "tested" to "proven".

## 1. Verified implementation (code exists and an automated check passed on Day 7)

| Claim | Evidence |
| --- | --- |
| Built a collaborative workspace with five sheet types (rich text, table, task board, diagram, note), version history with restore, links and comments | `pnpm test` (342 tests), Day 1–6 browser workflows |
| Real-time co-editing with Yjs CRDTs over authenticated WebSockets, with offline edits, reconnect and restore epochs | `collab.test.ts`, `resilience.test.ts`, Day 3 and Day 6 browser tests |
| Every edit is acknowledged only after it is stored; in 10 SIGKILL crash rounds no acknowledged edit was lost | `pnpm fault:crash 10` |
| Workspace isolation enforced in one authorization layer; outsiders get the same 404 for real and guessed ids, across REST, WebSocket, comments and AI search | `authorization.test.ts`, `collab.test.ts`, `discussion.test.ts`, `ai.test.ts` |
| Session security: Argon2id, HttpOnly/Secure/SameSite=Strict cookies, refresh-token rotation with reuse detection, revocation that closes live sockets and streams | `auth.test.ts`, `collab.test.ts`, `notifications.test.ts` |
| Notifications through a transactional outbox with idempotent, retrying workers and dead letters | `notifications.test.ts` (crash before/after commit, lease takeover, backoff) |
| Permission-filtered hybrid search and an assistant whose citations are verified against the evidence; task suggestions are never created without confirmation | `ai.test.ts`, Day 5 browser test (fake provider) |
| Found and fixed a process-crashing bug (unhandled PostgreSQL pool error on connection reset) with fault injection through a TCP proxy | `resilience.test.ts`; `docs/final-verification-report.md` D1 |
| Strict Content-Security-Policy with zero violations across the full two-user browser workflow | Day 6 workflow against the containers |
| Prometheus metrics without high-cardinality labels, 15 alert rules with runbook, rules unit-tested | `security.test.ts`, `promtool check/test rules` |
| WCAG 2.2 AA automated checks: 17 views, 0 axe-core violations; scripted keyboard paths | Day 6 browser test |
| CI with static checks, tests against real PostgreSQL/Redis, browser workflows, container start, rule and Terraform validation | `.github/workflows/ci.yml` |

## 2. Local measurements (one 4-vCPU machine shared by load generator, API, PostgreSQL and Redis)

Always say "locally" and give the conditions:

- "Locally, one API process handled 500 concurrent WebSocket clients at ~970 edits/s with p99 delivery latency
  of 139 ms; at 1,000 clients it saturated (p99 1.2 s) but every room still converged with no lost updates."
- "Small REST reads: p95 under 10 ms at ~1,900 req/s; hybrid search p95 19 ms; 1,000-row table read p95 64 ms."
- "Notification delivery after a mention: p95 19 ms with the in-process worker."

Data: 50 workspaces, 251 sheets, a 1,000-row table; raw numbers in `docs/measurements/`.

## 3. Proposed scale work (designed or configured, NOT done)

- Deployment to Google Cloud Run with Cloud SQL, Memorystore, Secret Manager and a TLS load balancer:
  Terraform is written and `terraform validate` passes; **it has never been applied**.
- Horizontal scaling: multiple API instances relaying through Redis is tested locally with two instances;
  behaviour behind Google's load balancer is an assumption.
- Byte-based log compaction, data retention jobs, account deletion and export, tracing, dashboards.

## 4. Claims that must NOT be made

- "Production-ready", "deployed", "in production", "used by N users", or any uptime figure. It was never deployed.
- "Scales to thousands of users" or any capacity figure without "locally" and the machine description.
- "AI-powered answers with Claude" as a verified feature: **no real model was ever called**; all AI evidence
  uses deterministic fake providers. Say "designed for Claude, verified with a deterministic fake provider".
- "Secure" or "penetration tested" without qualification: tests were written by the same author as the code;
  no external review. Say "with automated security tests for 13 threat scenarios".
- "Accessible" without qualification: no screen-reader testing was done. Say "passes automated WCAG 2.2 AA checks".
- "GDPR compliant": there is no account deletion, export or retention policy.
- "Zero data loss": the verified claim is narrower ("no acknowledged edit was lost in 10 crash rounds"); edits
  not yet acknowledged depend on the browser tab staying open.
- That the Day 6 convergence flake is fixed: it was not reproduced, and its cause is unknown.
