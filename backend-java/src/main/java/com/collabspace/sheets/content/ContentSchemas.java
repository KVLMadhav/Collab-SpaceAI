package com.collabspace.sheets.content;

import java.net.URI;
import java.time.LocalDate;
import java.time.format.DateTimeFormatter;
import java.time.format.ResolverStyle;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

import com.collabspace.common.Check;
import com.collabspace.common.JsText;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.fasterxml.jackson.databind.node.TextNode;

/**
 * Sheet content schemas (the browser validates with packages/shared/src/sheet-content.js): one strict, versioned schema per sheet type,
 * Day 1 (schemaVersion 1) upgrade on read, and the reference collectors the server validates.
 *
 * Validation returns a normalised copy (Zod's .trim() rewrites some strings) or throws
 * {@link Invalid} with up to every issue found as {path, message}. Like Zod, the cross-reference
 * checks (unique IDs, known columns, edge endpoints...) only run when the shape itself is valid.
 */
public final class ContentSchemas {
  public static final int CONTENT_SCHEMA_VERSION = 2;
  /** Maximum size of one sheet's content, measured as UTF-8 bytes of its JSON. */
  public static final int MAX_CONTENT_BYTES = 512 * 1024;

  private static final JsonNodeFactory F = JsonNodeFactory.instance;
  private static final Set<String> TEXT_MARKS = Set.of("bold", "italic", "underline", "strike", "code");
  private static final Set<String> COLUMN_TYPES = Set.of("text", "number", "boolean", "date", "select");
  private static final Set<String> TASK_CATEGORIES = Set.of("todo", "in_progress", "done");
  private static final Set<String> NODE_TYPES = Set.of("rectangle", "ellipse", "diamond", "text", "sticky");
  private static final Set<String> EDGE_TYPES = Set.of("arrow", "line");
  private static final Pattern LANGUAGE = Pattern.compile("^[A-Za-z0-9+#._-]*$");
  private static final Pattern COLOR = Pattern.compile("^#[0-9a-fA-F]{6}$");
  private static final Pattern ISO_DATE = Pattern.compile("^\\d{4}-\\d{2}-\\d{2}$");
  private static final DateTimeFormatter STRICT_DATE = DateTimeFormatter.ofPattern("uuuu-MM-dd").withResolverStyle(ResolverStyle.STRICT);

  private ContentSchemas() {}

  public record Issue(String path, String message) {}

  public static final class Invalid extends RuntimeException {
    private final transient List<Issue> issues;

    Invalid(List<Issue> issues) {
      super("invalid content");
      this.issues = List.copyOf(issues);
    }

    public List<Issue> issues() {
      return issues;
    }
  }

  // ------------------------------------------------------------------------------------------- API

  public static ObjectNode empty(SheetType type) {
    ObjectNode o = F.objectNode().put("schemaVersion", 2);
    switch (type) {
      case RICH_TEXT -> o.set("blocks", F.arrayNode());
      case TABLE -> {
        o.set("columns", F.arrayNode());
        o.set("rows", F.arrayNode());
        o.putNull("sort");
      }
      case TASK_BOARD -> {
        o.set("columns", F.arrayNode());
        o.set("labels", F.arrayNode());
        o.set("tasks", F.arrayNode());
      }
      case DIAGRAM -> {
        o.set("nodes", F.arrayNode());
        o.set("edges", F.arrayNode());
      }
      case NOTE -> {
        o.put("text", "");
        o.set("links", F.arrayNode());
      }
    }
    return o;
  }

  /** Validate content written today (current schema version only). */
  public static ObjectNode parse(SheetType type, JsonNode raw) {
    V v = new V();
    JsonNode copy = raw == null ? null : raw.deepCopy();
    switch (type) {
      case RICH_TEXT -> richText(v, copy);
      case TABLE -> table(v, copy);
      case TASK_BOARD -> taskBoard(v, copy);
      case DIAGRAM -> diagram(v, copy);
      case NOTE -> note(v, copy);
    }
    if (!v.issues.isEmpty()) throw new Invalid(v.issues);
    return (ObjectNode) copy;
  }

  /** Read a stored snapshot of any supported schema version and return it in the current shape. */
  public static ObjectNode upgrade(SheetType type, JsonNode stored) {
    try {
      if (stored != null && stored.path("schemaVersion").isNumber() && stored.path("schemaVersion").asDouble() == 1) {
        return parse(type, V1.upgrade(type, stored));
      }
      return parse(type, stored);
    } catch (Invalid e) {
      throw new IllegalStateException("Stored " + type + " content does not match its schema: " + e.issues());
    }
  }

  public static List<String> sheetRefs(SheetType type, JsonNode content) {
    Set<String> ids = new LinkedHashSet<>();
    if (type == SheetType.RICH_TEXT) {
      for (JsonNode b : content.path("blocks")) {
        for (JsonNode s : b.path("spans")) {
          JsonNode link = s.path("link");
          if ("sheet".equals(link.path("kind").asText(null))) ids.add(link.path("sheetId").asText());
        }
      }
    } else if (type == SheetType.NOTE) {
      for (JsonNode id : content.path("links")) ids.add(id.asText());
    }
    return List.copyOf(ids);
  }

  public static List<String> assigneeIds(SheetType type, JsonNode content) {
    if (type != SheetType.TASK_BOARD) return List.of();
    Set<String> ids = new LinkedHashSet<>();
    for (JsonNode t : content.path("tasks")) for (JsonNode a : t.path("assigneeIds")) ids.add(a.asText());
    return List.copyOf(ids);
  }

  /** Only http, https and mailto links are stored. javascript: and friends are rejected. */
  public static boolean isSafeUrl(String href) {
    // Approximates WHATWG URL parsing: strip C0 controls and spaces at the ends, tabs/newlines anywhere.
    String s = href.replaceAll("^[\\x00-\\x20]+|[\\x00-\\x20]+$", "").replaceAll("[\\t\\n\\r]", "");
    int colon = s.indexOf(':');
    if (colon <= 0) return false;
    String scheme = s.substring(0, colon).toLowerCase(java.util.Locale.ROOT);
    String rest = s.substring(colon + 1);
    if (scheme.equals("mailto")) return true;
    if (!scheme.equals("http") && !scheme.equals("https")) return false;
    String afterSlashes = rest.replaceFirst("^[/\\\\]*", "");
    String host = afterSlashes.split("[/\\\\?#]", 2)[0];
    if (host.contains("@")) host = host.substring(host.lastIndexOf('@') + 1);
    if (host.isEmpty() || host.startsWith(":")) return false;
    try {
      URI.create("http://" + host.replace(" ", "%20"));
      return !host.contains(" ");
    } catch (IllegalArgumentException e) {
      return false;
    }
  }

  public static boolean isIsoDate(String s) {
    if (!ISO_DATE.matcher(s).matches()) return false;
    try {
      LocalDate.parse(s, STRICT_DATE);
      return true;
    } catch (RuntimeException e) {
      return false;
    }
  }

  // ------------------------------------------------------------------------------------ helpers

  static final class V {
    final List<Issue> issues = new ArrayList<>();

    void add(String path, String message) {
      issues.add(new Issue(path, message));
    }

    static String at(String base, Object seg) {
      return base.isEmpty() ? String.valueOf(seg) : base + "." + seg;
    }

    /** Object with exactly these allowed keys (strict). Returns null when not an object. */
    ObjectNode object(JsonNode n, String path, Set<String> keys) {
      if (n == null || !n.isObject()) {
        add(path, "Invalid input: expected object");
        return null;
      }
      List<String> unknown = new ArrayList<>();
      for (Iterator<String> it = n.fieldNames(); it.hasNext(); ) {
        String k = it.next();
        if (!keys.contains(k)) unknown.add(k);
      }
      if (!unknown.isEmpty()) add(path, "Unrecognized key(s) in object: " + String.join(", ", unknown));
      return (ObjectNode) n;
    }

    void version(ObjectNode o, String path) {
      JsonNode n = o.get("schemaVersion");
      if (n == null || !n.isNumber() || n.asDouble() != 2) add(at(path, "schemaVersion"), "Invalid input: expected 2");
    }

    /** Required string; when trim is set the trimmed value is written back, as Zod's output would be. */
    String string(ObjectNode o, String key, String path, int min, int max, boolean trim) {
      String p = at(path, key);
      JsonNode n = o.get(key);
      if (n == null || !n.isTextual()) {
        add(p, "Invalid input: expected string");
        return null;
      }
      String s = n.asText();
      if (trim) {
        s = JsText.trim(s);
        o.set(key, TextNode.valueOf(s));
      }
      if (s.length() < min) {
        add(p, "Too small: expected string to have >=" + min + " characters");
        return null;
      }
      if (s.length() > max) {
        add(p, "Too big: expected string to have <=" + max + " characters");
        return null;
      }
      return s;
    }

    String uuid(JsonNode n, String p) {
      if (n == null || !n.isTextual() || !Check.UUID_RE.matcher(n.asText()).matches()) {
        add(p, "Invalid UUID");
        return null;
      }
      return n.asText();
    }

    String uuid(ObjectNode o, String key, String path) {
      return uuid(o.get(key), at(path, key));
    }

    String enumValue(ObjectNode o, String key, String path, Set<String> allowed) {
      JsonNode n = o.get(key);
      if (n == null || !n.isTextual() || !allowed.contains(n.asText())) {
        add(at(path, key), "Invalid option: expected one of " + String.join("|", allowed));
        return null;
      }
      return n.asText();
    }

    Double number(ObjectNode o, String key, String path, double min, double max, boolean integer) {
      String p = at(path, key);
      JsonNode n = o.get(key);
      if (n == null || !n.isNumber() || !Double.isFinite(n.asDouble())) {
        add(p, "Invalid input: expected number");
        return null;
      }
      double d = n.asDouble();
      if (integer && !Check.isIntegral(n)) {
        add(p, "Invalid input: expected int");
        return null;
      }
      if (d < min || d > max) {
        add(p, "Number must be between " + min + " and " + max);
        return null;
      }
      return d;
    }

    ArrayNode array(ObjectNode o, String key, String path, int max) {
      String p = at(path, key);
      JsonNode n = o.get(key);
      if (n == null || !n.isArray()) {
        add(p, "Invalid input: expected array");
        return null;
      }
      if (n.size() > max) {
        add(p, "Too big: expected array to have <=" + max + " items");
        return null;
      }
      return (ArrayNode) n;
    }

    /** Array of unique UUID strings. */
    void uuidList(ObjectNode o, String key, String path, int max, String duplicateMessage) {
      ArrayNode a = array(o, key, path, max);
      if (a == null) return;
      Set<String> seen = new HashSet<>();
      boolean dup = false;
      for (int i = 0; i < a.size(); i++) {
        String id = uuid(a.get(i), at(at(path, key), i));
        if (id != null && !seen.add(id)) dup = true;
      }
      if (dup) add(at(path, key), duplicateMessage);
    }

    /** Adds an issue for every ID that appears more than once across the given lists. */
    void uniqueIds(Map<String, ArrayNode> lists) {
      Set<String> seen = new HashSet<>();
      for (Map.Entry<String, ArrayNode> e : lists.entrySet()) {
        for (int i = 0; i < e.getValue().size(); i++) {
          String id = e.getValue().get(i).path("id").asText();
          if (!seen.add(id)) add(e.getKey() + "." + i + ".id", "Duplicate item id " + id);
        }
      }
    }
  }

  private static Map<String, ArrayNode> ordered(Object... pairs) {
    Map<String, ArrayNode> m = new java.util.LinkedHashMap<>();
    for (int i = 0; i < pairs.length; i += 2) m.put((String) pairs[i], (ArrayNode) pairs[i + 1]);
    return m;
  }

  // ---------------------------------------------------------------------------------- RICH_TEXT

  private static void richText(V v, JsonNode raw) {
    ObjectNode o = v.object(raw, "", Set.of("schemaVersion", "blocks"));
    if (o == null) return;
    v.version(o, "");
    ArrayNode blocks = v.array(o, "blocks", "", 5_000);
    if (blocks == null) return;
    for (int i = 0; i < blocks.size(); i++) block(v, blocks.get(i), "blocks." + i);
    if (v.issues.isEmpty()) v.uniqueIds(ordered("blocks", blocks));
  }

  private static void block(V v, JsonNode n, String p) {
    String type = n != null && n.isObject() ? n.path("type").asText(null) : null;
    Set<String> keys = switch (type == null ? "" : type) {
      case "heading" -> Set.of("id", "type", "level", "spans");
      case "paragraph", "quote" -> Set.of("id", "type", "spans");
      case "bulleted_list_item", "numbered_list_item" -> Set.of("id", "type", "indent", "spans");
      case "code" -> Set.of("id", "type", "language", "text");
      case "divider" -> Set.of("id", "type");
      default -> null;
    };
    if (keys == null) {
      v.add(V.at(p, "type"), "Invalid input: unknown block type");
      return;
    }
    ObjectNode b = v.object(n, p, keys);
    v.uuid(b, "id", p);
    switch (type) {
      case "heading" -> {
        JsonNode level = b.get("level");
        if (level == null || !level.isNumber() || !Set.of(1.0, 2.0, 3.0).contains(level.asDouble())) {
          v.add(V.at(p, "level"), "Invalid input: expected 1, 2 or 3");
        }
        spans(v, b, p);
      }
      case "bulleted_list_item", "numbered_list_item" -> {
        v.number(b, "indent", p, 0, 5, true);
        spans(v, b, p);
      }
      case "code" -> {
        String lang = v.string(b, "language", p, 0, 40, false);
        if (lang != null && !LANGUAGE.matcher(lang).matches()) v.add(V.at(p, "language"), "Invalid string: must match pattern");
        v.string(b, "text", p, 0, 50_000, false);
      }
      case "divider" -> { }
      default -> spans(v, b, p);
    }
  }

  private static void spans(V v, ObjectNode b, String p) {
    ArrayNode spans = v.array(b, "spans", p, 1_000);
    if (spans == null) return;
    for (int i = 0; i < spans.size(); i++) {
      String sp = V.at(V.at(p, "spans"), i);
      ObjectNode s = v.object(spans.get(i), sp, Set.of("text", "marks", "link"));
      if (s == null) continue;
      v.string(s, "text", sp, 1, 20_000, false);
      if (s.has("marks")) {
        ArrayNode marks = v.array(s, "marks", sp, TEXT_MARKS.size());
        if (marks != null) {
          Set<String> seen = new HashSet<>();
          boolean dup = false;
          for (int j = 0; j < marks.size(); j++) {
            JsonNode m = marks.get(j);
            if (!m.isTextual() || !TEXT_MARKS.contains(m.asText())) v.add(V.at(V.at(sp, "marks"), j), "Invalid option");
            else if (!seen.add(m.asText())) dup = true;
          }
          if (dup) v.add(V.at(sp, "marks"), "Duplicate mark");
        }
      }
      if (s.has("link")) link(v, s.get("link"), V.at(sp, "link"));
    }
  }

  private static void link(V v, JsonNode n, String p) {
    String kind = n != null && n.isObject() ? n.path("kind").asText(null) : null;
    if ("url".equals(kind)) {
      ObjectNode l = v.object(n, p, Set.of("kind", "href"));
      String href = v.string(l, "href", p, 0, 2048, false);
      if (href != null && !isSafeUrl(href)) v.add(V.at(p, "href"), "Only http, https and mailto links are allowed");
    } else if ("sheet".equals(kind)) {
      ObjectNode l = v.object(n, p, Set.of("kind", "sheetId"));
      v.uuid(l, "sheetId", p);
    } else {
      v.add(V.at(p, "kind"), "Invalid input: expected \"url\" or \"sheet\"");
    }
  }

  // -------------------------------------------------------------------------------------- TABLE

  private static void table(V v, JsonNode raw) {
    ObjectNode o = v.object(raw, "", Set.of("schemaVersion", "columns", "rows", "sort"));
    if (o == null) return;
    v.version(o, "");
    ArrayNode columns = v.array(o, "columns", "", 200);
    ArrayNode rows = v.array(o, "rows", "", 10_000);
    if (columns != null) {
      for (int i = 0; i < columns.size(); i++) {
        String p = "columns." + i;
        ObjectNode c = v.object(columns.get(i), p, Set.of("id", "name", "type", "options"));
        if (c == null) continue;
        v.uuid(c, "id", p);
        v.string(c, "name", p, 1, 200, true);
        v.enumValue(c, "type", p, COLUMN_TYPES);
        if (c.has("options")) {
          ArrayNode opts = v.array(c, "options", p, 100);
          if (opts != null) {
            for (int j = 0; j < opts.size(); j++) {
              String op = V.at(V.at(p, "options"), j);
              ObjectNode opt = v.object(opts.get(j), op, Set.of("id", "label"));
              if (opt == null) continue;
              v.uuid(opt, "id", op);
              v.string(opt, "label", op, 1, 100, true);
            }
          }
        }
      }
    }
    if (rows != null) {
      for (int i = 0; i < rows.size(); i++) {
        String p = "rows." + i;
        ObjectNode r = v.object(rows.get(i), p, Set.of("id", "cells"));
        if (r == null) continue;
        v.uuid(r, "id", p);
        JsonNode cells = r.get("cells");
        if (cells == null || !cells.isObject()) {
          v.add(V.at(p, "cells"), "Invalid input: expected record");
          continue;
        }
        for (Iterator<Map.Entry<String, JsonNode>> it = cells.fields(); it.hasNext(); ) {
          Map.Entry<String, JsonNode> e = it.next();
          String cp = V.at(V.at(p, "cells"), e.getKey());
          if (!Check.UUID_RE.matcher(e.getKey()).matches()) v.add(cp, "Invalid key in record");
          JsonNode val = e.getValue();
          boolean ok = val.isNull() || val.isBoolean() || (val.isNumber() && Double.isFinite(val.asDouble()))
              || (val.isTextual() && val.asText().length() <= 10_000);
          if (!ok) v.add(cp, "Invalid input: expected string, number, boolean or null");
        }
      }
    }
    JsonNode sort = o.get("sort");
    if (sort == null) {
      v.add("sort", "Invalid input: expected object or null");
    } else if (!sort.isNull()) {
      ObjectNode s = v.object(sort, "sort", Set.of("columnId", "direction"));
      if (s != null) {
        v.uuid(s, "columnId", "sort");
        v.enumValue(s, "direction", "sort", Set.of("asc", "desc"));
      }
    }
    if (!v.issues.isEmpty()) return;

    ArrayNode allOptions = F.arrayNode();
    for (JsonNode c : columns) for (JsonNode opt : c.path("options")) allOptions.add(opt);
    v.uniqueIds(ordered("columns", columns, "rows", rows, "options", allOptions));
    Map<String, JsonNode> byId = new HashMap<>();
    for (int i = 0; i < columns.size(); i++) {
      JsonNode c = columns.get(i);
      byId.put(c.get("id").asText(), c);
      if (!"select".equals(c.get("type").asText()) && c.has("options")) {
        v.add("columns." + i + ".options", "Only select columns have options");
      }
    }
    for (int r = 0; r < rows.size(); r++) {
      for (Iterator<Map.Entry<String, JsonNode>> it = rows.get(r).get("cells").fields(); it.hasNext(); ) {
        Map.Entry<String, JsonNode> e = it.next();
        JsonNode col = byId.get(e.getKey());
        String cp = "rows." + r + ".cells." + e.getKey();
        if (col == null) v.add(cp, "Cell refers to unknown column " + e.getKey());
        else if (!cellFits(col, e.getValue())) {
          v.add(cp, "Value does not fit " + col.get("type").asText() + " column \"" + col.get("name").asText() + "\"");
        }
      }
    }
    if (!sort.isNull() && !byId.containsKey(sort.get("columnId").asText())) v.add("sort.columnId", "Sort refers to unknown column");
  }

  /** Does the value fit a cell of this column? null (empty) always fits. */
  public static boolean cellFits(JsonNode column, JsonNode value) {
    if (value.isNull()) return true;
    return switch (column.get("type").asText()) {
      case "text" -> value.isTextual();
      case "number" -> value.isNumber();
      case "boolean" -> value.isBoolean();
      case "date" -> value.isTextual() && isIsoDate(value.asText());
      case "select" -> {
        if (!value.isTextual()) yield false;
        for (JsonNode o : column.path("options")) if (o.get("id").asText().equals(value.asText())) yield true;
        yield false;
      }
      default -> false;
    };
  }

  // --------------------------------------------------------------------------------- TASK_BOARD

  private static void taskBoard(V v, JsonNode raw) {
    ObjectNode o = v.object(raw, "", Set.of("schemaVersion", "columns", "labels", "tasks"));
    if (o == null) return;
    v.version(o, "");
    ArrayNode columns = v.array(o, "columns", "", 50);
    ArrayNode labels = v.array(o, "labels", "", 100);
    ArrayNode tasks = v.array(o, "tasks", "", 5_000);
    if (columns != null) {
      for (int i = 0; i < columns.size(); i++) {
        String p = "columns." + i;
        ObjectNode c = v.object(columns.get(i), p, Set.of("id", "name", "category"));
        if (c == null) continue;
        v.uuid(c, "id", p);
        v.string(c, "name", p, 1, 200, true);
        v.enumValue(c, "category", p, TASK_CATEGORIES);
      }
    }
    if (labels != null) {
      for (int i = 0; i < labels.size(); i++) {
        String p = "labels." + i;
        ObjectNode l = v.object(labels.get(i), p, Set.of("id", "name", "color"));
        if (l == null) continue;
        v.uuid(l, "id", p);
        v.string(l, "name", p, 1, 50, true);
        String color = v.string(l, "color", p, 0, Integer.MAX_VALUE, false);
        if (color != null && !COLOR.matcher(color).matches()) v.add(V.at(p, "color"), "Invalid string: must match pattern");
      }
    }
    if (tasks != null) {
      for (int i = 0; i < tasks.size(); i++) {
        String p = "tasks." + i;
        ObjectNode t = v.object(tasks.get(i), p,
            Set.of("id", "columnId", "title", "description", "assigneeIds", "dueDate", "labelIds"));
        if (t == null) continue;
        v.uuid(t, "id", p);
        v.uuid(t, "columnId", p);
        v.string(t, "title", p, 1, 500, true);
        v.string(t, "description", p, 0, 10_000, false);
        v.uuidList(t, "assigneeIds", p, 10, "Duplicate assignee");
        JsonNode due = t.get("dueDate");
        if (due == null || !(due.isNull() || (due.isTextual() && isIsoDate(due.asText())))) {
          v.add(V.at(p, "dueDate"), "Use YYYY-MM-DD (a real calendar date) or null");
        }
        v.uuidList(t, "labelIds", p, 20, "Duplicate label");
      }
    }
    if (!v.issues.isEmpty()) return;
    v.uniqueIds(ordered("columns", columns, "labels", labels, "tasks", tasks));
    Set<String> cols = new HashSet<>();
    for (JsonNode c : columns) cols.add(c.get("id").asText());
    Set<String> labelIds = new HashSet<>();
    for (JsonNode l : labels) labelIds.add(l.get("id").asText());
    for (int i = 0; i < tasks.size(); i++) {
      JsonNode t = tasks.get(i);
      if (!cols.contains(t.get("columnId").asText())) v.add("tasks." + i + ".columnId", "Task is in an unknown column");
      ArrayNode ls = (ArrayNode) t.get("labelIds");
      for (int j = 0; j < ls.size(); j++) {
        if (!labelIds.contains(ls.get(j).asText())) v.add("tasks." + i + ".labelIds." + j, "Unknown label");
      }
    }
  }

  // ------------------------------------------------------------------------------------ DIAGRAM

  private static void diagram(V v, JsonNode raw) {
    ObjectNode o = v.object(raw, "", Set.of("schemaVersion", "nodes", "edges"));
    if (o == null) return;
    v.version(o, "");
    ArrayNode nodes = v.array(o, "nodes", "", 5_000);
    ArrayNode edges = v.array(o, "edges", "", 10_000);
    if (nodes != null) {
      for (int i = 0; i < nodes.size(); i++) {
        String p = "nodes." + i;
        ObjectNode n = v.object(nodes.get(i), p, Set.of("id", "type", "label", "x", "y", "width", "height"));
        if (n == null) continue;
        v.uuid(n, "id", p);
        v.enumValue(n, "type", p, NODE_TYPES);
        v.string(n, "label", p, 0, 500, false);
        v.number(n, "x", p, -100_000, 100_000, false);
        v.number(n, "y", p, -100_000, 100_000, false);
        v.number(n, "width", p, 10, 5_000, false);
        v.number(n, "height", p, 10, 5_000, false);
      }
    }
    if (edges != null) {
      for (int i = 0; i < edges.size(); i++) {
        String p = "edges." + i;
        ObjectNode e = v.object(edges.get(i), p, Set.of("id", "type", "from", "to", "label"));
        if (e == null) continue;
        v.uuid(e, "id", p);
        v.enumValue(e, "type", p, EDGE_TYPES);
        v.uuid(e, "from", p);
        v.uuid(e, "to", p);
        v.string(e, "label", p, 0, 200, false);
      }
    }
    if (!v.issues.isEmpty()) return;
    v.uniqueIds(ordered("nodes", nodes, "edges", edges));
    Set<String> ids = new HashSet<>();
    for (JsonNode n : nodes) ids.add(n.get("id").asText());
    for (int i = 0; i < edges.size(); i++) {
      if (!ids.contains(edges.get(i).get("from").asText())) v.add("edges." + i + ".from", "Edge starts at an unknown node");
      if (!ids.contains(edges.get(i).get("to").asText())) v.add("edges." + i + ".to", "Edge ends at an unknown node");
    }
  }

  // --------------------------------------------------------------------------------------- NOTE

  private static void note(V v, JsonNode raw) {
    ObjectNode o = v.object(raw, "", Set.of("schemaVersion", "text", "links"));
    if (o == null) return;
    v.version(o, "");
    v.string(o, "text", "", 0, 100_000, false);
    v.uuidList(o, "links", "", 100, "Duplicate link");
  }
}
