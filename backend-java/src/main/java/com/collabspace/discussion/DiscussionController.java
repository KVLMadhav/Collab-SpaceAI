package com.collabspace.discussion;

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

/** Port of apps/api/src/modules/discussion/routes.ts (Day 4 comments and assignment history). */
@RestController
@RequestMapping("/api/v1/workspaces/{workspaceId}/sheets/{sheetId}")
public class DiscussionController {
  private static final Set<String> STATUSES = Set.of("open", "resolved", "all");

  private final DiscussionService discussion;

  public DiscussionController(DiscussionService discussion) {
    this.discussion = discussion;
  }

  /** anchorSchema: a discriminated union on "kind", every variant strict. */
  static Anchors.Anchor anchor(Check c, JsonNode body) {
    JsonNode a = body.get("anchor");
    String path = "body/anchor";
    if (a == null || !a.isObject()) {
      c.issue(path, a == null ? "Invalid input: expected object, received undefined" : "Invalid input: expected object");
      return null;
    }
    String kind = a.path("kind").isTextual() ? a.path("kind").asText() : null;
    if (kind == null || !Anchors.KINDS.contains(kind)) {
      c.issue(path + "/kind", "Invalid input");
      return null;
    }
    Set<String> allowed = kind.equals("sheet") ? Set.of("kind") : kind.equals("cell") ? Set.of("kind", "rowId", "columnId") : Set.of("kind", "id");
    boolean ok = true;
    for (var it = a.fieldNames(); it.hasNext();) {
      String f = it.next();
      if (!allowed.contains(f)) {
        c.issue(path, "Unrecognized key: \"" + f + "\"");
        ok = false;
      }
    }
    String id = null;
    String rowId = null;
    String columnId = null;
    for (String f : allowed) {
      if (f.equals("kind")) continue;
      JsonNode v = a.get(f);
      if (v == null || !v.isTextual() || !Check.UUID_RE.matcher(v.asText()).matches()) {
        c.issue(path + "/" + f, v == null ? "Invalid input: expected string, received undefined" : "Invalid UUID");
        ok = false;
        continue;
      }
      switch (f) {
        case "id" -> id = v.asText();
        case "rowId" -> rowId = v.asText();
        default -> columnId = v.asText();
      }
    }
    return ok ? new Anchors.Anchor(kind, id, rowId, columnId) : null;
  }

  @GetMapping("/threads")
  public Page<DiscussionService.ThreadDto> list(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                                @RequestParam(required = false) String status,
                                                @RequestParam(required = false) String limit,
                                                @RequestParam(required = false) String cursor) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID sheet = c.uuidParam("sheetId", sheetId);
    String st = c.queryEnum("status", status, STATUSES, "all");
    int lim = c.queryInt("limit", limit, 1, 100, 50);
    String cur = c.queryString("cursor", cursor, 200);
    c.done();
    Actor actor = auth.actor();
    return discussion.list(actor, ws, sheet, st, lim, cur);
  }

  /** 201 when created; 200 with the same thread when the clientRequestId was already used (retry). */
  @PostMapping("/threads")
  public ResponseEntity<DiscussionService.ThreadDto> create(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                                            @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID sheet = c.uuidParam("sheetId", sheetId);
    JsonNode body = c.object(raw);
    Anchors.Anchor anchor = anchor(c, body);
    String text = CommentBodies.validate(c, body, "body");
    String requestId = c.uuidBody(body, "clientRequestId");
    c.strict(body, "anchor", "body", "clientRequestId");
    c.done();
    Actor actor = auth.actor();
    DiscussionService.Result res = discussion.createThread(actor, ws, sheet, anchor, text, UUID.fromString(requestId));
    return ResponseEntity.status(res.created() ? 201 : 200).body(res.thread());
  }

  @GetMapping("/threads/{threadId}")
  public DiscussionService.ThreadDto get(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                         @PathVariable String threadId) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID sheet = c.uuidParam("sheetId", sheetId);
    UUID thread = c.uuidParam("threadId", threadId);
    c.done();
    Actor actor = auth.actor();
    return discussion.get(actor, ws, sheet, thread);
  }

  @PostMapping("/threads/{threadId}/comments")
  public ResponseEntity<DiscussionService.ThreadDto> reply(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                                           @PathVariable String threadId, @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID sheet = c.uuidParam("sheetId", sheetId);
    UUID thread = c.uuidParam("threadId", threadId);
    JsonNode body = c.object(raw);
    String text = CommentBodies.validate(c, body, "body");
    String requestId = c.uuidBody(body, "clientRequestId");
    c.strict(body, "body", "clientRequestId");
    c.done();
    Actor actor = auth.actor();
    DiscussionService.Result res = discussion.reply(actor, ws, sheet, thread, text, UUID.fromString(requestId));
    return ResponseEntity.status(res.created() ? 201 : 200).body(res.thread());
  }

  @PatchMapping("/threads/{threadId}/comments/{commentId}")
  public DiscussionService.ThreadDto edit(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                          @PathVariable String threadId, @PathVariable String commentId,
                                          @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID sheet = c.uuidParam("sheetId", sheetId);
    UUID thread = c.uuidParam("threadId", threadId);
    UUID comment = c.uuidParam("commentId", commentId);
    JsonNode body = c.object(raw);
    String text = CommentBodies.validate(c, body, "body");
    c.strict(body, "body");
    c.done();
    Actor actor = auth.actor();
    return discussion.edit(actor, ws, sheet, thread, comment, text);
  }

  @DeleteMapping("/threads/{threadId}/comments/{commentId}")
  public ResponseEntity<Void> remove(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                     @PathVariable String threadId, @PathVariable String commentId) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID sheet = c.uuidParam("sheetId", sheetId);
    UUID thread = c.uuidParam("threadId", threadId);
    UUID comment = c.uuidParam("commentId", commentId);
    c.done();
    Actor actor = auth.actor();
    discussion.remove(actor, ws, sheet, thread, comment);
    return ResponseEntity.noContent().build();
  }

  @PostMapping("/threads/{threadId}/resolve")
  public DiscussionService.ThreadDto resolve(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                             @PathVariable String threadId) {
    return setResolved(auth, workspaceId, sheetId, threadId, true);
  }

  @PostMapping("/threads/{threadId}/reopen")
  public DiscussionService.ThreadDto reopen(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                            @PathVariable String threadId) {
    return setResolved(auth, workspaceId, sheetId, threadId, false);
  }

  private DiscussionService.ThreadDto setResolved(Auth auth, String workspaceId, String sheetId, String threadId, boolean resolved) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID sheet = c.uuidParam("sheetId", sheetId);
    UUID thread = c.uuidParam("threadId", threadId);
    c.done();
    Actor actor = auth.actor();
    return discussion.setResolved(actor, ws, sheet, thread, resolved);
  }

  @GetMapping("/assignment-history")
  public Map<String, List<DiscussionService.AssignmentEventDto>> assignmentHistory(Auth auth, @PathVariable String workspaceId,
                                                                                   @PathVariable String sheetId,
                                                                                   @RequestParam(required = false) String taskId,
                                                                                   @RequestParam(required = false) String limit) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID sheet = c.uuidParam("sheetId", sheetId);
    UUID task = null;
    if (taskId != null) {
      if (!Check.UUID_RE.matcher(taskId).matches()) c.issue("querystring/taskId", "Invalid UUID");
      else task = UUID.fromString(taskId);
    }
    int lim = c.queryInt("limit", limit, 1, 100, 50);
    c.done();
    Actor actor = auth.actor();
    return Map.of("items", discussion.assignmentHistory(actor, ws, sheet, task, lim));
  }
}
