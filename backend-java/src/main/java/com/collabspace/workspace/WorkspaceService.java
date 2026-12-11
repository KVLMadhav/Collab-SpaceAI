package com.collabspace.workspace;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import com.collabspace.audit.AuditService;
import com.collabspace.common.ApiException;
import com.collabspace.common.Cursors;
import com.collabspace.common.Page;
import com.collabspace.common.Times;
import com.collabspace.identity.Actor;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * Port of the Day 1 parts of workspace/service.ts: create, list, read, rename, members (list, add,
 * change role, remove, leave) and the audit log. Day 4 invitations, ownership transfer and
 * notification outbox events are NOT ported.
 */
@Service
public class WorkspaceService {
  private final JdbcTemplate db;
  private final Policy policy;
  private final AuditService audit;
  private final ObjectMapper mapper;

  public WorkspaceService(JdbcTemplate db, Policy policy, AuditService audit, ObjectMapper mapper) {
    this.db = db;
    this.policy = policy;
    this.audit = audit;
    this.mapper = mapper;
  }

  public record WorkspaceDto(UUID id, String name, Role role, int memberCount, String createdAt, String updatedAt) {}

  public record MemberDto(UUID userId, String email, String displayName, Role role, String joinedAt) {}

  public record MemberResult(UUID userId, Role role) {}

  public record AuditEventDto(String id, String action, UUID actorUserId, String targetType, String targetId, JsonNode metadata,
                              String requestId, String createdAt) {}

  private static final String WORKSPACE_SELECT = """
      SELECT w.id, w.name, m.role::text AS role, w.created_at, w.updated_at,
             (SELECT count(*) FROM workspace_members mc WHERE mc.workspace_id = w.id)::int AS member_count,
             to_char(w.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS cursor_ts
        FROM workspaces w
        JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = ?""";

  private record Row(WorkspaceDto dto, String cursorTs) {}

  private static Row row(ResultSet rs, int i) throws SQLException {
    return new Row(new WorkspaceDto(rs.getObject("id", UUID.class), rs.getString("name"), Role.valueOf(rs.getString("role")),
        rs.getInt("member_count"), Times.iso(rs, "created_at"), Times.iso(rs, "updated_at")), rs.getString("cursor_ts"));
  }

  private WorkspaceDto getForMember(UUID userId, UUID workspaceId) {
    List<Row> rows = db.query(WORKSPACE_SELECT + " WHERE w.id = ?", WorkspaceService::row, userId, workspaceId);
    if (rows.isEmpty()) throw ApiException.notFound("Workspace");
    return rows.get(0).dto();
  }

  private void event(Actor a, String action, UUID workspaceId, String targetType, String targetId, Map<String, ?> metadata) {
    audit.record(new AuditService.Event(action, workspaceId, a.userId(), targetType, targetId, metadata, a.requestId(), a.ip()));
  }

  /** Lock the workspace row so "last owner" checks cannot race. */
  private void lockMembers(UUID workspaceId) {
    db.query("SELECT 1 FROM workspaces WHERE id = ? FOR UPDATE", rs -> {}, workspaceId);
  }

  private int ownerCount(UUID workspaceId) {
    return db.queryForObject("SELECT count(*)::int FROM workspace_members WHERE workspace_id = ? AND role = 'OWNER'", Integer.class,
        workspaceId);
  }

  private Role memberRole(UUID workspaceId, UUID userId) {
    List<String> r = db.queryForList("SELECT role::text FROM workspace_members WHERE workspace_id = ? AND user_id = ?", String.class,
        workspaceId, userId);
    return r.isEmpty() ? null : Role.valueOf(r.get(0));
  }

  /** ADMINs cannot grant OWNER and cannot change or remove an OWNER or another ADMIN. */
  static void assertCanManage(Role actorRole, Role targetCurrent, Role targetNew) {
    if (actorRole == Role.OWNER) return;
    if (targetCurrent != null && targetCurrent.rank > actorRole.rank) throw ApiException.forbidden("Only an owner can change an owner");
    if (targetCurrent == Role.ADMIN) throw ApiException.forbidden("Only an owner can change or remove an admin");
    if (targetNew != null && targetNew.rank > actorRole.rank) throw ApiException.forbidden("Only an owner can grant the owner role");
  }

  @Transactional
  public WorkspaceDto create(Actor actor, String name) {
    UUID id = db.queryForObject("INSERT INTO workspaces (name, created_by) VALUES (?, ?) RETURNING id", UUID.class, name, actor.userId());
    db.update("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'OWNER')", id, actor.userId());
    event(actor, "workspace.created", id, "workspace", id.toString(), Map.of("name", name));
    return getForMember(actor.userId(), id);
  }

  public Page<WorkspaceDto> listForUser(UUID userId, int limit, String cursor) {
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
    List<Row> rows = after == null
        ? db.query(WORKSPACE_SELECT + " ORDER BY w.created_at, w.id LIMIT ?", WorkspaceService::row, userId, limit + 1)
        : db.query(WORKSPACE_SELECT + " WHERE (w.created_at, w.id) > ((?::timestamp) AT TIME ZONE 'UTC', ?::uuid) ORDER BY w.created_at, w.id LIMIT ?",
            WorkspaceService::row, userId, t, i, limit + 1);
    List<Row> page = rows.subList(0, Math.min(limit, rows.size()));
    String next = null;
    if (rows.size() > limit && !page.isEmpty()) {
      Row last = page.get(page.size() - 1);
      Map<String, String> c = new LinkedHashMap<>();
      c.put("t", last.cursorTs());
      c.put("i", last.dto().id().toString());
      next = Cursors.encode(c);
    }
    return new Page<>(page.stream().map(Row::dto).toList(), next);
  }

  public WorkspaceDto get(Actor actor, UUID workspaceId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.WORKSPACE_READ);
    return getForMember(actor.userId(), workspaceId);
  }

  @Transactional
  public WorkspaceDto rename(Actor actor, UUID workspaceId, String name) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.WORKSPACE_UPDATE);
    db.update("UPDATE workspaces SET name = ?, updated_at = now() WHERE id = ?", name, workspaceId);
    event(actor, "workspace.updated", workspaceId, "workspace", workspaceId.toString(), Map.of("name", name));
    return getForMember(actor.userId(), workspaceId);
  }

  public List<MemberDto> listMembers(Actor actor, UUID workspaceId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.MEMBERS_READ);
    return db.query(
        """
        SELECT m.user_id, u.email::text AS email, u.display_name, m.role::text AS role, m.created_at
          FROM workspace_members m JOIN users u ON u.id = m.user_id
         WHERE m.workspace_id = ?
         ORDER BY m.created_at, m.user_id
         LIMIT 1000""",
        (rs, n) -> new MemberDto(rs.getObject("user_id", UUID.class), rs.getString("email"), rs.getString("display_name"),
            Role.valueOf(rs.getString("role")), Times.iso(rs, "created_at")),
        workspaceId);
  }

  @Transactional
  public MemberResult addMember(Actor actor, UUID workspaceId, String email, Role role) {
    Role actorRole = policy.authorize(actor.userId(), workspaceId, Role.Action.MEMBERS_MANAGE);
    assertCanManage(actorRole, null, role);
    List<UUID> ids = db.queryForList("SELECT id FROM users WHERE email = ?::citext", UUID.class, email);
    if (ids.isEmpty()) throw ApiException.notFound("User");
    UUID userId = ids.get(0);
    int inserted = db.update("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?::workspace_role) ON CONFLICT DO NOTHING",
        workspaceId, userId, role.name());
    if (inserted == 0) throw ApiException.conflict("ALREADY_MEMBER", "This user is already a member");
    event(actor, "member.added", workspaceId, "user", userId.toString(), Map.of("role", role.name()));
    return new MemberResult(userId, role);
  }

  @Transactional
  public MemberResult changeRole(Actor actor, UUID workspaceId, UUID targetUserId, Role role) {
    Role actorRole = policy.authorize(actor.userId(), workspaceId, Role.Action.MEMBERS_MANAGE);
    lockMembers(workspaceId);
    Role current = memberRole(workspaceId, targetUserId);
    if (current == null) throw ApiException.notFound("Member");
    assertCanManage(actorRole, current, role);
    if (current == Role.OWNER && role != Role.OWNER && ownerCount(workspaceId) <= 1) {
      throw ApiException.conflict("LAST_OWNER", "A workspace must keep at least one owner");
    }
    db.update("UPDATE workspace_members SET role = ?::workspace_role, updated_at = now() WHERE workspace_id = ? AND user_id = ?",
        role.name(), workspaceId, targetUserId);
    event(actor, "member.role_changed", workspaceId, "user", targetUserId.toString(), Map.of("from", current.name(), "to", role.name()));
    return new MemberResult(targetUserId, role);
  }

  @Transactional
  public void removeMember(Actor actor, UUID workspaceId, UUID targetUserId) {
    boolean leavingSelf = targetUserId.equals(actor.userId());
    Role actorRole = policy.authorize(actor.userId(), workspaceId, leavingSelf ? Role.Action.WORKSPACE_READ : Role.Action.MEMBERS_MANAGE);
    lockMembers(workspaceId);
    Role current = memberRole(workspaceId, targetUserId);
    if (current == null) throw ApiException.notFound("Member");
    if (!leavingSelf) assertCanManage(actorRole, current, null);
    if (current == Role.OWNER && ownerCount(workspaceId) <= 1) {
      throw ApiException.conflict("LAST_OWNER", "A workspace must keep at least one owner");
    }
    db.update("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?", workspaceId, targetUserId);
    event(actor, leavingSelf ? "member.left" : "member.removed", workspaceId, "user", targetUserId.toString(),
        Map.of("role", current.name()));
  }

  public Page<AuditEventDto> listAudit(Actor actor, UUID workspaceId, int limit, String cursor) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.AUDIT_READ);
    JsonNode before = Cursors.decode(cursor);
    if (before != null && !(before.isTextual() && before.asText().matches("^\\d{1,19}$"))) throw Cursors.invalid();
    String sql = """
        SELECT id::text AS id, action, actor_user_id, target_type, target_id, metadata::text AS metadata, request_id, created_at
          FROM audit_events WHERE workspace_id = ? %s
         ORDER BY audit_events.id DESC LIMIT ?""".formatted(before != null ? "AND id < ?::bigint" : "");
    List<Object> args = new ArrayList<>(List.of(workspaceId));
    if (before != null) args.add(before.asText());
    args.add(limit + 1);
    List<AuditEventDto> rows = db.query(sql, (rs, n) -> {
      try {
        return new AuditEventDto(rs.getString("id"), rs.getString("action"), rs.getObject("actor_user_id", UUID.class),
            rs.getString("target_type"), rs.getString("target_id"), mapper.readTree(rs.getString("metadata")), rs.getString("request_id"),
            Times.iso(rs, "created_at"));
      } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
        throw new IllegalStateException(e);
      }
    }, args.toArray());
    List<AuditEventDto> page = rows.subList(0, Math.min(limit, rows.size()));
    String next = rows.size() > limit && !page.isEmpty() ? Cursors.encode(page.get(page.size() - 1).id()) : null;
    return new Page<>(page, next);
  }
}
