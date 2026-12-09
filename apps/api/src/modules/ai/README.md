# ai module (Day 5)

Workspace-aware assistant: authorized retrieval, cited answers, summaries, unresolved decisions and
task suggestions. Details, ranking and safety rules: `docs/day-5-report.md`.

| File            | Role                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------ |
| `chunker.ts`    | Pure: sheet content + comment threads → chunks along item boundaries                             |
| `embeddings.ts` | `EmbeddingProvider`; deterministic fake (hashing) and optional HTTP provider                     |
| `indexer.ts`    | Background, idempotent indexer (fingerprint per sheet, advisory lock, one transaction per sheet) |
| `retrieval.ts`  | Hybrid search (full text + vector, RRF) with the permission filter inside the SQL                |
| `chat.ts`       | `ChatProvider`; deterministic fake and Claude (official SDK, structured output); prompt          |
| `service.ts`    | The pipeline: authorize → limits → retrieve → model → schema → citation validation → re-filter   |
| `routes.ts`     | `/api/v1/workspaces/:id/ai/*`                                                                    |

Rules: retrieval never trusts the index for permissions; the model never sees credentials,
configuration or other workspaces; model output is data and cannot write anything; a task becomes
real only through `POST .../task-proposals/:id/accept` by the person who received it.
