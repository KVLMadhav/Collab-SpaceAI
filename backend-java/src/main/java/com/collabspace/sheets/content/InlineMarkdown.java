package com.collabspace.sheets.content;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Port of packages/shared/src/rich-text-inline.ts: the inline shorthand a rich text block is edited
 * as in the live editor (**bold** *italic* __underline__ ~~strike~~ `code` [label](href)).
 * Spans are JSON objects {text, marks?, link?}, exactly as stored.
 */
public final class InlineMarkdown {
  private static final JsonNodeFactory F = JsonNodeFactory.instance;
  private static final String[][] MARKERS = {{"**", "bold"}, {"__", "underline"}, {"~~", "strike"}, {"*", "italic"}};
  private static final List<String> MARK_ORDER = List.of("bold", "italic", "underline", "strike", "code");
  private static final Map<String, String> OPEN = Map.of("bold", "**", "italic", "*", "underline", "__", "strike", "~~");
  private static final Pattern SHEET_HREF = Pattern.compile("^sheet:([0-9a-fA-F-]{36})$");

  private InlineMarkdown() {}

  private static List<String> marksOf(JsonNode span) {
    List<String> marks = new ArrayList<>();
    span.path("marks").forEach(m -> marks.add(m.asText()));
    return marks;
  }

  private static ObjectNode span(String text, List<String> marks, JsonNode link) {
    ObjectNode s = F.objectNode().put("text", text);
    ArrayNode m = s.putArray("marks");
    marks.forEach(m::add);
    if (link != null) {
      s.set("link", link);
    }
    return s;
  }

  public static ArrayNode normalize(JsonNode spans) {
    ArrayNode out = F.arrayNode();
    for (JsonNode s : spans) {
      String text = s.path("text").asText("");
      if (text.isEmpty()) {
        continue;
      }
      List<String> has = marksOf(s);
      ObjectNode span = F.objectNode().put("text", text);
      List<String> marks = MARK_ORDER.stream().filter(has::contains).toList();
      if (!marks.isEmpty()) {
        ArrayNode m = span.putArray("marks");
        marks.forEach(m::add);
      }
      JsonNode link = s.get("link");
      if (link != null && !link.isNull()) {
        span.set("link", link);
      }
      ObjectNode lastSpan = out.isEmpty() ? null : (ObjectNode) out.get(out.size() - 1);
      if (lastSpan != null && sameFormat(lastSpan, span)) {
        lastSpan.put("text", lastSpan.get("text").asText() + text);
      } else {
        out.add(span);
      }
    }
    return out;
  }

  private static boolean sameFormat(JsonNode a, JsonNode b) {
    return marksOf(a).equals(marksOf(b)) && java.util.Objects.equals(a.get("link"), b.get("link"));
  }

  private static ObjectNode parseHref(String raw) {
    String href = raw.trim();
    Matcher m = SHEET_HREF.matcher(href);
    if (m.matches()) {
      return F.objectNode().put("kind", "sheet").put("sheetId", m.group(1).toLowerCase(Locale.ROOT));
    }
    return href.isEmpty() ? null : F.objectNode().put("kind", "url").put("href", href);
  }

  private record LinkEnd(String label, String href, int end) {}

  private static LinkEnd findLinkEnd(String s, int start) {
    int depth = 0;
    for (int j = start; j < s.length(); j++) {
      char c = s.charAt(j);
      if (c == '\\') {
        j++;
        continue;
      }
      if (c == '[') {
        depth++;
      }
      if (c == ']') {
        depth--;
        if (depth == 0) {
          if (j + 1 >= s.length() || s.charAt(j + 1) != '(') {
            return null;
          }
          int close = s.indexOf(')', j + 2);
          if (close < 0) {
            return null;
          }
          return new LinkEnd(s.substring(start + 1, j), s.substring(j + 2, close), close + 1);
        }
      }
    }
    return null;
  }

  public static ArrayNode toSpans(String input) {
    List<ObjectNode> out = new ArrayList<>();
    Set<String> active = new LinkedHashSet<>();
    StringBuilder buf = new StringBuilder();
    Runnable flush = () -> {
      if (buf.length() > 0) {
        out.add(span(buf.toString(), MARK_ORDER.stream().filter(active::contains).toList(), null));
      }
      buf.setLength(0);
    };
    int i = 0;
    while (i < input.length()) {
      char ch = input.charAt(i);
      if (ch == '\\' && i + 1 < input.length()) {
        buf.append(input.charAt(i + 1));
        i += 2;
        continue;
      }
      if (active.contains("code")) {
        if (ch == '`') {
          flush.run();
          active.remove("code");
        } else {
          buf.append(ch);
        }
        i++;
        continue;
      }
      if (ch == '`') {
        flush.run();
        active.add("code");
        i++;
        continue;
      }
      if (ch == '[') {
        LinkEnd close = findLinkEnd(input, i);
        if (close != null) {
          flush.run();
          ObjectNode link = parseHref(close.href());
          for (JsonNode s : toSpans(close.label())) {
            List<String> inner = marksOf(s);
            out.add(span(s.get("text").asText(), MARK_ORDER.stream().filter(m -> active.contains(m) || inner.contains(m)).toList(), link));
          }
          i = close.end();
          continue;
        }
      }
      String[] marker = null;
      for (String[] m : MARKERS) {
        if (input.startsWith(m[0], i)) {
          marker = m;
          break;
        }
      }
      if (marker != null) {
        flush.run();
        if (!active.remove(marker[1])) {
          active.add(marker[1]);
        }
        i += marker[0].length();
        continue;
      }
      buf.append(ch);
      i++;
    }
    flush.run();
    ArrayNode arr = F.arrayNode();
    out.forEach(arr::add);
    return normalize(arr);
  }

  private static String escapeText(String text, boolean inCode) {
    StringBuilder sb = new StringBuilder();
    for (char c : text.toCharArray()) {
      boolean special = inCode ? (c == '\\' || c == '`') : "\\*_~`[]".indexOf(c) >= 0;
      if (special) {
        sb.append('\\');
      }
      sb.append(c);
    }
    return sb.toString();
  }

  public static String fromSpans(JsonNode spans) {
    StringBuilder out = new StringBuilder();
    Set<String>[] active = new Set[] {new LinkedHashSet<String>()};
    java.util.function.Consumer<Set<String>> toggleTo = next -> {
      boolean codeChanges = active[0].contains("code") != next.contains("code");
      List<String> others = MARK_ORDER.stream().filter(m -> !m.equals("code") && active[0].contains(m) != next.contains(m)).toList();
      if (active[0].contains("code") && (codeChanges || !others.isEmpty())) {
        out.append('`');
      }
      for (String m : others) {
        out.append(OPEN.get(m));
      }
      if (next.contains("code") && (codeChanges || !others.isEmpty())) {
        out.append('`');
      }
      active[0] = next;
    };
    for (JsonNode s : normalize(spans)) {
      Set<String> marks = new LinkedHashSet<>(marksOf(s));
      JsonNode link = s.get("link");
      if (link != null) {
        toggleTo.accept(new LinkedHashSet<>());
        String href = "sheet".equals(link.path("kind").asText())
            ? "sheet:" + link.path("sheetId").asText()
            : link.path("href").asText().replace(")", "%29");
        ArrayNode inner = F.arrayNode();
        inner.add(span(s.get("text").asText(), new ArrayList<>(marks), null));
        out.append('[').append(fromSpans(inner)).append("](").append(href).append(')');
        continue;
      }
      toggleTo.accept(marks);
      out.append(escapeText(s.get("text").asText(), marks.contains("code")));
    }
    toggleTo.accept(new LinkedHashSet<>());
    return out.toString();
  }
}
