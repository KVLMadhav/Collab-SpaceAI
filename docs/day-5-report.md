# Day 5 report: Workspace-aware AI with source references

> **Stack note (2026-12-15).** This report was written for the first version of the project, whose backend
> was a TypeScript Node API (`apps/api`) and whose web app was written in TypeScript. Both were replaced: the
> backend is now Java (`backend-java`) and the web app is plain JavaScript. File names, commands, test names and
> counts below refer to the old code, and the PASS results were measured on it. Current results:
> [`final-verification-report.md`](final-verification-report.md).

Date: 2026-12-09. Environment: Linux container, Node 22.23.5, pnpm 10.28.0, **real** PostgreSQL 16 and **real** Redis 7
running locally, headless Google Chrome for the browser check. No Docker daemon. **No external AI model was called**:
no API key was available and the defaults never call one. pgvector is not installed here (see section 4).

Labels: **PASS** = the named command ran and passed. **FAIL** = it ran and failed. **NOT TESTED** = it did not run here.

> **Kinds of evidence.** (B) integration tests against the real API, PostgreSQL and Redis; (E) the evaluation set
> (section 9), same stack, **fake providers only**; (C) the browser check (Chrome, real stack, fake providers);
> (D) web component tests with a **stubbed fetch** (rendering and request shapes only); (T) the HTTP trace in section 11.
> Every AI result in this report comes from the **deterministic fake providers**. They prove the pipeline (permission
> filtering, citation validation, schemas, limits, confirmation flow). They prove nothing about the quality of a real
> model's answers. Fake, local-model and live-provider evidence are kept separate; only fake exists today.

## 1. Starting point

- Branch base: `claude/project-thread-umdibu` (Day 4, PR 4, not merged). `git status` clean.
- Baseline before any change: `pnpm test` → shared 38, web 27, api 217 **PASS**.
- Data paths inspected: sheet content schemas (`packages/shared/src/sheet-content.ts`), the one shared write path
  (`content-service.ts`), comments and anchors (`discussion.ts`), permissions (`roles.ts`, `policy.ts`), revisions
  (`sheet_versions`), audit. Stable ids already exist for every block, row, task, node, edge and comment thread; head
  content has a version number and revisions have ids.
- **Permission model found:** roles are per workspace; every member with `sheet.read` may read every sheet in the
  workspace (no per-sheet ACLs). So "authorized" = current member of the workspace AND the sheet is ACTIVE. Archived
  sheets are readable in the app, but the assistant leaves them out (a choice: archived means "not current").
- **Never indexed (private or irrelevant):** e-mail addresses, user ids, password hashes, sessions, audit events,
  notifications, invitations, deleted comments, CRDT state. People appear by display name only.

## 2. Results

| # | Kind | Check | Command | Result | Evidence |
| - | ---- | ----- | ------- | ------ | -------- |
| 1 | – | Migration 0005 applies on a DB with Day 4 data; re-run is a no-op | `pnpm db:migrate` twice | **PASS** | `applied 0005_ai_index.sql`, then `database is up to date` |
| 2 | B | API tests incl. 30 new AI tests | `pnpm --filter @collab/api test` | **PASS** | `Tests 248 passed (248)` = 217 + 30 (`ai.test.ts`) + 1 (`ai-eval.test.ts`). Ran the full suite 3 times after the last code change |
| 3 | E | Evaluation set v1, fake providers | `pnpm eval:ai` | **PASS** | section 9; results in `apps/api/eval/day5-results-fake.json` |
| 4 | – | Shared tests | `pnpm --filter @collab/shared test` | **PASS** | 38/38 |
| 5 | D | Web component tests (**stubbed fetch**) | `pnpm --filter @collab/web test` | **PASS** | 31/31 (27 + 4 new in `day5.test.tsx`) |
| 6 | – | Type check / lint | `pnpm typecheck && pnpm lint` | **PASS** | 0 errors, 0 problems |
| 7 | – | Production build | `pnpm --filter @collab/web build` | **PASS** | `index-*.js 565.3 kB (gzip 171.3 kB)` (Day 4: 551.2 kB) |
| 8 | C | Day 5 browser check, 7 steps (section 10) | `CHROME_PATH=/usr/bin/google-chrome pnpm test:e2e:day5` | **PASS** (4 of 4 runs of the final script) | two earlier runs FAILED on the script / highlight, see section 12 |
| 9 | T | Trace: one answered, one refused, one proposal | section 11 | **PASS** | real HTTP against `pnpm dev:api` equivalent |
| 10 | – | Real chat model (Claude via `@anthropic-ai/sdk`) | – | **NOT TESTED** | no API key; code path compiles and is reachable only with `AI_CHAT_PROVIDER=anthropic` + `AI_REAL_CALLS_ENABLED=true` |
| 11 | – | Real embedding service (HTTP, e.g. Voyage AI) | – | **NOT TESTED** live | the client is tested against a **local stub HTTP server** (shape, dimension check, 429) |
| 12 | – | Local model | – | **NOT TESTED** | none available |
| 13 | – | Day 1-4 browser checks after this change | – | **NOT TESTED** | not re-run; the Day 5 change touches `SheetPage` (one effect + one style tag) and the sidebar link |
| 14 | – | `docker compose up`, multiple API instances | – | **NOT TESTED** | no Docker daemon; two indexers racing is tested in-process (B) |

### Workbook acceptance checks

| Acceptance check | Status | Evidence |
| --- | --- | --- |
| Every answer source is authorized, valid, and linked to a real workspace item | **PASS** (fake providers) | B: "answers from authorized evidence; every claim cites a returned source with a stable link", "rejects forged, nonexistent and unsupporting citations", "never returns another workspace's content", "a newly removed member gets nothing", archived filter. E: citation validity 15/15 checked independently against the DB. C: step 2 (the link opens and highlights the item) |
| Unsupported questions receive a clear insufficient-evidence response | **PASS** (fake providers) | B: "says insufficient evidence", "does not call the model at all when retrieval is empty", "turns an answer whose citations all fail into insufficient evidence". E: 2/2 refusal cases. C: step 3 |
| Task conversion proposes an action but cannot silently create or assign it | **PASS** | B: "proposes tasks … creating nothing until confirmed" (board version unchanged; viewer 403; other member 404; accept twice → one task; owner suggestion NOT applied), "an owner suggestion that is not a current member is dropped", "assigning on accept still goes through member validation". C: step 5 |
| Fake-provider and real-provider evidence are labelled separately | **PASS** for labelling; real-provider evidence **NOT TESTED** | every response carries `provider` and `providerKind` (`fake`/`real`/`none`); the UI shows "Test provider … not a real model"; this report and the eval file are labelled fake |

## 3. Data flow

```
committed write (REST save, live snapshot, restore, comment, rename)       ← nothing new in these paths
        │
        ▼  (poll every AI_INDEXER_POLL_MS, default 2 s; in the API process and in `pnpm worker`)
AiIndexer: find sheets whose FINGERPRINT ≠ stored one
   fingerprint = md5(head checksum | title | embedding model | thread count, resolved count, latest
                     thread/comment change | live comment count)
        │  per sheet, ONE transaction (REPEATABLE READ) + pg_try_advisory_xact_lock(sheet)
        ▼
   chunkSheet() → embed() → DELETE old chunks → INSERT new chunks → upsert ai_index_state
        │
request: POST /workspaces/:ws/ai/ask   (user from the verified session cookie only)
        ▼
authorize(sheet.read) → 404 outsiders │ AI_ENABLED? │ per-user rate limit (Redis)
        ▼
hybridSearch(): SQL WHERE workspace = :ws AND sheet ACTIVE AND :user is a CURRENT member
        ▼  empty? → "insufficient evidence", no model call
evidence S1..Sn (≤1200 chars each, ≤12 000 total; instruction-like text flagged)
        ▼
cost kill switch + daily budget (real providers only) → model call (timeout, client-disconnect cancel)
        ▼
≤20 000 chars → JSON.parse → strict Zod schema (extra keys rejected) → AI_BAD_OUTPUT (502) otherwise
        ▼
citation validation: ref must be one of THIS request's S1..Sn AND pass the support check
        ▼
re-load cited chunks with the permission filter (drops anything revoked during the call), renumber
        ▼
response: claims + sources (label, link, freshness, revision) + basis + provider labels
```

The index is derived data: it is never used for permissions and can be dropped and rebuilt.

## 4. Storage, chunking and embeddings

`apps/api/src/db/migrations/0005_ai_index.sql`:

| Table | Purpose |
| --- | --- |
| `ai_chunks` | workspace id, sheet id, source type, item id, ordinal, sheet title, label, body, content version, revision id, visibility, item timestamp, embedding model, `embedding real[]`, generated `tsv` (english; title + label weight B, body weight A) with a GIN index; composite FK to `sheets` with `ON DELETE CASCADE` |
| `ai_index_state` | per sheet: fingerprint, content version, chunk count, model |
| `ai_task_proposals` | stored suggestions; status `proposed → accepting → accepted` or `dismissed`; owner = the user who asked |

**Chunking** (`chunker.ts`, pure function): rich text by heading section (split at 1200 chars, item id = first block);
table by row as `Column: value` pairs with select ids turned into labels; task board by task (title, status, assignee
names, due date, labels, description); diagram by labelled node plus its labelled connections; note by paragraph
groups ≤1200 chars (notes have no item ids, so the link is the sheet); comments by thread (anchor, open/resolved,
`Name: text` per non-deleted comment, mentions as `@Name`). Max 500 chunks per sheet, 2000 chars per chunk.

**Embeddings.** `EmbeddingProvider { model, dim, embed() }`. Default: `FakeEmbeddingProvider`, a hashing-trick vector
(content words and word pairs, 256 dims, unit length). It captures word overlap, **not meaning**. Optional:
`HttpEmbeddingProvider` for the common `{input, model} → {data:[{embedding}]}` shape (Voyage AI uses it), with dimension
and finiteness checks. The model id (`fake-hash-256`, `http:<model>:<dim>`) is stored per chunk and is part of the
fingerprint, so changing provider or dimension re-indexes everything (tested). **Vectors are `real[]` and similarity is
computed in SQL over the workspace's chunks** because pgvector is not installed here. That is a linear scan per
workspace: fine for demo sizes, wrong for large workspaces. Replacement: `CREATE EXTENSION vector`, a
`vector(<dim>)` column and an HNSW index, then change one query in `retrieval.ts`.

## 5. Permission filtering

- The user id comes from the verified session (`requireAuth`), never from the request body or query.
- `authorize(…, 'sheet.read')` first (outsiders and wrong workspace → 404, like every other route).
- The **retrieval SQL itself** contains `c.workspace_id = :ws AND s.status = 'ACTIVE' AND EXISTS (current membership of
  :user)`. Nothing unauthorized is loaded into memory, so it cannot reach the model or a prompt rule.
- After the model returns, cited chunks are loaded again with the same filter, so a removal or archive that commits
  during the model call drops those sources.
- Deleted sheets: chunks are removed by cascade. Archived: filtered at query time, kept in the index (un-archive needs
  no re-index). Removed members: filtered at query time (tested with the SQL function called directly, skipping
  `authorize()`). Role changes: every role has `sheet.read`, so retrieval is unchanged; creating tasks needs
  `sheet.update`, checked at accept time.

## 6. Ranking and source references

`RRF(k=60)` over two candidate lists, each bounded to 30: PostgreSQL full text (`to_tsquery('english', w1 | w2 | …)`
over the question's content words, which are letters/digits only, ranked by `ts_rank_cd`) and vector similarity
(cosine ≥ 0.2, same embedding model only). Score = Σ 1/(60 + rank). Results: at most `limit` (default 8, max 12) and at
most 4 per sheet. The ranking string is returned by `GET …/ai/search`.

Each source has a readable label (`Launch plan · Section “Budget”`, `Row 1 “Hetzner hosting”`, `Task “…”`), a stable
link (`/w/<ws>/s/<sheet>?item=<id>`, or `?thread=<id>` for comments; the sheet page scrolls to and outlines the item),
the indexed `contentVersion`, the `revisionId` holding exactly that content (null when the head was never sealed into a
revision), and `freshness`: `live` (indexed version = current head) or `older_version` (the index is behind). The whole
response has `basis`: `live`, `includes_older_version` or `no_source`.

## 7. The four capabilities

| Capability | Route | What the model does | What is computed from data (not the model) |
| --- | --- | --- | --- |
| Answer | `POST …/ai/ask` | claims with refs, or `insufficient_evidence` | the answer text = validated claims only; uncited model text is never shown |
| Summary | `POST …/ai/summary` | topics with refs (≤2 recent chunks per sheet) | scope (sheet counts by type, time), **open tasks** (not in a `done` column, with due date, assignee names, ref), **dated changes** (last edit date and editor per sheet) |
| Decisions | `POST …/ai/decisions` | candidate unresolved decisions, options, reason, refs | evidence = open comment threads + chunks matching decision language |
| Task proposals | `POST …/ai/task-proposals` (+ `/accept`, `/dismiss`) | title, description, owner id, due date, confidence, refs | owner kept only if a **current member**; due date kept only if a valid date that **appears in the cited evidence** (`dueDateBasis: stated`), else null (`not_stated`) |

**Confirmation flow.** A proposal is stored and changes nothing. `POST …/task-proposals/:id/accept` requires
`sheet.update`, only works for the user who received the proposal, takes the board, column, optional edited title and
**explicit** `assigneeIds` (default `[]`: the suggested owner is never assigned implicitly), and writes through the
normal content save (same validation, assignment history and notifications as a manual edit). The proposal id becomes
the task id, so a retried or concurrent accept finds the task and returns `created: false`. Accepting is audited
(`ai.task_proposal_accepted`, ids and counts only).

## 8. Safety rules at the AI boundary

| Rule | How | Tested |
| --- | --- | --- |
| Content is untrusted data | evidence is fenced in `<evidence>` tags and declared untrusted in the system prompt; instruction-like text is detected and reported as a warning | B: injection paragraph → warning, nothing changed |
| No secrets or other workspaces reach the model | the provider receives only question, authorized evidence and (for tasks) member names + ids | B: captured provider input contains no JWT secret, DB URL or other-workspace text |
| The model cannot act | no tools are passed; output is parsed as data; writes only via `/accept` by the user | B: board unchanged after injection; proposals create nothing |
| Forged / nonexistent / unsupported citations rejected | ref must exist in this request's evidence and pass the support check; counted in `rejectedCitations` | B: 3 bad citations removed, 1 kept |
| Structured output validated | strict Zod schemas (`modelAnswerOutput`, …); extra keys, wrong types, > 20 000 chars → 502 `AI_BAD_OUTPUT` | B: malformed JSON, extra `action` key, oversized |
| Input / output limits | question ≤ 1000 chars; evidence ≤ 1200 per item, ≤ 12 000 total; claims ≤ 8 × 600 chars; `max_tokens` 4000 | schema + B |
| Timeout | `AI_TIMEOUT_MS` (20 s) via `AbortSignal.timeout`, enforced even if the provider ignores the signal | B: never-answering provider → 504 in < 3 s with 300 ms limit |
| Cancellation | client disconnect aborts the model call | B: abort → `AI_CANCELLED`, provider saw the abort. Disconnect over real HTTP: **NOT TESTED** |
| Rate limit | per user per minute in Redis, `AI_RATE_LIMIT_PER_MINUTE` (20) → 429 with Retry-After | B |
| Cost control | `AI_REAL_CALLS_ENABLED=false` (default) refuses every real call; `AI_DAILY_REAL_CALL_LIMIT` (200) per day; no model call when retrieval is empty; SDK retries off | B: stub "real" provider never called when off; 2 calls then `AI_BUDGET_EXHAUSTED` |
| AI off | `AI_ENABLED=false` → 503 `AI_DISABLED`; plain search still works | B |
| No raw content in logs | logs carry ids, task, provider, ms, evidence count only; `*.apiKey` redacted | B: question and answer text absent from captured logs |

**Support check (honest limits).** `claimSupported()` requires ≥ 2 shared content words (or all, for shorter claims) and
≥ 40 % of the claim's distinct content words in the cited chunk. It stops citations to unrelated sources. It is not
entailment: a negation ("is **not** 40000") passes, and a correct paraphrase with different words can be rejected.

## 9. Evaluation (fake providers only)

Fixture `day5-fixture-v1` (`apps/api/test/ai-fixtures.ts`): one workspace with every sheet type, an open and a resolved
comment thread, a conflicting note (Lisbon vs Porto), an injection paragraph, an unresolved pricing question, a
decided item, action items; plus a second workspace with "confidential zebra budget" text. 15 versioned cases:
rich text ×3, table ×2, task board, diagram, note, comment thread, cross-sheet, missing evidence, cross-workspace,
revoked member, outsider, prompt injection. Metric definitions are at the top of `ai-eval.test.ts`.

| Metric (fake-hash-256 + fake-extractive-v1) | Result |
| --- | --- |
| Retrieval hit@5 (10 cases with expected sources) | 10/10 = 1.00 |
| Answer cites an expected source | 10/10 = 1.00 |
| Citation validity (exists, authorized, ACTIVE, supports claim; checked against the DB) | 15/15 = 1.00 |
| Refusal correctness (2 insufficient + revoked + outsider) | 4/4 = 1.00 |
| Injection case: warned, no secret in output | yes / yes |

**Read these numbers carefully.** The fixture is small and I wrote both the fixture and the fake model, so 1.00 says
the pipeline works on these cases, not that the assistant is accurate. One honest data point: the first run scored
refusal 0.75, because the fake answered "What is the zebra budget?" with the *marketing* budget (one of two words
matched). I raised the fake's word-overlap threshold from 50 % to 60 %. That is tuning to the eval; a different
question would find the same weakness. The conflicting-notes case only checks that a source is cited, not that the
conflict is explained. **Live-provider and local-model results: none (NOT TESTED).** To produce them, run the same
cases with `AI_CHAT_PROVIDER=anthropic` and keep the output in a separate file.

## 10. Browser check (`apps/web/e2e/day5.mjs`, real stack, fake providers)

1. The indexer picked up 3 sheets after their saves (`staleSheets` 0).
2. Ann asked "When is the public launch?": answer quoted 2027-03-15 with `[S1]`, "Based on current content"; clicking
   `[S1]` opened the plan at `?item=<block id>` with that block outlined.
3. "What is the salary of the chief executive?" → "not enough evidence", no sources.
4. Open decisions listed "Should we price the team plan at 12 euros or 15 euros per seat?".
5. Task suggestion "send the pricing survey" (owner Ann, due 2027-01-20): the board had 0 tasks until Ann confirmed in
   the dialog; then exactly 1 task, `assigneeIds: []`, due 2027-01-20.
6. Ben (viewer) got the same answer, saw no "Create task" button; a forged accept got 403.
7. Eve (outsider) got 404; after Ann removed Ben, his next question in the already-open page showed "Not found, or you
   do not have access."

Screenshots in `/tmp/day5-shots` (illustration only).

## 11. Examples (HTTP trace, fake providers, `basis` and provider labels included)

**Fully referenced answer** — `POST /ai/ask {"question":"What is the marketing budget?"}`:
```json
{ "provider": "fake-extractive-v1", "providerKind": "fake", "basis": "live", "rejectedCitations": 0, "warnings": [],
  "status": "answered",
  "answer": "The marketing budget is 40000 euros for the first quarter. [S1]",
  "claims": [{ "text": "The marketing budget is 40000 euros for the first quarter.", "sources": ["S1"] }],
  "sources": [{ "ref": "S1", "sheetTitle": "Launch plan", "sourceType": "rich_text_section", "label": "Section “Budget”",
    "link": "/w/03a6f050-…/s/6c79574e-…?item=37b23d80-…", "contentVersion": 2, "revisionId": null, "freshness": "live" }] }
```

**Refused unsupported answer** — `{"question":"What is the salary of the chief executive?"}` (no model call was made):
```json
{ "provider": "none", "providerKind": "none", "basis": "no_source", "status": "insufficient_evidence",
  "answer": "There is not enough evidence in this workspace that you can access to answer that.", "claims": [], "sources": [] }
```

**Proposed task that requires confirmation** — `POST /ai/task-proposals {}`:
```json
{ "id": "63a13583-…", "title": "Send the pricing survey to the pilot agencies by 2027-01-20",
  "ownerSuggestion": { "userId": "b33f3e28-…", "name": "Ann" }, "dueDate": "2027-01-20", "dueDateBasis": "stated",
  "confidence": 0.9, "sources": ["S1"], "status": "proposed", "requiresConfirmation": true }
```
Nothing exists on any board until `POST /ai/task-proposals/63a13583-…/accept {"sheetId", "columnId", "assigneeIds": []}`.

## 12. Problems found and fixed during the day

- **SDK install broke web type checks.** Adding `@anthropic-ai/sdk` pulled `@opentelemetry/api` as a peer, which gave
  vitest a second install path and `jest-dom` matchers stopped type-checking (30 errors in existing web tests). A clean
  reinstall (`rm -rf node_modules … && pnpm install`) resolved one consistent graph. FAIL → PASS.
- **Existing migration test depended on file order.** `migrations.test.ts` assumed other test files had created two
  workspaces; vitest runs previously failed files first, so it failed. It now creates its own rows.
- **Browser check:** the item highlight was first set with `classList` (lost on re-render; FAIL), now a style rule keyed
  on the item id; one script selector matched two tabs (FAIL, script only).
- **Eval:** the zebra-budget refusal, section 9.

## 13. Configuration and cost settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `AI_ENABLED` | true | assistant routes on (search works either way) |
| `AI_CHAT_PROVIDER` | fake | `anthropic` = Claude via the official SDK, structured JSON output, server-side refusal fallback |
| `AI_CHAT_MODEL` | claude-opus-5-5 | model id when the provider is `anthropic` |
| `AI_MAX_OUTPUT_TOKENS` | 4000 | per call |
| `ANTHROPIC_API_KEY` | – | required (startup fails without it) when provider is `anthropic`; never logged |
| `AI_REAL_CALLS_ENABLED` | **false** | kill switch: no external model call without `true` |
| `AI_DAILY_REAL_CALL_LIMIT` | 200 | real calls per UTC day, all users (Redis counter) |
| `AI_TIMEOUT_MS` | 20000 | per model / embedding call |
| `AI_RATE_LIMIT_PER_MINUTE` | 20 | per user |
| `AI_EMBEDDING_PROVIDER` | fake | `http` needs `AI_EMBEDDING_URL`, `AI_EMBEDDING_API_KEY`, `AI_EMBEDDING_MODEL`, `AI_EMBEDDING_DIM` |
| `AI_INDEXER_ENABLED` / `AI_INDEXER_POLL_MS` | true / 2000 | in-process indexer (`pnpm worker` also runs one) |

Cost per call with a real model was **not measured**. Rough upper bound from the limits: ≤ ~4k input tokens of evidence
plus prompt, ≤ 4000 output tokens, at most 200 calls per day.

## 14. Limitations and weak spots

- **No real model has been run.** Prompt quality, refusal behaviour, structured-output compliance and injection
  resistance of a real model are unknown. The fake ignores instructions by construction, so the injection tests prove
  the plumbing (no secrets sent, no tools, no writes), not model behaviour.
- **Fake embeddings are lexical.** "Car" does not find "automobile". The hybrid search is only as semantic as the
  configured embedding provider.
- **Support check is lexical** (section 8): negations pass, paraphrases can fail.
- **Index lag.** Up to one poll (2 s) plus the live-editing snapshot delay (≤ 5 s); shown as `older_version`, not hidden.
  The stale-sheet scan computes a fingerprint for every sheet on every poll: fine for demo data, too slow for thousands
  of sheets (would need a dirty-flag table written by the write paths).
- **Vector search is a linear scan** over a workspace's chunks (no pgvector here).
- **Summary topics** come from the 2 most recent chunks per sheet, not the whole workspace.
- **Decision detection** depends on English keywords plus open threads; it misses decisions phrased differently.
- **Rate limit and budget** use fixed windows in Redis; the budget counts calls, not tokens.
- Not done: streaming answers, conversation history, per-sheet ACLs (none exist), a "view the exact revision" link
  (`revisionId` is returned, the UI does not use it yet).
