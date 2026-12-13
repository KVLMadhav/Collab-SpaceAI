package com.collabspace.collab;

import com.collabspace.common.Check;
import com.collabspace.identity.Actor;
import com.collabspace.identity.Auth;
import com.collabspace.sheets.Dtos;
import com.fasterxml.jackson.databind.JsonNode;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** Presence and checkpoints (collaboration/routes.ts). The WebSocket itself is {@link CollabSocket}. */
@RestController
@RequestMapping("/api/v1")
public class CollabController {
  private final CollabHub hub;

  public CollabController(CollabHub hub) {
    this.hub = hub;
  }

  @GetMapping("/workspaces/{workspaceId}/presence")
  public Map<String, List<CollabHub.PresenceItem>> presence(Auth auth, @PathVariable String workspaceId) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    c.done();
    Actor actor = auth.actor();
    return Map.of("items", hub.presence(actor, ws));
  }

  @PostMapping("/workspaces/{workspaceId}/sheets/{sheetId}/checkpoint")
  public Dtos.SaveSheetContentResponse checkpoint(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                                  @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID sheet = c.uuidParam("sheetId", sheetId);
    JsonNode body = c.optionalObject(raw);
    body.fieldNames().forEachRemaining(f -> {
      if (!f.equals("label")) c.issue("body", "Unrecognized key: \"" + f + "\"");
    });
    String label = c.string(body, "label", 1, 100, true, false);
    c.done();
    Actor actor = auth.actor();
    return hub.checkpoint(actor, ws, sheet, label);
  }
}
