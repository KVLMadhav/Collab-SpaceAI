# Instructions for coding agents

- Work one milestone at a time (see docs/implementation-plan.md). Each day ends with docs/day-N-report.md.
- Report results as PASS (command ran and passed), FAIL (ran and failed) or NOT TESTED (did not run). Never claim more.
- Never edit an existing file in apps/api/src/db/migrations. Add a new numbered file; the runner rejects edited migrations.
- All authorization goes through apps/api/src/modules/workspace/policy.ts `authorize()`. Every query inside a
  workspace must filter by workspace_id. Outsiders get 404, never 403.
- Never log or store passwords, tokens, cookies or authorization headers. Audit metadata is sanitized; keep it that way.
- Before finishing: `pnpm typecheck && pnpm lint && pnpm test` (needs PostgreSQL + Redis, see README).
