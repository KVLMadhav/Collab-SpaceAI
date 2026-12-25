package com.collabspace.lifecycle;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import com.collabspace.audit.AuditService;
import com.collabspace.common.ApiException;
import com.collabspace.common.AuthChanges;
import com.collabspace.identity.Actor;
import com.collabspace.identity.PasswordHasher;

/**
 * Deletes the caller's own account in one transaction. docs/data-lifecycle.md lists what goes and what stays.
 *
 * <p>The users row becomes an anonymous placeholder instead of disappearing: revisions are immutable and
 * reference their author, so removing the row would mean removing other people's history.
 */
@Service
public class AccountDeletionService {
  public static final String DELETED_NAME = "Deleted user";
  private static final String DELETED_COMMENT = "(deleted)";

  public record OwnedWorkspace(UUID id, String name) {}

  private final JdbcTemplate db;
  private final PasswordHasher hasher;
  private final AuditService audit;
  private final AuthChanges authChanges;

  public AccountDeletionService(JdbcTemplate db, PasswordHasher hasher, AuditService audit, AuthChanges authChanges) {
    this.db = db;
    this.hasher = hasher;
    this.audit = audit;
    this.authChanges = authChanges;
  }

  private record Account(String email, String name, String passwordHash) {}

  @Transactional
  public void delete(Actor actor, String password) {
    UUID userId = actor.userId();
    // Workspaces first, then the user: the lock order of every membership change.
    UUID[] workspaces = db.queryForList(
        "SELECT id FROM workspaces WHERE id IN (SELECT workspace_id FROM workspace_members WHERE user_id = ?) ORDER BY id FOR UPDATE",
        UUID.class, userId).toArray(UUID[]::new);
    List<Account> rows = db.query(
        "SELECT email::text, display_name, password_hash FROM users WHERE id = ? AND deleted_at IS NULL FOR UPDATE",
        (rs, i) -> new Account(rs.getString(1), rs.getString(2), rs.getString(3)), userId);
    if (rows.isEmpty()) throw ApiException.unauthenticated();
    Account account = rows.get(0);
    if (!hasher.verify(account.passwordHash(), password)) {
      throw new ApiException(403, "WRONG_PASSWORD", "The password is not correct");
    }
    // The person joined or created a workspace between the two locks: its members are not locked, so start over.
    if (!new HashSet<>(List.of(workspaces)).containsAll(
        db.queryForList("SELECT workspace_id FROM workspace_members WHERE user_id = ?", UUID.class, userId))) {
      throw ApiException.conflict("TRY_AGAIN", "Your workspaces just changed. Try again.");
    }
    List<OwnedWorkspace> blocking = db.query("""
        SELECT w.id, w.name FROM workspaces w
          JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = ? AND m.role = 'OWNER'
         WHERE w.id = ANY(?::uuid[])
           AND NOT EXISTS (SELECT 1 FROM workspace_members o WHERE o.workspace_id = w.id AND o.user_id <> ? AND o.role = 'OWNER')
           AND EXISTS (SELECT 1 FROM workspace_members o WHERE o.workspace_id = w.id AND o.user_id <> ?)
         ORDER BY w.name, w.id""",
        (rs, i) -> new OwnedWorkspace(rs.getObject(1, UUID.class), rs.getString(2)), userId, workspaces, userId, userId);
    if (!blocking.isEmpty()) {
      throw ApiException.conflict("OWNS_SHARED_WORKSPACES", "Transfer ownership of your shared workspaces first",
          Map.of("workspaces", blocking));
    }

    deletePrivateWorkspaces(userId, workspaces);
    eraseComments(userId, account.name());
    eraseTraces(userId, account.email());

    List<UUID> sessions = db.queryForList("DELETE FROM sessions WHERE user_id = ? RETURNING id", UUID.class, userId);
    db.update("""
        UPDATE users SET email = ('deleted-' || id || '@deleted.invalid')::citext, display_name = ?, password_hash = '',
                         deleted_at = now(), updated_at = now() WHERE id = ?""", DELETED_NAME, userId);
    audit.record(new AuditService.Event("auth.account_deleted", null, userId, "user", userId.toString(), null, actor.requestId(), null));
    // After the commit: open sockets and notification streams of these sessions are closed.
    for (UUID s : sessions) authChanges.notify(AuthChanges.Event.session(s));
  }

  /** A workspace nobody else belongs to is unreachable without this account, so it goes with everything in it. */
  private void deletePrivateWorkspaces(UUID userId, UUID[] workspaces) {
    UUID[] alone = db.queryForList("""
        SELECT w.id FROM workspaces w WHERE w.id = ANY(?::uuid[])
           AND NOT EXISTS (SELECT 1 FROM workspace_members o WHERE o.workspace_id = w.id AND o.user_id <> ?)""",
        UUID.class, workspaces, userId).toArray(UUID[]::new);
    if (alone.length == 0) return;
    db.update("DELETE FROM audit_events WHERE workspace_id = ANY(?::uuid[])", (Object) alone);
    db.update("DELETE FROM outbox_events WHERE workspace_id = ANY(?::uuid[])", (Object) alone);
    db.update("DELETE FROM workspaces WHERE id = ANY(?::uuid[])", (Object) alone);
  }

  /** Blanks the person's comments everywhere, also in workspaces they left long ago, and every copy of the text or name. */
  private void eraseComments(UUID userId, String name) {
    UUID[] touched = db.queryForList("""
        SELECT workspace_id FROM workspace_members WHERE user_id = ?
        UNION SELECT workspace_id FROM comments WHERE author_id = ?
        UNION SELECT workspace_id FROM comment_mentions cm JOIN comments c ON c.id = cm.comment_id WHERE cm.user_id = ?
        UNION SELECT workspace_id FROM task_assignment_events WHERE user_id = ?""",
        UUID.class, userId, userId, userId, userId).toArray(UUID[]::new);
    db.update("""
        DELETE FROM comment_mentions WHERE comment_id IN
          (SELECT id FROM comments WHERE workspace_id = ANY(?::uuid[]) AND author_id = ?)""", touched, userId);
    db.update("""
        UPDATE comments SET body = ?, deleted_at = coalesce(deleted_at, now())
         WHERE workspace_id = ANY(?::uuid[]) AND author_id = ?""", DELETED_COMMENT, touched, userId);
    // Notifications of other people quote the comment, or show the name in a mention.
    db.update("""
        DELETE FROM notifications
         WHERE workspace_id = ANY(?::uuid[])
           AND ((actor_id = ? AND type IN ('mention', 'comment_reply')) OR strpos(payload->>'excerpt', '@' || ?) > 0)""",
        touched, userId, name);
    // Task suggestions store the suggested owner's name.
    db.update("DELETE FROM ai_task_proposals WHERE workspace_id = ANY(?::uuid[]) AND (user_id = ? OR proposal #>> '{ownerSuggestion,userId}' = ?)",
        touched, userId, userId.toString());
    // Search chunks contain comment text and names. The indexer rebuilds these sheets from what is left.
    db.update("DELETE FROM ai_chunks WHERE workspace_id = ANY(?::uuid[])", (Object) touched);
    db.update("DELETE FROM ai_index_state WHERE workspace_id = ANY(?::uuid[])", (Object) touched);
  }

  private void eraseTraces(UUID userId, String email) {
    db.update("DELETE FROM workspace_members WHERE user_id = ?", userId);
    db.update("DELETE FROM notifications WHERE user_id = ?", userId);
    db.update("DELETE FROM notification_preferences WHERE user_id = ?", userId);
    db.update("DELETE FROM workspace_invitations WHERE email = ?::citext", email);
    // Audit events stay (who changed a role is evidence for the others) without address or email.
    db.update("UPDATE audit_events SET ip = NULL WHERE actor_user_id = ? OR (target_type = 'user' AND target_id = ?)", userId, userId.toString());
    db.update("UPDATE audit_events SET metadata = metadata - 'email' WHERE lower(metadata->>'email') = lower(?)", email);
  }
}
