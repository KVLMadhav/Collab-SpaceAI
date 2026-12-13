package com.collabspace.sheets;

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
import com.collabspace.identity.Actor;
import com.collabspace.sheets.content.ContentSchemas;
import com.collabspace.sheets.content.SheetType;
import com.collabspace.workspace.Policy;
import com.collabspace.workspace.Role;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * Port of sheets/service.ts (sheet catalog).
 *
 * Ordering strategy: every sheet in a workspace (active or archived) owns a unique integer
 * position, enforced by a database constraint. New sheets go to max+1. A move re-assigns the set
 * of positions already held by active sheets, so archived sheets keep their slot and a restored
 * sheet returns to where it was. The workspace row is locked during writes so two concurrent
 * creates, duplicates or moves cannot pick the same position.
 */
@Service
public class SheetService {
  private final JdbcTemplate db;
  private final Policy policy;
  private final SheetRows rows;
  private final ContentService contents;
  private final AuditService audit;
  private final com.collabspace.common.AuthChanges authChanges;

  public SheetService(JdbcTemplate db, Policy policy, SheetRows rows, ContentService contents, AuditService audit,
                      com.collabspace.common.AuthChanges authChanges) {
    this.authChanges = authChanges;
    this.db = db;
    this.policy = policy;
    this.rows = rows;
    this.contents = contents;
    this.audit = audit;
  }

  private void lockWorkspace(UUID workspaceId) {
    db.query("SELECT 1 FROM workspaces WHERE id = ? FOR UPDATE", rs -> {}, workspaceId);
  }

  private void event(Actor a, UUID workspaceId, String action, UUID sheetId, Map<String, ?> metadata) {
    audit.record(new AuditService.Event(action, workspaceId, a.userId(), "sheet", sheetId.toString(), metadata, a.requestId(), a.ip()));
  }

  private Dtos.SheetDto reload(UUID workspaceId, UUID sheetId) {
    return rows.load(workspaceId, sheetId, false).dto();
  }

  /** Put sheetId at index among ACTIVE sheets (clamped). Caller holds the workspace lock. */
  private int reposition(UUID workspaceId, UUID sheetId, int index) {
    record Slot(UUID id, int position) {}
    List<Slot> active = db.query("SELECT id, position FROM sheets WHERE workspace_id = ? AND status = 'ACTIVE' ORDER BY position, id",
        (rs, i) -> new Slot(rs.getObject("id", UUID.class), rs.getInt("position")), workspaceId);
    List<Integer> slots = active.stream().map(Slot::position).toList();
    List<UUID> order = new java.util.ArrayList<>(active.stream().map(Slot::id).filter(id -> !id.equals(sheetId)).toList());
    int target = Math.min(index, order.size());
    order.add(target, sheetId);
    db.execute("SET CONSTRAINTS sheets_workspace_position_key DEFERRED");
    for (int i = 0; i < order.size(); i++) {
      UUID id = order.get(i);
      int current = active.stream().filter(s -> s.id().equals(id)).findFirst().orElseThrow().position();
      if (current != slots.get(i)) {
        db.update("UPDATE sheets SET position = ? WHERE workspace_id = ? AND id = ?", slots.get(i), workspaceId, id);
      }
    }
    return target;
  }

  /** Insert sheet metadata, head content (version 1) and revision 1 in the caller's transaction. */
  private UUID insertSheet(Actor actor, UUID workspaceId, SheetType type, String title, JsonNode content, String reason) {
    UUID sheetId = UUID.randomUUID();
    db.update(
        """
        INSERT INTO sheets (id, workspace_id, type, title, position, created_by, last_edited_by)
        VALUES (?, ?, ?::sheet_type, ?, (SELECT coalesce(max(position), -1) + 1 FROM sheets WHERE workspace_id = ?), ?, ?)""",
        sheetId, workspaceId, type.name(), title, workspaceId, actor.userId(), actor.userId());
    db.update(
        "INSERT INTO sheet_contents (sheet_id, workspace_id, version, schema_version, content, updated_by) VALUES (?, ?, 1, ?, ?::jsonb, ?)",
        sheetId, workspaceId, ContentSchemas.CONTENT_SCHEMA_VERSION, contents.text(content), actor.userId());
    contents.insertRevision(sheetId, content, ContentSchemas.CONTENT_SCHEMA_VERSION, actor.userId(), reason, 1, null, null);
    return sheetId;
  }

  public Page<Dtos.SheetDto> list(Actor actor, UUID workspaceId, String status, int limit, String cursor) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    JsonNode after = Cursors.decode(cursor);
    if (after != null && !(after.isIntegralNumber() && after.asLong() >= 0)) throw Cursors.invalid();
    String base = "SELECT " + SheetRows.COLUMNS + " FROM sheets WHERE workspace_id = ? AND status = ?::sheet_status";
    List<Dtos.SheetDto> found = after == null
        ? db.query(base + " ORDER BY position, id LIMIT ?", SheetRows::map, workspaceId, status, limit + 1)
        : db.query(base + " AND position > ? ORDER BY position, id LIMIT ?", SheetRows::map, workspaceId, status, after.asInt(), limit + 1);
    List<Dtos.SheetDto> page = found.subList(0, Math.min(limit, found.size()));
    String next = found.size() > limit && !page.isEmpty() ? Cursors.encode(page.get(page.size() - 1).position()) : null;
    return new Page<>(page, next);
  }

  public Dtos.SheetDto get(Actor actor, UUID workspaceId, UUID sheetId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    return reload(workspaceId, sheetId);
  }

  @Transactional
  public Dtos.SheetDto create(Actor actor, UUID workspaceId, SheetType type, String title) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_CREATE);
    lockWorkspace(workspaceId);
    JsonNode content = ContentSchemas.parse(type, ContentSchemas.empty(type));
    UUID sheetId = insertSheet(actor, workspaceId, type, title, content, "created");
    event(actor, workspaceId, "sheet.created", sheetId, Map.of("type", type.name(), "title", title));
    return reload(workspaceId, sheetId);
  }

  /**
   * Copy the source's current content into a new sheet placed directly after it. Item IDs are kept
   * (they only need to be unique inside one sheet). History is not copied.
   */
  @Transactional
  public Dtos.SheetDto duplicate(Actor actor, UUID workspaceId, UUID sheetId, String title) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_CREATE);
    lockWorkspace(workspaceId);
    SheetRows.SheetRow source = rows.load(workspaceId, sheetId, false);
    if (source.archived()) throw ApiException.conflict("SHEET_ARCHIVED", "Restore the sheet before duplicating it");
    String headText = db.queryForObject("SELECT content::text FROM sheet_contents WHERE workspace_id = ? AND sheet_id = ?", String.class,
        workspaceId, sheetId);
    JsonNode content;
    try {
      content = ContentSchemas.upgrade(source.type(), new com.fasterxml.jackson.databind.ObjectMapper().readTree(headText));
    } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
      throw new IllegalStateException(e);
    }
    String copyTitle = "Copy of " + source.title();
    String newTitle = title != null ? title : copyTitle.substring(0, Math.min(200, copyTitle.length()));
    UUID copyId = insertSheet(actor, workspaceId, source.type(), newTitle, content, "duplicate");
    contents.syncLinks(actor, workspaceId, copyId, ContentSchemas.sheetRefs(source.type(), content));
    Integer idx = db.queryForObject("SELECT count(*)::int FROM sheets WHERE workspace_id = ? AND status = 'ACTIVE' AND position <= ?",
        Integer.class, workspaceId, source.position());
    reposition(workspaceId, copyId, idx);
    event(actor, workspaceId, "sheet.duplicated", copyId, Map.of("sourceSheetId", sheetId.toString(), "title", newTitle));
    return reload(workspaceId, copyId);
  }

  @Transactional
  public Dtos.SheetDto rename(Actor actor, UUID workspaceId, UUID sheetId, String title) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_UPDATE);
    SheetRows.SheetRow sheet = rows.load(workspaceId, sheetId, true);
    if (sheet.archived()) throw ApiException.conflict("SHEET_ARCHIVED", "Restore the sheet before renaming it");
    db.update("UPDATE sheets SET title = ?, last_edited_by = ?, updated_at = now() WHERE workspace_id = ? AND id = ?", title,
        actor.userId(), workspaceId, sheetId);
    event(actor, workspaceId, "sheet.renamed", sheetId, Map.of("from", sheet.title(), "to", title));
    return reload(workspaceId, sheetId);
  }

  /** Move a sheet to index among ACTIVE sheets (clamped to the end). */
  @Transactional
  public Dtos.SheetDto move(Actor actor, UUID workspaceId, UUID sheetId, int index) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_UPDATE);
    lockWorkspace(workspaceId);
    SheetRows.SheetRow sheet = rows.load(workspaceId, sheetId, false);
    if (sheet.archived()) throw ApiException.conflict("SHEET_ARCHIVED", "Restore the sheet before moving it");
    int target = reposition(workspaceId, sheetId, index);
    db.update("UPDATE sheets SET last_edited_by = ?, updated_at = now() WHERE workspace_id = ? AND id = ?", actor.userId(), workspaceId,
        sheetId);
    event(actor, workspaceId, "sheet.moved", sheetId, Map.of("index", target));
    return reload(workspaceId, sheetId);
  }

  @Transactional
  public Dtos.SheetDto setArchived(Actor actor, UUID workspaceId, UUID sheetId, boolean archived) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_ARCHIVE);
    SheetRows.SheetRow sheet = rows.load(workspaceId, sheetId, true);
    if (sheet.archived() == archived) {
      throw ApiException.conflict(archived ? "ALREADY_ARCHIVED" : "NOT_ARCHIVED", archived ? "Sheet is already archived" : "Sheet is not archived");
    }
    db.update(
        """
        UPDATE sheets
           SET status = ?::sheet_status,
               archived_at = CASE WHEN ?::sheet_status = 'ARCHIVED' THEN now() ELSE NULL END,
               last_edited_by = ?, updated_at = now()
         WHERE workspace_id = ? AND id = ?""",
        archived ? "ARCHIVED" : "ACTIVE", archived ? "ARCHIVED" : "ACTIVE", actor.userId(), workspaceId, sheetId);
    event(actor, workspaceId, archived ? "sheet.archived" : "sheet.restored", sheetId, Map.of());
    // Live editors switch to read-only (or back) after commit.
    authChanges.notify(com.collabspace.common.AuthChanges.Event.sheet(workspaceId, sheetId));
    return reload(workspaceId, sheetId);
  }

  /**
   * Permanent delete: OWNER/ADMIN only, and only for an ARCHIVED sheet, so deleting always takes two
   * deliberate steps. Content, revisions and links go with it; the audit event stays.
   */
  @Transactional
  public void remove(Actor actor, UUID workspaceId, UUID sheetId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_DELETE);
    lockWorkspace(workspaceId);
    SheetRows.SheetRow sheet = rows.load(workspaceId, sheetId, true);
    if (!sheet.archived()) throw ApiException.conflict("SHEET_NOT_ARCHIVED", "Archive the sheet before deleting it permanently");
    Integer n = db.queryForObject("SELECT count(*)::int FROM sheet_versions WHERE sheet_id = ?", Integer.class, sheetId);
    db.update("DELETE FROM sheets WHERE workspace_id = ? AND id = ?", workspaceId, sheetId);
    authChanges.notify(com.collabspace.common.AuthChanges.Event.sheet(workspaceId, sheetId));
    event(actor, workspaceId, "sheet.deleted", sheetId, Map.of("title", sheet.title(), "type", sheet.type().name(), "revisionCount", n));
  }
}
