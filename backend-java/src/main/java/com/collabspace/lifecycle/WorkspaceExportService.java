package com.collabspace.lifecycle;

import java.io.IOException;
import java.io.OutputStream;
import java.io.UncheckedIOException;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

import com.collabspace.audit.AuditService;
import com.collabspace.common.Times;
import com.collabspace.identity.Actor;
import com.collabspace.workspace.Policy;
import com.collabspace.workspace.Role;
import com.fasterxml.jackson.core.JsonGenerator;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * One workspace as JSON: members, sheets with their current content, revision list, comments and links.
 * Never included: password hashes, sessions, invitation tokens, IP addresses, other workspaces.
 */
@Service
public class WorkspaceExportService {
  private final JdbcTemplate db;
  private final Policy policy;
  private final AuditService audit;
  private final ObjectMapper json;
  private final TransactionTemplate snapshot;

  public WorkspaceExportService(JdbcTemplate db, Policy policy, AuditService audit, ObjectMapper json, PlatformTransactionManager txm) {
    this.db = db;
    this.policy = policy;
    this.audit = audit;
    this.json = json;
    // One consistent picture of the workspace, however many queries it takes.
    this.snapshot = new TransactionTemplate(txm);
    this.snapshot.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
    this.snapshot.setReadOnly(true);
  }

  /** Checks the permission and records the export. Call before any byte of the response is written. */
  @Transactional
  public void authorizeAndRecord(Actor actor, UUID workspaceId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.WORKSPACE_EXPORT);
    audit.record(new AuditService.Event("workspace.exported", workspaceId, actor.userId(), "workspace", workspaceId.toString(), null,
        actor.requestId(), actor.ip()));
  }

  /** Writes sheet by sheet, so memory use does not grow with the workspace. {@code complete} is the last field: a file without it is cut off. */
  public void write(Actor actor, UUID workspaceId, OutputStream out) {
    snapshot.executeWithoutResult(tx -> {
      policy.authorize(actor.userId(), workspaceId, Role.Action.WORKSPACE_EXPORT);
      try (JsonGenerator g = json.getFactory().createGenerator(out)) {
        g.writeStartObject();
        g.writeStringField("format", "collab-space-export");
        g.writeNumberField("formatVersion", 1);
        g.writeStringField("exportedAt", Times.iso(Instant.now()));
        rows(g, "workspace", "SELECT id, name, created_by AS \"createdBy\", created_at AS \"createdAt\" FROM workspaces WHERE id = ?", workspaceId);
        rows(g, "members", """
            SELECT m.user_id AS "userId", u.email::text AS email, u.display_name AS "displayName", m.role::text AS role,
                   m.created_at AS "joinedAt"
              FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY m.created_at, m.user_id""",
            workspaceId);
        g.writeArrayFieldStart("sheets");
        for (UUID sheetId : db.queryForList("SELECT id FROM sheets WHERE workspace_id = ? ORDER BY position, id", UUID.class, workspaceId)) {
          sheet(g, workspaceId, sheetId);
        }
        g.writeEndArray();
        rows(g, "links", """
            SELECT source_sheet_id AS "sourceSheetId", target_sheet_id AS "targetSheetId" FROM sheet_links
             WHERE workspace_id = ? ORDER BY created_at, id""", workspaceId);
        g.writeBooleanField("complete", true);
        g.writeEndObject();
      } catch (IOException e) {
        throw new UncheckedIOException(e);
      }
    });
  }

  private void sheet(JsonGenerator g, UUID workspaceId, UUID sheetId) throws IOException {
    g.writeStartObject();
    rows(g, "sheet", """
        SELECT id, type::text AS type, title, status::text AS status, position, created_by AS "createdBy", created_at AS "createdAt",
               updated_at AS "updatedAt" FROM sheets WHERE workspace_id = ? AND id = ?""", workspaceId, sheetId);
    List<String> content = db.queryForList("SELECT content::text FROM sheet_contents WHERE workspace_id = ? AND sheet_id = ?", String.class,
        workspaceId, sheetId);
    g.writeFieldName("content");
    if (content.isEmpty()) g.writeNull();
    else g.writeTree(json.readTree(content.get(0)));
    rows(g, "revisions", """
        SELECT v.id, v.version, v.reason, v.label, v.created_by AS "createdBy", v.created_at AS "createdAt"
          FROM sheet_versions v JOIN sheets s ON s.id = v.sheet_id
         WHERE s.workspace_id = ? AND v.sheet_id = ? ORDER BY v.version""", workspaceId, sheetId);
    rows(g, "threads", """
        SELECT id, anchor_kind::text AS "anchorKind", anchor_id AS "anchorId", anchor_quote AS "anchorQuote", created_by AS "createdBy",
               created_at AS "createdAt", resolved_at AS "resolvedAt"
          FROM comment_threads WHERE workspace_id = ? AND sheet_id = ? ORDER BY created_at, id""", workspaceId, sheetId);
    rows(g, "comments", """
        SELECT c.id, c.thread_id AS "threadId", c.author_id AS "authorId", c.body, c.created_at AS "createdAt", c.edited_at AS "editedAt",
               c.deleted_at AS "deletedAt"
          FROM comments c JOIN comment_threads t ON t.workspace_id = c.workspace_id AND t.id = c.thread_id
         WHERE c.workspace_id = ? AND t.sheet_id = ? ORDER BY c.created_at, c.id""", workspaceId, sheetId);
    g.writeEndObject();
  }

  /** Writes the rows under {@code field}, column aliases as names. "workspace" and "sheet" are single objects. */
  private void rows(JsonGenerator g, String field, String sql, Object... args) throws IOException {
    boolean single = field.equals("workspace") || field.equals("sheet");
    List<Map<String, Object>> rows = db.queryForList(sql, args);
    g.writeFieldName(field);
    if (!single) g.writeStartArray();
    for (Map<String, Object> row : rows) {
      g.writeStartObject();
      for (Map.Entry<String, Object> e : row.entrySet()) {
        Object v = e.getValue();
        if (v instanceof java.sql.Timestamp t) v = Times.iso(t.toInstant());
        else if (v instanceof UUID) v = v.toString();
        g.writeObjectField(e.getKey(), v);
      }
      g.writeEndObject();
    }
    if (!single) g.writeEndArray();
  }
}
