package com.collabspace.notification;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import com.collabspace.audit.AuditService;
import com.collabspace.common.ApiException;
import com.collabspace.common.Times;
import com.collabspace.identity.Actor;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * The caller's in-app notifications. Port of apps/api/src/modules/notification/service.ts. Every
 * method acts on the given user's own rows; no route accepts a user id.
 */
@Service
public class NotificationService {
  public static final List<String> TYPES = List.of("mention", "comment_reply", "assignment", "permission_change", "sheet_restored");
  /** Security-relevant: always delivered in-app, cannot be muted. */
  public static final List<String> MANDATORY = List.of("permission_change");

  public record NotificationDto(String id, String type, UUID workspaceId, UUID sheetId, UUID threadId, UUID actorId, String actorName,
                                JsonNode payload, String createdAt, String readAt) {}

  public record PageDto(List<NotificationDto> items, String nextBefore, int unreadCount) {}

  public record UnreadDto(int unreadCount) {}

  public record PreferenceDto(String type, boolean inApp, boolean email, boolean mandatory) {}

  public record PreferenceInput(String type, boolean inApp, boolean email) {}

  /**
   * What a user may see: their own rows only, and workspace notifications only while they are still
   * a member. A permission change stays visible after removal, because it is the message that says so.
   */
  private static final String VISIBLE = """
      n.user_id = ? AND (n.workspace_id IS NULL OR n.type = 'permission_change'
        OR EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = n.workspace_id AND m.user_id = n.user_id))""";

  private static final String SELECT = """
      SELECT n.id::text AS id, n.type::text AS type, n.workspace_id, n.sheet_id, n.thread_id, n.actor_id, u.display_name AS actor_name,
             n.payload::text AS payload, n.created_at, n.read_at
        FROM notifications n LEFT JOIN users u ON u.id = n.actor_id""";

  private final JdbcTemplate db;
  private final TransactionTemplate tx;
  private final AuditService audit;
  private final ObjectMapper mapper;

  public NotificationService(JdbcTemplate db, TransactionTemplate tx, AuditService audit, ObjectMapper mapper) {
    this.db = db;
    this.tx = tx;
    this.audit = audit;
    this.mapper = mapper;
  }

  private NotificationDto row(ResultSet rs, int n) throws SQLException {
    JsonNode payload;
    try {
      payload = mapper.readTree(rs.getString("payload"));
    } catch (JsonProcessingException e) {
      payload = mapper.createObjectNode();
    }
    return new NotificationDto(rs.getString("id"), rs.getString("type"), rs.getObject("workspace_id", UUID.class),
        rs.getObject("sheet_id", UUID.class), rs.getObject("thread_id", UUID.class), rs.getObject("actor_id", UUID.class),
        rs.getString("actor_name"), payload, Times.iso(rs, "created_at"), Times.iso(rs, "read_at"));
  }

  public int unreadCount(UUID userId) {
    Integer n = db.queryForObject("SELECT count(*)::int FROM notifications n WHERE " + VISIBLE + " AND n.read_at IS NULL", Integer.class,
        userId);
    return n == null ? 0 : n;
  }

  public PageDto list(UUID userId, int limit, String before, boolean unreadOnly) {
    StringBuilder where = new StringBuilder(VISIBLE);
    List<Object> args = new ArrayList<>(List.of(userId));
    if (before != null) {
      where.append(" AND n.id < ?::bigint");
      args.add(before);
    }
    if (unreadOnly) where.append(" AND n.read_at IS NULL");
    args.add(limit + 1);
    List<NotificationDto> rows = db.query(SELECT + " WHERE " + where + " ORDER BY n.id DESC LIMIT ?", this::row, args.toArray());
    List<NotificationDto> page = rows.subList(0, Math.min(limit, rows.size()));
    String next = rows.size() > limit && !page.isEmpty() ? page.get(page.size() - 1).id() : null;
    return new PageDto(List.copyOf(page), next, unreadCount(userId));
  }

  /** One notification, if the user may see it (used by the live stream). */
  public NotificationDto getVisible(UUID userId, String id) {
    List<NotificationDto> rows = db.query(SELECT + " WHERE " + VISIBLE + " AND n.id = ?::bigint", this::row, userId, id);
    return rows.isEmpty() ? null : rows.get(0);
  }

  /** Replay after a reconnect: everything newer than {@code afterId}, oldest first, bounded. */
  public List<NotificationDto> since(UUID userId, String afterId, int limit) {
    return db.query(SELECT + " WHERE " + VISIBLE + " AND n.id > ?::bigint ORDER BY n.id ASC LIMIT ?", this::row, userId, afterId, limit);
  }

  public String latestId(UUID userId) {
    String id = db.queryForObject("SELECT max(id)::text FROM notifications WHERE user_id = ?", String.class, userId);
    return id == null ? "0" : id;
  }

  public UnreadDto markRead(UUID userId, List<String> ids) {
    db.update("UPDATE notifications SET read_at = now() WHERE user_id = ? AND id = ANY(?::bigint[]) AND read_at IS NULL", userId,
        ids.toArray(String[]::new));
    return new UnreadDto(unreadCount(userId));
  }

  public UnreadDto markAllRead(UUID userId, String upTo) {
    if (upTo != null) {
      db.update("UPDATE notifications SET read_at = now() WHERE user_id = ? AND read_at IS NULL AND id <= ?::bigint", userId, upTo);
    } else {
      db.update("UPDATE notifications SET read_at = now() WHERE user_id = ? AND read_at IS NULL", userId);
    }
    return new UnreadDto(unreadCount(userId));
  }

  public List<PreferenceDto> preferences(UUID userId) {
    Map<String, boolean[]> byType = new HashMap<>();
    db.query("SELECT type::text AS type, in_app, email FROM notification_preferences WHERE user_id = ?",
        (ResultSet rs) -> {
          byType.put(rs.getString("type"), new boolean[] {rs.getBoolean("in_app"), rs.getBoolean("email")});
        }, userId);
    List<PreferenceDto> out = new ArrayList<>();
    for (String type : TYPES) {
      boolean mandatory = MANDATORY.contains(type);
      boolean[] r = byType.get(type);
      out.add(new PreferenceDto(type, mandatory || r == null || r[0], r != null && r[1], mandatory));
    }
    return out;
  }

  public List<PreferenceDto> updatePreferences(Actor actor, List<PreferenceInput> items) {
    for (PreferenceInput i : items) {
      if (MANDATORY.contains(i.type()) && !i.inApp()) {
        throw ApiException.badRequest("MANDATORY_NOTIFICATION", i.type() + " notifications cannot be turned off", null);
      }
    }
    tx.executeWithoutResult(s -> {
      for (PreferenceInput i : items) {
        db.update("""
            INSERT INTO notification_preferences (user_id, type, in_app, email) VALUES (?, ?::notification_type, ?, ?)
            ON CONFLICT (user_id, type) DO UPDATE SET in_app = EXCLUDED.in_app, email = EXCLUDED.email, updated_at = now()""",
            actor.userId(), i.type(), i.inApp(), i.email());
      }
      List<Map<String, Object>> changes = new ArrayList<>();
      for (PreferenceInput i : items) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("type", i.type());
        m.put("inApp", i.inApp());
        m.put("email", i.email());
        changes.add(m);
      }
      audit.record(new AuditService.Event("notification.preferences_updated", null, actor.userId(), "user", actor.userId().toString(),
          Map.of("changes", changes), actor.requestId(), actor.ip()));
    });
    return preferences(actor.userId());
  }
}
