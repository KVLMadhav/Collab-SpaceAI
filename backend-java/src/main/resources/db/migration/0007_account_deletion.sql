-- 0007: account deletion. Never edit this file after it has run anywhere. Add a new numbered file instead.
--
-- A deleted account keeps its row as an anonymous placeholder. Sheets, immutable revisions and comments of
-- OTHER people's workspaces reference it (created_by NOT NULL), so removing the row would remove their history.
-- The placeholder holds no personal data. What is removed and what stays: docs/data-lifecycle.md.
ALTER TABLE users ADD COLUMN deleted_at timestamptz;
ALTER TABLE users
  ADD CONSTRAINT users_deleted_are_anonymous
  CHECK (deleted_at IS NULL OR (display_name = 'Deleted user' AND password_hash = '' AND email = ('deleted-' || id || '@deleted.invalid')::citext));
