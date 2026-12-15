# Instructions for coding agents

- The stack is a Java 21 / Spring Boot backend (backend-java) and a JavaScript (React + Vite) web app (apps/web,
  packages/shared). No TypeScript: write `.js`, `.jsx` or `.mjs` on the web side.
- Work one milestone at a time (see docs/implementation-plan.md). Each day ends with docs/day-N-report.md.
- Report results as PASS (command ran and passed), FAIL (ran and failed) or NOT TESTED (did not run). Never claim more.
- Never edit an existing file in backend-java/src/main/resources/db/migration. Add a new numbered file; Flyway
  rejects edited migrations (checksum mismatch).
- All authorization goes through backend-java/src/main/java/com/collabspace/workspace/Policy.java `authorize()`.
  Every query inside a workspace must filter by workspace_id. Outsiders get 404, never 403.
- Never log or store passwords, tokens, cookies or authorization headers. Audit metadata is sanitized; keep it that way.
- Before finishing: `pnpm format:check && pnpm lint && pnpm test && pnpm build`, then `pnpm test:java` (needs Docker
  for Testcontainers, or the `CSA_TEST_JDBC_URL` and `CSA_TEST_REDIS_URL` variables, see backend-java/README.md).
