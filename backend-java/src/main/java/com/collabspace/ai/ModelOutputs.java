package com.collabspace.ai;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

import com.collabspace.common.Check;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * Model output contracts (port of the model*Output Zod schemas in packages/shared/src/ai.ts). Every
 * provider, fake or real, must return JSON matching these exactly: extra keys, missing keys, wrong
 * types or values past a limit are rejected, and the service turns that into 502 AI_BAD_OUTPUT.
 */
public final class ModelOutputs {
  public static final int MAX_CLAIMS = 8;
  public static final int CLAIM_MAX_CHARS = 600;
  public static final int MAX_PROPOSALS = 8;

  private static final Pattern REF = Pattern.compile("^S\\d{1,3}$");
  private static final ObjectMapper STRICT_JSON = new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

  private ModelOutputs() {}

  public record Claim(String text, List<String> sources) {}

  public record Answer(String status, List<Claim> claims) {}

  public record Topics(List<Claim> topics) {}

  public record Decision(String question, List<String> options, String reason, List<String> sources) {}

  public record Decisions(List<Decision> decisions) {}

  public record TaskItem(String title, String description, String ownerUserId, String dueDate, double confidence, List<String> sources) {}

  public record Tasks(List<TaskItem> tasks) {}

  /** The JSON did not parse. */
  public static final class NotJson extends Exception {
    NotJson() {
      super("not valid JSON", null, false, false);
    }
  }

  /** The JSON parsed but does not match the contract. */
  public static final class Mismatch extends Exception {
    Mismatch() {
      super("does not match the output schema", null, false, false);
    }
  }

  public static JsonNode parse(String raw) throws NotJson {
    try {
      JsonNode n = STRICT_JSON.readTree(raw);
      if (n == null || n.isMissingNode()) throw new NotJson();
      return n;
    } catch (JsonProcessingException e) {
      throw new NotJson();
    }
  }

  public static Object validate(ChatProvider.Task task, JsonNode n) throws Mismatch {
    return switch (task) {
      case ANSWER -> {
        keys(n, "status", "claims");
        String status = string(n.get("status"), 0, Integer.MAX_VALUE);
        if (!status.equals("answered") && !status.equals("insufficient_evidence")) throw new Mismatch();
        yield new Answer(status, claims(n.get("claims")));
      }
      case TOPICS -> {
        keys(n, "topics");
        yield new Topics(claims(n.get("topics")));
      }
      case DECISIONS -> {
        keys(n, "decisions");
        List<Decision> out = new ArrayList<>();
        for (JsonNode d : array(n.get("decisions"), 0, MAX_CLAIMS)) {
          keys(d, "question", "options", "reason", "sources");
          List<String> options = new ArrayList<>();
          for (JsonNode o : array(d.get("options"), 0, 6)) options.add(string(o, 1, 200));
          out.add(new Decision(string(d.get("question"), 1, 300), options, string(d.get("reason"), 0, 300), refs(d.get("sources"), 1)));
        }
        yield new Decisions(out);
      }
      case TASKS -> {
        keys(n, "tasks");
        List<TaskItem> out = new ArrayList<>();
        for (JsonNode t : array(n.get("tasks"), 0, MAX_PROPOSALS)) {
          keys(t, "title", "description", "ownerUserId", "dueDate", "confidence", "sources");
          JsonNode owner = t.get("ownerUserId");
          String ownerId = owner.isNull() ? null : string(owner, 0, Integer.MAX_VALUE);
          if (ownerId != null && !Check.UUID_RE.matcher(ownerId).matches()) throw new Mismatch();
          JsonNode due = t.get("dueDate");
          String dueDate = due.isNull() ? null : string(due, 0, Integer.MAX_VALUE);
          JsonNode conf = t.get("confidence");
          if (!conf.isNumber() || !Double.isFinite(conf.asDouble()) || conf.asDouble() < 0 || conf.asDouble() > 1) throw new Mismatch();
          out.add(new TaskItem(string(t.get("title"), 1, 200), string(t.get("description"), 0, 1000), ownerId, dueDate,
              conf.asDouble(), refs(t.get("sources"), 1)));
        }
        yield new Tasks(out);
      }
    };
  }

  private static List<Claim> claims(JsonNode n) throws Mismatch {
    List<Claim> out = new ArrayList<>();
    for (JsonNode c : array(n, 0, MAX_CLAIMS)) {
      keys(c, "text", "sources");
      out.add(new Claim(string(c.get("text"), 1, CLAIM_MAX_CHARS), refs(c.get("sources"), 0)));
    }
    return out;
  }

  private static List<String> refs(JsonNode n, int min) throws Mismatch {
    List<String> out = new ArrayList<>();
    for (JsonNode r : array(n, min, 6)) {
      String s = string(r, 0, Integer.MAX_VALUE);
      if (!REF.matcher(s).matches()) throw new Mismatch();
      out.add(s);
    }
    return out;
  }

  /** Exactly these keys: none missing, none extra (Zod .strict()). */
  private static void keys(JsonNode n, String... allowed) throws Mismatch {
    if (n == null || !n.isObject() || n.size() != allowed.length) throw new Mismatch();
    Set<String> ok = Set.of(allowed);
    for (Iterator<String> it = n.fieldNames(); it.hasNext();) {
      if (!ok.contains(it.next())) throw new Mismatch();
    }
  }

  private static List<JsonNode> array(JsonNode n, int min, int max) throws Mismatch {
    if (n == null || !n.isArray() || n.size() < min || n.size() > max) throw new Mismatch();
    List<JsonNode> out = new ArrayList<>();
    n.forEach(out::add);
    return out;
  }

  /** Lengths count UTF-16 code units, like JavaScript's String length that Zod uses. */
  private static String string(JsonNode n, int min, int max) throws Mismatch {
    if (n == null || !n.isTextual()) throw new Mismatch();
    String s = n.asText();
    if (s.length() < min || s.length() > max) throw new Mismatch();
    return s;
  }
}
