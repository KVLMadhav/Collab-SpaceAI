# Interview defense

Ten questions an interviewer should ask about this project. Every answer is three sentences and ends with the
file to open. Learn the file, not the sentence: the follow-up question is always "show me".

### 1. Two people type in the same paragraph. Why does nobody lose text?

Every inserted character has a unique id and a position relative to its neighbours, so merging the same set of
changes gives the same text in any order. The server holds a live copy of each open sheet and applies updates
with its own Java implementation of the Yjs format. That implementation is compared with 40 documents recorded
from the real library, because my own tests alone could repeat my own mistake.
**Open:** `backend-java/src/main/java/com/collabspace/collab/yjs/YDoc.java`, `YDocDifferentialTest`

### 2. What exactly does "saved" promise?

The server confirms an edit only after the database transaction with that edit has committed. Edits wait up to
100 ms so that many keystrokes become one row, which means a crash can lose edits that were not confirmed yet, and
the browser sends those again. A test kills the process ten times while two people type and then looks for every
confirmed edit.
**Open:** `backend-java/src/main/java/com/collabspace/collab/Room.java` (`persist`), `CrashRecoveryTest`

### 3. You have CRDTs. Why also optimistic locking?

CRDTs merge live typing, but a REST save replaces a whole document, and merging two whole documents would be
guessing. So a REST save names the version it started from, and an older version gets 409 instead of overwriting
someone. I rejected a lock while editing, because a closed laptop would block the whole team.
**Open:** `backend-java/src/main/java/com/collabspace/sheets/ContentService.java`, `SheetContentTest`

### 4. What happens with two API servers, and what if Redis dies?

Each server keeps its own copy of the open sheet, and Redis carries the updates between them. Redis is never the
only place an update lives, because PostgreSQL has it before it is confirmed. While Redis is down the REST API
answers 503 on purpose, since the shared rate limiter would otherwise allow unlimited password guessing.
**Open:** `backend-java/src/main/java/com/collabspace/collab/CollabHub.java` (`relay`), `MultiInstanceTest`, `ResilienceTest`

### 5. Why 404 for an outsider and not 403?

A 403 would confirm that the guessed id exists. All access goes through one method that reads the role from the
database on every call, so removing a member works on the very next request. A member who lacks a permission does
get 403, because that person already knows the workspace exists.
**Open:** `backend-java/src/main/java/com/collabspace/workspace/Policy.java`, `AuthorizationTest`

### 6. Can the assistant leak something the user may not read?

The permission check is part of the search query itself, so a forbidden passage is never loaded, and it cannot be
sent to a model by accident. After the model answers, every source is checked again, and a statement whose source
does not support it is removed. I tested this with a rule-based fake model only, so I make no claim about the
quality of a real model's answers.
**Open:** `backend-java/src/main/java/com/collabspace/ai/Retrieval.java`, `AiTest`

### 7. How do you know the new embeddings are better?

I compare the old and the new model on the same questions, documents and code, and report recall@5 and MRR. On a
pilot of 16 questions recall@5 went from 0.563 to 0.938, but I used those questions to set a threshold, so they do
not count as proof. The real answer needs 30 questions written before the run, and I read the failures as well as
the score.
**Open:** `docs/evaluation/README.md`, `RetrievalEvalTest`

### 8. Why a transactional outbox for notifications?

If I saved a comment and then sent the notification, a crash in between would lose it, and the other order could
announce a comment that was rolled back. So the comment and an outbox row commit together, and a worker delivers
the row later with retries. A retry can deliver twice, so each notification has a unique key and the second insert
does nothing.
**Open:** `backend-java/src/main/java/com/collabspace/notification/OutboxWorker.java`, `Day4Test`

### 9. A user wants their account deleted. Why is the row still there?

Revisions cannot be changed and they name their author, so deleting the row would delete the team's history. The
row is overwritten instead: no name, no email, no password hash, and comments, sessions and search copies are
erased in the same transaction. The test searches every table for the name, the email and the comment text before
and after, and I say openly that text typed into shared sheets stays.
**Open:** `backend-java/src/main/java/com/collabspace/lifecycle/AccountDeletionService.java`, `LifecycleTest`

### 10. Is it production-ready? What would you do first?

No: it was never deployed, nobody outside reviewed its security, and all load numbers come from one machine. First
I would deploy the single-server setup, send alerts to a phone and rehearse a restore from a backup. Then I would
fix the weakest design point I know: the indexer calls the embedding model inside a database transaction, so a slow
model keeps a connection busy.
**Open:** `docs/threat-model.md`, `backend-java/src/main/java/com/collabspace/ai/AiIndexer.java` (`indexSheet`)
