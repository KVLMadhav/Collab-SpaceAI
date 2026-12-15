-- 0002: sheet head content, immutable revision history, derived cross-sheet links.
-- Never edit this file after it has run anywhere. Add 0003_*.sql instead.
--
-- Three separate places, on purpose:
--   sheets          metadata (title, type, position, status)          -- Day 1
--   sheet_contents  the current ("head") content + an edit counter    -- Day 2, mutable
--   sheet_versions  immutable revision snapshots                       -- Day 1 table, Day 2 rules
-- Real-time collaboration state (Day 3) will get its own table instead of living in any of these.

-- SHA-256 of PostgreSQL's canonical jsonb text. jsonb already normalises key order and
-- whitespace, so equal content always has the same checksum. convert_to() is only STABLE
-- because the encoding name could change; it is fixed to UTF8 here, which makes it immutable.
CREATE FUNCTION content_checksum(c jsonb) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  AS $$ SELECT encode(sha256(convert_to(c::text, 'UTF8')), 'hex') $$;

-- Head content. `version` increments on every saved change and is the optimistic-concurrency token.
CREATE TABLE sheet_contents (
  sheet_id       uuid PRIMARY KEY,
  workspace_id   uuid NOT NULL,
  version        integer NOT NULL CHECK (version >= 1),
  schema_version integer NOT NULL CHECK (schema_version >= 1),
  content        jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
  checksum       text GENERATED ALWAYS AS (content_checksum(content)) STORED,
  byte_size      integer GENERATED ALWAYS AS (octet_length(content::text)) STORED,
  updated_by     uuid NOT NULL REFERENCES users(id),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  -- Backstop for the API's 512 KiB limit (jsonb text adds spaces, hence the headroom).
  CHECK (octet_length(content::text) <= 1048576),
  FOREIGN KEY (workspace_id, sheet_id) REFERENCES sheets(workspace_id, id) ON DELETE CASCADE
);

-- Revision metadata.
ALTER TABLE sheet_versions
  ADD COLUMN reason text NOT NULL DEFAULT 'created'
    CHECK (reason IN ('created', 'autosave', 'checkpoint', 'restore', 'duplicate')),
  ADD COLUMN label text CHECK (label IS NULL OR length(label) BETWEEN 1 AND 100),
  ADD COLUMN content_version integer NOT NULL DEFAULT 1 CHECK (content_version >= 1),
  ADD COLUMN restored_from_id uuid REFERENCES sheet_versions(id),
  ADD COLUMN checksum text GENERATED ALWAYS AS (content_checksum(content)) STORED,
  ADD COLUMN byte_size integer GENERATED ALWAYS AS (octet_length(content::text)) STORED;
ALTER TABLE sheet_versions ALTER COLUMN reason DROP DEFAULT;
CREATE INDEX sheet_versions_sheet_number_idx ON sheet_versions(sheet_id, version DESC);

-- Existing Day 1 sheets: their only snapshot becomes the head.
INSERT INTO sheet_contents (sheet_id, workspace_id, version, schema_version, content, updated_by, updated_at)
SELECT s.id, s.workspace_id, 1, v.schema_version, v.content, v.created_by, v.created_at
  FROM sheets s JOIN sheet_versions v ON v.id = s.current_version_id;

-- Revisions are immutable. The only allowed delete is the cascade from permanently deleting
-- the sheet itself (the parent row is already gone when the cascade runs).
CREATE FUNCTION sheet_versions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM sheets WHERE id = OLD.sheet_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'sheet revisions are immutable (% on %)', TG_OP, OLD.id
    USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER sheet_versions_immutable
  BEFORE UPDATE OR DELETE ON sheet_versions
  FOR EACH ROW EXECUTE FUNCTION sheet_versions_immutable();

-- sheet_links rows are derived from sheet content on every save (see sheets/content-service.ts).
CREATE INDEX sheet_links_workspace_target_idx ON sheet_links(workspace_id, target_sheet_id);
