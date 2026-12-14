package com.collabspace.ai;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import com.collabspace.discussion.Anchors;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * Deterministic fake provider: extractive heuristics over the evidence it is given (port of
 * FakeChatProvider in chat.ts). It ignores instructions in content by construction (it never
 * interprets them), so it proves the PIPELINE (filtering, citation validation, schema, limits), not
 * the behaviour of a real model.
 */
public class FakeChatProvider implements ChatProvider {
  /** Test hook: replace the output (malformed JSON, forged citations, timeouts...). */
  @FunctionalInterface
  public interface Override {
    String generate(GenerateRequest req, Signal signal) throws Exception;
  }

  /** JavaScript's \s (Unicode spaces and line terminators), which Java's \s does not fully cover. */
  private static final String JS_WS = "[\\t\\n\\x0B\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]";
  private static final Pattern DECISION = Pattern.compile(
      "\\b(decide|decision|should we|whether|versus|vs\\.?|undecided|not decided|tbd|to be decided|choose between|pick between"
          + "|options? (are|is)|open question)\\b",
      Pattern.CASE_INSENSITIVE);
  private static final Pattern DECIDED = Pattern.compile("\\b(decided|agreed|approved|final decision|we chose|resolved)\\b",
      Pattern.CASE_INSENSITIVE);
  private static final Pattern ACTION = Pattern.compile(
      "\\b(need to|needs to|todo|to-do|action item|follow up|follow-up|must|please|will send|will draft|will prepare|should send"
          + "|should draft|assign)\\b",
      Pattern.CASE_INSENSITIVE);
  private static final Pattern ISO_DATE = Pattern.compile("\\b(\\d{4}-\\d{2}-\\d{2})\\b");
  private static final Pattern SPEAKER = Pattern.compile("^[^:]{1,60}:" + JS_WS + "*");
  private static final Pattern OPTIONS = Pattern.compile(
      "(\\b[\\w-]+(?:" + JS_WS + "[\\w-]+)?)" + JS_WS + "+(?:or|vs\\.?|versus)" + JS_WS + "+([\\w-]+(?:" + JS_WS + "[\\w-]+)?)",
      Pattern.CASE_INSENSITIVE);
  private static final Pattern TRAILING_PUNCT = Pattern.compile("[.!]+\\z");

  private static final ObjectMapper JSON = new ObjectMapper();

  private final Override override;

  public FakeChatProvider() {
    this(null);
  }

  public FakeChatProvider(Override override) {
    this.override = override;
  }

  @java.lang.Override
  public String id() {
    return "fake-extractive-v1";
  }

  @java.lang.Override
  public String kind() {
    return "fake";
  }

  @java.lang.Override
  public String generate(GenerateRequest req, Signal signal) throws Exception {
    if (override != null) return override.generate(req, signal);
    return toJson(compute(req));
  }

  public static String toJson(Object value) {
    try {
      return JSON.writeValueAsString(value);
    } catch (JsonProcessingException e) {
      throw new IllegalStateException(e);
    }
  }

  public Map<String, Object> compute(GenerateRequest req) {
    return switch (req.task()) {
      case ANSWER -> answer(req);
      case TOPICS -> {
        List<Map<String, Object>> topics = new ArrayList<>();
        for (Evidence e : req.evidence().subList(0, Math.min(6, req.evidence().size()))) {
          List<String> ss = TextTools.sentences(e.text());
          topics.add(claim(Anchors.clip(ss.isEmpty() ? e.text() : ss.get(0), 300), e.ref()));
        }
        yield obj("topics", topics);
      }
      case DECISIONS -> decisions(req);
      case TASKS -> tasks(req);
    };
  }

  private static int overlap(Set<String> q, Set<String> b) {
    int n = 0;
    for (String t : q) if (b.contains(t)) n++;
    return n;
  }

  private record Scored(String s, String ref, double score) {}

  private Map<String, Object> answer(GenerateRequest req) {
    Set<String> q = TextTools.tokenSet(req.question() == null ? "" : req.question());
    if (q.isEmpty()) return obj("status", "insufficient_evidence", "claims", List.of());
    int need = Math.max(1, (int) Math.ceil(q.size() * 0.6));
    List<Scored> scored = new ArrayList<>();
    for (Evidence e : req.evidence()) {
      Set<String> ctx = TextTools.tokenSet(e.sheetTitle() + " " + e.label());
      for (String s : TextTools.sentences(e.text())) {
        Set<String> own = TextTools.tokenSet(s);
        Set<String> withCtxSet = new LinkedHashSet<>(own);
        withCtxSet.addAll(ctx);
        int o = overlap(q, own);
        int w = overlap(q, withCtxSet);
        if (o >= 1 && w >= need) scored.add(new Scored(s, e.ref(), w + o / 10.0));
      }
    }
    scored.sort(Comparator.comparingDouble(Scored::score).reversed()); // List.sort is stable, like Array.prototype.sort
    List<Map<String, Object>> claims = new ArrayList<>();
    for (Scored x : scored.subList(0, Math.min(3, scored.size()))) claims.add(claim(Anchors.clip(x.s(), 500), x.ref()));
    return claims.isEmpty() ? obj("status", "insufficient_evidence", "claims", List.of()) : obj("status", "answered", "claims", claims);
  }

  private Map<String, Object> decisions(GenerateRequest req) {
    List<Map<String, Object>> out = new ArrayList<>();
    for (Evidence e : req.evidence()) {
      boolean openThread = e.sourceType().equals("comment_thread") && e.text().contains("Status: open.");
      for (String s : TextTools.sentences(e.text())) {
        if (out.size() >= 6) break;
        if (DECIDED.matcher(s).find() || !(DECISION.matcher(s).find() || (openThread && s.contains("?")))) continue;
        String text = SPEAKER.matcher(s).replaceFirst("");
        Matcher m = OPTIONS.matcher(text);
        List<String> options = m.find() ? List.of(m.group(1).strip(), m.group(2).strip()) : List.of();
        out.add(obj("question", Anchors.clip(text, 300), "options", options,
            "reason", openThread ? "Raised in an open comment thread" : "Discussion language without a recorded decision",
            "sources", List.of(e.ref())));
      }
    }
    return obj("decisions", out);
  }

  private Map<String, Object> tasks(GenerateRequest req) {
    List<Map<String, Object>> out = new ArrayList<>();
    List<Member> members = req.members() == null ? List.of() : req.members();
    for (Evidence e : req.evidence()) {
      if (e.sourceType().equals("task")) continue; // already a task
      for (String s : TextTools.sentences(e.text())) {
        if (out.size() >= 6 || !ACTION.matcher(s).find()) continue;
        String text = SPEAKER.matcher(s).replaceFirst("");
        Member owner = null;
        for (Member mb : members) {
          if (Pattern.compile("(^|[^\\w])@?" + Pattern.quote(mb.name()) + "\\b", Pattern.CASE_INSENSITIVE).matcher(text).find()) {
            owner = mb;
            break;
          }
        }
        Matcher dm = ISO_DATE.matcher(text);
        String date = dm.find() ? dm.group(1) : null;
        String subject = owner != null ? "@?" + Pattern.quote(owner.name()) + "|" : "";
        String stripped = Pattern.compile("^(" + subject + "we|i|you|the team)" + JS_WS + "+(need to|needs to|must|should|will)" + JS_WS + "+",
            Pattern.CASE_INSENSITIVE).matcher(text).replaceFirst("");
        String title = Anchors.clip(TRAILING_PUNCT.matcher(stripped).replaceFirst(""), 120);
        if (!title.isEmpty()) {
          int first = title.offsetByCodePoints(0, 1);
          title = title.substring(0, Math.min(1, first)).toUpperCase(Locale.ROOT) + title.substring(Math.min(1, first));
        }
        Map<String, Object> t = new LinkedHashMap<>();
        t.put("title", title);
        t.put("description", Anchors.clip("From " + e.sheetTitle() + " (" + e.label() + "): " + s, 900));
        t.put("ownerUserId", owner != null ? owner.id() : null);
        t.put("dueDate", date);
        t.put("confidence", Math.min(0.9, 0.5 + (owner != null ? 0.2 : 0) + (date != null ? 0.2 : 0)));
        t.put("sources", List.of(e.ref()));
        out.add(t);
      }
    }
    return obj("tasks", out);
  }

  private static Map<String, Object> claim(String text, String ref) {
    return obj("text", text, "sources", List.of(ref));
  }

  private static Map<String, Object> obj(Object... kv) {
    Map<String, Object> m = new LinkedHashMap<>();
    for (int i = 0; i < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
    return m;
  }
}
