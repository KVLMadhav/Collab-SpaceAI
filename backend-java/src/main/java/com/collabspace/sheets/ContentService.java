package com.collabspace.sheets;

import java.nio.charset.StandardCharsets;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import com.collabspace.audit.AuditService;
import com.collabspace.collab.CollabStore;
import com.collabspace.notification.Outbox;
import com.collabspace.common.ApiException;
import com.collabspace.common.AppProperties;
import com.collabspace.common.Cursors;
import com.collabspace.common.Page;
import com.collabspace.common.Times;
import com.collabspace.identity.Actor;
import com.collabspace.sheets.content.ContentDiff;
import com.collabspace.sheets.content.ContentSchemas;
import com.collabspace.sheets.content.InlineMarkdown;
import com.collabspace.sheets.content.SheetType;
import com.collabspace.workspace.Policy;
import com.collabspace.workspace.Role;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

/**
 * Port of sheets/content-service.ts: validated head content with optimistic concurrency, immutable
 * revisions (created / autosave seal / checkpoint / restore / duplicate), comparison metadata,
 * restore-as-new-revision, and derived cross-sheet links with backlinks (Day 2); the shared write
 * path for live-editing snapshots, collaboration hooks and the CRDT epoch reset on restore (Day 3);
 * task assignment history and notification outbox events (Day 4).
 */
@Service
public class ContentService {
  private final JdbcTemplate db;
  private final Policy policy;
  private final SheetRows sheets;
  private final AuditService audit;
  private final ObjectMapper mapper;
  private final long autosaveIntervalMs;
  private final TransactionTemplate tx;
  private final Outbox outbox;
  private final CollabStore crdt;
  private volatile CollabHooks hooks;
  private static final Logger log = LoggerFactory.getLogger(ContentService.class);

  public ContentService(JdbcTemplate db, Policy policy, SheetRows sheets, AuditService audit, ObjectMapper mapper, AppProperties props,
                        TransactionTemplate tx, Outbox outbox, CollabStore crdt) {
    this.db = db;
    this.policy = policy;
    this.sheets = sheets;
    this.audit = audit;
    this.mapper = mapper;
    this.autosaveIntervalMs = props.revisionAutosaveIntervalSeconds() * 1000L;
    this.tx = tx;
    this.outbox = outbox;
    this.crdt = crdt;
  }

  /**
   * Hooks into the real-time layer, set once the collaboration hub exists. They run AFTER the
   * transaction committed, so live rooms never see a change that was rolled back.
   */
  public interface CollabHooks {
    /** A REST save changed the head: merge it into the live document. */
    void afterRestSave(UUID workspaceId, UUID sheetId, SheetType type, JsonNode content, Actor actor);

    /** A restore started a new epoch: replace live documents and reset connected clients. */
    void afterEpochReset(UUID workspaceId, UUID sheetId, int epoch);

    /** Persist anything this instance still holds in memory for the sheet (before a restore seals the head). */
    void flush(UUID workspaceId, UUID sheetId);
  }

  public void setCollabHooks(CollabHooks h) {
    this.hooks = h;
  }

  private void safely(String what, Runnable r) {
    try {
      r.run();
    } catch (RuntimeException e) {
      log.warn("collaboration hook {} failed: {}", what, e.toString());
    }
  }

  private static final String INSERT_ASSIGNMENT =
      "INSERT INTO task_assignment_events (workspace_id, sheet_id, task_id, user_id, action, actor_id, source, content_version) "
          + "SELECT ?, ?, ?::uuid, ?::uuid, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?::uuid) RETURNING id::text";

  /**
   * Day 4: task assignment history, hooked into the ONE shared write path (REST saves, live-editing
   * snapshots, restores). Diffs old and new assignees per task, appends history rows and, in the same
   * transaction, outbox events for new assignments. A retried save with the same content adds nothing.
   */
  int recordAssignments(Actor actor, UUID workspaceId, UUID sheetId, SheetType type, JsonNode before, JsonNode after, int contentVersion,
                        String source) {
    if (type != SheetType.TASK_BOARD) return 0;
    Map<String, Set<String>> prev = new LinkedHashMap<>();
    for (JsonNode t : before.path("tasks")) {
      Set<String> ids = new java.util.LinkedHashSet<>();
      t.path("assigneeIds").forEach(a -> ids.add(a.asText()));
      prev.put(t.path("id").asText(), ids);
    }
    Map<String, JsonNode> next = new LinkedHashMap<>();
    for (JsonNode t : after.path("tasks")) next.put(t.path("id").asText(), t);
    int[] events = {0};
    java.util.function.BiConsumer<String[], String> add = (a, title) -> {
      String taskId = a[0], userId = a[1], action = a[2];
      List<String> ids = db.queryForList(INSERT_ASSIGNMENT, String.class, workspaceId, sheetId, taskId, userId, action, actor.userId(), source,
          contentVersion, userId);
      if (ids.isEmpty()) return;
      events[0]++;
      if (action.equals("assigned") && !source.equals("restore") && !userId.equals(actor.userId().toString())) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("sheetId", sheetId.toString());
        payload.put("taskId", taskId);
        payload.put("taskTitle", title);
        payload.put("userId", userId);
        payload.put("actorId", actor.userId().toString());
        payload.put("assignmentEventId", ids.get(0));
        outbox.enqueue("task.assigned:" + ids.get(0), "task.assigned", workspaceId, payload);
      }
    };
    for (Map.Entry<String, JsonNode> e : next.entrySet()) {
      Set<String> old = prev.getOrDefault(e.getKey(), Set.of());
      List<String> now = new ArrayList<>();
      e.getValue().path("assigneeIds").forEach(a -> now.add(a.asText()));
      String title = e.getValue().path("title").asText("");
      for (String u : now) if (!old.contains(u)) add.accept(new String[] {e.getKey(), u, "assigned"}, title);
      for (String u : old) if (!now.contains(u)) add.accept(new String[] {e.getKey(), u, "unassigned"}, title);
    }
    // A deleted task unassigns everyone on it.
    for (Map.Entry<String, Set<String>> e : prev.entrySet()) {
      if (next.containsKey(e.getKey())) continue;
      for (String u : e.getValue()) add.accept(new String[] {e.getKey(), u, "unassigned"}, "");
    }
    return events[0];
  }

  record Head(UUID sheetId, int version, int schemaVersion, JsonNode content, String checksum, int byteSize, UUID updatedBy,
              String updatedAt) {}

  record Rev(Dtos.RevisionDto dto, double ageMs, JsonNode content) {}

  private static final String REVISION_COLUMNS = """
      v.id, v.version, v.reason, v.label, v.created_by, u.display_name AS created_by_name, v.created_at,
      v.schema_version, v.checksum, v.byte_size, v.content_version, v.restored_from_id,
      (extract(epoch FROM (now() - v.created_at)) * 1000)::float8 AS age_ms""";

  private JsonNode json(String text) {
    try {
      return mapper.readTree(text);
    } catch (JsonProcessingException e) {
      throw new IllegalStateException(e);
    }
  }

  String text(JsonNode node) {
    try {
      return mapper.writeValueAsString(node);
    } catch (JsonProcessingException e) {
      throw new IllegalStateException(e);
    }
  }

  private Rev rev(ResultSet rs, boolean withContent) throws SQLException {
    Dtos.RevisionDto dto = new Dtos.RevisionDto(rs.getObject("id", UUID.class), rs.getInt("version"), rs.getString("reason"),
        rs.getString("label"), rs.getObject("created_by", UUID.class), rs.getString("created_by_name"), Times.iso(rs, "created_at"),
        rs.getInt("schema_version"), rs.getString("checksum"), rs.getInt("byte_size"), rs.getInt("content_version"),
        rs.getObject("restored_from_id", UUID.class));
    return new Rev(dto, rs.getDouble("age_ms"), withContent ? json(rs.getString("content")) : null);
  }

  private Head loadHead(UUID workspaceId, UUID sheetId) {
    List<Head> rows = db.query(
        """
        SELECT sheet_id, version, schema_version, content::text AS content, checksum, byte_size, updated_by, updated_at
          FROM sheet_contents WHERE workspace_id = ? AND sheet_id = ?""",
        (rs, i) -> head(rs), workspaceId, sheetId);
    if (rows.isEmpty()) throw ApiException.notFound("Sheet");
    return rows.get(0);
  }

  private Head head(ResultSet rs) throws SQLException {
    return new Head(rs.getObject("sheet_id", UUID.class), rs.getInt("version"), rs.getInt("schema_version"), json(rs.getString("content")),
        rs.getString("checksum"), rs.getInt("byte_size"), rs.getObject("updated_by", UUID.class), Times.iso(rs, "updated_at"));
  }

  private Rev latestRevision(UUID sheetId) {
    List<Rev> rows = db.query("SELECT " + REVISION_COLUMNS
        + " FROM sheet_versions v JOIN users u ON u.id = v.created_by WHERE v.sheet_id = ? ORDER BY v.version DESC LIMIT 1",
        (rs, i) -> rev(rs, false), sheetId);
    return rows.isEmpty() ? null : rows.get(0);
  }

  /** Load one revision; the sheet has already been checked to belong to the workspace. */
  private Rev loadRevision(UUID sheetId, UUID revisionId) {
    List<Rev> rows = db.query("SELECT " + REVISION_COLUMNS
        + ", v.content::text AS content FROM sheet_versions v JOIN users u ON u.id = v.created_by WHERE v.sheet_id = ? AND v.id = ?",
        (rs, i) -> rev(rs, true), sheetId, revisionId);
    if (rows.isEmpty()) throw ApiException.notFound("Revision");
    return rows.get(0);
  }

  /**
   * Append an immutable revision and point the sheet at it. Callers hold the sheet row lock, so the
   * next revision number cannot be taken twice (UNIQUE (sheet_id, version) is the backstop).
   */
  Dtos.RevisionDto insertRevision(UUID sheetId, JsonNode content, int schemaVersion, UUID createdBy, String reason, int contentVersion,
                                  String label, UUID restoredFromId) {
    UUID id = UUID.randomUUID();
    db.update(
        """
        INSERT INTO sheet_versions (id, sheet_id, version, schema_version, content, created_by, reason, label, content_version, restored_from_id)
        VALUES (?, ?, (SELECT coalesce(max(version), 0) + 1 FROM sheet_versions WHERE sheet_id = ?), ?, ?::jsonb, ?, ?, ?, ?, ?)""",
        id, sheetId, sheetId, schemaVersion, text(content), createdBy, reason, label, contentVersion, restoredFromId);
    db.update("UPDATE sheets SET current_version_id = ? WHERE id = ?", id, sheetId);
    return db.query("SELECT " + REVISION_COLUMNS + " FROM sheet_versions v JOIN users u ON u.id = v.created_by WHERE v.id = ?",
        (rs, i) -> rev(rs, false), id).get(0).dto();
  }

  /**
   * Replace the sheet's outgoing links with the sheet references found in its content. Only targets
   * in the SAME workspace are inserted (the composite foreign keys enforce it again).
   */
  void syncLinks(Actor actor, UUID workspaceId, UUID sheetId, List<String> refs) {
    db.update("DELETE FROM sheet_links WHERE workspace_id = ? AND source_sheet_id = ?", workspaceId, sheetId);
    if (refs.isEmpty()) return;
    db.update(
        """
        INSERT INTO sheet_links (workspace_id, source_sheet_id, target_sheet_id, created_by)
        SELECT ?, ?, s.id, ? FROM sheets s WHERE s.workspace_id = ? AND s.id = ANY(?::uuid[]) AND s.id <> ?""",
        workspaceId, sheetId, actor.userId(), workspaceId, refs.toArray(String[]::new), sheetId);
  }

  private void event(Actor a, UUID workspaceId, String action, UUID sheetId, Map<String, ?> metadata) {
    audit.record(new AuditService.Event(action, workspaceId, a.userId(), "sheet", sheetId.toString(), metadata, a.requestId(), a.ip()));
  }

  private Dtos.SheetContentDto toContent(SheetRows.SheetRow sheet, Head head, Rev latest) {
    return new Dtos.SheetContentDto(sheet.id(), sheet.type().name(), head.version(), ContentSchemas.CONTENT_SCHEMA_VERSION,
        head.schemaVersion(), ContentSchemas.upgrade(sheet.type(), head.content()), head.checksum(), head.byteSize(), head.updatedBy(),
        head.updatedAt(), latest == null ? null : latest.dto(),
        latest != null && latest.dto().contentVersion() == head.version() && latest.dto().checksum().equals(head.checksum()));
  }

  private List<String> missing(String sql, UUID workspaceId, List<String> ids) {
    Set<String> found = new HashSet<>(db.queryForList(sql, String.class, workspaceId, ids.toArray(String[]::new)));
    return ids.stream().filter(id -> !found.contains(id)).toList();
  }

  /** Validate shape, size and references. Returns the parsed (normalised) content. */
  private JsonNode validate(UUID workspaceId, SheetRows.SheetRow sheet, JsonNode previous, JsonNode raw) {
    int bytes = text(raw).getBytes(StandardCharsets.UTF_8).length;
    if (bytes > ContentSchemas.MAX_CONTENT_BYTES) {
      throw ApiException.payloadTooLarge("CONTENT_TOO_LARGE",
          "Sheet content is " + bytes + " bytes; the limit is " + ContentSchemas.MAX_CONTENT_BYTES + " bytes",
          Map.of("limitBytes", ContentSchemas.MAX_CONTENT_BYTES, "actualBytes", bytes));
    }
    JsonNode content;
    try {
      content = ContentSchemas.parse(sheet.type(), raw);
    } catch (ContentSchemas.Invalid e) {
      throw ApiException.badRequest("INVALID_CONTENT",
          "Content is not valid for a " + sheet.type() + " sheet (schema version " + ContentSchemas.CONTENT_SCHEMA_VERSION + ")",
          e.issues().stream().limit(20).toList());
    }
    // References that were already present are tolerated even if their target was deleted since.
    // New references must point at a sheet in this workspace. Unknown and other-workspace IDs get
    // the same answer, so the response does not reveal that a sheet exists elsewhere.
    List<String> refs = ContentSchemas.sheetRefs(sheet.type(), content);
    if (refs.contains(sheet.id().toString())) throw ApiException.badRequest("INVALID_SHEET_REFERENCE", "A sheet cannot link to itself", null);
    Set<String> before = new HashSet<>(ContentSchemas.sheetRefs(sheet.type(), previous));
    List<String> added = refs.stream().filter(r -> !before.contains(r)).toList();
    if (!added.isEmpty()) {
      List<String> miss = missing("SELECT id::text FROM sheets WHERE workspace_id = ? AND id = ANY(?::uuid[])", workspaceId, added);
      if (!miss.isEmpty()) {
        throw ApiException.badRequest("INVALID_SHEET_REFERENCE", "Links must point to sheets in this workspace", Map.of("sheetIds", miss));
      }
    }
    Set<String> prevAssignees = new HashSet<>(ContentSchemas.assigneeIds(sheet.type(), previous));
    List<String> newAssignees =
        ContentSchemas.assigneeIds(sheet.type(), content).stream().filter(a -> !prevAssignees.contains(a)).toList();
    if (!newAssignees.isEmpty()) {
      List<String> miss = missing("SELECT user_id::text FROM workspace_members WHERE workspace_id = ? AND user_id = ANY(?::uuid[])",
          workspaceId, newAssignees);
      if (!miss.isEmpty()) {
        throw ApiException.badRequest("INVALID_ASSIGNEE", "Tasks can only be assigned to members of this workspace", Map.of("userIds", miss));
      }
    }
    return content;
  }

  /**
   * Snapshot rule: before head content that is not in history yet gets overwritten, seal it into an
   * "autosave" revision when someone else wrote it or the latest revision is old enough.
   */
  private Dtos.RevisionDto maybeSealHead(Actor actor, Head head, Rev latest, boolean force) {
    boolean inHistory = latest != null && latest.dto().contentVersion() == head.version();
    if (inHistory) return null;
    boolean stale = latest == null || latest.ageMs() >= autosaveIntervalMs;
    if (!force && head.updatedBy().equals(actor.userId()) && !stale) return null;
    return insertRevision(head.sheetId(), head.content(), head.schemaVersion(), head.updatedBy(), "autosave", head.version(), null, null);
  }

  private Head writeHead(Actor actor, UUID workspaceId, UUID sheetId, JsonNode content) {
    Head h = db.query(
        """
        UPDATE sheet_contents SET version = version + 1, schema_version = ?, content = ?::jsonb, updated_by = ?, updated_at = now()
         WHERE workspace_id = ? AND sheet_id = ?
        RETURNING sheet_id, version, schema_version, content::text AS content, checksum, byte_size, updated_by, updated_at""",
        (rs, i) -> head(rs), ContentSchemas.CONTENT_SCHEMA_VERSION, text(content), actor.userId(), workspaceId, sheetId).get(0);
    db.update("UPDATE sheets SET last_edited_by = ?, updated_at = now() WHERE workspace_id = ? AND id = ?", actor.userId(), workspaceId,
        sheetId);
    return h;
  }

  private static void staleCheck(Head head, int baseVersion) {
    if (head.version() != baseVersion) {
      Map<String, Object> details = new LinkedHashMap<>();
      details.put("currentVersion", head.version());
      details.put("baseVersion", baseVersion);
      throw ApiException.conflict("STALE_VERSION", "This sheet changed since you loaded it. Reload to see the latest version.", details);
    }
  }

  private SheetRows.SheetRow lockActiveSheet(UUID workspaceId, UUID sheetId, String verb) {
    SheetRows.SheetRow sheet = sheets.load(workspaceId, sheetId, true);
    if (sheet.archived()) throw ApiException.conflict("SHEET_ARCHIVED", "Restore the sheet before " + verb + " it");
    return sheet;
  }

  public Dtos.SheetContentDto get(Actor actor, UUID workspaceId, UUID sheetId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    SheetRows.SheetRow sheet = sheets.load(workspaceId, sheetId, false);
    Head head = loadHead(workspaceId, sheetId);
    return toContent(sheet, head, latestRevision(sheetId));
  }

  /** Shared write path for REST saves and CRDT snapshots. Caller holds the sheet row lock. */
  private Dtos.SaveSheetContentResponse writeContent(Actor actor, UUID workspaceId, SheetRows.SheetRow sheet, Head head, JsonNode content,
                                                     boolean checkpoint, String label, String source) {
    UUID sheetId = sheet.id();
    JsonNode before = ContentSchemas.upgrade(sheet.type(), head.content());
    String checksum = db.queryForObject("SELECT content_checksum(?::jsonb)", String.class, text(content));
    boolean unchanged = checksum.equals(head.checksum()) && head.schemaVersion() == ContentSchemas.CONTENT_SCHEMA_VERSION;
    Rev latest = latestRevision(sheetId);
    List<Dtos.RevisionDto> created = new ArrayList<>();
    if (!unchanged) {
      Dtos.RevisionDto sealed = maybeSealHead(actor, head, latest, false);
      if (sealed != null) created.add(sealed);
      head = writeHead(actor, workspaceId, sheetId, content);
      syncLinks(actor, workspaceId, sheetId, ContentSchemas.sheetRefs(sheet.type(), content));
      recordAssignments(actor, workspaceId, sheetId, sheet.type(), before, content, head.version(), source);
    }
    if (checkpoint) {
      created.add(insertRevision(sheetId, content, ContentSchemas.CONTENT_SCHEMA_VERSION, actor.userId(), "checkpoint", head.version(),
          label, null));
      Map<String, Object> meta = new LinkedHashMap<>();
      meta.put("contentVersion", head.version());
      meta.put("label", label);
      event(actor, workspaceId, "sheet.checkpoint_created", sheetId, meta);
    }
    if (!created.isEmpty()) latest = latestRevision(sheetId);
    return Dtos.SaveSheetContentResponse.of(toContent(sheet, head, latest), unchanged && !checkpoint, created);
  }

  /** Remove references the server would reject, so CRDT content can always be persisted. */
  private JsonNode dropInvalidRefs(UUID workspaceId, SheetRows.SheetRow sheet, JsonNode previous, JsonNode content) {
    SheetType type = sheet.type();
    Set<String> before = new HashSet<>(ContentSchemas.sheetRefs(type, previous));
    List<String> added = ContentSchemas.sheetRefs(type, content).stream().filter(r -> !before.contains(r)).distinct().toList();
    Set<String> okRefs = new HashSet<>();
    List<String> validRefs = added.stream().filter(ContentService::isUuid).toList();
    if (!validRefs.isEmpty()) {
      okRefs.addAll(db.queryForList("SELECT id::text FROM sheets WHERE workspace_id = ? AND id = ANY(?::uuid[]) AND id <> ?", String.class,
          workspaceId, validRefs.toArray(String[]::new), sheet.id()));
    }
    String self = sheet.id().toString();
    java.util.function.Predicate<String> refOk = id -> (before.contains(id) && !id.equals(self)) || okRefs.contains(id);
    Set<String> prevAssignees = new HashSet<>(ContentSchemas.assigneeIds(type, previous));
    List<String> newAssignees =
        ContentSchemas.assigneeIds(type, content).stream().filter(x -> !prevAssignees.contains(x)).distinct().filter(ContentService::isUuid).toList();
    Set<String> okAssignees = new HashSet<>();
    if (!newAssignees.isEmpty()) {
      okAssignees.addAll(db.queryForList("SELECT user_id::text FROM workspace_members WHERE workspace_id = ? AND user_id = ANY(?::uuid[])",
          String.class, workspaceId, newAssignees.toArray(String[]::new)));
    }
    ObjectNode out = content.deepCopy();
    switch (type) {
      case RICH_TEXT -> {
        for (JsonNode b : out.path("blocks")) {
          if (!b.has("spans")) continue;
          ArrayNode spans = mapper.createArrayNode();
          for (JsonNode sp : b.get("spans")) {
            JsonNode link = sp.get("link");
            if (link != null && "sheet".equals(link.path("kind").asText()) && !refOk.test(link.path("sheetId").asText())) {
              ObjectNode plain = mapper.createObjectNode();
              plain.set("text", sp.get("text"));
              if (sp.has("marks")) plain.set("marks", sp.get("marks"));
              spans.add(plain);
            } else {
              spans.add(sp);
            }
          }
          ((ObjectNode) b).set("spans", InlineMarkdown.normalize(spans));
        }
      }
      case NOTE -> {
        ArrayNode links = mapper.createArrayNode();
        for (JsonNode l : out.path("links")) if (refOk.test(l.asText())) links.add(l);
        out.set("links", links);
      }
      case TASK_BOARD -> {
        for (JsonNode t : out.path("tasks")) {
          ArrayNode ids = mapper.createArrayNode();
          for (JsonNode x : t.path("assigneeIds")) {
            String id = x.asText();
            if (prevAssignees.contains(id) || okAssignees.contains(id)) ids.add(x);
          }
          ((ObjectNode) t).set("assigneeIds", ids);
        }
      }
      default -> {
      }
    }
    return out;
  }

  private static boolean isUuid(String s) {
    return s.matches("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$");
  }

  /**
   * Write content materialized from the shared CRDT document to the head (and optionally a named
   * checkpoint revision). Same snapshot rules, validation and links as a REST save, without a
   * baseVersion: the CRDT already merged every concurrent edit. References the server would refuse
   * are dropped (their text stays). Returns null for archived sheets (they are read-only).
   */
  public Dtos.SaveSheetContentResponse writeFromCollaboration(Actor actor, UUID workspaceId, UUID sheetId, JsonNode raw, boolean checkpoint,
                                                              String label) {
    return tx.execute(status -> {
      SheetRows.SheetRow sheet = sheets.load(workspaceId, sheetId, true);
      if (sheet.archived()) {
        if (checkpoint) throw ApiException.conflict("SHEET_ARCHIVED", "Restore the sheet before saving a version of it");
        return null;
      }
      Head head = loadHead(workspaceId, sheetId);
      JsonNode previous = ContentSchemas.upgrade(sheet.type(), head.content());
      JsonNode cleaned = dropInvalidRefs(workspaceId, sheet, previous, raw);
      JsonNode content = validate(workspaceId, sheet, previous, cleaned);
      return writeContent(actor, workspaceId, sheet, head, content, checkpoint, label, "live");
    });
  }

  @Transactional
  public Dtos.SaveSheetContentResponse save(Actor actor, UUID workspaceId, UUID sheetId, int baseVersion, JsonNode raw, boolean checkpoint,
                                            String label) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_UPDATE);
    // The sheet row lock serialises saves, restores, archive and delete for this sheet.
    SheetRows.SheetRow sheet = lockActiveSheet(workspaceId, sheetId, "editing");
    Head head = loadHead(workspaceId, sheetId);
    staleCheck(head, baseVersion);
    JsonNode previous = ContentSchemas.upgrade(sheet.type(), head.content());
    JsonNode content = validate(workspaceId, sheet, previous, raw);
    Dtos.SaveSheetContentResponse res = writeContent(actor, workspaceId, sheet, head, content, checkpoint, label, "rest");
    CollabHooks h = hooks;
    if (!res.unchanged() && h != null && TransactionSynchronizationManager.isSynchronizationActive()) {
      SheetType type = sheet.type();
      TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override
        public void afterCommit() {
          safely("afterRestSave", () -> h.afterRestSave(workspaceId, sheetId, type, content, actor));
        }
      });
    }
    return res;
  }

  public Page<Dtos.RevisionDto> listRevisions(Actor actor, UUID workspaceId, UUID sheetId, int limit, String cursor) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    sheets.load(workspaceId, sheetId, false);
    JsonNode before = Cursors.decode(cursor);
    if (before != null && !(before.isIntegralNumber() && before.asLong() > 0)) throw Cursors.invalid();
    List<Rev> rows = before == null
        ? db.query("SELECT " + REVISION_COLUMNS
            + " FROM sheet_versions v JOIN users u ON u.id = v.created_by WHERE v.sheet_id = ? ORDER BY v.version DESC LIMIT ?",
            (rs, i) -> rev(rs, false), sheetId, limit + 1)
        : db.query("SELECT " + REVISION_COLUMNS
            + " FROM sheet_versions v JOIN users u ON u.id = v.created_by WHERE v.sheet_id = ? AND v.version < ? ORDER BY v.version DESC LIMIT ?",
            (rs, i) -> rev(rs, false), sheetId, before.asInt(), limit + 1);
    List<Rev> page = rows.subList(0, Math.min(limit, rows.size()));
    String next = rows.size() > limit && !page.isEmpty() ? Cursors.encode(page.get(page.size() - 1).dto().number()) : null;
    return new Page<>(page.stream().map(Rev::dto).toList(), next);
  }

  public Dtos.RevisionDetailDto getRevision(Actor actor, UUID workspaceId, UUID sheetId, UUID revisionId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    SheetRows.SheetRow sheet = sheets.load(workspaceId, sheetId, false);
    Rev rev = loadRevision(sheetId, revisionId);
    return Dtos.RevisionDetailDto.of(rev.dto(), ContentSchemas.upgrade(sheet.type(), rev.content()));
  }

  public Dtos.RevisionComparisonDto compare(Actor actor, UUID workspaceId, UUID sheetId, UUID revisionId, UUID to) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    SheetRows.SheetRow sheet = sheets.load(workspaceId, sheetId, false);
    Rev from = loadRevision(sheetId, revisionId);
    Dtos.ComparisonTo target;
    JsonNode targetContent;
    if (to == null) {
      Head head = loadHead(workspaceId, sheetId);
      target = new Dtos.ComparisonTo(null, null, "Current (edit " + head.version() + ")", head.checksum(), head.byteSize());
      targetContent = head.content();
    } else {
      Rev r = loadRevision(sheetId, to);
      target = new Dtos.ComparisonTo(r.dto().id(), r.dto().number(), "Revision " + r.dto().number(), r.dto().checksum(), r.dto().byteSize());
      targetContent = r.content();
    }
    SheetType type = sheet.type();
    ContentDiff.Result diff = ContentDiff.diff(type, ContentSchemas.upgrade(type, from.content()), ContentSchemas.upgrade(type, targetContent));
    return new Dtos.RevisionComparisonDto(
        new Dtos.ComparisonFrom(from.dto().id(), from.dto().number(), from.dto().checksum(), from.dto().byteSize()), target,
        diff.identical(), from.dto().checksum().equals(target.checksum()), target.byteSize() - from.dto().byteSize(), diff.collections(),
        diff.fieldsChanged());
  }

  /** Restore = write the old content as a NEW head version and a NEW revision. History is never rewritten. */
  public Dtos.SaveSheetContentResponse restore(Actor actor, UUID workspaceId, UUID sheetId, UUID revisionId, int baseVersion) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_UPDATE);
    // Persist live edits held in memory first, so sealing the head below includes them.
    CollabHooks h = hooks;
    if (h != null) safely("flush", () -> h.flush(workspaceId, sheetId));
    Integer[] newEpoch = {null};
    Dtos.SaveSheetContentResponse result = tx.execute(status -> {
      policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_UPDATE);
      SheetRows.SheetRow sheet = lockActiveSheet(workspaceId, sheetId, "restoring a revision of");
      Rev rev = loadRevision(sheetId, revisionId);
      Head head = loadHead(workspaceId, sheetId);
      staleCheck(head, baseVersion);
      JsonNode content = ContentSchemas.upgrade(sheet.type(), rev.content());
      JsonNode before = ContentSchemas.upgrade(sheet.type(), head.content());
      List<Dtos.RevisionDto> created = new ArrayList<>();
      // Never lose head content that is not in history: always seal it first.
      Dtos.RevisionDto sealed = maybeSealHead(actor, head, latestRevision(sheetId), true);
      if (sealed != null) created.add(sealed);
      head = writeHead(actor, workspaceId, sheetId, content);
      syncLinks(actor, workspaceId, sheetId, ContentSchemas.sheetRefs(sheet.type(), content));
      Dtos.RevisionDto restored = insertRevision(sheetId, content, ContentSchemas.CONTENT_SCHEMA_VERSION, actor.userId(), "restore",
          head.version(), null, rev.dto().id());
      created.add(restored);
      recordAssignments(actor, workspaceId, sheetId, sheet.type(), before, content, head.version(), "restore");
      Map<String, Object> payload = new LinkedHashMap<>();
      payload.put("sheetId", sheetId.toString());
      payload.put("actorId", actor.userId().toString());
      payload.put("revisionId", restored.id().toString());
      payload.put("restoredRevisionNumber", rev.dto().number());
      payload.put("newRevisionNumber", restored.number());
      outbox.enqueue("sheet.restored:" + restored.id(), "sheet.restored", workspaceId, payload);
      Map<String, Object> meta = new LinkedHashMap<>();
      meta.put("restoredRevisionId", rev.dto().id().toString());
      meta.put("restoredRevisionNumber", rev.dto().number());
      meta.put("newRevisionNumber", restored.number());
      meta.put("contentVersion", head.version());
      event(actor, workspaceId, "sheet.revision_restored", sheetId, meta);
      // New collaboration epoch: the live document becomes exactly the restored content, and
      // updates from the old epoch (for example an offline client) can no longer be applied.
      newEpoch[0] = crdt.resetEpoch(workspaceId, sheetId, sheet.type(), content);
      return Dtos.SaveSheetContentResponse.of(toContent(sheet, head, latestRevision(sheetId)), false, created);
    });
    if (newEpoch[0] != null && h != null) {
      int epoch = newEpoch[0];
      safely("afterEpochReset", () -> h.afterEpochReset(workspaceId, sheetId, epoch));
    }
    return result;
  }

  public Dtos.SheetLinksDto links(Actor actor, UUID workspaceId, UUID sheetId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    sheets.load(workspaceId, sheetId, false);
    // Every member with sheet.read may see every sheet in the workspace (no per-sheet ACLs yet),
    // so filtering by workspace_id is the visibility check for each linked sheet.
    String q = """
        SELECT s.id, s.title, s.type::text AS type, s.status::text AS status FROM sheet_links l
          JOIN sheets s ON s.workspace_id = l.workspace_id AND s.id = l.%s
         WHERE l.workspace_id = ? AND l.%s = ?
         ORDER BY s.status, s.position, s.id LIMIT 500""";
    var mapLinked = (org.springframework.jdbc.core.RowMapper<Dtos.LinkedSheetDto>) (rs, i) ->
        new Dtos.LinkedSheetDto(rs.getObject("id", UUID.class), rs.getString("title"), rs.getString("type"), rs.getString("status"));
    List<Dtos.LinkedSheetDto> out = db.query(q.formatted("target_sheet_id", "source_sheet_id"), mapLinked, workspaceId, sheetId);
    List<Dtos.LinkedSheetDto> back = db.query(q.formatted("source_sheet_id", "target_sheet_id"), mapLinked, workspaceId, sheetId);
    return new Dtos.SheetLinksDto(out, back);
  }
}
