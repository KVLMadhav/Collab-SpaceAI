-- Day 3: durable state for real-time collaboration (Yjs CRDT).
--
-- sheet_contents (Day 2) stays the validated head that REST, history and search read.
-- These tables hold the collaborative document it is materialized from:
--   sheet_crdt_documents  one row per sheet: current epoch + compacted snapshot (a full Yjs update)
--   sheet_crdt_updates    append-only Yjs updates received since the last compaction
-- Loading = snapshot + every update row of the current epoch. Yjs updates are idempotent and
-- commutative, so a duplicate or out-of-order row is harmless.
--
-- Presence and cursors are NOT stored here (Redis with expiry, and in-memory awareness).

CREATE TABLE sheet_crdt_documents (
  sheet_id        uuid PRIMARY KEY,
  workspace_id    uuid NOT NULL,
  -- A restore starts a new epoch: updates from an older epoch are rejected, so an old offline
  -- client cannot overwrite the restored document.
  epoch           integer NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  -- Content schema version the document layout follows (see docs/day-3-report.md, migrations).
  schema_version  integer NOT NULL,
  snapshot        bytea NOT NULL,
  -- Yjs state vector of the snapshot (which updates it already contains), kept for diagnostics and recovery.
  state_vector    bytea NOT NULL,
  snapshot_bytes  integer GENERATED ALWAYS AS (octet_length(snapshot)) STORED,
  compacted_at    timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, sheet_id) REFERENCES sheets(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE sheet_crdt_updates (
  id            bigserial PRIMARY KEY,
  sheet_id      uuid NOT NULL REFERENCES sheet_crdt_documents(sheet_id) ON DELETE CASCADE,
  workspace_id  uuid NOT NULL,
  epoch         integer NOT NULL,
  data          bytea NOT NULL CHECK (octet_length(data) BETWEEN 1 AND 4194304),
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, sheet_id) REFERENCES sheets(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX sheet_crdt_updates_sheet_epoch_idx ON sheet_crdt_updates (sheet_id, epoch, id);
