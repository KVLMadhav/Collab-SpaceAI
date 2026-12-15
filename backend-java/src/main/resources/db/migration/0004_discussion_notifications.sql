-- Day 4: anchored comments, mentions, assignment history, invitations, notifications and the
-- transactional outbox. Never edit this file after it has run anywhere. Add 0005_*.sql instead.

-- ---------------------------------------------------------------------------------------------
-- Comments
-- ---------------------------------------------------------------------------------------------
-- What a thread is attached to. 'sheet' = the whole sheet (no anchor_id).
--   block -> rich text block id, cell -> "<rowId>:<columnId>", task -> task id,
--   node -> diagram node id, edge -> diagram edge id. Ids are the stable item ids from Day 2.
CREATE TYPE comment_anchor_kind AS ENUM ('sheet', 'block', 'cell', 'task', 'node', 'edge');

CREATE TABLE comment_threads (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL,
  sheet_id      uuid NOT NULL,
  anchor_kind   comment_anchor_kind NOT NULL,
  anchor_id     text CHECK (anchor_id IS NULL OR anchor_id ~ '^[0-9a-f-]{36}(:[0-9a-f-]{36})?$'),
  -- Text of the anchored item when the thread was opened, captured by the SERVER from the head
  -- content. Shown when the item is later deleted ("detached"), so the discussion stays readable.
  anchor_quote  text NOT NULL DEFAULT '' CHECK (length(anchor_quote) <= 300),
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz,
  resolved_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  CHECK ((anchor_kind = 'sheet') = (anchor_id IS NULL)),
  CHECK (resolved_by IS NULL OR resolved_at IS NOT NULL),
  UNIQUE (workspace_id, id),
  FOREIGN KEY (workspace_id, sheet_id) REFERENCES sheets(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX comment_threads_sheet_idx ON comment_threads (workspace_id, sheet_id, created_at DESC, id DESC);

CREATE TABLE comments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL,
  thread_id          uuid NOT NULL,
  author_id          uuid REFERENCES users(id) ON DELETE SET NULL,
  -- Plain text. Mentions are written as <@user-uuid> tokens; the client renders them as text nodes.
  body               text NOT NULL CHECK (length(body) BETWEEN 1 AND 5000),
  -- Client-chosen id that makes "create comment" safe to retry (same id = same comment).
  client_request_id  uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  edited_at          timestamptz,
  deleted_at         timestamptz,
  UNIQUE (author_id, client_request_id),
  FOREIGN KEY (workspace_id, thread_id) REFERENCES comment_threads(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX comments_thread_idx ON comments (thread_id, created_at, id);

CREATE TABLE comment_mentions (
  comment_id  uuid NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (comment_id, user_id)
);

-- ---------------------------------------------------------------------------------------------
-- Task assignment history (assignees live in the task board content; this is the history).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE task_assignment_events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id  uuid NOT NULL,
  sheet_id      uuid NOT NULL,
  task_id       uuid NOT NULL,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action        text NOT NULL CHECK (action IN ('assigned', 'unassigned')),
  actor_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  -- live = real-time editing snapshot, rest = REST save, restore = revision restore
  source        text NOT NULL CHECK (source IN ('live', 'rest', 'restore')),
  content_version integer NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, sheet_id) REFERENCES sheets(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX task_assignment_events_task_idx ON task_assignment_events (sheet_id, task_id, id DESC);

-- ---------------------------------------------------------------------------------------------
-- Invitations. The token is shown to the inviter once; only its SHA-256 is stored.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE workspace_invitations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email         citext NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  role          workspace_role NOT NULL CHECK (role <> 'OWNER'),
  token_hash    bytea NOT NULL UNIQUE,
  invited_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  accepted_at   timestamptz,
  accepted_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  revoked_at    timestamptz
);
-- At most one open invitation per email and workspace.
CREATE UNIQUE INDEX workspace_invitations_open_idx ON workspace_invitations (workspace_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- ---------------------------------------------------------------------------------------------
-- Notifications
-- ---------------------------------------------------------------------------------------------
CREATE TYPE notification_type AS ENUM ('mention', 'comment_reply', 'assignment', 'permission_change', 'sheet_restored');

CREATE TABLE notifications (
  -- Monotonic: also the replay cursor of the live stream (Last-Event-ID).
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id     uuid REFERENCES workspaces(id) ON DELETE CASCADE,
  type             notification_type NOT NULL,
  actor_id         uuid REFERENCES users(id) ON DELETE SET NULL,
  sheet_id         uuid,
  thread_id        uuid,
  -- Small display data (names, titles, excerpt). Never secrets.
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- outbox idempotency key + type: a re-delivered event cannot create a second row.
  idempotency_key  text NOT NULL CHECK (length(idempotency_key) <= 300),
  created_at       timestamptz NOT NULL DEFAULT now(),
  read_at          timestamptz,
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX notifications_user_idx ON notifications (user_id, id DESC);
CREATE INDEX notifications_unread_idx ON notifications (user_id) WHERE read_at IS NULL;

-- Missing row = default (in-app on). permission_change cannot be turned off (enforced in the API).
CREATE TABLE notification_preferences (
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type        notification_type NOT NULL,
  in_app      boolean NOT NULL,
  -- Email delivery is not implemented; the flag is stored so the choice survives until it is.
  email       boolean NOT NULL DEFAULT false,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, type)
);

-- ---------------------------------------------------------------------------------------------
-- Transactional outbox. Written in the SAME transaction as the business change; a background
-- worker turns events into notifications with retry, backoff and a dead-letter ("failed") state.
-- ---------------------------------------------------------------------------------------------
CREATE TYPE outbox_status AS ENUM ('pending', 'processing', 'done', 'failed');

CREATE TABLE outbox_events (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type       text NOT NULL,
  workspace_id     uuid,
  payload          jsonb NOT NULL,
  idempotency_key  text NOT NULL UNIQUE CHECK (length(idempotency_key) <= 250),
  status           outbox_status NOT NULL DEFAULT 'pending',
  attempts         integer NOT NULL DEFAULT 0,
  max_attempts     integer NOT NULL DEFAULT 8,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  -- Lease: a worker that crashes mid-event loses it when the lease expires; another worker retries.
  locked_until     timestamptz,
  locked_by        text,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  processed_at     timestamptz
);
CREATE INDEX outbox_events_due_idx ON outbox_events (next_attempt_at, id) WHERE status IN ('pending', 'processing');
