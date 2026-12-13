package com.collabspace.discussion;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import com.collabspace.common.Check;
import com.collabspace.common.JsText;
import com.fasterxml.jackson.databind.JsonNode;

/**
 * Comment bodies are PLAIN TEXT. A mention is the token {@code <@user-uuid>}. Port of the body and
 * mention helpers in packages/shared/src/discussion.ts.
 */
public final class CommentBodies {
  public static final int COMMENT_MAX_CHARS = 5000;
  public static final int MAX_MENTIONS_PER_COMMENT = 20;

  private static final Pattern MENTION = Pattern.compile("<@([0-9a-fA-F-]{36})>");
  /** Control characters except newline and tab, plus bidi overrides and isolates. */
  private static final Pattern FORBIDDEN = Pattern.compile("[\\u0000-\\u0008\\u000B-\\u001F\\u007F\\u202A-\\u202E\\u2066-\\u2069]");
  private static final Pattern CR = Pattern.compile("\\r\\n?");
  private static final Pattern SPACES = Pattern.compile("[\\s\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]+");

  private CommentBodies() {}

  /** User ids named by mention tokens, lower-cased and de-duplicated, in order of appearance. */
  public static List<String> mentionIds(String body) {
    List<String> ids = new ArrayList<>();
    Matcher m = MENTION.matcher(body);
    while (m.find()) {
      String id = m.group(1).toLowerCase(Locale.ROOT);
      if (!ids.contains(id)) ids.add(id);
    }
    return ids;
  }

  /** Mentions rendered as "@Name", whitespace collapsed, clipped to 160: a notification excerpt. */
  public static String excerpt(String body, Map<String, String> names) {
    StringBuilder sb = new StringBuilder();
    Matcher m = MENTION.matcher(body);
    int last = 0;
    while (m.find()) {
      sb.append(body, last, m.start());
      sb.append('@').append(names.getOrDefault(m.group(1).toLowerCase(Locale.ROOT), "someone"));
      last = m.end();
    }
    sb.append(body.substring(last));
    return Anchors.clip(JsText.trim(SPACES.matcher(sb).replaceAll(" ")), 160);
  }

  /**
   * commentBodySchema: CR normalised, trimmed, 1..5000 characters, no control characters, at most
   * 20 distinct mentions. Records issues on {@code c}; returns the cleaned body or null.
   */
  public static String validate(Check c, JsonNode obj, String field) {
    String path = "body/" + field;
    JsonNode v = obj.get(field);
    if (v == null || !v.isTextual()) {
      c.issue(path, v == null ? "Invalid input: expected string, received undefined" : "Invalid input: expected string");
      return null;
    }
    String s = JsText.trim(CR.matcher(v.asText()).replaceAll("\n"));
    Function<String, String> fail = msg -> {
      c.issue(path, msg);
      return null;
    };
    if (s.isEmpty()) return fail.apply("Comment cannot be empty");
    if (s.length() > COMMENT_MAX_CHARS) return fail.apply("Comments are at most " + COMMENT_MAX_CHARS + " characters");
    if (FORBIDDEN.matcher(s).find()) return fail.apply("Comment contains control characters");
    if (mentionIds(s).size() > MAX_MENTIONS_PER_COMMENT) {
      return fail.apply("At most " + MAX_MENTIONS_PER_COMMENT + " mentions per comment");
    }
    return s;
  }
}
