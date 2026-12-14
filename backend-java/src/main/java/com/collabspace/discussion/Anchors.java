package com.collabspace.discussion;

import java.math.BigDecimal;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import com.collabspace.sheets.content.SheetType;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * Port of the anchor helpers in packages/shared/src/discussion.ts. An anchor points a comment
 * thread at the whole sheet or at one item of it (a block, a table cell, a task, a diagram shape or
 * connector). The server describes the anchor itself, so the quote is never taken from the client.
 */
public final class Anchors {
  public static final int ANCHOR_QUOTE_MAX = 300;

  /** Which anchor kinds make sense for which sheet type. */
  public static final Map<SheetType, Set<String>> KINDS_BY_TYPE = Map.of(
      SheetType.RICH_TEXT, Set.of("sheet", "block"),
      SheetType.TABLE, Set.of("sheet", "cell"),
      SheetType.TASK_BOARD, Set.of("sheet", "task"),
      SheetType.DIAGRAM, Set.of("sheet", "node", "edge"),
      SheetType.NOTE, Set.of("sheet"));

  /** {kind:'sheet'} | {kind, id} | {kind:'cell', rowId, columnId}, in the wire shape. */
  public record Anchor(String kind, String id, String rowId, String columnId) {
    public static Anchor sheet() {
      return new Anchor("sheet", null, null, null);
    }

    /** Key stored in comment_threads.anchor_id; null for the whole sheet. */
    public String key() {
      if (kind.equals("sheet")) return null;
      if (kind.equals("cell")) return rowId + ":" + columnId;
      return id;
    }

    /** JSON shape: only the fields of this kind. */
    public Map<String, String> toJson() {
      Map<String, String> m = new LinkedHashMap<>();
      m.put("kind", kind);
      if (kind.equals("cell")) {
        m.put("rowId", rowId);
        m.put("columnId", columnId);
      } else if (!kind.equals("sheet")) {
        m.put("id", id);
      }
      return m;
    }
  }

  public record Description(String label, String quote) {}

  private Anchors() {}

  public static Anchor fromStored(String kind, String id) {
    if (kind.equals("sheet") || id == null || id.isEmpty()) return Anchor.sheet();
    if (kind.equals("cell")) {
      int i = id.indexOf(':');
      String row = i < 0 ? id : id.substring(0, i);
      String rest = i < 0 ? "" : id.substring(i + 1);
      int j = rest.indexOf(':');
      return new Anchor("cell", null, row, j < 0 ? rest : rest.substring(0, j));
    }
    return new Anchor(kind, id, null, null);
  }

  /** JS-style clip: at most n UTF-16 units, the last one an ellipsis. */
  public static String clip(String s, int n) {
    return s.length() > n ? s.substring(0, n - 1) + "…" : s;
  }

  static String clip(String s) {
    return clip(s, ANCHOR_QUOTE_MAX);
  }

  private static String text(JsonNode n) {
    return n == null || n.isMissingNode() || n.isNull() ? "" : n.asText();
  }

  /** JavaScript String(value) for the JSON scalars a table cell can hold. */
  public static String jsString(JsonNode v) {
    if (v.isTextual()) return v.asText();
    if (v.isBoolean()) return v.asBoolean() ? "true" : "false";
    if (v.isNumber()) {
      if (v.isIntegralNumber()) return v.bigIntegerValue().toString();
      double d = v.asDouble();
      if (Double.isNaN(d)) return "NaN";
      if (Double.isInfinite(d)) return d > 0 ? "Infinity" : "-Infinity";
      if (d == Math.rint(d) && Math.abs(d) < 1e21) return BigDecimal.valueOf(d).toBigInteger().toString();
      return BigDecimal.valueOf(d).stripTrailingZeros().toPlainString();
    }
    return v.toString();
  }

  private static JsonNode findById(JsonNode list, String id) {
    for (JsonNode x : list) if (id.equals(x.path("id").asText(null))) return x;
    return null;
  }

  /**
   * Describe an anchor in the given content: null when the item no longer exists (the thread is
   * then shown as detached with its stored quote).
   */
  public static Description describe(SheetType type, JsonNode content, Anchor a) {
    if (a.kind().equals("sheet")) return new Description("Whole sheet", "");
    if (type == SheetType.RICH_TEXT && a.kind().equals("block")) {
      JsonNode blocks = content.path("blocks");
      for (int i = 0; i < blocks.size(); i++) {
        JsonNode b = blocks.get(i);
        if (!a.id().equals(b.path("id").asText(null))) continue;
        String bt = b.path("type").asText("");
        String t;
        if (b.has("spans")) {
          StringBuilder sb = new StringBuilder();
          for (JsonNode s : b.path("spans")) sb.append(text(s.path("text")));
          t = sb.toString();
        } else {
          t = bt.equals("code") ? text(b.path("text")) : "";
        }
        return new Description("Block " + (i + 1) + " (" + bt.replace('_', ' ') + ")", clip(t));
      }
      return null;
    }
    if (type == SheetType.TABLE && a.kind().equals("cell")) {
      JsonNode rows = content.path("rows");
      int ri = -1;
      for (int i = 0; i < rows.size(); i++) {
        if (a.rowId().equals(rows.get(i).path("id").asText(null))) {
          ri = i;
          break;
        }
      }
      JsonNode col = findById(content.path("columns"), a.columnId());
      if (ri < 0 || col == null) return null;
      JsonNode v = rows.get(ri).path("cells").get(col.path("id").asText());
      String shown;
      if (v == null || v.isNull() || v.isMissingNode()) {
        shown = "";
      } else if ("select".equals(col.path("type").asText())) {
        JsonNode opt = null;
        for (JsonNode o : col.path("options")) {
          if (o.path("id").equals(v)) {
            opt = o;
            break;
          }
        }
        shown = opt != null && opt.has("label") && !opt.path("label").isNull() ? opt.path("label").asText() : jsString(v);
      } else {
        shown = jsString(v);
      }
      return new Description("Row " + (ri + 1) + " · " + text(col.path("name")), clip(shown));
    }
    if (type == SheetType.TASK_BOARD && a.kind().equals("task")) {
      JsonNode task = findById(content.path("tasks"), a.id());
      if (task == null) return null;
      String title = text(task.path("title"));
      return new Description("Task “" + clip(title, 60) + "”", clip(title));
    }
    if (type == SheetType.DIAGRAM && a.kind().equals("node")) {
      JsonNode n = findById(content.path("nodes"), a.id());
      if (n == null) return null;
      String label = text(n.path("label"));
      return new Description("Shape “" + clip(label.isEmpty() ? text(n.path("type")) : label, 60) + "”", clip(label));
    }
    if (type == SheetType.DIAGRAM && a.kind().equals("edge")) {
      JsonNode e = findById(content.path("edges"), a.id());
      if (e == null) return null;
      String label = text(e.path("label"));
      return new Description("Connector" + (label.isEmpty() ? "" : " “" + clip(label, 60) + "”"), clip(label));
    }
    return null;
  }

  /** Kinds in the order the TypeScript discriminated union lists them. */
  public static final List<String> KINDS = List.of("sheet", "block", "cell", "task", "node", "edge");
}
