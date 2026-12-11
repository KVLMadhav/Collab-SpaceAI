package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import com.collabspace.support.Api;
import com.collabspace.support.IntegrationTest;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

class SheetContentTest extends IntegrationTest {
  private Api owner;
  private String ws;
  private String base;

  @BeforeEach
  void setUp() {
    owner = signup("owner");
    ws = createWorkspace(owner, "Content");
    base = "/api/v1/workspaces/" + ws + "/sheets/";
  }

  private static String uuid() {
    return UUID.randomUUID().toString();
  }

  private static ObjectNode doc(String... paragraphs) {
    List<Object> blocks = new java.util.ArrayList<>();
    for (String p : paragraphs) blocks.add(Map.of("id", uuid(), "type", "paragraph", "spans", List.of(Map.of("text", p))));
    return Api.json("schemaVersion", 2, "blocks", blocks);
  }

  private Api.Res save(Api api, String sheetId, int baseVersion, JsonNode content) {
    return api.put(base + sheetId + "/content", Api.json("baseVersion", baseVersion, "content", content));
  }

  @Test
  void aValidSaveBumpsTheVersionAndETag() {
    String id = createSheet(owner, ws, "RICH_TEXT", "Doc").get("id").asText();
    Api.Res r = save(owner, id, 1, doc("Hello"));
    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body().get("version").asInt()).isEqualTo(2);
    assertThat(r.body().get("unchanged").asBoolean()).isFalse();
    assertThat(r.headers().firstValue("etag")).hasValue("\"2\"");
    Api.Res get = owner.get(base + id + "/content");
    assertThat(get.headers().firstValue("etag")).hasValue("\"2\"");
    assertThat(get.body().at("/content/blocks/0/spans/0/text").asText()).isEqualTo("Hello");
    assertThat(get.body().get("checksum").asText()).hasSize(64);

    Api.Res same = save(owner, id, 2, get.body().get("content"));
    assertThat(same.body().get("unchanged").asBoolean()).isTrue();
    assertThat(same.body().get("version").asInt()).isEqualTo(2);
  }

  @Test
  void aStaleBaseVersionIsAConflictNotASilentOverwrite() {
    String id = createSheet(owner, ws, "RICH_TEXT", "Doc").get("id").asText();
    save(owner, id, 1, doc("first"));
    Api.Res stale = save(owner, id, 1, doc("overwrite attempt"));
    assertThat(stale.status()).isEqualTo(409);
    assertThat(stale.code()).isEqualTo("STALE_VERSION");
    assertThat(stale.body().at("/error/details/currentVersion").asInt()).isEqualTo(2);
    assertThat(stale.body().at("/error/details/baseVersion").asInt()).isEqualTo(1);
    assertThat(owner.get(base + id + "/content").body().at("/content/blocks/0/spans/0/text").asText()).isEqualTo("first");
  }

  @Test
  void invalidContentIsRejectedForEveryType() {
    String rich = createSheet(owner, ws, "RICH_TEXT", "r").get("id").asText();
    ObjectNode evilLink = Api.json("schemaVersion", 2, "blocks", List.of(Map.of("id", uuid(), "type", "paragraph", "spans",
        List.of(Map.of("text", "click", "link", Map.of("kind", "url", "href", "javascript:alert(1)"))))));
    assertThat(save(owner, rich, 1, evilLink).code()).isEqualTo("INVALID_CONTENT");
    ObjectNode extraKey = doc("x");
    ((ObjectNode) extraKey.get("blocks").get(0)).put("attachment", "file.exe");
    assertThat(save(owner, rich, 1, extraKey).code()).isEqualTo("INVALID_CONTENT");
    String dupId = uuid();
    ObjectNode dup = Api.json("schemaVersion", 2, "blocks", List.of(Map.of("id", dupId, "type", "divider"), Map.of("id", dupId, "type", "divider")));
    Api.Res dupRes = save(owner, rich, 1, dup);
    assertThat(dupRes.body().at("/error/details/0/path").asText()).isEqualTo("blocks.1.id");

    String table = createSheet(owner, ws, "TABLE", "t").get("id").asText();
    String col = uuid();
    ObjectNode badCell = Api.json("schemaVersion", 2, "columns", List.of(Map.of("id", col, "name", "Qty", "type", "number")),
        "rows", List.of(Map.of("id", uuid(), "cells", Map.of(col, "seven"))), "sort", null);
    Api.Res cell = save(owner, table, 1, badCell);
    assertThat(cell.code()).isEqualTo("INVALID_CONTENT");
    assertThat(cell.body().at("/error/details/0/message").asText()).isEqualTo("Value does not fit number column \"Qty\"");

    String diagram = createSheet(owner, ws, "DIAGRAM", "d").get("id").asText();
    ObjectNode dangling = Api.json("schemaVersion", 2, "nodes", List.of(), "edges",
        List.of(Map.of("id", uuid(), "type", "arrow", "from", uuid(), "to", uuid(), "label", "")));
    assertThat(save(owner, diagram, 1, dangling).code()).isEqualTo("INVALID_CONTENT");

    String board = createSheet(owner, ws, "TASK_BOARD", "b").get("id").asText();
    ObjectNode badDate = Api.json("schemaVersion", 2, "columns", List.of(Map.of("id", col, "name", "Todo", "category", "todo")), "labels",
        List.of(), "tasks", List.of(Map.of("id", uuid(), "columnId", col, "title", "T", "description", "", "assigneeIds", List.of(),
            "dueDate", "2026-02-30", "labelIds", List.of())));
    assertThat(save(owner, board, 1, badDate).code()).isEqualTo("INVALID_CONTENT");

    String note = createSheet(owner, ws, "NOTE", "n").get("id").asText();
    assertThat(save(owner, note, 1, Api.json("schemaVersion", 1, "text", "old", "links", List.of())).code()).isEqualTo("INVALID_CONTENT");
    assertThat(owner.put(base + note + "/content", Api.json("baseVersion", 1, "content", "not an object")).code()).isEqualTo("VALIDATION_ERROR");
  }

  @Test
  void validContentOfEveryTypeIsStoredAndNamesAreTrimmed() {
    String col = uuid();
    String opt = uuid();
    String label = uuid();
    String n1 = uuid();
    String n2 = uuid();
    Map<String, ObjectNode> samples = Map.of(
        "TABLE", Api.json("schemaVersion", 2, "columns", List.of(Map.of("id", col, "name", "  Status ", "type", "select", "options",
            List.of(Map.of("id", opt, "label", "Open")))), "rows", List.of(Map.of("id", uuid(), "cells", Map.of(col, opt))),
            "sort", Map.of("columnId", col, "direction", "asc")),
        "TASK_BOARD", Api.json("schemaVersion", 2, "columns", List.of(Map.of("id", col, "name", "Doing", "category", "in_progress")),
            "labels", List.of(Map.of("id", label, "name", "bug", "color", "#ff0000")), "tasks", List.of(Map.of("id", uuid(), "columnId",
                col, "title", "Fix", "description", "", "assigneeIds", List.of(owner.userId), "dueDate", "2028-02-29", "labelIds",
                List.of(label)))),
        "DIAGRAM", Api.json("schemaVersion", 2, "nodes", List.of(
            Map.of("id", n1, "type", "rectangle", "label", "A", "x", 0, "y", 0, "width", 100, "height", 50),
            Map.of("id", n2, "type", "ellipse", "label", "B", "x", 200.5, "y", -40, "width", 100, "height", 50)),
            "edges", List.of(Map.of("id", uuid(), "type", "arrow", "from", n1, "to", n2, "label", "next"))),
        "RICH_TEXT", Api.json("schemaVersion", 2, "blocks", List.of(
            Map.of("id", uuid(), "type", "heading", "level", 2, "spans", List.of(Map.of("text", "Title", "marks", List.of("bold")))),
            Map.of("id", uuid(), "type", "bulleted_list_item", "indent", 1, "spans",
                List.of(Map.of("text", "site", "link", Map.of("kind", "url", "href", "https://example.com")))),
            Map.of("id", uuid(), "type", "code", "language", "java", "text", "class A {}"))));
    Map<String, String> ids = new java.util.HashMap<>();
    for (Map.Entry<String, ObjectNode> e : samples.entrySet()) {
      String id = createSheet(owner, ws, e.getKey(), e.getKey()).get("id").asText();
      ids.put(e.getKey(), id);
      Api.Res r = save(owner, id, 1, e.getValue());
      assertThat(r.status()).as(e.getKey() + " " + r).isEqualTo(200);
    }
    JsonNode table = owner.get(base + ids.get("TABLE") + "/content").body();
    assertThat(table.at("/content/columns/0/name").asText()).isEqualTo("Status");
    assertThat(table.at("/content/sort/direction").asText()).isEqualTo("asc");
    JsonNode diagram = owner.get(base + ids.get("DIAGRAM") + "/content").body();
    assertThat(diagram.at("/content/nodes/1/x").asDouble()).isEqualTo(200.5);
  }

  @Test
  void oversizedContentGets413() {
    String id = createSheet(owner, ws, "NOTE", "big").get("id").asText();
    Api.Res r = save(owner, id, 1, Api.json("schemaVersion", 2, "text", "x".repeat(600_000), "links", List.of()));
    assertThat(r.status()).isEqualTo(413);
    assertThat(r.code()).isEqualTo("CONTENT_TOO_LARGE");
    assertThat(r.body().at("/error/details/limitBytes").asInt()).isEqualTo(524_288);
  }

  @Test
  void checkpointsHistoryCompareAndPagination() {
    String id = createSheet(owner, ws, "RICH_TEXT", "Doc").get("id").asText();
    ObjectNode v2 = doc("one");
    Api.Res cp = owner.put(base + id + "/content", Api.json("baseVersion", 1, "content", v2, "checkpoint", true, "label", "  Draft  "));
    assertThat(cp.body().get("revisionsCreated")).hasSize(1);
    assertThat(cp.body().at("/revisionsCreated/0/label").asText()).isEqualTo("Draft");
    assertThat(cp.body().get("headInHistory").asBoolean()).isTrue();

    ObjectNode v3 = v2.deepCopy();
    ((ObjectNode) v3.at("/blocks/0/spans/0")).put("text", "one, edited");
    ((com.fasterxml.jackson.databind.node.ArrayNode) v3.get("blocks")).add(Api.MAPPER.valueToTree(Map.of("id", uuid(), "type", "divider")));
    save(owner, id, 2, v3);

    JsonNode revs = owner.get(base + id + "/revisions").body();
    assertThat(revs.get("items").findValuesAsText("reason")).containsExactly("checkpoint", "created");
    assertThat(revs.at("/items/0/createdByName").asText()).isEqualTo("owner");
    String cpId = revs.at("/items/0/id").asText();

    JsonNode cmp = owner.get(base + id + "/revisions/" + cpId + "/compare").body();
    assertThat(cmp.get("identical").asBoolean()).isFalse();
    assertThat(cmp.at("/to/label").asText()).isEqualTo("Current (edit 3)");
    assertThat(cmp.at("/collections/0/added")).hasSize(1);
    assertThat(cmp.at("/collections/0/changed/0").asText()).isEqualTo(v2.at("/blocks/0/id").asText());

    JsonNode detail = owner.get(base + id + "/revisions/" + cpId).body();
    assertThat(detail.at("/content/blocks/0/spans/0/text").asText()).isEqualTo("one");
    assertThat(owner.get(base + id + "/revisions/" + uuid()).body().at("/error/message").asText()).isEqualTo("Revision not found");

    JsonNode page1 = owner.get(base + id + "/revisions?limit=1").body();
    JsonNode page2 = owner.get(base + id + "/revisions?limit=1&cursor=" + page1.get("nextCursor").asText()).body();
    assertThat(page2.at("/items/0/reason").asText()).isEqualTo("created");
  }

  @Test
  void restoreWritesANewRevisionAndNeverRewritesHistory() {
    String id = createSheet(owner, ws, "RICH_TEXT", "Doc").get("id").asText();
    String created = owner.get(base + id + "/revisions").body().at("/items/0/id").asText();
    save(owner, id, 1, doc("unsaved work"));

    Api.Res stale = owner.post(base + id + "/revisions/" + created + "/restore", Api.json("baseVersion", 1));
    assertThat(stale.code()).isEqualTo("STALE_VERSION");

    Api.Res r = owner.post(base + id + "/revisions/" + created + "/restore", Api.json("baseVersion", 2));
    assertThat(r.status()).isEqualTo(200);
    assertThat(r.body().get("version").asInt()).isEqualTo(3);
    assertThat(r.body().at("/content/blocks")).isEmpty();
    // The unsaved head was sealed first, then the restore revision points at its source.
    assertThat(r.body().get("revisionsCreated").findValuesAsText("reason")).containsExactly("autosave", "restore");
    assertThat(r.body().at("/revisionsCreated/1/restoredFromRevisionId").asText()).isEqualTo(created);

    JsonNode all = owner.get(base + id + "/revisions").body().get("items");
    assertThat(all.findValuesAsText("reason")).containsExactly("restore", "autosave", "created");
    assertThat(all.get(1).get("contentVersion").asInt()).isEqualTo(2);
    assertThat(db.queryForObject("SELECT count(*)::int FROM audit_events WHERE action = 'sheet.revision_restored' AND target_id = ?",
        Integer.class, id)).isEqualTo(1);
  }

  @Test
  void anotherAuthorsSaveSealsThePreviousHeadAsAutosave() {
    Api editor = signup("editor");
    addMember(owner, ws, editor, "EDITOR");
    String id = createSheet(owner, ws, "NOTE", "Shared").get("id").asText();
    save(owner, id, 1, Api.json("schemaVersion", 2, "text", "mine", "links", List.of()));
    Api.Res theirs = save(editor, id, 2, Api.json("schemaVersion", 2, "text", "theirs", "links", List.of()));
    assertThat(theirs.body().get("revisionsCreated").findValuesAsText("reason")).containsExactly("autosave");
    assertThat(theirs.body().at("/revisionsCreated/0/createdBy").asText()).isEqualTo(owner.userId);
    // Same author again within the interval: no new revision.
    Api.Res again = save(editor, id, 3, Api.json("schemaVersion", 2, "text", "theirs again", "links", List.of()));
    assertThat(again.body().get("revisionsCreated")).isEmpty();
  }

  @Test
  void revisionsAreImmutableInTheDatabase() {
    String id = createSheet(owner, ws, "NOTE", "n").get("id").asText();
    assertThatThrownBy(() -> db.update("UPDATE sheet_versions SET label = 'x' WHERE sheet_id = ?::uuid", id))
        .hasMessageContaining("sheet revisions are immutable");
    assertThatThrownBy(() -> db.update("DELETE FROM sheet_versions WHERE sheet_id = ?::uuid", id))
        .hasMessageContaining("sheet revisions are immutable");
  }

  @Test
  void linksAndBacklinksStayInsideTheWorkspace() {
    String target = createSheet(owner, ws, "NOTE", "Target").get("id").asText();
    String source = createSheet(owner, ws, "NOTE", "Source").get("id").asText();
    Api.Res ok = save(owner, source, 1, Api.json("schemaVersion", 2, "text", "see", "links", List.of(target)));
    assertThat(ok.status()).isEqualTo(200);
    assertThat(owner.get(base + source + "/links").body().at("/outgoing/0/title").asText()).isEqualTo("Target");
    assertThat(owner.get(base + target + "/links").body().at("/backlinks/0/title").asText()).isEqualTo("Source");

    Api other = signup("other");
    String otherWs = createWorkspace(other, "Other");
    String foreign = createSheet(other, otherWs, "NOTE", "Foreign").get("id").asText();
    Api.Res cross = save(owner, source, 2, Api.json("schemaVersion", 2, "text", "x", "links", List.of(target, foreign)));
    Api.Res guessed = save(owner, source, 2, Api.json("schemaVersion", 2, "text", "x", "links", List.of(target, uuid())));
    assertThat(cross.code()).isEqualTo("INVALID_SHEET_REFERENCE");
    assertThat(cross.body().at("/error/message").asText()).isEqualTo(guessed.body().at("/error/message").asText());
    assertThat(save(owner, source, 2, Api.json("schemaVersion", 2, "text", "x", "links", List.of(source))).code())
        .isEqualTo("INVALID_SHEET_REFERENCE");

    // A rich-text sheet link counts too.
    String rich = createSheet(owner, ws, "RICH_TEXT", "Rich").get("id").asText();
    save(owner, rich, 1, Api.json("schemaVersion", 2, "blocks", List.of(Map.of("id", uuid(), "type", "paragraph", "spans",
        List.of(Map.of("text", "go", "link", Map.of("kind", "sheet", "sheetId", target)))))));
    assertThat(owner.get(base + target + "/links").body().get("backlinks").findValuesAsText("title")).containsExactlyInAnyOrder("Source", "Rich");
  }

  @Test
  void tasksCanOnlyBeAssignedToMembers() {
    String col = uuid();
    String id = createSheet(owner, ws, "TASK_BOARD", "Board").get("id").asText();
    Api outsider = signup("outsider");
    Api.Res r = save(owner, id, 1, Api.json("schemaVersion", 2, "columns", List.of(Map.of("id", col, "name", "Todo", "category", "todo")),
        "labels", List.of(), "tasks", List.of(Map.of("id", uuid(), "columnId", col, "title", "T", "description", "", "assigneeIds",
            List.of(outsider.userId), "dueDate", com.fasterxml.jackson.databind.node.NullNode.getInstance(), "labelIds", List.of()))));
    assertThat(r.code()).isEqualTo("INVALID_ASSIGNEE");
  }

  @Test
  void day1SnapshotsAreUpgradedOnRead() {
    String id = createSheet(owner, ws, "RICH_TEXT", "Legacy").get("id").asText();
    String block = uuid();
    db.update("UPDATE sheet_contents SET schema_version = 1, content = ?::jsonb WHERE sheet_id = ?::uuid",
        "{\"schemaVersion\":1,\"blocks\":[{\"id\":\"" + block + "\",\"kind\":\"heading\",\"text\":\"Old title\"}]}", id);
    JsonNode c = owner.get(base + id + "/content").body();
    assertThat(c.get("storedSchemaVersion").asInt()).isEqualTo(1);
    assertThat(c.get("schemaVersion").asInt()).isEqualTo(2);
    assertThat(c.at("/content/blocks/0/type").asText()).isEqualTo("heading");
    assertThat(c.at("/content/blocks/0/level").asInt()).isEqualTo(1);
    assertThat(c.at("/content/blocks/0/spans/0/text").asText()).isEqualTo("Old title");
  }

  @Test
  void archivedSheetsAreReadOnly() {
    String id = createSheet(owner, ws, "NOTE", "Frozen").get("id").asText();
    owner.post(base + id + "/archive");
    assertThat(save(owner, id, 1, Api.json("schemaVersion", 2, "text", "x", "links", List.of())).code()).isEqualTo("SHEET_ARCHIVED");
    assertThat(owner.get(base + id + "/content").status()).isEqualTo(200);
  }
}
