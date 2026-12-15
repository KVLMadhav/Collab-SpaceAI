-- Day 5: workspace-aware AI. Search index, index state and task proposals.
-- Never edit this file after it has run anywhere. Add 0006_*.sql instead.
--
-- The index is DERIVED data: it can be dropped and rebuilt from sheet_contents and the comment
-- tables at any time (the indexer compares fingerprints). Nothing here is a source of truth, and
-- retrieval never trusts it for permissions: every query re-checks membership and sheet status.

-- One indexed piece of content ("chunk"). Vectors are stored as real[] because the pgvector
-- extension is not installed in this environment; see docs/day-5-report.md for the swap.
CREATE TABLE ai_chunks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid NOT NULL,
  sheet_id         uuid NOT NULL,
  -- rich_text_section | table_row | task | diagram_node | note_section | comment_thread
  source_type      text NOT NULL CHECK (source_type IN ('rich_text_section', 'table_row', 'task', 'diagram_node', 'note_section', 'comment_thread')),
  -- Stable id inside the sheet: block id (first block of the section), row id, task id, node id,
  -- comment thread id. NULL for note sections (notes have no item ids; ordinal identifies them).
  item_id          text CHECK (item_id IS NULL OR item_id ~ '^[0-9a-f-]{36}$'),
  ordinal          integer NOT NULL CHECK (ordinal >= 0),
  sheet_title      text NOT NULL,
  label            text NOT NULL CHECK (length(label) <= 300),
  body             text NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  -- Head content version that was indexed, and the revision holding exactly that content (if any).
  content_version  integer NOT NULL,
  revision_id      uuid,
  -- Every member with sheet.read may see every sheet today (no per-sheet ACLs). Stored so a future
  -- per-sheet rule has a column to filter on; retrieval still re-checks membership live.
  visibility       text NOT NULL DEFAULT 'workspace_members' CHECK (visibility IN ('workspace_members')),
  item_updated_at  timestamptz NOT NULL,
  indexed_at       timestamptz NOT NULL DEFAULT now(),
  embedding_model  text NOT NULL,
  embedding        real[] NOT NULL,
  tsv              tsvector GENERATED ALWAYS AS (
                     setweight(to_tsvector('english', coalesce(sheet_title, '') || ' ' || coalesce(label, '')), 'B') ||
                     setweight(to_tsvector('english', body), 'A')) STORED,
  CHECK (cardinality(embedding) BETWEEN 1 AND 4096),
  UNIQUE (sheet_id, source_type, ordinal),
  FOREIGN KEY (workspace_id, sheet_id) REFERENCES sheets(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ai_chunks_workspace_idx ON ai_chunks (workspace_id, embedding_model);
CREATE INDEX ai_chunks_tsv_idx ON ai_chunks USING gin (tsv);

-- What the index last saw for each sheet. A sheet is re-indexed when the fingerprint computed from
-- its current head, title and discussion differs from the stored one (or the model changed).
CREATE TABLE ai_index_state (
  sheet_id         uuid PRIMARY KEY,
  workspace_id     uuid NOT NULL,
  fingerprint      text NOT NULL,
  content_version  integer NOT NULL,
  chunk_count      integer NOT NULL,
  embedding_model  text NOT NULL,
  indexed_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, sheet_id) REFERENCES sheets(workspace_id, id) ON DELETE CASCADE
);

-- AI task suggestions. Advisory only: nothing is created or assigned until the requesting user
-- accepts one through a separate, authorized call. The proposal id becomes the task id, which makes
-- accepting twice harmless.
CREATE TABLE ai_task_proposals (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  proposal         jsonb NOT NULL CHECK (jsonb_typeof(proposal) = 'object'),
  status           text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'accepting', 'accepted', 'dismissed')),
  provider         text NOT NULL,
  accepted_sheet_id uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  decided_at       timestamptz
);
CREATE INDEX ai_task_proposals_user_idx ON ai_task_proposals (workspace_id, user_id, created_at DESC);
