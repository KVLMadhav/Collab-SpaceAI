-- 0001_foundation: identity, workspaces, memberships, sheets, links, audit.
-- Never edit this file after it has run anywhere. Add 0002_*.sql instead.

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE workspace_role AS ENUM ('OWNER', 'ADMIN', 'EDITOR', 'COMMENTER', 'VIEWER');
CREATE TYPE sheet_type AS ENUM ('RICH_TEXT', 'TABLE', 'TASK_BOARD', 'DIAGRAM', 'NOTE');
CREATE TYPE sheet_status AS ENUM ('ACTIVE', 'ARCHIVED');

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext NOT NULL UNIQUE CHECK (length(email) BETWEEN 3 AND 254),
  display_name  text   NOT NULL CHECK (length(display_name) BETWEEN 1 AND 100),
  password_hash text   NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- One row per login. Only a SHA-256 hash of the refresh token is stored.
CREATE TABLE sessions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_token_hash bytea NOT NULL UNIQUE,
  -- The token that was rotated away last. Seeing it again means it was stolen:
  -- the whole session is revoked.
  previous_refresh_token_hash bytea,
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_used_at       timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  revoked_at         timestamptz,
  user_agent         text,
  ip                 inet
);
CREATE INDEX sessions_user_id_idx ON sessions(user_id);
CREATE INDEX sessions_previous_hash_idx ON sessions(previous_refresh_token_hash) WHERE previous_refresh_token_hash IS NOT NULL;

CREATE TABLE workspaces (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workspace_members (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         workspace_role NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX workspace_members_user_id_idx ON workspace_members(user_id);

CREATE TABLE sheets (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type               sheet_type NOT NULL,
  title              text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  position           integer NOT NULL CHECK (position >= 0),
  status             sheet_status NOT NULL DEFAULT 'ACTIVE',
  created_by         uuid NOT NULL REFERENCES users(id),
  last_edited_by     uuid NOT NULL REFERENCES users(id),
  current_version_id uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  archived_at        timestamptz,
  CHECK ((status = 'ARCHIVED') = (archived_at IS NOT NULL)),
  -- Lets child tables prove a referenced sheet is in the same workspace.
  UNIQUE (workspace_id, id),
  -- No two sheets in a workspace share a position. DEFERRABLE so a reorder can
  -- swap positions inside one transaction.
  CONSTRAINT sheets_workspace_position_key UNIQUE (workspace_id, position) DEFERRABLE INITIALLY IMMEDIATE
);
CREATE INDEX sheets_workspace_status_position_idx ON sheets(workspace_id, status, position, id);

-- Validated, type-specific content snapshots. Day 2 adds revision workflows on top.
CREATE TABLE sheet_versions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sheet_id       uuid NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  version        integer NOT NULL CHECK (version >= 1),
  schema_version integer NOT NULL,
  content        jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
  created_by     uuid NOT NULL REFERENCES users(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sheet_id, version)
);

ALTER TABLE sheets
  ADD CONSTRAINT sheets_current_version_fk
  FOREIGN KEY (current_version_id) REFERENCES sheet_versions(id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE sheet_links (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL,
  source_sheet_id uuid NOT NULL,
  target_sheet_id uuid NOT NULL,
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (source_sheet_id <> target_sheet_id),
  UNIQUE (source_sheet_id, target_sheet_id),
  -- Composite keys make a cross-workspace link impossible at the database level.
  FOREIGN KEY (workspace_id, source_sheet_id) REFERENCES sheets(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, target_sheet_id) REFERENCES sheets(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX sheet_links_target_idx ON sheet_links(target_sheet_id);

CREATE TABLE audit_events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id  uuid REFERENCES workspaces(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action        text NOT NULL,
  target_type   text,
  target_id     text,
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_id    text,
  ip            inet,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_workspace_idx ON audit_events(workspace_id, id DESC);
CREATE INDEX audit_events_actor_idx ON audit_events(actor_user_id, id DESC);
