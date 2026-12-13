package com.collabspace.collab;

import com.collabspace.collab.yjs.Transaction;
import com.collabspace.collab.yjs.YDoc;
import com.collabspace.collab.yjs.YType;
import com.collabspace.sheets.content.ContentSchemas;
import com.collabspace.sheets.content.InlineMarkdown;
import com.collabspace.sheets.content.SheetType;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Port of packages/shared/src/collab/doc.ts: sheet content <-> Yjs document.
 *
 * <pre>
 *   meta            Y.Map   schemaVersion, plus top-level values (TABLE: sort)
 *   c:&lt;collection&gt;  Y.Map   itemId -> Y.Map of the item's fields, plus "o" = order key
 *   t:&lt;name&gt;        Y.Text  top-level text (NOTE: t:text)
 * </pre>
 */
public final class CollabDoc {
  private static final JsonNodeFactory F = JsonNodeFactory.instance;
  private static final String ORDER = "o";
  private static final Pattern COLOR = Pattern.compile("^#[0-9a-fA-F]{6}$");
  private static final Pattern NOT_LANGUAGE = Pattern.compile("[^A-Za-z0-9+#._-]");
  private static final List<String> BLOCK_TYPES = List.of("heading", "paragraph", "bulleted_list_item", "numbered_list_item", "quote", "code", "divider");
  private static final List<String> COLUMN_TYPES = List.of("text", "number", "boolean", "date", "select");
  private static final List<String> CATEGORIES = List.of("todo", "in_progress", "done");
  private static final List<String> NODE_TYPES = List.of("rectangle", "ellipse", "diamond", "text", "sticky");
  private static final List<String> EDGE_TYPES = List.of("arrow", "line");

  private CollabDoc() {}

  enum Kind { TEXT, VALUE, MAP }

  record CollectionSpec(String name, LinkedHashMap<String, Kind> fields) {}

  record TypeSpec(List<CollectionSpec> collections, List<String> values, List<String> texts) {}

  private static LinkedHashMap<String, Kind> fields(Object... pairs) {
    LinkedHashMap<String, Kind> m = new LinkedHashMap<>();
    for (int i = 0; i < pairs.length; i += 2) {
      m.put((String) pairs[i], (Kind) pairs[i + 1]);
    }
    return m;
  }

  static final Map<SheetType, TypeSpec> SPEC = Map.of(
      SheetType.RICH_TEXT, new TypeSpec(List.of(new CollectionSpec("blocks", fields("type", Kind.VALUE, "level", Kind.VALUE, "indent", Kind.VALUE, "language", Kind.VALUE, "text", Kind.TEXT))), List.of(), List.of()),
      SheetType.TABLE, new TypeSpec(List.of(
          new CollectionSpec("columns", fields("name", Kind.VALUE, "type", Kind.VALUE, "options", Kind.VALUE)),
          new CollectionSpec("rows", fields("cells", Kind.MAP))), List.of("sort"), List.of()),
      SheetType.TASK_BOARD, new TypeSpec(List.of(
          new CollectionSpec("columns", fields("name", Kind.VALUE, "category", Kind.VALUE)),
          new CollectionSpec("labels", fields("name", Kind.VALUE, "color", Kind.VALUE)),
          new CollectionSpec("tasks", fields("columnId", Kind.VALUE, "title", Kind.TEXT, "description", Kind.TEXT, "assigneeIds", Kind.VALUE, "dueDate", Kind.VALUE, "labelIds", Kind.VALUE))), List.of(), List.of()),
      SheetType.DIAGRAM, new TypeSpec(List.of(
          new CollectionSpec("nodes", fields("type", Kind.VALUE, "label", Kind.TEXT, "pos", Kind.VALUE, "size", Kind.VALUE)),
          new CollectionSpec("edges", fields("type", Kind.VALUE, "from", Kind.VALUE, "to", Kind.VALUE, "label", Kind.TEXT))), List.of(), List.of()),
      SheetType.NOTE, new TypeSpec(List.of(new CollectionSpec("links", fields())), List.of(), List.of("text")));

  /** Materialize mode: DISPLAY repairs concurrency artefacts; STORAGE also fills required empty text. */
  public enum Mode { DISPLAY, STORAGE }

  record Entry(String id, ObjectNode flat) {}

  static final class Flat {
    final Map<String, List<Entry>> collections = new LinkedHashMap<>();
    final Map<String, JsonNode> values = new LinkedHashMap<>();
    final Map<String, String> texts = new LinkedHashMap<>();
  }

  private static YType collection(YDoc doc, String name) {
    return doc.getMap("c:" + name);
  }

  private static YType meta(YDoc doc) {
    return doc.getMap("meta");
  }

  private static YType rootText(YDoc doc, String name) {
    return doc.getText("t:" + name);
  }

  private static boolean isMap(Object v) {
    return v instanceof YType t && t.typeRef() == YType.MAP;
  }

  private static boolean isText(Object v) {
    return v instanceof YType t && t.typeRef() == YType.TEXT;
  }

  // ------------------------------------------------------------------------------- flatten

  private static String blockSource(JsonNode b) {
    if (b.has("spans")) {
      return InlineMarkdown.fromSpans(b.get("spans"));
    }
    if ("code".equals(b.path("type").asText())) {
      return b.path("text").asText("");
    }
    return "";
  }

  private static JsonNode orNull(JsonNode n) {
    return n == null || n.isMissingNode() ? F.nullNode() : n;
  }

  static Flat flatten(SheetType type, JsonNode content) {
    Flat out = new Flat();
    switch (type) {
      case RICH_TEXT -> {
        List<Entry> blocks = new ArrayList<>();
        for (JsonNode b : content.path("blocks")) {
          String t = b.path("type").asText();
          ObjectNode f = F.objectNode();
          f.put("type", t);
          f.set("level", t.equals("heading") ? orNull(b.get("level")) : F.nullNode());
          f.set("indent", t.equals("bulleted_list_item") || t.equals("numbered_list_item") ? orNull(b.get("indent")) : F.nullNode());
          f.set("language", t.equals("code") ? orNull(b.get("language")) : F.nullNode());
          f.put("text", blockSource(b));
          blocks.add(new Entry(b.path("id").asText(), f));
        }
        out.collections.put("blocks", blocks);
      }
      case TABLE -> {
        List<Entry> columns = new ArrayList<>();
        for (JsonNode c : content.path("columns")) {
          ObjectNode f = F.objectNode();
          f.set("name", c.get("name"));
          f.set("type", c.get("type"));
          f.set("options", orNull(c.get("options")));
          columns.add(new Entry(c.path("id").asText(), f));
        }
        List<Entry> rows = new ArrayList<>();
        for (JsonNode r : content.path("rows")) {
          ObjectNode f = F.objectNode();
          f.set("cells", r.has("cells") ? r.get("cells") : F.objectNode());
          rows.add(new Entry(r.path("id").asText(), f));
        }
        out.collections.put("columns", columns);
        out.collections.put("rows", rows);
        out.values.put("sort", orNull(content.get("sort")));
      }
      case TASK_BOARD -> {
        List<Entry> columns = new ArrayList<>();
        for (JsonNode c : content.path("columns")) {
          ObjectNode f = F.objectNode();
          f.set("name", c.get("name"));
          f.set("category", c.get("category"));
          columns.add(new Entry(c.path("id").asText(), f));
        }
        List<Entry> labels = new ArrayList<>();
        for (JsonNode l : content.path("labels")) {
          ObjectNode f = F.objectNode();
          f.set("name", l.get("name"));
          f.set("color", l.get("color"));
          labels.add(new Entry(l.path("id").asText(), f));
        }
        List<Entry> tasks = new ArrayList<>();
        for (JsonNode t : content.path("tasks")) {
          ObjectNode f = F.objectNode();
          for (String k : List.of("columnId", "title", "description", "assigneeIds", "dueDate", "labelIds")) {
            f.set(k, orNull(t.get(k)));
          }
          tasks.add(new Entry(t.path("id").asText(), f));
        }
        out.collections.put("columns", columns);
        out.collections.put("labels", labels);
        out.collections.put("tasks", tasks);
      }
      case DIAGRAM -> {
        List<Entry> nodes = new ArrayList<>();
        for (JsonNode n : content.path("nodes")) {
          ObjectNode f = F.objectNode();
          f.set("type", n.get("type"));
          f.set("label", n.get("label"));
          f.set("pos", F.objectNode().set("x", n.get("x")));
          ((ObjectNode) f.get("pos")).set("y", n.get("y"));
          f.set("size", F.objectNode().set("width", n.get("width")));
          ((ObjectNode) f.get("size")).set("height", n.get("height"));
          nodes.add(new Entry(n.path("id").asText(), f));
        }
        List<Entry> edges = new ArrayList<>();
        for (JsonNode e : content.path("edges")) {
          ObjectNode f = F.objectNode();
          for (String k : List.of("type", "from", "to", "label")) {
            f.set(k, e.get(k));
          }
          edges.add(new Entry(e.path("id").asText(), f));
        }
        out.collections.put("nodes", nodes);
        out.collections.put("edges", edges);
      }
      case NOTE -> {
        List<Entry> links = new ArrayList<>();
        for (JsonNode id : content.path("links")) {
          links.add(new Entry(id.asText(), F.objectNode()));
        }
        out.collections.put("links", links);
        out.texts.put("text", content.path("text").asText(""));
      }
    }
    return out;
  }

  // ------------------------------------------------------------------------------- read

  private static ObjectNode readFlat(YType y, Map<String, Kind> fields) {
    ObjectNode flat = F.objectNode();
    fields.forEach((f, kind) -> {
      Object v = y.get(f);
      switch (kind) {
        case TEXT -> flat.put(f, isText(v) ? v.toString() : "");
        case MAP -> {
          ObjectNode m = F.objectNode();
          if (isMap(v)) {
            YType ym = (YType) v;
            for (String k : ym.keys()) {
              m.set(k, asNode(ym.get(k)));
            }
          }
          flat.set(f, m);
        }
        case VALUE -> flat.set(f, asNode(v));
      }
    });
    return flat;
  }

  /** A map value as JSON; shared types and binary become opaque nodes that equal nothing. */
  private static JsonNode asNode(Object v) {
    if (v == null) {
      return F.nullNode();
    }
    if (v instanceof JsonNode n) {
      return n.isMissingNode() ? F.nullNode() : n;
    }
    return F.pojoNode(new Opaque());
  }

  private static final class Opaque {}

  private static String orderKeyOf(YType y) {
    JsonNode o = y == null ? null : y.getJson(ORDER);
    return o != null && o.isTextual() ? o.textValue() : null;
  }

  private record Live(String id, YType map) {}

  private static List<Live> sortedEntries(YType ymap) {
    List<Live> out = new ArrayList<>();
    for (String id : ymap.keys()) {
      Object v = ymap.get(id);
      if (isMap(v)) {
        out.add(new Live(id, (YType) v));
      }
    }
    out.sort((x, y) -> {
      String ka = orderKeyOf(x.map);
      String kb = orderKeyOf(y.map);
      ka = ka == null ? "" : ka;
      kb = kb == null ? "" : kb;
      if (!ka.equals(kb)) {
        return ka.compareTo(kb) < 0 ? -1 : 1;
      }
      return x.id.compareTo(y.id);
    });
    return out;
  }

  static Flat readFlat(YDoc doc, SheetType type) {
    TypeSpec spec = SPEC.get(type);
    Flat out = new Flat();
    for (CollectionSpec c : spec.collections()) {
      List<Entry> entries = new ArrayList<>();
      for (Live l : sortedEntries(collection(doc, c.name()))) {
        entries.add(new Entry(l.id, readFlat(l.map, c.fields())));
      }
      out.collections.put(c.name(), entries);
    }
    YType meta = meta(doc);
    for (String v : spec.values()) {
      JsonNode n = meta.getJson(v);
      out.values.put(v, n == null || n.isMissingNode() ? F.nullNode() : n);
    }
    for (String t : spec.texts()) {
      out.texts.put(t, rootText(doc, t).toString());
    }
    return out;
  }

  // ------------------------------------------------------------------------------- materialize

  private static String str(JsonNode v) {
    return v != null && v.isTextual() ? v.textValue() : "";
  }

  private static String oneOf(JsonNode v, List<String> allowed, String fallback) {
    return v != null && v.isTextual() && allowed.contains(v.textValue()) ? v.textValue() : fallback;
  }

  private static JsonNode num(JsonNode v, int fallback, int min, int max) {
    if (v == null || !v.isNumber() || !Double.isFinite(v.doubleValue())) {
      return F.numberNode(fallback);
    }
    double d = v.doubleValue();
    if (d < min) {
      return F.numberNode(min);
    }
    if (d > max) {
      return F.numberNode(max);
    }
    return v;
  }

  private static ArrayNode uniqueStrings(JsonNode v) {
    ArrayNode out = F.arrayNode();
    if (v != null && v.isArray()) {
      Set<String> seen = new LinkedHashSet<>();
      v.forEach(x -> {
        if (x.isTextual()) {
          seen.add(x.textValue());
        }
      });
      seen.forEach(out::add);
    }
    return out;
  }

  private static String required(String v, String fallback, Mode mode) {
    return mode == Mode.STORAGE && v.trim().isEmpty() ? fallback : v;
  }

  private static ArrayNode safeSpans(ArrayNode spans) {
    ArrayNode mapped = F.arrayNode();
    for (JsonNode s : spans) {
      JsonNode link = s.get("link");
      if (link != null && "url".equals(link.path("kind").asText())) {
        String href = link.path("href").asText();
        if (!ContentSchemas.isSafeUrl(href) || href.length() > 2048) {
          ObjectNode copy = F.objectNode().put("text", s.path("text").asText());
          if (s.has("marks")) {
            copy.set("marks", s.get("marks"));
          }
          mapped.add(copy);
          continue;
        }
      }
      mapped.add(s);
    }
    return InlineMarkdown.normalize(mapped);
  }

  private static ObjectNode blockFrom(String id, ObjectNode f) {
    String type = oneOf(f.get("type"), BLOCK_TYPES, "paragraph");
    String source = str(f.get("text"));
    ObjectNode b = F.objectNode().put("id", id).put("type", type);
    switch (type) {
      case "heading" -> {
        JsonNode level = f.get("level");
        int l = level != null && level.isNumber() && (level.doubleValue() == 2 || level.doubleValue() == 3) ? level.intValue() : 1;
        b.put("level", l);
        b.set("spans", safeSpans(InlineMarkdown.toSpans(source)));
      }
      case "bulleted_list_item", "numbered_list_item" -> {
        b.put("indent", Math.round(num(f.get("indent"), 0, 0, 5).doubleValue()));
        b.set("spans", safeSpans(InlineMarkdown.toSpans(source)));
      }
      case "code" -> {
        String lang = NOT_LANGUAGE.matcher(str(f.get("language"))).replaceAll("");
        b.put("language", lang.length() > 40 ? lang.substring(0, 40) : lang);
        b.put("text", source);
      }
      case "divider" -> { }
      default -> b.set("spans", safeSpans(InlineMarkdown.toSpans(source)));
    }
    return b;
  }

  static ObjectNode contentFromFlat(SheetType type, Flat flat, Mode mode) {
    ObjectNode out = F.objectNode().put("schemaVersion", ContentSchemas.CONTENT_SCHEMA_VERSION);
    java.util.function.Function<String, List<Entry>> col = name -> flat.collections.getOrDefault(name, List.of());
    switch (type) {
      case RICH_TEXT -> {
        ArrayNode blocks = out.putArray("blocks");
        col.apply("blocks").forEach(e -> blocks.add(blockFrom(e.id, e.flat)));
      }
      case TABLE -> {
        Set<String> optionIds = new HashSet<>();
        ArrayNode columns = out.putArray("columns");
        Map<String, ObjectNode> byId = new HashMap<>();
        for (Entry e : col.apply("columns")) {
          String t = oneOf(e.flat.get("type"), COLUMN_TYPES, "text");
          ObjectNode c = F.objectNode().put("id", e.id).put("name", required(str(e.flat.get("name")), "Untitled", mode)).put("type", t);
          if (t.equals("select")) {
            ArrayNode options = c.putArray("options");
            JsonNode raw = e.flat.get("options");
            List<JsonNode> kept = new ArrayList<>();
            if (raw != null && raw.isArray()) {
              // Same as the TS filter-then-map: duplicates across columns are dropped, not within one.
              for (JsonNode o : raw) {
                JsonNode oid = o.get("id");
                JsonNode label = o.get("label");
                if (oid != null && oid.isTextual() && label != null && label.isTextual() && !label.textValue().trim().isEmpty() && !optionIds.contains(oid.textValue())) {
                  kept.add(o);
                }
              }
            }
            for (JsonNode o : kept) {
              optionIds.add(o.get("id").textValue());
              options.addObject().put("id", o.get("id").textValue()).put("label", o.get("label").textValue());
            }
          }
          columns.add(c);
          byId.put(e.id, c);
        }
        ArrayNode rows = out.putArray("rows");
        for (Entry e : col.apply("rows")) {
          ObjectNode cells = F.objectNode();
          JsonNode raw = e.flat.get("cells");
          if (raw != null && raw.isObject()) {
            for (Iterator<Map.Entry<String, JsonNode>> it = raw.fields(); it.hasNext(); ) {
              Map.Entry<String, JsonNode> cell = it.next();
              ObjectNode c = byId.get(cell.getKey());
              JsonNode value = cell.getValue().isMissingNode() ? F.nullNode() : cell.getValue();
              if (c != null && (value.isNull() || value.isTextual() || value.isNumber() || value.isBoolean()) && ContentSchemas.cellFits(c, value)) {
                cells.set(cell.getKey(), value);
              }
            }
          }
          ObjectNode row = rows.addObject().put("id", e.id);
          row.set("cells", cells);
        }
        JsonNode s = flat.values.get("sort");
        if (s != null && s.isObject() && s.path("columnId").isTextual() && byId.containsKey(s.get("columnId").textValue())) {
          out.putObject("sort").put("columnId", s.get("columnId").textValue()).put("direction", oneOf(s.get("direction"), List.of("asc", "desc"), "asc"));
        } else {
          out.putNull("sort");
        }
      }
      case TASK_BOARD -> {
        ArrayNode columns = out.putArray("columns");
        List<String> colIds = new ArrayList<>();
        for (Entry e : col.apply("columns")) {
          columns.addObject().put("id", e.id).put("name", required(str(e.flat.get("name")), "Untitled", mode)).put("category", oneOf(e.flat.get("category"), CATEGORIES, "todo"));
          colIds.add(e.id);
        }
        ArrayNode labels = out.putArray("labels");
        Set<String> labelIds = new HashSet<>();
        for (Entry e : col.apply("labels")) {
          JsonNode color = e.flat.get("color");
          labels.addObject().put("id", e.id).put("name", required(str(e.flat.get("name")), "Label", mode))
              .put("color", color != null && color.isTextual() && COLOR.matcher(color.textValue()).matches() ? color.textValue() : "#888888");
          labelIds.add(e.id);
        }
        String first = colIds.isEmpty() ? null : colIds.get(0);
        ArrayNode tasks = out.putArray("tasks");
        for (Entry e : col.apply("tasks")) {
          JsonNode cid = e.flat.get("columnId");
          String columnId = cid != null && cid.isTextual() && colIds.contains(cid.textValue()) ? cid.textValue() : first;
          if (columnId == null) {
            continue;
          }
          JsonNode due = e.flat.get("dueDate");
          ObjectNode t = tasks.addObject().put("id", e.id).put("columnId", columnId)
              .put("title", required(str(e.flat.get("title")), "Untitled task", mode))
              .put("description", str(e.flat.get("description")));
          ArrayNode assignees = uniqueStrings(e.flat.get("assigneeIds"));
          while (assignees.size() > 10) {
            assignees.remove(assignees.size() - 1);
          }
          t.set("assigneeIds", assignees);
          if (due != null && due.isTextual() && ContentSchemas.isIsoDate(due.textValue())) {
            t.put("dueDate", due.textValue());
          } else {
            t.putNull("dueDate");
          }
          ArrayNode lids = F.arrayNode();
          uniqueStrings(e.flat.get("labelIds")).forEach(l -> {
            if (labelIds.contains(l.textValue())) {
              lids.add(l);
            }
          });
          t.set("labelIds", lids);
        }
      }
      case DIAGRAM -> {
        ArrayNode nodes = out.putArray("nodes");
        Set<String> nodeIds = new HashSet<>();
        for (Entry e : col.apply("nodes")) {
          JsonNode pos = e.flat.get("pos");
          JsonNode size = e.flat.get("size");
          ObjectNode n = nodes.addObject().put("id", e.id).put("type", oneOf(e.flat.get("type"), NODE_TYPES, "rectangle")).put("label", str(e.flat.get("label")));
          n.set("x", num(pos == null ? null : pos.get("x"), 0, -100_000, 100_000));
          n.set("y", num(pos == null ? null : pos.get("y"), 0, -100_000, 100_000));
          n.set("width", num(size == null ? null : size.get("width"), 140, 10, 5_000));
          n.set("height", num(size == null ? null : size.get("height"), 60, 10, 5_000));
          nodeIds.add(e.id);
        }
        ArrayNode edges = out.putArray("edges");
        for (Entry e : col.apply("edges")) {
          String from = str(e.flat.get("from"));
          String to = str(e.flat.get("to"));
          if (nodeIds.contains(from) && nodeIds.contains(to)) {
            edges.addObject().put("id", e.id).put("type", oneOf(e.flat.get("type"), EDGE_TYPES, "arrow")).put("from", from).put("to", to).put("label", str(e.flat.get("label")));
          }
        }
      }
      case NOTE -> {
        out.put("text", flat.texts.getOrDefault("text", ""));
        ArrayNode links = out.putArray("links");
        col.apply("links").forEach(l -> links.add(l.id));
      }
    }
    return out;
  }

  /** Sheet content read out of the document; deterministic for a given document state. */
  public static ObjectNode materialize(YDoc doc, SheetType type, Mode mode) {
    return contentFromFlat(type, readFlat(doc, type), mode);
  }

  // ------------------------------------------------------------------------------- reconcile

  /** canonicalJson equality: key order and int/float representation do not matter. */
  static boolean same(Object a, Object b) {
    return canonical(a).equals(canonical(b));
  }

  static String canonical(Object v) {
    if (v == null || (v instanceof JsonNode n && (n.isNull() || n.isMissingNode()))) {
      return "null";
    }
    if (!(v instanceof JsonNode n) || n.isPojo()) {
      return "\u0000type" + System.identityHashCode(v instanceof JsonNode p && p.isPojo() ? ((com.fasterxml.jackson.databind.node.POJONode) p).getPojo() : v);
    }
    if (n.isArray()) {
      StringBuilder sb = new StringBuilder("[");
      for (int i = 0; i < n.size(); i++) {
        sb.append(i > 0 ? "," : "").append(canonical(n.get(i)));
      }
      return sb.append(']').toString();
    }
    if (n.isObject()) {
      List<String> keys = new ArrayList<>();
      n.fieldNames().forEachRemaining(keys::add);
      keys.sort(null);
      StringBuilder sb = new StringBuilder("{");
      for (int i = 0; i < keys.size(); i++) {
        sb.append(i > 0 ? "," : "").append(F.textNode(keys.get(i))).append(':').append(canonical(n.get(keys.get(i))));
      }
      return sb.append('}').toString();
    }
    if (n.isNumber()) {
      double d = n.doubleValue();
      if (d == Math.rint(d) && Math.abs(d) < 1e21) {
        return Long.toString((long) d);
      }
      return Double.toString(d);
    }
    return n.toString();
  }

  private static JsonNode nullIfAbsent(JsonNode v) {
    return v == null || v.isMissingNode() ? F.nullNode() : v;
  }

  private static void writeField(Transaction tr, YType y, String field, Kind kind, JsonNode base, JsonNode desired, boolean isNew) {
    switch (kind) {
      case TEXT -> {
        Object t = y.get(field);
        if (!isText(t)) {
          YType created = y.setType(tr, field, YType.TEXT);
          created.insert(tr, 0, str(desired));
          return;
        }
        YType text = (YType) t;
        TextSplice.apply(tr, text, isNew ? text.toString() : str(base), str(desired));
      }
      case MAP -> {
        Object m = y.get(field);
        YType ym;
        if (!isMap(m)) {
          ym = y.setType(tr, field, YType.MAP);
        } else {
          ym = (YType) m;
        }
        ObjectNode b;
        if (isNew) {
          b = F.objectNode();
          for (String k : ym.keys()) {
            b.set(k, asNode(ym.get(k)));
          }
        } else {
          b = base != null && base.isObject() ? (ObjectNode) base : F.objectNode();
        }
        JsonNode d = desired != null && desired.isObject() ? desired : F.objectNode();
        for (Iterator<String> it = b.fieldNames(); it.hasNext(); ) {
          String k = it.next();
          if (!d.has(k) && ym.has(k)) {
            ym.delete(tr, k);
          }
        }
        for (Iterator<Map.Entry<String, JsonNode>> it = d.fields(); it.hasNext(); ) {
          Map.Entry<String, JsonNode> e = it.next();
          if (!same(b.get(e.getKey()), e.getValue()) || !ym.has(e.getKey())) {
            ym.set(tr, e.getKey(), nullIfAbsent(e.getValue()));
          }
        }
      }
      case VALUE -> {
        if (isNew || !same(base, desired)) {
          if (!same(y.get(field), desired)) {
            y.set(tr, field, nullIfAbsent(desired));
          }
        }
      }
    }
  }

  static Set<Integer> lisPositions(List<Integer> seq) {
    List<Integer> tails = new ArrayList<>();
    int[] prev = new int[seq.size()];
    java.util.Arrays.fill(prev, -1);
    for (int i = 0; i < seq.size(); i++) {
      int lo = 0;
      int hi = tails.size();
      while (lo < hi) {
        int mid = (lo + hi) >> 1;
        if (seq.get(tails.get(mid)) < seq.get(i)) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      if (lo > 0) {
        prev[i] = tails.get(lo - 1);
      }
      if (lo == tails.size()) {
        tails.add(i);
      } else {
        tails.set(lo, i);
      }
    }
    Set<Integer> keep = new HashSet<>();
    int k = tails.isEmpty() ? -1 : tails.get(tails.size() - 1);
    while (k >= 0) {
      keep.add(k);
      k = prev[k];
    }
    return keep;
  }

  private static void reconcileCollection(Transaction tr, YType ymap, CollectionSpec spec, List<Entry> base, List<Entry> desired) {
    Map<String, ObjectNode> baseById = new HashMap<>();
    base.forEach(e -> baseById.put(e.id, e.flat));
    Set<String> desiredIds = new HashSet<>();
    desired.forEach(e -> desiredIds.add(e.id));
    for (Entry e : base) {
      if (!desiredIds.contains(e.id) && ymap.has(e.id)) {
        ymap.delete(tr, e.id);
      }
    }
    Set<String> placed = new HashSet<>();
    for (Entry e : desired) {
      ObjectNode b = baseById.get(e.id);
      Object existing = ymap.get(e.id);
      if (!isMap(existing)) {
        if (b != null) {
          continue;
        }
        YType y = ymap.setType(tr, e.id, YType.MAP);
        spec.fields().forEach((f, kind) -> writeField(tr, y, f, kind, null, e.flat.get(f), true));
        placed.add(e.id);
        continue;
      }
      YType y = (YType) existing;
      spec.fields().forEach((f, kind) -> writeField(tr, y, f, kind, b == null ? null : b.get(f), e.flat.get(f), b == null));
      if (orderKeyOf(y) == null) {
        placed.add(e.id);
      }
    }

    List<String> desiredPresent = new ArrayList<>();
    desired.forEach(e -> {
      if (isMap(ymap.get(e.id))) {
        desiredPresent.add(e.id);
      }
    });
    Map<String, Integer> baseIndex = new HashMap<>();
    for (int i = 0; i < base.size(); i++) {
      baseIndex.put(base.get(i).id, i);
    }
    List<String> candidates = desiredPresent.stream().filter(id -> baseIndex.containsKey(id) && !placed.contains(id)).toList();
    Set<Integer> keep = lisPositions(candidates.stream().map(baseIndex::get).toList());
    Set<String> stable = new HashSet<>();
    for (int i = 0; i < candidates.size(); i++) {
      if (keep.contains(i)) {
        stable.add(candidates.get(i));
      }
    }
    List<String> moved = desiredPresent.stream().filter(id -> !stable.contains(id)).toList();
    if (moved.isEmpty()) {
      return;
    }
    Set<String> movedSet = new HashSet<>(moved);
    List<Live> fixed = sortedEntries(ymap).stream().filter(l -> !movedSet.contains(l.id) && orderKeyOf(l.map) != null).toList();
    List<String> fixedKeys = fixed.stream().map(l -> orderKeyOf(l.map)).toList();
    Map<String, Integer> fixedIndex = new HashMap<>();
    for (int i = 0; i < fixed.size(); i++) {
      fixedIndex.put(fixed.get(i).id, i);
    }
    int i = 0;
    while (i < desiredPresent.size()) {
      String id = desiredPresent.get(i);
      if (stable.contains(id)) {
        i++;
        continue;
      }
      List<String> run = new ArrayList<>();
      int j = i;
      while (j < desiredPresent.size() && !stable.contains(desiredPresent.get(j))) {
        run.add(desiredPresent.get(j++));
      }
      String anchor = i > 0 ? desiredPresent.get(i - 1) : null;
      Integer anchorPos = anchor != null ? fixedIndex.get(anchor) : Integer.valueOf(-1);
      String lo = anchorPos != null && anchorPos >= 0 ? fixedKeys.get(anchorPos) : null;
      String hi = null;
      // An anchor missing from the fixed items leaves both bounds open, as in the TS port.
      for (int k = anchorPos == null ? fixedKeys.size() : anchorPos + 1; k < fixedKeys.size(); k++) {
        if (lo == null || fixedKeys.get(k).compareTo(lo) > 0) {
          hi = fixedKeys.get(k);
          break;
        }
      }
      List<String> keys = FractionalIndex.nKeysBetween(lo, hi, run.size());
      for (int k = 0; k < run.size(); k++) {
        ymap.getType(run.get(k)).set(tr, ORDER, F.textNode(keys.get(k)));
      }
      i = j;
    }
  }

  /**
   * Make the document reflect an edit (three-way: only base -> desired differences are written).
   * Without base, the document's current content is the base. Call inside a transaction.
   */
  public static void reconcile(Transaction tr, YDoc doc, SheetType type, JsonNode desired, JsonNode base) {
    TypeSpec spec = SPEC.get(type);
    Flat d = flatten(type, desired);
    Flat b = base != null ? flatten(type, base) : readFlat(doc, type);
    YType meta = meta(doc);
    JsonNode version = meta.getJson("schemaVersion");
    if (version == null || !version.isNumber() || version.doubleValue() != ContentSchemas.CONTENT_SCHEMA_VERSION) {
      meta.set(tr, "schemaVersion", F.numberNode(ContentSchemas.CONTENT_SCHEMA_VERSION));
    }
    for (CollectionSpec c : spec.collections()) {
      reconcileCollection(tr, collection(doc, c.name()), c, b.collections.getOrDefault(c.name(), List.of()), d.collections.getOrDefault(c.name(), List.of()));
    }
    for (String v : spec.values()) {
      if (!same(b.values.get(v), d.values.get(v)) || !meta.has(v)) {
        if (!same(meta.get(v), d.values.get(v))) {
          meta.set(tr, v, nullIfAbsent(d.values.get(v)));
        }
      }
    }
    for (String t : spec.texts()) {
      TextSplice.apply(tr, rootText(doc, t), b.texts.getOrDefault(t, ""), d.texts.getOrDefault(t, ""));
    }
  }

  /** A fresh document built from stored content. */
  public static YDoc fromContent(SheetType type, JsonNode content) {
    YDoc doc = new YDoc();
    doc.transactVoid(tr -> reconcile(tr, doc, type, content, null), "load");
    return doc;
  }
}
