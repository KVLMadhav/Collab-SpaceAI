# Architecture and flow diagrams

The backend is one Java 21 / Spring Boot application (`backend-java`, packages under
`com.collabspace`); the browser app is React + Vite in plain JavaScript (`apps/web`, `packages/shared`).
Component names are the real classes, files and tables. Diagrams are Mermaid (GitHub renders them).

## 1. Components

```mermaid
flowchart LR
  subgraph Browser
    SPA[React SPA<br/>apps/web]
    YP[CollabProvider<br/>collab/provider.js<br/>Y.Doc per open sheet]
  end
  subgraph Edge[Edge: nginx locally / Google LB in deploy/gcp]
    NG[nginx<br/>static files + strict CSP<br/>proxies /api and WebSocket]
  end
  subgraph API[backend-java: Spring Boot, one or more instances]
    ID[identity<br/>ActorResolver, TokenService]
    WS[workspace<br/>Policy.authorize]
    SH[sheets<br/>ContentService]
    CH[collab<br/>CollabHub rooms, Java Yjs]
    DI[discussion]
    NO[notification<br/>OutboxWorker, SSE streams]
    AI[ai<br/>AiIndexer, Retrieval, AiService]
    HM[health]
  end
  PG[(PostgreSQL 16)]
  RD[(Redis 7)]
  LLM[Model provider<br/>fake by default]
  SPA --> NG --> ID & WS & SH & DI & NO & AI
  YP <-- WebSocket /api/v1/collab/... --> NG <--> CH
  ID & WS & SH & CH & DI & NO & AI --> PG
  ID & CH & NO & AI --> RD
  AI -.opt-in.-> LLM
```

Every API instance runs the outbox worker and the AI indexer in-process (`OUTBOX_WORKER_ENABLED`,
`AI_INDEXER_ENABLED`); overlapping instances are safe (SKIP LOCKED leases, idempotency keys, per-sheet
advisory locks). Flyway applies the SQL migrations in `src/main/resources/db/migration` at startup.

## 2. Data model (main tables)

```mermaid
erDiagram
  users ||--o{ sessions : has
  users ||--o{ workspace_members : joins
  workspaces ||--o{ workspace_members : has
  workspaces ||--o{ sheets : contains
  workspaces ||--o{ workspace_invitations : issues
  sheets ||--|| sheet_contents : "validated head (version)"
  sheets ||--o{ sheet_versions : "immutable history"
  sheets ||--o{ sheet_links : "links to other sheets"
  sheets ||--|| sheet_crdt_documents : "epoch + compacted Yjs snapshot"
  sheet_crdt_documents ||--o{ sheet_crdt_updates : "Yjs updates since compaction"
  sheets ||--o{ comment_threads : anchors
  comment_threads ||--o{ comments : has
  comments ||--o{ comment_mentions : mentions
  sheets ||--o{ task_assignment_events : "assignment history"
  users ||--o{ notifications : receives
  outbox_events }o--|| workspaces : "business events (same transaction)"
  sheets ||--o{ ai_chunks : "search index"
  sheets ||--|| ai_index_state : fingerprint
  workspaces ||--o{ ai_task_proposals : "suggested, not created"
  workspaces ||--o{ audit_events : records
```

Every workspace-scoped table carries `workspace_id`, and foreign keys pair `(workspace_id, sheet_id)` so a row
cannot point into another workspace.

## 3. Authentication and authorization

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as API (identity)
  participant DB as PostgreSQL
  B->>A: POST /api/v1/auth/login {email, password}
  A->>A: login rate limit (Redis, per IP and per e-mail)
  A->>DB: users.password_hash (Argon2id verify)
  A->>DB: INSERT sessions (refresh token HASH)
  A-->>B: Set-Cookie csa_access (JWT, 15 min) + csa_refresh (HttpOnly, Secure, SameSite=Strict)
  B->>A: GET /api/v1/workspaces/:id/sheets (cookie)
  A->>A: ActorResolver: verify JWT, foreign Origin on unsafe method -> 403
  A->>DB: session still active? (revoked -> 401)
  A->>DB: Policy.authorize(user, workspace, sheet.read) -> role or 404
  A->>DB: query filtered by workspace_id
  A-->>B: 200 JSON
  B->>A: POST /api/v1/auth/refresh
  A->>DB: rotate refresh token; reuse of an old one revokes the whole session
```

## 4. Collaboration update (one edit)

```mermaid
sequenceDiagram
  participant A as Browser A (Y.Doc)
  participant H as CollabHub Room (instance 1)
  participant DB as PostgreSQL
  participant R as Redis pub/sub
  participant H2 as Room (instance 2)
  participant B as Browser B
  A->>H: sync update (binary, size + rate limited)
  H->>H: role still allows edit? (canEdit, rechecked on membership events)
  H->>H: apply the update to the room's YDoc (Java Yjs)
  H-->>B: broadcast to local peers
  H->>R: relay to other instances
  R->>H2: update -> H2 peers
  H->>DB: batched INSERT sheet_crdt_updates (every 100 ms)
  H-->>A: control {t:"saved", n}  (only after the row is stored)
  H->>DB: debounced snapshot: materialize -> validate -> sheet_contents (version+1)
  H->>DB: compaction after 200 rows: fold into sheet_crdt_documents.snapshot
```

## 5. Reconnect (with offline edits)

```mermaid
sequenceDiagram
  participant P as CollabProvider
  participant H as CollabHub
  P->>P: socket lost: status "reconnecting", keep Y.Doc and edits
  P->>P: backoff with full jitter (0.5 s .. 15 s); "online" event retries at once
  P->>H: WebSocket upgrade (cookie) + hello {epoch}
  H->>H: authorize again; epoch differs? -> reset
  H-->>P: welcome {epoch, canEdit} + sync step 1 (server state vector)
  P-->>H: sync step 2: exactly the updates the server lacks (offline edits)
  P->>H: sync step 1 (client state vector)
  H-->>P: updates the client missed
  Note over P,H: Both sides converge (CRDT); duplicates are no-ops
```

## 6. Version restore (new epoch)

```mermaid
sequenceDiagram
  participant U as Editor
  participant C as ContentService
  participant H as CollabHub
  participant DB as PostgreSQL
  participant O as Old offline client
  U->>C: POST .../revisions/:id/restore
  C->>H: flush(sheet): persist anything in memory
  C->>DB: one transaction: new sheet_versions row (reason restore), sheet_contents = old content, audit
  C->>DB: sheet_crdt_documents.epoch + 1, snapshot = restored document
  C->>H: afterEpochReset: rooms replaced, clients get {t:"reset"} and reload state
  O->>H: reconnects later with hello {epoch: old}
  H-->>O: reset: its old-epoch edits are discarded, never merged into the restored document
```

## 7. Notification (transactional outbox)

```mermaid
sequenceDiagram
  participant API as DiscussionService / WorkspaceService
  participant DB as PostgreSQL
  participant W as OutboxWorker
  participant R as Redis
  participant S as NotificationStreams (SSE)
  API->>DB: BEGIN; INSERT comment + comment_mentions + outbox_events; COMMIT
  API->>W: kick (in-process) or next poll
  W->>DB: claim (FOR UPDATE SKIP LOCKED, lease)
  W->>DB: BEGIN; mark done; INSERT notifications ON CONFLICT (user_id, idempotency_key) DO NOTHING; COMMIT
  W->>R: publish {userId, id}
  R->>S: the user's open streams (any instance)
  S-->>U: event: notification
  Note over W,DB: failure -> retry with exponential backoff; after max attempts status=failed (dead letter)
```

## 8. Indexing

```mermaid
flowchart LR
  C[sheet_contents + comment threads] --> F{fingerprint<br/>changed?<br/>ai_index_state}
  F -- no --> X[skip]
  F -- yes --> K[Chunker<br/>sections, rows, tasks, nodes] --> E[embedder<br/>no transaction open] --> T[one transaction, per-sheet lock:<br/>drop an older result, or<br/>replace ai_chunks,<br/>update ai_index_state]
```

## 9. Retrieval and answer

```mermaid
sequenceDiagram
  participant U as Member
  participant S as AiService
  participant DB as PostgreSQL
  participant M as Chat provider
  U->>S: POST /api/v1/workspaces/:id/ai/ask
  S->>DB: authorize(sheet.read) else 404; per-user AI rate limit (Redis)
  S->>DB: hybrid search: full text (tsvector) + vector score, JOIN current membership and ACTIVE sheets
  alt no evidence
    S-->>U: insufficient_evidence (model not called)
  else evidence
    S->>M: question + evidence wrapped as data (no e-mails, no ids, no secrets)
    M-->>S: JSON claims with [S1]-style citations
    S->>S: schema check; every citation must exist and its quote must be in the evidence
    S-->>U: answer with links to sources (or insufficient_evidence if all citations fail)
  end
```

## 10. Task confirmation

```mermaid
sequenceDiagram
  participant U as Editor
  participant S as AiService
  participant DB as PostgreSQL
  U->>S: POST .../ai/task-proposals {focus}
  S->>DB: INSERT ai_task_proposals (status proposed) - NO task is created
  S-->>U: proposals with evidence, owner suggestion (dropped if not a member)
  U->>S: POST .../ai/task-proposals/:id/accept {sheetId, columnId, assigneeIds}
  S->>DB: authorize(sheet.update); claim proposal (proposed -> accepting); assignees members?
  S->>DB: one transaction: add task to the board's content (new version), assignment history, proposal accepted
  S-->>U: task created
  Note over U,S: dismiss -> status dismissed; a dismissed proposal can never be accepted
```
