package com.collabspace.sheets.content;

import java.util.HashSet;
import java.util.Iterator;
import java.util.Map;
import java.util.Set;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;

/**
 * Day 1 (schemaVersion 1) snapshots, upgraded to the current shape on read (port of upgradeV1 in
 * sheet-content.ts). The result is validated again with the current schema by the caller.
 */
final class V1 {
  private static final JsonNodeFactory F = JsonNodeFactory.instance;

  private V1() {}

  private static ArrayNode arr(JsonNode n, String key) {
    JsonNode a = n.get(key);
    if (a == null || !a.isArray()) throw new IllegalStateException("schemaVersion 1 content without " + key);
    return (ArrayNode) a;
  }

  private static ObjectNode v2() {
    return F.objectNode().put("schemaVersion", 2);
  }

  private static ArrayNode spansOf(String text) {
    ArrayNode spans = F.arrayNode();
    if (text != null && !text.isEmpty()) spans.add(F.objectNode().put("text", text));
    return spans;
  }

  private static double clamp(double n) {
    return Math.max(-100_000, Math.min(100_000, n));
  }

  static JsonNode upgrade(SheetType type, JsonNode c) {
    ObjectNode out = v2();
    switch (type) {
      case RICH_TEXT -> {
        ArrayNode blocks = out.putArray("blocks");
        for (JsonNode b : arr(c, "blocks")) {
          ObjectNode nb = F.objectNode().put("id", b.path("id").asText());
          if ("heading".equals(b.path("kind").asText())) nb.put("type", "heading").put("level", 1);
          else nb.put("type", "paragraph");
          nb.set("spans", spansOf(b.path("text").asText("")));
          blocks.add(nb);
        }
      }
      case TABLE -> {
        ArrayNode cols = out.putArray("columns");
        Set<String> colIds = new HashSet<>();
        for (JsonNode col : arr(c, "columns")) {
          colIds.add(col.path("id").asText());
          cols.add(F.objectNode().put("id", col.path("id").asText()).put("name", col.path("name").asText()).put("type", "text"));
        }
        ArrayNode rows = out.putArray("rows");
        for (JsonNode r : arr(c, "rows")) {
          ObjectNode cells = F.objectNode();
          for (Iterator<Map.Entry<String, JsonNode>> it = r.path("cells").fields(); it.hasNext(); ) {
            Map.Entry<String, JsonNode> e = it.next();
            if (colIds.contains(e.getKey())) cells.set(e.getKey(), e.getValue());
          }
          ObjectNode nr = F.objectNode().put("id", r.path("id").asText());
          nr.set("cells", cells);
          rows.add(nr);
        }
        out.putNull("sort");
      }
      case TASK_BOARD -> {
        ArrayNode cols = out.putArray("columns");
        Set<String> colIds = new HashSet<>();
        for (JsonNode col : arr(c, "columns")) {
          colIds.add(col.path("id").asText());
          cols.add(F.objectNode().put("id", col.path("id").asText()).put("name", col.path("name").asText()).put("category", "todo"));
        }
        out.putArray("labels");
        ArrayNode tasks = out.putArray("tasks");
        for (JsonNode card : arr(c, "cards")) {
          if (!colIds.contains(card.path("columnId").asText())) continue;
          ObjectNode t = F.objectNode().put("id", card.path("id").asText()).put("columnId", card.path("columnId").asText())
              .put("title", card.path("title").asText()).put("description", "");
          t.putArray("assigneeIds");
          t.putNull("dueDate");
          t.putArray("labelIds");
          tasks.add(t);
        }
      }
      case DIAGRAM -> {
        ArrayNode nodes = out.putArray("nodes");
        Set<String> ids = new HashSet<>();
        for (JsonNode n : arr(c, "nodes")) {
          ids.add(n.path("id").asText());
          nodes.add(F.objectNode().put("id", n.path("id").asText()).put("label", n.path("label").asText()).put("type", "rectangle")
              .put("x", clamp(n.path("x").asDouble())).put("y", clamp(n.path("y").asDouble())).put("width", 160).put("height", 60));
        }
        ArrayNode edges = out.putArray("edges");
        for (JsonNode e : arr(c, "edges")) {
          if (!ids.contains(e.path("from").asText()) || !ids.contains(e.path("to").asText())) continue;
          edges.add(F.objectNode().put("id", e.path("id").asText()).put("from", e.path("from").asText()).put("to", e.path("to").asText())
              .put("type", "arrow").put("label", ""));
        }
      }
      case NOTE -> {
        out.put("text", c.path("text").asText(""));
        out.putArray("links");
      }
    }
    return out;
  }
}
