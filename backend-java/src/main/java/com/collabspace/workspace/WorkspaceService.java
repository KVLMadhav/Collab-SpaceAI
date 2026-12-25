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
import com.collabspace.common.AuthChanges;
import com.collabspace.notification.Outbox;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;
import com.collabspace.common.Cursors;
import com.collabspace.common.Page;
import com.collabspace.common.Times;
import com.collabspace.identity.Actor;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * create, list, read, rename, members (list, add, change role,
 * remove, leave), the audit log, and the Day 4 parts: ownership transfer, invitations, and
 * permission-change notifications through the outbox. Membership changes also tell live
 * collaboration connections to re-check access after commit.
 */
@Service
public class WorkspaceService {
  public static final int INVITATION_TTL_DAYS = 7;

  private final JdbcTemplate db;
  private final Policy policy;
  private final AuditService audit;
  private final ObjectMapper mapper;
  private final Outbox outbox;
  private final AuthChanges authChanges;
  private final SecureRandom random = new SecureRandom();

  public WorkspaceService(JdbcTemplate db, Policy policy, AuditService audit, ObjectMapper mapper, Outbox outbox,
                          AuthChanges authChanges) {
    this.db = db;
    this.policy = policy;
    this.audit = audit;
    this.mapper = mapper;
    this.outbox = outbox;
    this.authChanges = authChanges;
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
    // Lock order (workspace, then user) is the same as in AccountDeletionService, so the two cannot deadlock. FOR KEY SHARE
    // waits for a running account deletion; after it the email matches nobody, so a deleted account is never added.
    lockMembers(workspaceId);
    List<UUID> ids = db.queryForList("SELECT id FROM users WHERE email = ?::citext FOR KEY SHARE", UUID.class, email);
    if (ids.isEmpty()) throw ApiException.notFound("User");
    UUID userId = ids.get(0);
    int inserted = db.update("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?::workspace_role) ON CONFLICT DO NOTHING",
        workspaceId, userId, role.name());
    if (inserted == 0) throw ApiException.conflict("ALREADY_MEMBER", "This user is already a member");
    event(actor, "member.added", workspaceId, "user", userId.toString(), Map.of("role", role.name()));
    permissionEvent(workspaceId, userId, actor.userId(), "added", null, role.name());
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
    if (current != role) permissionEvent(workspaceId, targetUserId, actor.userId(), "role_changed", current.name(), role.name());
    // Live collaboration connections of this member pick up the new role after commit.
    authChanges.notify(AuthChanges.Event.member(workspaceId, targetUserId));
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
    if (!leavingSelf) permissionEvent(workspaceId, targetUserId, actor.userId(), "removed", current.name(), null);
    authChanges.notify(AuthChanges.Event.member(workspaceId, targetUserId));
  }

  // ------------------------------------------------------------------ Day 4: ownership

  public record TransferResult(UUID ownerId, String previousOwnerRole) {}

  /**
   * Give OWNER to another member. Only an owner may do it; the previous owner becomes ADMIN, so the
   * workspace always has an owner. Both people are notified and audited.
   */
  @Transactional
  public TransferResult transferOwnership(Actor actor, UUID workspaceId, UUID targetUserId) {
    Role actorRole = policy.authorize(actor.userId(), workspaceId, Role.Action.MEMBERS_MANAGE);
    if (actorRole != Role.OWNER) throw ApiException.forbidden("Only an owner can transfer ownership");
    if (targetUserId.equals(actor.userId())) throw ApiException.conflict("ALREADY_OWNER", "You already own this workspace");
    lockMembers(workspaceId);
    Role targetRole = memberRole(workspaceId, targetUserId);
    if (targetRole == null) throw ApiException.notFound("Member");
    db.update("UPDATE workspace_members SET role = 'OWNER', updated_at = now() WHERE workspace_id = ? AND user_id = ?", workspaceId,
        targetUserId);
    db.update("UPDATE workspace_members SET role = 'ADMIN', updated_at = now() WHERE workspace_id = ? AND user_id = ?", workspaceId,
        actor.userId());
    Map<String, Object> meta = new LinkedHashMap<>();
    meta.put("from", actor.userId().toString());
    meta.put("to", targetUserId.toString());
    meta.put("previousRoleOfNewOwner", targetRole.name());
    meta.put("newRoleOfPreviousOwner", "ADMIN");
    event(actor, "workspace.ownership_transferred", workspaceId, "user", targetUserId.toString(), meta);
    permissionEvent(workspaceId, targetUserId, actor.userId(), "ownership_received", targetRole.name(), "OWNER");
    permissionEvent(workspaceId, actor.userId(), actor.userId(), "ownership_given", "OWNER", "ADMIN");
    authChanges.notify(AuthChanges.Event.member(workspaceId, targetUserId));
    authChanges.notify(AuthChanges.Event.member(workspaceId, actor.userId()));
    return new TransferResult(targetUserId, "ADMIN");
  }

  // ------------------------------------------------------------------ Day 4: invitations

  public record InvitationDto(UUID id, String email, Role role, UUID invitedBy, String createdAt, String expiresAt, String status) {}

  /** Returned once, on create. Only the token's SHA-256 hash is stored. */
  public record CreatedInvitationDto(UUID id, String email, Role role, UUID invitedBy, String createdAt, String expiresAt,
                                     String status, String token) {}

  public record AcceptResult(UUID workspaceId, Role role) {}

  private static final String INVITATION_COLUMNS =
      "id, email::text AS email, role::text AS role, invited_by, created_at, expires_at, accepted_at, revoked_at, "
          + "(expires_at <= now()) AS expired";

  private static InvitationDto invitation(ResultSet rs, int n) throws SQLException {
    String status = rs.getTimestamp("accepted_at") != null ? "accepted"
        : rs.getTimestamp("revoked_at") != null ? "revoked"
        : rs.getBoolean("expired") ? "expired" : "pending";
    return new InvitationDto(rs.getObject("id", UUID.class), rs.getString("email"), Role.valueOf(rs.getString("role")),
        rs.getObject("invited_by", UUID.class), Times.iso(rs, "created_at"), Times.iso(rs, "expires_at"), status);
  }

  static byte[] hashToken(String token) {
    try {
      return MessageDigest.getInstance("SHA-256").digest(token.getBytes(StandardCharsets.UTF_8));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  /**
   * Invite by email. Returns a one-time token (only its hash is stored); the inviter shares the
   * link. Nothing is emailed. Accepting needs the token AND a signed-in account with that email.
   */
  @Transactional
  public CreatedInvitationDto createInvitation(Actor actor, UUID workspaceId, String email, Role role) {
    Role actorRole = policy.authorize(actor.userId(), workspaceId, Role.Action.MEMBERS_MANAGE);
    assertCanManage(actorRole, null, role);
    Integer members = db.queryForObject(
        "SELECT count(*)::int FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.email = ?::citext",
        Integer.class, workspaceId, email);
    if (members != null && members > 0) throw ApiException.conflict("ALREADY_MEMBER", "This person is already a member");
    // Replace an older open invitation for the same email (its link stops working).
    db.update("UPDATE workspace_invitations SET revoked_at = now() WHERE workspace_id = ? AND email = ?::citext "
        + "AND accepted_at IS NULL AND revoked_at IS NULL", workspaceId, email);
    byte[] raw = new byte[32];
    random.nextBytes(raw);
    String token = Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
    InvitationDto inv = db.query(
        "INSERT INTO workspace_invitations (workspace_id, email, role, token_hash, invited_by, expires_at) "
            + "VALUES (?, ?::citext, ?::workspace_role, ?, ?, now() + (?::int * interval '1 day')) RETURNING " + INVITATION_COLUMNS,
        WorkspaceService::invitation, workspaceId, email, role.name(), hashToken(token), actor.userId(), INVITATION_TTL_DAYS).get(0);
    event(actor, "invitation.created", workspaceId, "invitation", inv.id().toString(), Map.of("email", email, "role", role.name()));
    return new CreatedInvitationDto(inv.id(), inv.email(), inv.role(), inv.invitedBy(), inv.createdAt(), inv.expiresAt(), inv.status(),
        token);
  }

  public List<InvitationDto> listInvitations(Actor actor, UUID workspaceId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.MEMBERS_MANAGE);
    return db.query("SELECT " + INVITATION_COLUMNS + " FROM workspace_invitations WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 200",
        WorkspaceService::invitation, workspaceId);
  }

  @Transactional
  public void revokeInvitation(Actor actor, UUID workspaceId, UUID invitationId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.MEMBERS_MANAGE);
    int n = db.update("UPDATE workspace_invitations SET revoked_at = now() WHERE workspace_id = ? AND id = ? "
        + "AND accepted_at IS NULL AND revoked_at IS NULL", workspaceId, invitationId);
    if (n != 1) throw ApiException.notFound("Invitation");
    event(actor, "invitation.revoked", workspaceId, "invitation", invitationId.toString(), null);
  }

  private record PendingInvitation(UUID id, UUID workspaceId, Role role, UUID invitedBy, boolean accepted, boolean revoked,
                                   boolean expired) {}

  /** Accept with the token, signed in as the invited email. Wrong token or wrong account: same 404. */
  @Transactional
  public AcceptResult acceptInvitation(Actor actor, String token) {
    List<PendingInvitation> rows = db.query(
        "SELECT i.id, i.workspace_id, i.role::text AS role, i.invited_by, i.accepted_at IS NOT NULL AS accepted, "
            + "i.revoked_at IS NOT NULL AS revoked, i.expires_at <= now() AS expired "
            + "FROM workspace_invitations i JOIN users u ON u.email = i.email AND u.id = ? WHERE i.token_hash = ? FOR UPDATE OF i",
        (rs, n) -> new PendingInvitation(rs.getObject("id", UUID.class), rs.getObject("workspace_id", UUID.class),
            Role.valueOf(rs.getString("role")), rs.getObject("invited_by", UUID.class), rs.getBoolean("accepted"),
            rs.getBoolean("revoked"), rs.getBoolean("expired")),
        actor.userId(), hashToken(token));
    if (rows.isEmpty() || rows.get(0).revoked()) throw ApiException.notFound("Invitation");
    PendingInvitation inv = rows.get(0);
    if (inv.accepted()) throw ApiException.conflict("INVITATION_USED", "This invitation was already used");
    if (inv.expired()) throw new ApiException(410, "INVITATION_EXPIRED", "This invitation has expired. Ask for a new one.");
    lockMembers(inv.workspaceId());
    int inserted = db.update(
        "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?::workspace_role) ON CONFLICT DO NOTHING",
        inv.workspaceId(), actor.userId(), inv.role().name());
    if (inserted == 0) throw ApiException.conflict("ALREADY_MEMBER", "You are already a member of this workspace");
    db.update("UPDATE workspace_invitations SET accepted_at = now(), accepted_by = ? WHERE id = ?", actor.userId(), inv.id());
    Map<String, Object> meta = new LinkedHashMap<>();
    meta.put("role", inv.role().name());
    meta.put("invitedBy", inv.invitedBy() == null ? null : inv.invitedBy().toString());
    event(actor, "invitation.accepted", inv.workspaceId(), "invitation", inv.id().toString(), meta);
    if (inv.invitedBy() != null) {
      permissionEvent(inv.workspaceId(), inv.invitedBy(), actor.userId(), "invitation_accepted", null, inv.role().name());
    }
    authChanges.notify(AuthChanges.Event.member(inv.workspaceId(), actor.userId()));
    return new AcceptResult(inv.workspaceId(), inv.role());
  }

  /** Outbox event for a membership change, in the caller's transaction (delivered after commit). */
  private void permissionEvent(UUID workspaceId, UUID userId, UUID actorId, String change, String from, String to) {
    Map<String, Object> payload = new LinkedHashMap<>();
    payload.put("userId", userId.toString());
    payload.put("actorId", actorId.toString());
    payload.put("change", change);
    payload.put("from", from);
    payload.put("to", to);
    outbox.enqueue("member." + change + ":" + workspaceId + ":" + userId + ":" + UUID.randomUUID(), "member.permission_changed",
        workspaceId, payload);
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
