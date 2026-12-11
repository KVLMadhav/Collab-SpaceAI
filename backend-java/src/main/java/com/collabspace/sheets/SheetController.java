package com.collabspace.sheets;

import java.util.UUID;

import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import com.collabspace.common.Check;
import com.collabspace.common.Page;
import com.collabspace.identity.Actor;
import com.collabspace.identity.Auth;
import com.collabspace.sheets.content.SheetType;
import com.collabspace.workspace.WorkspaceController.Paging;
import com.fasterxml.jackson.databind.JsonNode;

/** Port of sheets/routes.ts: catalog, content (with ETag), revision history and links. */
@RestController
@RequestMapping("/api/v1/workspaces/{workspaceId}/sheets")
public class SheetController {
  private final SheetService sheets;
  private final ContentService contents;

  public SheetController(SheetService sheets, ContentService contents) {
    this.sheets = sheets;
    this.contents = contents;
  }

  private record Ids(UUID workspace, UUID sheet, UUID revision) {}

  private static Ids ids(Check c, String workspaceId, String sheetId, String revisionId) {
    UUID ws = c.uuidParam("workspaceId", workspaceId);
    UUID sh = sheetId == null ? null : c.uuidParam("sheetId", sheetId);
    UUID rv = revisionId == null ? null : c.uuidParam("revisionId", revisionId);
    return new Ids(ws, sh, rv);
  }

  @GetMapping
  public Page<Dtos.SheetDto> list(Auth auth, @PathVariable String workspaceId, @RequestParam(required = false) String status,
                                  @RequestParam(required = false) String limit, @RequestParam(required = false) String cursor) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, null, null);
    String st = c.queryEnum("status", status, java.util.Set.of("ACTIVE", "ARCHIVED"), "ACTIVE");
    Paging p = Paging.of(c, limit, cursor);
    c.done();
    return sheets.list(auth.actor(), id.workspace(), st, p.limit(), p.cursor());
  }

  @PostMapping
  public ResponseEntity<Dtos.SheetDto> create(Auth auth, @PathVariable String workspaceId, @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, null, null);
    JsonNode body = c.object(raw);
    String type = c.enumValue(body, "type", SheetType.NAMES);
    String title = c.string(body, "title", 1, 200, true, true);
    c.done();
    return ResponseEntity.status(201).body(sheets.create(auth.actor(), id.workspace(), SheetType.valueOf(type), title));
  }

  @GetMapping("/{sheetId}")
  public Dtos.SheetDto get(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, null);
    c.done();
    return sheets.get(auth.actor(), id.workspace(), id.sheet());
  }

  @PatchMapping("/{sheetId}")
  public Dtos.SheetDto rename(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                              @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, null);
    String title = c.string(c.object(raw), "title", 1, 200, true, true);
    c.done();
    return sheets.rename(auth.actor(), id.workspace(), id.sheet(), title);
  }

  @PostMapping("/{sheetId}/move")
  public Dtos.SheetDto move(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                            @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, null);
    Integer index = c.integer(c.object(raw), "index", 0, 100_000, true);
    c.done();
    return sheets.move(auth.actor(), id.workspace(), id.sheet(), index);
  }

  @PostMapping("/{sheetId}/archive")
  public Dtos.SheetDto archive(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, null);
    c.done();
    return sheets.setArchived(auth.actor(), id.workspace(), id.sheet(), true);
  }

  @PostMapping("/{sheetId}/restore")
  public Dtos.SheetDto restore(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, null);
    c.done();
    return sheets.setArchived(auth.actor(), id.workspace(), id.sheet(), false);
  }

  @PostMapping("/{sheetId}/duplicate")
  public ResponseEntity<Dtos.SheetDto> duplicate(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                                 @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, null);
    String title = c.string(c.object(raw), "title", 1, 200, true, false);
    c.done();
    return ResponseEntity.status(201).body(sheets.duplicate(auth.actor(), id.workspace(), id.sheet(), title));
  }

  @DeleteMapping("/{sheetId}")
  public ResponseEntity<Void> remove(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, null);
    c.done();
    sheets.remove(auth.actor(), id.workspace(), id.sheet());
    return ResponseEntity.noContent().build();
  }

  @GetMapping("/{sheetId}/content")
  public ResponseEntity<Dtos.SheetContentDto> content(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, null);
    c.done();
    Dtos.SheetContentDto dto = contents.get(auth.actor(), id.workspace(), id.sheet());
    return ResponseEntity.ok().header("etag", "\"" + dto.version() + "\"").body(dto);
  }

  @PutMapping("/{sheetId}/content")
  public ResponseEntity<Dtos.SaveSheetContentResponse> save(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                                            @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, null);
    JsonNode body = c.object(raw);
    Integer baseVersion = c.integer(body, "baseVersion", 1, Integer.MAX_VALUE, true);
    JsonNode content = body.get("content");
    if (content == null || !content.isObject()) c.issue("body/content", "Invalid input: expected record");
    Boolean checkpoint = c.bool(body, "checkpoint");
    String label = c.string(body, "label", 1, 100, true, false);
    c.done();
    Actor actor = auth.actor();
    Dtos.SaveSheetContentResponse res =
        contents.save(actor, id.workspace(), id.sheet(), baseVersion, content, Boolean.TRUE.equals(checkpoint), label);
    return ResponseEntity.ok().header("etag", "\"" + res.version() + "\"").body(res);
  }

  @GetMapping("/{sheetId}/revisions")
  public Page<Dtos.RevisionDto> revisions(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                          @RequestParam(required = false) String limit, @RequestParam(required = false) String cursor) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, null);
    Paging p = Paging.of(c, limit, cursor);
    c.done();
    return contents.listRevisions(auth.actor(), id.workspace(), id.sheet(), p.limit(), p.cursor());
  }

  @GetMapping("/{sheetId}/revisions/{revisionId}")
  public Dtos.RevisionDetailDto revision(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                         @PathVariable String revisionId) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, revisionId);
    c.done();
    return contents.getRevision(auth.actor(), id.workspace(), id.sheet(), id.revision());
  }

  @GetMapping("/{sheetId}/revisions/{revisionId}/compare")
  public Dtos.RevisionComparisonDto compare(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                            @PathVariable String revisionId, @RequestParam(required = false) String to) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, revisionId);
    UUID target = null;
    if (to != null && !to.equals("current")) {
      if (Check.UUID_RE.matcher(to).matches()) target = UUID.fromString(to);
      else c.issue("querystring/to", "Invalid input: expected \"current\" or a UUID");
    }
    c.done();
    return contents.compare(auth.actor(), id.workspace(), id.sheet(), id.revision(), target);
  }

  @PostMapping("/{sheetId}/revisions/{revisionId}/restore")
  public Dtos.SaveSheetContentResponse restoreRevision(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId,
                                                       @PathVariable String revisionId, @RequestBody(required = false) JsonNode raw) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, revisionId);
    Integer baseVersion = c.integer(c.object(raw), "baseVersion", 1, Integer.MAX_VALUE, true);
    c.done();
    return contents.restore(auth.actor(), id.workspace(), id.sheet(), id.revision(), baseVersion);
  }

  @GetMapping("/{sheetId}/links")
  public Dtos.SheetLinksDto links(Auth auth, @PathVariable String workspaceId, @PathVariable String sheetId) {
    Check c = new Check();
    Ids id = ids(c, workspaceId, sheetId, null);
    c.done();
    return contents.links(auth.actor(), id.workspace(), id.sheet());
  }
}
