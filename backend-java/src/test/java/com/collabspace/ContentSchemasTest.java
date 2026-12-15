package com.collabspace;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.junit.jupiter.api.Test;

import com.collabspace.sheets.content.ContentDiff;
import com.collabspace.sheets.content.ContentSchemas;
import com.collabspace.sheets.content.SheetType;
import com.collabspace.support.Api;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

/** Unit tests of the content schemas (same rules as packages/shared/src/sheet-content.js) (no database). */
class ContentSchemasTest {
  private static String id() {
    return UUID.randomUUID().toString();
  }

  private static List<String> paths(Runnable r) {
    try {
      r.run();
      return List.of();
    } catch (ContentSchemas.Invalid e) {
      return e.issues().stream().map(ContentSchemas.Issue::path).toList();
    }
  }

  @Test
  void emptyContentOfEveryTypeIsValid() {
    for (SheetType t : SheetType.values()) {
      assertThat(ContentSchemas.parse(t, ContentSchemas.empty(t)).get("schemaVersion").asInt()).isEqualTo(2);
    }
  }

  @Test
  void unknownKeysWrongVersionAndNonObjectsAreRejected() {
    assertThat(paths(() -> ContentSchemas.parse(SheetType.NOTE, Api.json("schemaVersion", 2, "text", "", "links", List.of(), "x", 1))))
        .containsExactly("");
    assertThat(paths(() -> ContentSchemas.parse(SheetType.NOTE, Api.json("schemaVersion", 3, "text", "", "links", List.of()))))
        .containsExactly("schemaVersion");
    assertThat(paths(() -> ContentSchemas.parse(SheetType.TABLE, Api.MAPPER.valueToTree(List.of())))).containsExactly("");
    assertThat(paths(() -> ContentSchemas.parse(SheetType.TABLE, Api.json("schemaVersion", 2, "columns", List.of(), "rows", List.of()))))
        .containsExactly("sort");
  }

  @Test
  void richTextBlocksMarksAndLinks() {
    ObjectNode ok = Api.json("schemaVersion", 2, "blocks", List.of(
        Map.of("id", id(), "type", "numbered_list_item", "indent", 5, "spans", List.of(Map.of("text", "a", "marks", List.of("bold", "code")))),
        Map.of("id", id(), "type", "quote", "spans", List.of(Map.of("text", "m", "link", Map.of("kind", "url", "href", "mailto:a@b.co")))),
        Map.of("id", id(), "type", "divider")));
    assertThat(paths(() -> ContentSchemas.parse(SheetType.RICH_TEXT, ok))).isEmpty();
    ObjectNode bad = Api.json("schemaVersion", 2, "blocks", List.of(
        Map.of("id", id(), "type", "heading", "level", 4, "spans", List.of()),
        Map.of("id", id(), "type", "paragraph", "spans", List.of(Map.of("text", ""))),
        Map.of("id", id(), "type", "paragraph", "spans", List.of(Map.of("text", "x", "marks", List.of("bold", "bold")))),
        Map.of("id", "not-a-uuid", "type", "divider"),
        Map.of("id", id(), "type", "image"),
        Map.of("id", id(), "type", "code", "language", "c c", "text", "")));
    assertThat(paths(() -> ContentSchemas.parse(SheetType.RICH_TEXT, bad)))
        .containsExactly("blocks.0.level", "blocks.1.spans.0.text", "blocks.2.spans.0.marks", "blocks.3.id", "blocks.4.type",
            "blocks.5.language");
  }

  @Test
  void onlyHttpHttpsAndMailtoUrlsAreSafe() {
    assertThat(ContentSchemas.isSafeUrl("https://example.com/a?b#c")).isTrue();
    assertThat(ContentSchemas.isSafeUrl("HTTP://EXAMPLE.COM")).isTrue();
    assertThat(ContentSchemas.isSafeUrl("mailto:someone@example.com")).isTrue();
    assertThat(ContentSchemas.isSafeUrl("javascript:alert(1)")).isFalse();
    assertThat(ContentSchemas.isSafeUrl(" JaVaScRiPt:alert(1)")).isFalse();
    assertThat(ContentSchemas.isSafeUrl("java\tscript:alert(1)")).isFalse();
    assertThat(ContentSchemas.isSafeUrl("data:text/html,<script>")).isFalse();
    assertThat(ContentSchemas.isSafeUrl("/relative/path")).isFalse();
    assertThat(ContentSchemas.isSafeUrl("http://")).isFalse();
  }

  @Test
  void isoDatesMustBeRealCalendarDays() {
    assertThat(ContentSchemas.isIsoDate("2028-02-29")).isTrue();
    assertThat(ContentSchemas.isIsoDate("2027-02-29")).isFalse();
    assertThat(ContentSchemas.isIsoDate("2027-13-01")).isFalse();
    assertThat(ContentSchemas.isIsoDate("2027-1-01")).isFalse();
  }

  @Test
  void tableCrossChecks() {
    String text = id();
    String select = id();
    String opt = id();
    ObjectNode t = Api.json("schemaVersion", 2,
        "columns", List.of(Map.of("id", text, "name", "Name", "type", "text", "options", List.of(Map.of("id", id(), "label", "x"))),
            Map.of("id", select, "name", "State", "type", "select", "options", List.of(Map.of("id", opt, "label", "Open")))),
        "rows", List.of(Map.of("id", id(), "cells", Map.of(select, id())), Map.of("id", id(), "cells", Map.of(id(), "orphan"))),
        "sort", Map.of("columnId", id(), "direction", "desc"));
    List<String> p = paths(() -> ContentSchemas.parse(SheetType.TABLE, t));
    assertThat(p).contains("columns.0.options", "rows.0.cells." + select, "sort.columnId").hasSize(4);
  }

  @Test
  void taskBoardAndDiagramReferencesAndTrimming() {
    String col = id();
    ObjectNode board = Api.json("schemaVersion", 2, "columns", List.of(Map.of("id", col, "name", "  Todo  ", "category", "todo")),
        "labels", List.of(), "tasks", List.of(Map.of("id", id(), "columnId", id(), "title", "t", "description", "", "assigneeIds",
            List.of(), "dueDate", "2027-01-01", "labelIds", List.of(id()))));
    assertThat(paths(() -> ContentSchemas.parse(SheetType.TASK_BOARD, board))).containsExactly("tasks.0.columnId", "tasks.0.labelIds.0");

    ObjectNode fixed = board.deepCopy();
    ((ObjectNode) fixed.at("/tasks/0")).put("columnId", col).set("labelIds", Api.MAPPER.createArrayNode());
    JsonNode parsed = ContentSchemas.parse(SheetType.TASK_BOARD, fixed);
    assertThat(parsed.at("/columns/0/name").asText()).isEqualTo("Todo");
    assertThat(fixed.at("/columns/0/name").asText()).isEqualTo("  Todo  "); // the input is not mutated

    ObjectNode diagram = Api.json("schemaVersion", 2, "nodes",
        List.of(Map.of("id", id(), "type", "rectangle", "label", "", "x", 100_001, "y", 0, "width", 9, "height", 10)), "edges", List.of());
    assertThat(paths(() -> ContentSchemas.parse(SheetType.DIAGRAM, diagram))).containsExactly("nodes.0.x", "nodes.0.width");
  }

  @Test
  void referenceCollectorsAndUpgrade() {
    String a = id();
    String b = id();
    ObjectNode note = Api.json("schemaVersion", 2, "text", "", "links", List.of(a, b));
    assertThat(ContentSchemas.sheetRefs(SheetType.NOTE, note)).containsExactly(a, b);
    assertThat(paths(() -> ContentSchemas.parse(SheetType.NOTE, Api.json("schemaVersion", 2, "text", "", "links", List.of(a, a)))))
        .containsExactly("links");

    ObjectNode v1Board = Api.json("schemaVersion", 1, "columns", List.of(Map.of("id", a, "name", "Todo")),
        "cards", List.of(Map.of("id", id(), "columnId", a, "title", "keep"), Map.of("id", id(), "columnId", b, "title", "orphan")));
    JsonNode up = ContentSchemas.upgrade(SheetType.TASK_BOARD, v1Board);
    assertThat(up.get("tasks").findValuesAsText("title")).containsExactly("keep");
    assertThat(up.at("/columns/0/category").asText()).isEqualTo("todo");
    assertThatThrownBy(() -> ContentSchemas.upgrade(SheetType.NOTE, Api.json("schemaVersion", 2))).isInstanceOf(IllegalStateException.class);
  }

  @Test
  void diffReportsAddedRemovedChangedAndReorderedById() {
    String x = id();
    String y = id();
    String z = id();
    ObjectNode before = Api.json("schemaVersion", 2, "blocks", List.of(Map.of("id", x, "type", "divider"), Map.of("id", y, "type", "divider")));
    ObjectNode after = Api.json("schemaVersion", 2, "blocks", List.of(Map.of("id", y, "type", "divider"),
        Map.of("id", z, "type", "divider")));
    ContentDiff.Result d = ContentDiff.diff(SheetType.RICH_TEXT, before, after);
    assertThat(d.identical()).isFalse();
    assertThat(d.collections().get(0).added()).containsExactly(z);
    assertThat(d.collections().get(0).removed()).containsExactly(x);
    assertThat(ContentDiff.diff(SheetType.RICH_TEXT, before, before).identical()).isTrue();
    ObjectNode swapped = Api.json("schemaVersion", 2, "blocks", List.of(Map.of("id", y, "type", "divider"), Map.of("id", x, "type", "divider")));
    assertThat(ContentDiff.diff(SheetType.RICH_TEXT, before, swapped).collections().get(0).reordered()).isTrue();
    assertThat(ContentDiff.diff(SheetType.NOTE, Api.json("schemaVersion", 2, "text", "a", "links", List.of()),
        Api.json("schemaVersion", 2, "text", "b", "links", List.of())).fieldsChanged()).containsExactly("text");
  }
}
