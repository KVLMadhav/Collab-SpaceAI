package com.collabspace.workspace;

import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import com.collabspace.common.Check;
import com.collabspace.common.Page;
import com.collabspace.identity.Actor;
import com.collabspace.identity.Auth;
import com.fasterxml.jackson.databind.JsonNode;

/** Port of the Day 1 routes in workspace/routes.ts. Every route requires a session (Actor parameter). */
@RestController
@RequestMapping("/api/v1")
public class WorkspaceController {
  public static final int PAGE_LIMIT_MAX = 100;
  public static final int PAGE_LIMIT_DEFAULT = 50;

  private final WorkspaceService workspaces;

  public WorkspaceController(WorkspaceService workspaces) {
    this.workspaces = workspaces;
  }

  /** Pagination query (limit 1..100, default 50; cursor at most 200 characters). */
  public record Paging(int limit, String cursor) {
    public static Paging of(Check c, String limit, String cursor) {
      return new Paging(c.queryInt("limit", limit, 1, PAGE_LIMIT_MAX, PAGE_LIMIT_DEFAULT), c.queryString("cursor", cursor, 200));
    }
  }

  @GetMapping("/workspaces")
  public Page<WorkspaceService.WorkspaceDto> list(Auth auth, @RequestParam(required = false) String limit,
                                                  @RequestParam(required = false) String cursor) {
    Check c = new Check();
    Paging p = Paging.of(c, limit, cursor);
    c.done();
    Actor actor = auth.actor();
    return workspaces.listForUser(actor.userId(), p.limit(), p.cursor());
  }

  @PostMapping("/workspaces")
  public ResponseEntity<WorkspaceService.WorkspaceDto> create(Auth auth, @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    String name = c.string(c.object(raw), "name", 1, 120, true, true);
    c.done();
    Actor actor = auth.actor();
    return ResponseEntity.status(201).body(workspaces.create(actor, name));
  }

  @GetMapping("/workspaces/{workspaceId}")
  public WorkspaceService.WorkspaceDto get(Auth auth, @PathVariable String workspaceId) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    c.done();
    Actor actor = auth.actor();
    return workspaces.get(actor, ws);
  }

  @PatchMapping("/workspaces/{workspaceId}")
  public WorkspaceService.WorkspaceDto rename(Auth auth, @PathVariable String workspaceId, @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    String name = c.string(c.object(raw), "name", 1, 120, true, true);
    c.done();
    Actor actor = auth.actor();
    return workspaces.rename(actor, ws, name);
  }

  @GetMapping("/workspaces/{workspaceId}/members")
  public Map<String, List<WorkspaceService.MemberDto>> members(Auth auth, @PathVariable String workspaceId) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    c.done();
    Actor actor = auth.actor();
    return Map.of("items", workspaces.listMembers(actor, ws));
  }

  @PostMapping("/workspaces/{workspaceId}/members")
  public ResponseEntity<WorkspaceService.MemberResult> addMember(Auth auth, @PathVariable String workspaceId,
                                                                 @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    JsonNode body = c.object(raw);
    String email = c.email(body, "email");
    String role = c.enumValue(body, "role", Role.NAMES);
    c.done();
    Actor actor = auth.actor();
    return ResponseEntity.status(201).body(workspaces.addMember(actor, ws, email, Role.valueOf(role)));
  }

  @PatchMapping("/workspaces/{workspaceId}/members/{userId}")
  public WorkspaceService.MemberResult changeRole(Auth auth, @PathVariable String workspaceId, @PathVariable String userId,
                                                  @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID target = c.uuidParam("userId", userId);
    String role = c.enumValue(c.object(raw), "role", Role.NAMES);
    c.done();
    Actor actor = auth.actor();
    return workspaces.changeRole(actor, ws, target, Role.valueOf(role));
  }

  @DeleteMapping("/workspaces/{workspaceId}/members/{userId}")
  public ResponseEntity<Void> removeMember(Auth auth, @PathVariable String workspaceId, @PathVariable String userId) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID target = c.uuidParam("userId", userId);
    c.done();
    Actor actor = auth.actor();
    workspaces.removeMember(actor, ws, target);
    return ResponseEntity.noContent().build();
  }

  // ---------------------------------------------------------------- Day 4: ownership and invitations
  private static final Set<String> INVITE_ROLES = Set.of("ADMIN", "EDITOR", "COMMENTER", "VIEWER");

  @PostMapping("/workspaces/{workspaceId}/transfer-ownership")
  public WorkspaceService.TransferResult transferOwnership(Auth auth, @PathVariable String workspaceId,
                                                           @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    JsonNode body = c.object(raw);
    String target = c.uuidBody(body, "userId");
    c.strict(body, "userId");
    c.done();
    Actor actor = auth.actor();
    return workspaces.transferOwnership(actor, ws, UUID.fromString(target));
  }

  @PostMapping("/workspaces/{workspaceId}/invitations")
  public ResponseEntity<WorkspaceService.CreatedInvitationDto> createInvitation(Auth auth, @PathVariable String workspaceId,
                                                                                @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    JsonNode body = c.object(raw);
    String email = c.email(body, "email");
    String role = c.enumValue(body, "role", INVITE_ROLES);
    c.strict(body, "email", "role");
    c.done();
    Actor actor = auth.actor();
    return ResponseEntity.status(201).body(workspaces.createInvitation(actor, ws, email, Role.valueOf(role)));
  }

  @GetMapping("/workspaces/{workspaceId}/invitations")
  public Map<String, List<WorkspaceService.InvitationDto>> invitations(Auth auth, @PathVariable String workspaceId) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    c.done();
    Actor actor = auth.actor();
    return Map.of("items", workspaces.listInvitations(actor, ws));
  }

  @DeleteMapping("/workspaces/{workspaceId}/invitations/{invitationId}")
  public ResponseEntity<Void> revokeInvitation(Auth auth, @PathVariable String workspaceId, @PathVariable String invitationId) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID inv = c.uuidParam("invitationId", invitationId);
    c.done();
    Actor actor = auth.actor();
    workspaces.revokeInvitation(actor, ws, inv);
    return ResponseEntity.noContent().build();
  }

  @PostMapping("/invitations/accept")
  public WorkspaceService.AcceptResult acceptInvitation(Auth auth, @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    JsonNode body = c.object(raw);
    String token = c.string(body, "token", 20, 200, false, true);
    c.strict(body, "token");
    c.done();
    Actor actor = auth.actor();
    return workspaces.acceptInvitation(actor, token);
  }

  @GetMapping("/workspaces/{workspaceId}/audit-events")
  public Page<WorkspaceService.AuditEventDto> audit(Auth auth, @PathVariable String workspaceId,
                                                    @RequestParam(required = false) String limit,
                                                    @RequestParam(required = false) String cursor) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    Paging p = Paging.of(c, limit, cursor);
    c.done();
    Actor actor = auth.actor();
    return workspaces.listAudit(actor, ws, p.limit(), p.cursor());
  }
}
