package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import com.collabspace.support.Api;
import com.collabspace.support.IntegrationTest;
import com.fasterxml.jackson.databind.JsonNode;

class SheetCatalogTest extends IntegrationTest {
  private Api owner;
  private String ws;
  private String sheets;

  @BeforeEach
  void setUp() {
    owner = signup("owner");
    ws = createWorkspace(owner, "Catalog");
    sheets = "/api/v1/workspaces/" + ws + "/sheets";
  }

  private List<String> titles(String query) {
    return owner.get(sheets + query).body().get("items").findValuesAsText("title");
  }

  @Test
  void everySheetTypeIsCreatedWithValidEmptyContentAndRevisionOne() {
    for (String type : List.of("RICH_TEXT", "TABLE", "TASK_BOARD", "DIAGRAM", "NOTE")) {
      JsonNode s = createSheet(owner, ws, type, type.toLowerCase());
      assertThat(s.get("type").asText()).isEqualTo(type);
      assertThat(s.get("status").asText()).isEqualTo("ACTIVE");
      assertThat(s.get("currentVersionId").isNull()).isFalse();
      JsonNode c = owner.get(sheets + "/" + s.get("id").asText() + "/content").body();
      assertThat(c.get("version").asInt()).isEqualTo(1);
      assertThat(c.at("/content/schemaVersion").asInt()).isEqualTo(2);
      assertThat(c.at("/latestRevision/reason").asText()).isEqualTo("created");
      assertThat(c.get("headInHistory").asBoolean()).isTrue();
    }
    assertThat(titles("")).containsExactly("rich_text", "table", "task_board", "diagram", "note");
    assertThat(owner.post(sheets, Api.json("type", "SPREADSHEET", "title", "x")).code()).isEqualTo("VALIDATION_ERROR");
  }

  @Test
  void moveArchiveRestoreKeepDeterministicPositions() {
    for (String t : List.of("A", "B", "C", "D")) createSheet(owner, ws, "NOTE", t);
    String c = owner.get(sheets).body().get("items").get(2).get("id").asText();
    assertThat(owner.post(sheets + "/" + c + "/move", Api.json("index", 0)).status()).isEqualTo(200);
    assertThat(titles("")).containsExactly("C", "A", "B", "D");
    assertThat(owner.post(sheets + "/" + c + "/move", Api.json("index", 99)).status()).isEqualTo(200);
    assertThat(titles("")).containsExactly("A", "B", "D", "C");

    String b = owner.get(sheets).body().get("items").get(1).get("id").asText();
    JsonNode archived = owner.post(sheets + "/" + b + "/archive").body();
    assertThat(archived.get("status").asText()).isEqualTo("ARCHIVED");
    assertThat(archived.get("archivedAt").isNull()).isFalse();
    assertThat(titles("")).containsExactly("A", "D", "C");
    assertThat(titles("?status=ARCHIVED")).containsExactly("B");
    assertThat(owner.patch(sheets + "/" + b, Api.json("title", "B2")).code()).isEqualTo("SHEET_ARCHIVED");
    assertThat(owner.post(sheets + "/" + b + "/archive").code()).isEqualTo("ALREADY_ARCHIVED");
    assertThat(owner.post(sheets + "/" + b + "/restore").status()).isEqualTo(200);
    assertThat(titles("")).containsExactly("A", "B", "D", "C"); // back in its old slot

    List<Integer> positions = owner.get(sheets).body().get("items").findValuesAsText("position").stream().map(Integer::parseInt).toList();
    assertThat(positions).doesNotHaveDuplicates().isSorted();
  }

  @Test
  void renameTrimsAndValidates() {
    String id = createSheet(owner, ws, "NOTE", "Old").get("id").asText();
    assertThat(owner.patch(sheets + "/" + id, Api.json("title", "  New  ")).body().get("title").asText()).isEqualTo("New");
    assertThat(owner.patch(sheets + "/" + id, Api.json("title", "   ")).code()).isEqualTo("VALIDATION_ERROR");
    assertThat(owner.patch(sheets + "/" + id, Api.json("title", "x".repeat(201))).code()).isEqualTo("VALIDATION_ERROR");
  }

  @Test
  void duplicateCopiesContentRightAfterTheSourceWithoutHistory() {
    createSheet(owner, ws, "NOTE", "First");
    JsonNode src = createSheet(owner, ws, "NOTE", "Plan");
    createSheet(owner, ws, "NOTE", "Last");
    String id = src.get("id").asText();
    owner.put(sheets + "/" + id + "/content", Api.json("baseVersion", 1, "content", Api.json("schemaVersion", 2, "text", "v2", "links", List.of())));
    owner.put(sheets + "/" + id + "/content",
        Api.json("baseVersion", 2, "content", Api.json("schemaVersion", 2, "text", "v3", "links", List.of()), "checkpoint", true));

    Api.Res dup = owner.post(sheets + "/" + id + "/duplicate", Api.json());
    assertThat(dup.status()).isEqualTo(201);
    assertThat(dup.body().get("title").asText()).isEqualTo("Copy of Plan");
    assertThat(titles("")).containsExactly("First", "Plan", "Copy of Plan", "Last");
    String copy = dup.body().get("id").asText();
    assertThat(owner.get(sheets + "/" + copy + "/content").body().at("/content/text").asText()).isEqualTo("v3");
    JsonNode revs = owner.get(sheets + "/" + copy + "/revisions").body().get("items");
    assertThat(revs).hasSize(1);
    assertThat(revs.get(0).get("reason").asText()).isEqualTo("duplicate");
    assertThat(owner.post(sheets + "/" + id + "/duplicate", Api.json("title", "Named")).body().get("title").asText()).isEqualTo("Named");
  }

  @Test
  void permanentDeleteNeedsArchiveFirstAndKeepsTheAuditEvent() {
    String id = createSheet(owner, ws, "TABLE", "Temp").get("id").asText();
    assertThat(owner.delete(sheets + "/" + id).code()).isEqualTo("SHEET_NOT_ARCHIVED");
    owner.post(sheets + "/" + id + "/archive");
    assertThat(owner.delete(sheets + "/" + id).status()).isEqualTo(204);
    assertThat(owner.get(sheets + "/" + id).status()).isEqualTo(404);
    assertThat(db.queryForObject("SELECT count(*)::int FROM sheet_versions WHERE sheet_id = ?::uuid", Integer.class, id)).isZero();
    assertThat(db.queryForObject("SELECT metadata->>'revisionCount' FROM audit_events WHERE action = 'sheet.deleted' AND target_id = ?",
        String.class, id)).isEqualTo("1");
  }

  @Test
  void listIsPaginatedByPosition() {
    for (int i = 0; i < 5; i++) createSheet(owner, ws, "NOTE", "S" + i);
    JsonNode first = owner.get(sheets + "?limit=3").body();
    assertThat(first.get("items").findValuesAsText("title")).containsExactly("S0", "S1", "S2");
    JsonNode second = owner.get(sheets + "?limit=3&cursor=" + first.get("nextCursor").asText()).body();
    assertThat(second.get("items").findValuesAsText("title")).containsExactly("S3", "S4");
    assertThat(second.get("nextCursor").isNull()).isTrue();
  }
}
