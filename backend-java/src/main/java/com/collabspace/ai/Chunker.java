package com.collabspace.ai;

import com.collabspace.common.JsText;
import com.collabspace.discussion.Anchors;
import com.collabspace.sheets.content.SheetType;
import com.fasterxml.jackson.databind.JsonNode;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Turns one sheet (head content + comment threads) into search chunks along meaningful boundaries
 * (port of apps/api/src/modules/ai/chunker.ts):
 *
 * <pre>
 * | Sheet type | One chunk per                                              | item_id             |
 * | RICH_TEXT  | heading section, split at ~CHUNK_CHARS                     | first block         |
 * | TABLE      | row, as "Column: value" pairs (select ids become labels)   | row id              |
 * | TASK_BOARD | task: title, status, assignee NAMES, due, labels, details  | task id             |
 * | DIAGRAM    | labelled node plus the labelled connections touching it    | node id             |
 * | NOTE       | group of paragraphs up to ~CHUNK_CHARS                     | none                |
 * | comments   | thread: anchor, open/resolved, each live comment           | thread id           |
 * </pre>
 *
 * Never indexed: e-mail addresses, user ids, audit events, notifications, invitations, deleted
 * comments, CRDT state. Pure: no database access, so it is unit-tested directly.
 */
public final class Chunker {
  public static final int CHUNK_CHARS = 1200;
  public static final int MAX_CHUNKS_PER_SHEET = 500;

  private Chunker() {}

  public record ChunkInput(String sourceType, String itemId, int ordinal, String label, String body, Instant itemUpdatedAt) {}

  public record CommentInput(String authorName, String body, Instant createdAt) {}

  public record ThreadInput(String id, String anchorLabel, String anchorQuote, boolean resolved, Instant updatedAt, List<CommentInput> comments) {}

  private record Piece(String id, String text) {}

  /** JavaScript's \s (also used by oneLine and the paragraph split). */
  private static final String JS_WS = "[\\t\\n\\u000B\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]";
  private static final Pattern WS_RUN = Pattern.compile(JS_WS + "+");
  private static final Pattern PARAGRAPH_BREAK = Pattern.compile("\\n" + JS_WS + "*\\n");
  private static final Pattern MENTION = Pattern.compile("<@([0-9a-fA-F-]{36})>");

  static String clip(String s, int n) {
    return Anchors.clip(s, n);
  }

  static String oneLine(String s) {
    return JsText.trim(WS_RUN.matcher(s).replaceAll(" "));
  }

  private static String text(JsonNode n) {
    return n == null || n.isMissingNode() || n.isNull() ? "" : n.asText();
  }

  /** Pack pieces into chunks of at most {@code max} characters without splitting a piece unless it alone is too long. */
  private static List<Piece> pack(List<Piece> pieces, int max) {
    List<Piece> out = new ArrayList<>();
    String curId = null;
    StringBuilder cur = null;
    for (Piece p : pieces) {
      String t = JsText.trim(p.text());
      if (t.isEmpty()) continue;
      if (t.length() > max) {
        if (cur != null) out.add(new Piece(curId, cur.toString()));
        cur = null;
        for (int i = 0; i < t.length(); i += max) out.add(new Piece(p.id(), t.substring(i, Math.min(t.length(), i + max))));
        continue;
      }
      if (cur != null && cur.length() + 1 + t.length() <= max) cur.append('\n').append(t);
      else {
        if (cur != null) out.add(new Piece(curId, cur.toString()));
        curId = p.id();
        cur = new StringBuilder(t);
      }
    }
    if (cur != null) out.add(new Piece(curId, cur.toString()));
    return out;
  }

  private static final class Collector {
    final List<ChunkInput> chunks = new ArrayList<>();
    final Map<String, Integer> counts = new HashMap<>();
    final Instant at;

    Collector(Instant at) {
      this.at = at;
    }

    void push(String sourceType, String itemId, String label, String body, Instant updated) {
      String t = JsText.trim(body);
      if (t.isEmpty()) return;
      int ordinal = counts.merge(sourceType, 1, Integer::sum) - 1;
      chunks.add(new ChunkInput(sourceType, itemId, ordinal, clip(oneLine(label), 300), clip(t, 2000), updated));
    }

    void push(String sourceType, String itemId, String label, String body) {
      push(sourceType, itemId, label, body, at);
    }
  }

  public static List<ChunkInput> chunkSheet(SheetType type, Instant sheetUpdatedAt, JsonNode content, Map<String, String> names, List<ThreadInput> threads) {
    Collector c = new Collector(sheetUpdatedAt);
    switch (type) {
      case RICH_TEXT -> richText(c, content);
      case TABLE -> table(c, content);
      case TASK_BOARD -> taskBoard(c, content, names);
      case DIAGRAM -> diagram(c, content);
      case NOTE -> {
        List<Piece> paragraphs = new ArrayList<>();
        for (String p : PARAGRAPH_BREAK.split(text(content.path("text")), -1)) paragraphs.add(new Piece(null, p));
        List<Piece> packed = pack(paragraphs, CHUNK_CHARS);
        for (int i = 0; i < packed.size(); i++) c.push("note_section", null, "Note part " + (i + 1), packed.get(i).text());
      }
    }

    for (ThreadInput th : threads) {
      List<CommentInput> visible = th.comments().stream().filter(x -> !JsText.trim(x.body()).isEmpty()).toList();
      if (visible.isEmpty()) continue;
      List<String> lines = new ArrayList<>();
      String quote = th.anchorQuote() == null || th.anchorQuote().isEmpty() ? "" : " (“" + clip(oneLine(th.anchorQuote()), 120) + "”)";
      lines.add("Comment thread on " + th.anchorLabel() + quote + ". Status: " + (th.resolved() ? "resolved" : "open") + ".");
      for (CommentInput x : visible) lines.add(x.authorName() + ": " + oneLine(x.body()));
      c.push("comment_thread", th.id(), "Comments on " + clip(th.anchorLabel(), 80) + (th.resolved() ? " (resolved)" : " (open)"),
          String.join("\n", lines), th.updatedAt());
    }
    List<ChunkInput> all = c.chunks;
    return all.size() > MAX_CHUNKS_PER_SHEET ? List.copyOf(all.subList(0, MAX_CHUNKS_PER_SHEET)) : all;
  }

  private static void richText(Collector c, JsonNode content) {
    record Section(String heading, List<Piece> pieces) {}
    List<Section> sections = new ArrayList<>();
    for (JsonNode b : content.path("blocks")) {
      String bt = text(b.path("type"));
      String t;
      if (b.has("spans")) {
        StringBuilder sb = new StringBuilder();
        for (JsonNode s : b.path("spans")) sb.append(text(s.path("text")));
        t = sb.toString();
      } else t = bt.equals("code") ? text(b.path("text")) : "";
      if (bt.equals("heading") || sections.isEmpty()) sections.add(new Section(bt.equals("heading") ? oneLine(t) : "", new ArrayList<>()));
      sections.get(sections.size() - 1).pieces().add(new Piece(text(b.path("id")), t));
    }
    for (Section s : sections) {
      for (Piece part : pack(s.pieces(), CHUNK_CHARS)) {
        c.push("rich_text_section", part.id(), s.heading().isEmpty() ? "Text" : "Section “" + clip(s.heading(), 80) + "”", part.text());
      }
    }
  }

  private static void table(Collector c, JsonNode content) {
    JsonNode rows = content.path("rows");
    for (int i = 0; i < rows.size(); i++) {
      JsonNode row = rows.get(i);
      List<String> pairs = new ArrayList<>();
      for (JsonNode col : content.path("columns")) {
        JsonNode v = row.path("cells").get(text(col.path("id")));
        if (v == null || v.isNull() || v.isMissingNode() || (v.isTextual() && v.asText().isEmpty())) continue;
        String shown;
        if (text(col.path("type")).equals("select")) {
          shown = "";
          if (v.isTextual()) {
            for (JsonNode o : col.path("options")) {
              if (v.asText().equals(o.path("id").asText(null))) {
                shown = text(o.path("label"));
                break;
              }
            }
          }
        } else shown = Anchors.jsString(v);
        if (!shown.isEmpty()) pairs.add(text(col.path("name")) + ": " + shown);
      }
      String first = "";
      if (!pairs.isEmpty()) {
        String p = pairs.get(0);
        int k = p.indexOf(": ");
        first = k < 0 ? "" : p.substring(k + 2);
      }
      c.push("table_row", text(row.path("id")), "Row " + (i + 1) + (first.isEmpty() ? "" : " “" + clip(first, 60) + "”"), String.join("; ", pairs));
    }
  }

  private static JsonNode byId(JsonNode list, String id) {
    for (JsonNode x : list) if (id.equals(x.path("id").asText(null))) return x;
    return null;
  }

  private static void taskBoard(Collector c, JsonNode b, Map<String, String> names) {
    for (JsonNode task : b.path("tasks")) {
      JsonNode col = byId(b.path("columns"), text(task.path("columnId")));
      String category = col == null ? "" : text(col.path("category"));
      String status = category.equals("done") ? "done" : category.equals("in_progress") ? "in progress" : "to do";
      List<String> labels = new ArrayList<>();
      for (JsonNode l : task.path("labelIds")) {
        JsonNode label = byId(b.path("labels"), l.asText());
        String name = label == null ? "" : text(label.path("name"));
        if (!name.isEmpty()) labels.add(name);
      }
      List<String> assignees = new ArrayList<>();
      for (JsonNode u : task.path("assigneeIds")) assignees.add(names.getOrDefault(u.asText().toLowerCase(Locale.ROOT), "a former member"));
      String due = text(task.path("dueDate"));
      List<String> lines = new ArrayList<>();
      lines.add("Task: " + text(task.path("title")) + ".");
      lines.add("Status: " + status + " (column " + (col == null ? "unknown" : text(col.path("name"))) + ").");
      lines.add(assignees.isEmpty() ? "Unassigned." : "Assigned to: " + String.join(", ", assignees) + ".");
      lines.add(due.isEmpty() ? "No due date." : "Due: " + due + ".");
      if (!labels.isEmpty()) lines.add("Labels: " + String.join(", ", labels) + ".");
      String desc = text(task.path("description"));
      if (!desc.isEmpty()) lines.add(desc);
      c.push("task", text(task.path("id")), "Task “" + clip(text(task.path("title")), 60) + "”", String.join("\n", lines));
    }
  }

  private static void diagram(Collector c, JsonNode d) {
    Map<String, String> labelById = new HashMap<>();
    for (JsonNode n : d.path("nodes")) labelById.put(text(n.path("id")), text(n.path("label")));
    for (JsonNode n : d.path("nodes")) {
      String label = text(n.path("label"));
      if (JsText.trim(label).isEmpty()) continue;
      String id = text(n.path("id"));
      List<String> lines = new ArrayList<>();
      lines.add(label);
      for (JsonNode e : d.path("edges")) {
        String fromId = text(e.path("from"));
        String toId = text(e.path("to"));
        if (!fromId.equals(id) && !toId.equals(id)) continue;
        String from = labelById.getOrDefault(fromId, "");
        String to = labelById.getOrDefault(toId, "");
        String el = text(e.path("label"));
        lines.add("Connection: " + (from.isEmpty() ? "shape" : from) + " → " + (to.isEmpty() ? "shape" : to) + (el.isEmpty() ? "" : " (" + el + ")") + ".");
      }
      c.push("diagram_node", id, "Shape “" + clip(oneLine(label), 60) + "”", String.join("\n", lines));
    }
  }

  /** Comment body with {@code <@id>} tokens rendered as {@code @Name} (ids never reach the index). */
  public static String renderMentions(String body, Map<String, String> names) {
    StringBuilder sb = new StringBuilder();
    Matcher m = MENTION.matcher(body);
    int last = 0;
    while (m.find()) {
      sb.append(body, last, m.start());
      sb.append('@').append(names.getOrDefault(m.group(1).toLowerCase(Locale.ROOT), "someone"));
      last = m.end();
    }
    sb.append(body.substring(last));
    return sb.toString();
  }
}
