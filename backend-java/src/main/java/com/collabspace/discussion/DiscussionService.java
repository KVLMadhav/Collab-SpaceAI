package com.collabspace.discussion;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import com.collabspace.audit.AuditService;
import com.collabspace.common.ApiException;
import com.collabspace.common.Check;
import com.collabspace.common.Cursors;
import com.collabspace.common.Page;
import com.collabspace.common.Times;
import com.collabspace.identity.Actor;
import com.collabspace.notification.Outbox;
import com.collabspace.sheets.SheetRows;
import com.collabspace.sheets.content.ContentSchemas;
import com.collabspace.sheets.content.SheetType;
import com.collabspace.workspace.Policy;
import com.collabspace.workspace.Role;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * Anchored comment threads. Port of apps/api/src/modules/discussion/service.ts.
 *
 * <pre>
 * Permission matrix (role read from the database on every call):
 *   list / read threads ............ sheet.read     (every role)
 *   open thread / reply ............ sheet.comment  (OWNER, ADMIN, EDITOR, COMMENTER)
 *   edit own comment ............... sheet.comment + author
 *   delete comment ................. author (sheet.comment) or members.manage (moderation, audited)
 *   resolve / reopen ............... sheet.comment + (thread starter or sheet.update)
 * </pre>
 * Outsiders, other workspaces' sheets and unknown ids all get 404.
 */
@Service
public class DiscussionService {
  /** Implemented by the collaboration hub. */
  public interface Hooks {
    /** Live document of the sheet on this instance (fresher than the head), if loaded. */
    JsonNode liveContent(UUID workspaceId, UUID sheetId);

    /** Comments of the sheet changed: tell open clients to re-read. Called after commit. */
    void signalComments(UUID sheetId, String threadId);
  }

  public record MentionDto(UUID userId, String displayName) {}

  public record CommentDto(UUID id, UUID threadId, UUID authorId, String authorName, String body, List<MentionDto> mentions,
                           String createdAt, String editedAt, boolean deleted) {}

  public record ThreadDto(UUID id, UUID sheetId, Map<String, String> anchor, String anchorLabel, String anchorQuote, boolean detached,
                          UUID createdBy, String createdByName, String createdAt, String resolvedAt, UUID resolvedBy,
                          String resolvedByName, List<CommentDto> comments, boolean canResolve) {}

  public record Result(boolean created, ThreadDto thread) {}

  public record AssignmentEventDto(String id, UUID taskId, UUID userId, String userName, String action, UUID actorId, String actorName,
                                   String source, String createdAt) {}

  private record ThreadRow(UUID id, UUID sheetId, String anchorKind, String anchorId, String anchorQuote, UUID createdBy,
                           String createdByName, String createdAt, String resolvedAt, UUID resolvedBy, String resolvedByName,
                           String cursorTs) {}

  private record CommentRow(UUID id, UUID threadId, UUID authorId, String authorName, String body, String createdAt, String editedAt,
                            boolean deleted) {}

  private record Sheet(UUID workspaceId, UUID id, SheetType type, boolean archived) {}

  private static final String THREAD_SELECT = """
      SELECT t.id, t.sheet_id, t.anchor_kind::text AS anchor_kind, t.anchor_id, t.anchor_quote, t.created_by,
             cu.display_name AS created_by_name, t.created_at, t.resolved_at, t.resolved_by, ru.display_name AS resolved_by_name,
             to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS cursor_ts
        FROM comment_threads t
        LEFT JOIN users cu ON cu.id = t.created_by
        LEFT JOIN users ru ON ru.id = t.resolved_by""";

  private final JdbcTemplate db;
  private final TransactionTemplate tx;
  private final Policy policy;
  private final SheetRows sheets;
  private final AuditService audit;
  private final Outbox outbox;
  private final ObjectMapper mapper;
  private volatile Hooks hooks;

  public DiscussionService(JdbcTemplate db, TransactionTemplate tx, Policy policy, SheetRows sheets, AuditService audit, Outbox outbox,
                           ObjectMapper mapper) {
    this.db = db;
    this.tx = tx;
    this.policy = policy;
    this.sheets = sheets;
    this.audit = audit;
    this.outbox = outbox;
    this.mapper = mapper;
  }

  public void setHooks(Hooks h) {
    this.hooks = h;
  }

  private void signal(UUID sheetId, String threadId) {
    Hooks h = hooks;
    if (h == null) return;
    try {
      h.signalComments(sheetId, threadId);
    } catch (RuntimeException ignored) {
      // A failed live signal never fails the request: clients also re-read on reconnect.
    }
  }

  private Sheet loadSheet(UUID workspaceId, UUID sheetId) {
    SheetRows.SheetRow s = sheets.load(workspaceId, sheetId, false);
    return new Sheet(workspaceId, s.id(), s.type(), s.archived());
  }

  private JsonNode currentContent(Sheet sheet) {
    Hooks h = hooks;
    JsonNode live = h == null ? null : h.liveContent(sheet.workspaceId(), sheet.id());
    if (live != null) return live;
    List<String> rows = db.queryForList("SELECT content::text FROM sheet_contents WHERE workspace_id = ? AND sheet_id = ?", String.class,
        sheet.workspaceId(), sheet.id());
    JsonNode stored = null;
    if (!rows.isEmpty() && rows.get(0) != null) {
      try {
        stored = mapper.readTree(rows.get(0));
      } catch (JsonProcessingException e) {
        stored = null;
      }
    }
    return ContentSchemas.upgrade(sheet.type(), stored);
  }

  /** Mentions must name current members of this workspace. Unknown and outside ids get the same answer. */
  private List<String> validateMentions(UUID workspaceId, String body) {
    List<String> ids = CommentBodies.mentionIds(body);
    if (ids.isEmpty()) return ids;
    for (String id : ids) {
      if (!Check.UUID_RE.matcher(id).matches()) throw invalidMention();
    }
    List<String> found = db.queryForList(
        "SELECT user_id::text FROM workspace_members WHERE workspace_id = ? AND user_id = ANY(?::uuid[])", String.class, workspaceId,
        ids.toArray(String[]::new));
    if (!new HashSet<>(found).containsAll(ids)) throw invalidMention();
    return ids;
  }

  private static ApiException invalidMention() {
    return ApiException.badRequest("INVALID_MENTION", "You can only mention members of this workspace", null);
  }

  private static ThreadRow threadRow(ResultSet rs, int n) throws SQLException {
    return new ThreadRow(rs.getObject("id", UUID.class), rs.getObject("sheet_id", UUID.class), rs.getString("anchor_kind"),
        rs.getString("anchor_id"), rs.getString("anchor_quote"), rs.getObject("created_by", UUID.class), rs.getString("created_by_name"),
        Times.iso(rs, "created_at"), Times.iso(rs, "resolved_at"), rs.getObject("resolved_by", UUID.class),
        rs.getString("resolved_by_name"), rs.getString("cursor_ts"));
  }

  private static boolean canResolve(Role role, UUID userId, ThreadRow t) {
    return role.can(Role.Action.SHEET_COMMENT) && (userId.equals(t.createdBy()) || role.can(Role.Action.SHEET_UPDATE));
  }

  private List<ThreadDto> build(Actor actor, Role role, Sheet sheet, List<ThreadRow> threads) {
    if (threads.isEmpty()) return List.of();
    JsonNode content = currentContent(sheet);
    String[] threadIds = threads.stream().map(t -> t.id().toString()).toArray(String[]::new);
    List<CommentRow> comments = db.query("""
        SELECT c.id, c.thread_id, c.author_id, u.display_name AS author_name, c.body, c.created_at, c.edited_at,
               c.deleted_at IS NOT NULL AS deleted
          FROM comments c LEFT JOIN users u ON u.id = c.author_id
         WHERE c.workspace_id = ? AND c.thread_id = ANY(?::uuid[])
         ORDER BY c.created_at, c.id LIMIT 5000""",
        (rs, n) -> new CommentRow(rs.getObject("id", UUID.class), rs.getObject("thread_id", UUID.class),
            rs.getObject("author_id", UUID.class), rs.getString("author_name"), rs.getString("body"), Times.iso(rs, "created_at"),
            Times.iso(rs, "edited_at"), rs.getBoolean("deleted")),
        sheet.workspaceId(), threadIds);
    Map<UUID, List<MentionDto>> mentions = new LinkedHashMap<>();
    if (!comments.isEmpty()) {
      db.query("""
          SELECT cm.comment_id, cm.user_id, u.display_name FROM comment_mentions cm JOIN users u ON u.id = cm.user_id
           WHERE cm.comment_id = ANY(?::uuid[])""",
          (ResultSet rs) -> {
            mentions.computeIfAbsent(rs.getObject("comment_id", UUID.class), k -> new ArrayList<>())
                .add(new MentionDto(rs.getObject("user_id", UUID.class), rs.getString("display_name")));
          },
          (Object) comments.stream().map(c -> c.id().toString()).toArray(String[]::new));
    }
    List<ThreadDto> out = new ArrayList<>();
    for (ThreadRow t : threads) {
      Anchors.Anchor anchor = Anchors.fromStored(t.anchorKind(), t.anchorId());
      Anchors.Description now = Anchors.describe(sheet.type(), content, anchor);
      List<CommentDto> cs = comments.stream().filter(c -> c.threadId().equals(t.id()))
          .map(c -> new CommentDto(c.id(), c.threadId(), c.authorId(), c.authorName() == null ? "Former user" : c.authorName(),
              c.deleted() ? "" : c.body(), c.deleted() ? List.of() : mentions.getOrDefault(c.id(), List.of()), c.createdAt(), c.editedAt(),
              c.deleted()))
          .toList();
      out.add(new ThreadDto(t.id(), t.sheetId(), anchor.toJson(), now == null ? null : now.label(), t.anchorQuote(), now == null,
          t.createdBy(), t.createdByName() == null ? "Former user" : t.createdByName(), t.createdAt(), t.resolvedAt(), t.resolvedBy(),
          t.resolvedByName(), cs, canResolve(role, actor.userId(), t)));
    }
    return out;
  }

  private ThreadRow loadThread(UUID workspaceId, UUID sheetId, UUID threadId, boolean lock) {
    List<ThreadRow> rows = db.query(THREAD_SELECT + " WHERE t.workspace_id = ? AND t.sheet_id = ? AND t.id = ?" + (lock ? " FOR UPDATE OF t" : ""),
        DiscussionService::threadRow, workspaceId, sheetId, threadId);
    if (rows.isEmpty()) throw ApiException.notFound("Comment thread");
    return rows.get(0);
  }

  private ThreadDto threadDto(Actor actor, Role role, Sheet sheet, UUID threadId) {
    return build(actor, role, sheet, List.of(loadThread(sheet.workspaceId(), sheet.id(), threadId, false))).get(0);
  }

  private record Prior(UUID id, UUID threadId) {}

  /** Same client request id from the same author = the same comment (retry-safe create). */
  private Prior existingByRequest(Actor actor, UUID workspaceId, UUID clientRequestId) {
    List<Object[]> rows = db.query("SELECT id, thread_id, workspace_id FROM comments WHERE author_id = ? AND client_request_id = ?",
        (rs, n) -> new Object[] {rs.getObject("id", UUID.class), rs.getObject("thread_id", UUID.class),
            rs.getObject("workspace_id", UUID.class)},
        actor.userId(), clientRequestId);
    if (rows.isEmpty()) return null;
    Object[] r = rows.get(0);
    if (!workspaceId.equals(r[2])) throw ApiException.conflict("DUPLICATE_REQUEST", "This request id was already used");
    return new Prior((UUID) r[0], (UUID) r[1]);
  }

  private UUID insertComment(Actor actor, UUID workspaceId, UUID threadId, String body, UUID clientRequestId, List<String> mentionIds) {
    List<UUID> ids = db.queryForList("""
        INSERT INTO comments (workspace_id, thread_id, author_id, body, client_request_id) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (author_id, client_request_id) DO NOTHING RETURNING id""", UUID.class, workspaceId, threadId, actor.userId(), body,
        clientRequestId);
    if (ids.isEmpty()) return null; // a concurrent retry won the race
    UUID id = ids.get(0);
    insertMentions(id, mentionIds);
    return id;
  }

  private void insertMentions(UUID commentId, List<String> mentionIds) {
    if (mentionIds.isEmpty()) return;
    db.update("INSERT INTO comment_mentions (comment_id, user_id) SELECT ?, unnest(?::uuid[])", commentId,
        mentionIds.toArray(String[]::new));
  }

  private void commentEvent(String key, String type, UUID workspaceId, Map<String, Object> payload) {
    outbox.enqueue(key, type, workspaceId, payload);
  }

  // ---------------------------------------------------------------------------------------- reads

  public Page<ThreadDto> list(Actor actor, UUID workspaceId, UUID sheetId, String status, int limit, String cursor) {
    Role role = policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    Sheet sheet = loadSheet(workspaceId, sheetId);
    JsonNode after = Cursors.decode(cursor);
    String t = null;
    String i = null;
    if (after != null) {
      if (!after.isObject() || !after.path("t").isTextual() || !after.path("i").isTextual()
          || !after.path("i").asText().matches("^[0-9a-f-]{36}$")) {
        throw Cursors.invalid();
      }
      t = after.get("t").asText();
      i = after.get("i").asText();
      try {
        java.time.LocalDateTime.parse(t);
        UUID.fromString(i);
      } catch (RuntimeException e) {
        throw Cursors.invalid();
      }
    }
    StringBuilder where = new StringBuilder("t.workspace_id = ? AND t.sheet_id = ?");
    List<Object> args = new ArrayList<>(List.of(workspaceId, sheetId));
    if (status.equals("open")) where.append(" AND t.resolved_at IS NULL");
    if (status.equals("resolved")) where.append(" AND t.resolved_at IS NOT NULL");
    if (after != null) {
      where.append(" AND (t.created_at, t.id) < ((?::timestamp) AT TIME ZONE 'UTC', ?::uuid)");
      args.add(t);
      args.add(i);
    }
    args.add(limit + 1);
    List<ThreadRow> rows = db.query(THREAD_SELECT + " WHERE " + where + " ORDER BY t.created_at DESC, t.id DESC LIMIT ?",
        DiscussionService::threadRow, args.toArray());
    List<ThreadRow> page = rows.subList(0, Math.min(limit, rows.size()));
    String next = null;
    if (rows.size() > limit && !page.isEmpty()) {
      ThreadRow last = page.get(page.size() - 1);
      Map<String, String> c = new LinkedHashMap<>();
      c.put("t", last.cursorTs());
      c.put("i", last.id().toString());
      next = Cursors.encode(c);
    }
    return new Page<>(build(actor, role, sheet, page), next);
  }

  public ThreadDto get(Actor actor, UUID workspaceId, UUID sheetId, UUID threadId) {
    Role role = policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    Sheet sheet = loadSheet(workspaceId, sheetId);
    return threadDto(actor, role, sheet, threadId);
  }

  // --------------------------------------------------------------------------------------- writes

  public Result createThread(Actor actor, UUID workspaceId, UUID sheetId, Anchors.Anchor anchor, String body, UUID clientRequestId) {
    Result result = tx.execute(s -> {
      Role role = policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_COMMENT);
      Sheet sheet = loadSheet(workspaceId, sheetId);
      Prior prior = existingByRequest(actor, workspaceId, clientRequestId);
      if (prior != null) return new Result(false, threadDto(actor, role, sheet, prior.threadId()));
      if (sheet.archived()) throw ApiException.conflict("SHEET_ARCHIVED", "Restore the sheet before commenting on it");
      if (!Anchors.KINDS_BY_TYPE.get(sheet.type()).contains(anchor.kind())) {
        throw ApiException.badRequest("INVALID_ANCHOR", "A " + sheet.type() + " sheet cannot have " + anchor.kind() + " comments", null);
      }
      // The quote is captured by the server from the sheet, never taken from the client.
      Anchors.Description where = Anchors.describe(sheet.type(), currentContent(sheet), anchor);
      if (where == null) {
        throw ApiException.badRequest("ANCHOR_NOT_FOUND", "That part of the sheet does not exist (any more). Reload and try again.", null);
      }
      List<String> mentionIds = validateMentions(workspaceId, body);
      UUID threadId = db.queryForObject("""
          INSERT INTO comment_threads (workspace_id, sheet_id, anchor_kind, anchor_id, anchor_quote, created_by)
          VALUES (?, ?, ?::comment_anchor_kind, ?, ?, ?) RETURNING id""", UUID.class, workspaceId, sheetId, anchor.kind(), anchor.key(),
          where.quote(), actor.userId());
      UUID commentId = insertComment(actor, workspaceId, threadId, body, clientRequestId, mentionIds);
      if (commentId == null) throw ApiException.conflict("RETRY", "A concurrent retry of this request is in progress; try again");
      Map<String, Object> payload = new LinkedHashMap<>();
      payload.put("commentId", commentId.toString());
      payload.put("threadId", threadId.toString());
      payload.put("sheetId", sheetId.toString());
      payload.put("authorId", actor.userId().toString());
      payload.put("isReply", false);
      commentEvent("comment.created:" + commentId, "comment.created", workspaceId, payload);
      return new Result(true, threadDto(actor, role, sheet, threadId));
    });
    if (result.created()) signal(sheetId, result.thread().id().toString());
    return result;
  }

  public Result reply(Actor actor, UUID workspaceId, UUID sheetId, UUID threadId, String body, UUID clientRequestId) {
    Result result = tx.execute(s -> {
      Role role = policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_COMMENT);
      Sheet sheet = loadSheet(workspaceId, sheetId);
      ThreadRow thread = loadThread(workspaceId, sheetId, threadId, true);
      Prior prior = existingByRequest(actor, workspaceId, clientRequestId);
      if (prior != null) {
        if (!prior.threadId().equals(threadId)) throw ApiException.conflict("DUPLICATE_REQUEST", "This request id was already used");
        return new Result(false, threadDto(actor, role, sheet, threadId));
      }
      if (sheet.archived()) throw ApiException.conflict("SHEET_ARCHIVED", "Restore the sheet before commenting on it");
      if (thread.resolvedAt() != null) throw ApiException.conflict("THREAD_RESOLVED", "Reopen the thread before replying");
      List<String> mentionIds = validateMentions(workspaceId, body);
      UUID commentId = insertComment(actor, workspaceId, threadId, body, clientRequestId, mentionIds);
      if (commentId == null) throw ApiException.conflict("RETRY", "A concurrent retry of this request is in progress; try again");
      db.update("UPDATE comment_threads SET updated_at = now() WHERE id = ?", threadId);
      Map<String, Object> payload = new LinkedHashMap<>();
      payload.put("commentId", commentId.toString());
      payload.put("threadId", threadId.toString());
      payload.put("sheetId", sheetId.toString());
      payload.put("authorId", actor.userId().toString());
      payload.put("isReply", true);
      commentEvent("comment.created:" + commentId, "comment.created", workspaceId, payload);
      return new Result(true, threadDto(actor, role, sheet, threadId));
    });
    if (result.created()) signal(sheetId, threadId.toString());
    return result;
  }

  public ThreadDto edit(Actor actor, UUID workspaceId, UUID sheetId, UUID threadId, UUID commentId, String body) {
    ThreadDto thread = tx.execute(s -> {
      Role role = policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_COMMENT);
      Sheet sheet = loadSheet(workspaceId, sheetId);
      loadThread(workspaceId, sheetId, threadId, false);
      List<Object[]> rows = db.query(
          "SELECT author_id, body, deleted_at IS NOT NULL AS deleted FROM comments WHERE workspace_id = ? AND thread_id = ? AND id = ? FOR UPDATE",
          (rs, n) -> new Object[] {rs.getObject("author_id", UUID.class), rs.getString("body"), rs.getBoolean("deleted")}, workspaceId,
          threadId, commentId);
      if (rows.isEmpty() || (boolean) rows.get(0)[2]) throw ApiException.notFound("Comment");
      Object[] c = rows.get(0);
      if (!actor.userId().equals(c[0])) throw ApiException.forbidden("You can only edit your own comments");
      if (sheet.archived()) throw ApiException.conflict("SHEET_ARCHIVED", "Restore the sheet before editing comments");
      if (!body.equals(c[1])) {
        Set<String> before = new HashSet<>(CommentBodies.mentionIds((String) c[1]));
        List<String> mentionIds = validateMentions(workspaceId, body);
        String editedMicros = db.queryForObject("""
            UPDATE comments SET body = ?, edited_at = clock_timestamp() WHERE id = ?
            RETURNING (extract(epoch FROM edited_at) * 1000000)::bigint::text""", String.class, body, commentId);
        db.update("DELETE FROM comment_mentions WHERE comment_id = ?", commentId);
        insertMentions(commentId, mentionIds);
        List<String> added = mentionIds.stream().filter(id -> !before.contains(id)).toList();
        if (!added.isEmpty()) {
          Map<String, Object> payload = new LinkedHashMap<>();
          payload.put("commentId", commentId.toString());
          payload.put("threadId", threadId.toString());
          payload.put("sheetId", sheetId.toString());
          payload.put("authorId", actor.userId().toString());
          payload.put("addedMentionIds", added);
          commentEvent("comment.edited:" + commentId + ":" + editedMicros, "comment.edited", workspaceId, payload);
        }
      }
      return threadDto(actor, role, sheet, threadId);
    });
    signal(sheetId, threadId.toString());
    return thread;
  }

  public void remove(Actor actor, UUID workspaceId, UUID sheetId, UUID threadId, UUID commentId) {
    tx.executeWithoutResult(s -> {
      Role role = policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
      loadSheet(workspaceId, sheetId);
      loadThread(workspaceId, sheetId, threadId, false);
      List<Object[]> rows = db.query(
          "SELECT author_id, deleted_at IS NOT NULL AS deleted FROM comments WHERE workspace_id = ? AND thread_id = ? AND id = ? FOR UPDATE",
          (rs, n) -> new Object[] {rs.getObject("author_id", UUID.class), rs.getBoolean("deleted")}, workspaceId, threadId, commentId);
      if (rows.isEmpty()) throw ApiException.notFound("Comment");
      UUID authorId = (UUID) rows.get(0)[0];
      boolean own = actor.userId().equals(authorId) && role.can(Role.Action.SHEET_COMMENT);
      if (!own && !role.can(Role.Action.MEMBERS_MANAGE)) throw ApiException.forbidden("You can only delete your own comments");
      if ((boolean) rows.get(0)[1]) return;
      // Soft delete: the thread keeps its shape ("comment deleted"), the text is gone.
      db.update("UPDATE comments SET deleted_at = now(), body = '(deleted)' WHERE id = ?", commentId);
      db.update("DELETE FROM comment_mentions WHERE comment_id = ?", commentId);
      if (!own) {
        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("sheetId", sheetId.toString());
        meta.put("threadId", threadId.toString());
        meta.put("authorId", authorId == null ? null : authorId.toString());
        audit.record(new AuditService.Event("comment.deleted_by_moderator", workspaceId, actor.userId(), "comment", commentId.toString(),
            meta, actor.requestId(), actor.ip()));
      }
    });
    signal(sheetId, threadId.toString());
  }

  public ThreadDto setResolved(Actor actor, UUID workspaceId, UUID sheetId, UUID threadId, boolean resolved) {
    ThreadDto thread = tx.execute(s -> {
      Role role = policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_COMMENT);
      Sheet sheet = loadSheet(workspaceId, sheetId);
      ThreadRow t = loadThread(workspaceId, sheetId, threadId, true);
      if (!canResolve(role, actor.userId(), t)) {
        throw ApiException.forbidden("Only the person who started this thread or an editor can resolve it");
      }
      // Idempotent: resolving a resolved thread (a retry) changes nothing.
      if (resolved && t.resolvedAt() == null) {
        db.update("UPDATE comment_threads SET resolved_at = now(), resolved_by = ?, updated_at = now() WHERE id = ?", actor.userId(),
            threadId);
      } else if (!resolved && t.resolvedAt() != null) {
        db.update("UPDATE comment_threads SET resolved_at = NULL, resolved_by = NULL, updated_at = now() WHERE id = ?", threadId);
      }
      return threadDto(actor, role, sheet, threadId);
    });
    signal(sheetId, threadId.toString());
    return thread;
  }

  public List<AssignmentEventDto> assignmentHistory(Actor actor, UUID workspaceId, UUID sheetId, UUID taskId, int limit) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    loadSheet(workspaceId, sheetId);
    String sql = """
        SELECT e.id::text AS id, e.task_id, e.user_id, u.display_name AS user_name, e.action::text AS action, e.actor_id,
               a.display_name AS actor_name, e.source::text AS source, e.created_at
          FROM task_assignment_events e JOIN users u ON u.id = e.user_id LEFT JOIN users a ON a.id = e.actor_id
         WHERE e.workspace_id = ? AND e.sheet_id = ? %s
         ORDER BY e.id DESC LIMIT ?""".formatted(taskId != null ? "AND e.task_id = ?" : "");
    List<Object> args = new ArrayList<>(List.of(workspaceId, sheetId));
    if (taskId != null) args.add(taskId);
    args.add(limit);
    return db.query(sql, (rs, n) -> new AssignmentEventDto(rs.getString("id"), rs.getObject("task_id", UUID.class),
        rs.getObject("user_id", UUID.class), rs.getString("user_name"), rs.getString("action"), rs.getObject("actor_id", UUID.class),
        rs.getString("actor_name"), rs.getString("source"), Times.iso(rs, "created_at")), args.toArray());
  }
}
