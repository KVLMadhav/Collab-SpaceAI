package com.collabspace.collab;

import com.collabspace.collab.yjs.YDoc;
import com.collabspace.sheets.content.ContentSchemas;
import com.collabspace.sheets.content.SheetType;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.List;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Durable CRDT state (migration 0003), port of collaboration/store.ts. Every query filters by
 * sheet_id + workspace_id. Authorization happens before any of these are called.
 */
@Component
public class CollabStore {
  private final JdbcTemplate db;
  private final TransactionTemplate tx;
  private final ObjectMapper mapper;

  public CollabStore(JdbcTemplate db, TransactionTemplate tx, ObjectMapper mapper) {
    this.db = db;
    this.tx = tx;
    this.mapper = mapper;
  }

  public record Update(long id, byte[] data) {}

  public record StoredDocument(int epoch, int schemaVersion, byte[] snapshot, List<Update> updates, boolean created) {}

  public record Encoded(byte[] snapshot, byte[] stateVector) {}

  private record DocRow(int epoch, int schemaVersion, byte[] snapshot) {}

  /** The bytes of a fresh document built from validated content. */
  public static Encoded encodeContent(SheetType type, JsonNode content) {
    YDoc doc = CollabDoc.fromContent(type, content);
    return new Encoded(doc.encodeStateAsUpdate(), doc.encodeStateVector());
  }

  private JsonNode readHead(UUID workspaceId, UUID sheetId, SheetType type) {
    List<String> rows = db.queryForList("SELECT content::text FROM sheet_contents WHERE workspace_id = ? AND sheet_id = ?", String.class,
        workspaceId, sheetId);
    if (rows.isEmpty()) {
      throw new IllegalStateException("sheet has no head content");
    }
    try {
      return ContentSchemas.upgrade(type, mapper.readTree(rows.get(0)));
    } catch (JsonProcessingException e) {
      throw new IllegalStateException(e);
    }
  }

  private List<DocRow> docRow(UUID workspaceId, UUID sheetId) {
    return db.query("SELECT epoch, schema_version, snapshot FROM sheet_crdt_documents WHERE workspace_id = ? AND sheet_id = ?",
        (rs, i) -> new DocRow(rs.getInt(1), rs.getInt(2), rs.getBytes(3)), workspaceId, sheetId);
  }

  /**
   * Load the collaborative document, creating it from the validated head on first use. A document
   * stored with another content schema version is rebuilt from the (upgraded) head in a new epoch.
   */
  public StoredDocument loadOrCreate(UUID workspaceId, UUID sheetId, SheetType type) {
    return tx.execute(status -> {
      List<DocRow> rows = docRow(workspaceId, sheetId);
      boolean created = false;
      if (rows.isEmpty() || rows.get(0).schemaVersion() != ContentSchemas.CONTENT_SCHEMA_VERSION) {
        Encoded enc = encodeContent(type, readHead(workspaceId, sheetId, type));
        List<DocRow> res = db.query("""
            INSERT INTO sheet_crdt_documents (sheet_id, workspace_id, epoch, schema_version, snapshot, state_vector)
            VALUES (?, ?, 1, ?, ?, ?)
            ON CONFLICT (sheet_id) DO UPDATE SET epoch = sheet_crdt_documents.epoch + 1, schema_version = EXCLUDED.schema_version,
                 snapshot = EXCLUDED.snapshot, state_vector = EXCLUDED.state_vector, compacted_at = now()
              WHERE sheet_crdt_documents.schema_version <> EXCLUDED.schema_version
            RETURNING epoch, schema_version, snapshot""",
            (rs, i) -> new DocRow(rs.getInt(1), rs.getInt(2), rs.getBytes(3)), sheetId, workspaceId, ContentSchemas.CONTENT_SCHEMA_VERSION,
            enc.snapshot(), enc.stateVector());
        if (!res.isEmpty()) {
          created = true;
          rows = res;
          db.update("DELETE FROM sheet_crdt_updates WHERE sheet_id = ? AND epoch < ?", sheetId, res.get(0).epoch());
        } else {
          // Another server instance created it first: use theirs.
          rows = docRow(workspaceId, sheetId);
        }
      }
      DocRow doc = rows.get(0);
      List<Update> updates = db.query(
          "SELECT id, data FROM sheet_crdt_updates WHERE workspace_id = ? AND sheet_id = ? AND epoch = ? ORDER BY id",
          (rs, i) -> new Update(rs.getLong(1), rs.getBytes(2)), workspaceId, sheetId, doc.epoch());
      return new StoredDocument(doc.epoch(), doc.schemaVersion(), doc.snapshot(), updates, created);
    });
  }

  /**
   * Append one (merged) update, only if the document is still in {@code epoch}; FOR SHARE orders
   * the insert against an epoch reset or a compaction. False when the epoch moved on.
   */
  public boolean appendUpdate(UUID workspaceId, UUID sheetId, int epoch, byte[] data, UUID userId) {
    // INSERT ... SELECT ... FOR SHARE is not allowed in one statement, so lock first in a transaction.
    Boolean ok = tx.execute(status -> {
      List<Integer> locked = db.queryForList(
          "SELECT epoch FROM sheet_crdt_documents WHERE workspace_id = ? AND sheet_id = ? AND epoch = ? FOR SHARE", Integer.class, workspaceId,
          sheetId, epoch);
      if (locked.isEmpty()) {
        return false;
      }
      db.update("INSERT INTO sheet_crdt_updates (sheet_id, workspace_id, epoch, data, created_by) VALUES (?, ?, ?, ?, ?)", sheetId,
          workspaceId, epoch, data, userId);
      return true;
    });
    return Boolean.TRUE.equals(ok);
  }

  public record Compacted(int foldedRows, int snapshotBytes) {}

  /**
   * Fold the snapshot, every stored update of the epoch and (optionally) in-memory state into one
   * snapshot, then delete exactly the rows that were folded in.
   */
  public Compacted compact(UUID workspaceId, UUID sheetId, int epoch, byte[] extra) {
    return tx.execute(status -> {
      List<byte[]> snap = db.query(
          "SELECT snapshot FROM sheet_crdt_documents WHERE workspace_id = ? AND sheet_id = ? AND epoch = ? FOR UPDATE",
          (rs, i) -> rs.getBytes(1), workspaceId, sheetId, epoch);
      if (snap.isEmpty()) {
        return null;
      }
      List<Update> updates = db.query("SELECT id, data FROM sheet_crdt_updates WHERE sheet_id = ? AND epoch = ? ORDER BY id",
          (rs, i) -> new Update(rs.getLong(1), rs.getBytes(2)), sheetId, epoch);
      YDoc doc = new YDoc();
      doc.applyUpdate(snap.get(0), null);
      for (Update u : updates) {
        doc.applyUpdate(u.data(), null);
      }
      if (extra != null) {
        doc.applyUpdate(extra, null);
      }
      byte[] snapshot = doc.encodeStateAsUpdate();
      db.update("UPDATE sheet_crdt_documents SET snapshot = ?, state_vector = ?, compacted_at = now() WHERE workspace_id = ? AND sheet_id = ?",
          snapshot, doc.encodeStateVector(), workspaceId, sheetId);
      if (!updates.isEmpty()) {
        db.update("DELETE FROM sheet_crdt_updates WHERE sheet_id = ? AND id = ANY(?::bigint[])", sheetId,
            updates.stream().map(u -> Long.toString(u.id())).toArray(String[]::new));
      }
      return new Compacted(updates.size(), snapshot.length);
    });
  }

  /**
   * Start a new epoch whose document is exactly {@code content} (inside the restore transaction).
   * Null when the sheet never had a collaborative document.
   */
  public Integer resetEpoch(UUID workspaceId, UUID sheetId, SheetType type, JsonNode content) {
    Encoded enc = encodeContent(type, content);
    List<Integer> rows = db.queryForList("""
        UPDATE sheet_crdt_documents SET epoch = epoch + 1, schema_version = ?, snapshot = ?, state_vector = ?, compacted_at = now()
         WHERE workspace_id = ? AND sheet_id = ? RETURNING epoch""", Integer.class, ContentSchemas.CONTENT_SCHEMA_VERSION, enc.snapshot(),
        enc.stateVector(), workspaceId, sheetId);
    if (rows.isEmpty()) {
      return null;
    }
    db.update("DELETE FROM sheet_crdt_updates WHERE sheet_id = ? AND epoch < ?", sheetId, rows.get(0));
    return rows.get(0);
  }

  public record Loaded(YDoc doc, int epoch) {}

  /** The persisted document (no creation); null if the sheet has none yet. */
  public Loaded loadDoc(UUID workspaceId, UUID sheetId) {
    List<DocRow> rows = docRow(workspaceId, sheetId);
    if (rows.isEmpty()) {
      return null;
    }
    YDoc doc = new YDoc();
    doc.applyUpdate(rows.get(0).snapshot(), "load");
    for (byte[] u : db.query("SELECT data FROM sheet_crdt_updates WHERE sheet_id = ? AND epoch = ? ORDER BY id", (rs, i) -> rs.getBytes(1),
        sheetId, rows.get(0).epoch())) {
      doc.applyUpdate(u, "load");
    }
    return new Loaded(doc, rows.get(0).epoch());
  }
}
