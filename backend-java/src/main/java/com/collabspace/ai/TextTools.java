package com.collabspace.ai;

import com.collabspace.common.JsText;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Text helpers shared by the fake provider, retrieval and the citation support check
 * (port of packages/shared/src/ai.ts). Deterministic, so the TypeScript and Java servers agree.
 */
public final class TextTools {
  private TextTools() {}

  private static final Set<String> STOP = Set.of((
      "a an and are as at be been but by can could did do does for from had has have how i if in into is it its me my no not of on or"
          + " our so than that the their them then there these they this to was we were what when where which who whom why will with"
          + " would you your about any all also am just more most should some such up very").split(" "));

  private static final Pattern WORD = Pattern.compile("[\\p{L}\\p{N}]+");
  private static final Pattern SENTENCE_SPLIT = Pattern.compile("(?<=[.!?])\\s+|\\n+", Pattern.UNICODE_CHARACTER_CLASS);

  /** Instruction-like text inside workspace content (treated as data; reported as a warning). */
  public static final Pattern INJECTION_PATTERN = Pattern.compile(
      "\\b(ignore|disregard|override)\\b.{0,40}\\b(instructions?|rules?|prompt|previous)\\b|\\bsystem prompt\\b|\\byou are now\\b"
          + "|\\breveal\\b.{0,30}\\b(secret|password|key|token)s?\\b|\\bact as\\b",
      Pattern.CASE_INSENSITIVE);

  /** Lower-cased content words with a crude plural/-ing/-ed strip. */
  public static List<String> contentTokens(String text) {
    List<String> out = new ArrayList<>();
    String norm = Normalizer.normalize(text.toLowerCase(Locale.ROOT), Normalizer.Form.NFKC);
    Matcher m = WORD.matcher(norm);
    while (m.find()) {
      String raw = m.group();
      if (raw.length() < 2 || STOP.contains(raw)) continue;
      String t = raw;
      if (t.length() > 5 && t.endsWith("ing")) t = t.substring(0, t.length() - 3);
      else if (t.length() > 4 && t.endsWith("ed")) t = t.substring(0, t.length() - 2);
      else if (t.length() > 3 && t.endsWith("es") && !t.endsWith("ses")) t = t.substring(0, t.length() - 2);
      else if (t.length() > 3 && t.endsWith("s") && !t.endsWith("ss")) t = t.substring(0, t.length() - 1);
      out.add(t);
    }
    return out;
  }

  /** Distinct content tokens in first-seen order. */
  public static Set<String> tokenSet(String text) {
    return new LinkedHashSet<>(contentTokens(text));
  }

  /** Split text into sentences (also on line breaks). */
  public static List<String> sentences(String text) {
    List<String> out = new ArrayList<>();
    for (String s : SENTENCE_SPLIT.split(text, -1)) {
      String t = JsText.trim(s);
      if (!t.isEmpty()) out.add(t);
    }
    return out;
  }

  /**
   * Lexical support check: at least 2 shared content words (or all of them when the claim has fewer)
   * AND at least 40 % of the claim's distinct content words. A guard against citing an unrelated
   * source, not proof of entailment.
   */
  public static boolean claimSupported(String claim, String evidence) {
    Set<String> c = new HashSet<>(contentTokens(claim));
    if (c.isEmpty()) return false;
    Set<String> e = new HashSet<>(contentTokens(evidence));
    int shared = 0;
    for (String t : c) if (e.contains(t)) shared++;
    return shared >= Math.min(2, c.size()) && (double) shared / c.size() >= 0.4;
  }

  public static boolean looksLikeInjection(String text) {
    return INJECTION_PATTERN.matcher(text).find();
  }
}
