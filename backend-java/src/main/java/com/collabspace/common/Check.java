package com.collabspace.common;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;

/**
 * Request validation with the same outcome as the TypeScript API's Zod schemas: every problem is
 * collected and returned as 400 VALIDATION_ERROR with details [{path, message}], where path looks
 * like "body/email", "params/workspaceId" or "querystring/limit". Unknown body keys are ignored
 * (Zod's default object behaviour). Message wording is not byte-identical to Zod's.
 */
public final class Check {
  /** Zod 4 z.string().uuid(): RFC 9562 versions 1-8 plus the nil and max UUIDs. */
  public static final Pattern UUID_RE = Pattern.compile(
      "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}"
          + "|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$");
  /** Zod 4 z.string().email() default pattern. */
  private static final Pattern EMAIL_RE = Pattern.compile(
      "^(?!\\.)(?!.*\\.\\.)([A-Za-z0-9_'+\\-.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$");

  private final List<Map<String, String>> issues = new ArrayList<>();

  public void issue(String path, String message) {
    Map<String, String> m = new LinkedHashMap<>();
    m.put("path", path);
    m.put("message", message);
    issues.add(m);
  }

  public void done() {
    if (!issues.isEmpty()) throw new ApiException(400, "VALIDATION_ERROR", "Request validation failed", List.copyOf(issues));
  }

  /** The body must be a JSON object. A missing or non-object body counts as an issue. */
  public JsonNode object(JsonNode body) {
    if (body == null || !body.isObject()) {
      issue("body", "Invalid input: expected object");
      return JsonNodeFactory.instance.objectNode();
    }
    return body;
  }

  /** Optional body for routes whose every field is optional. */
  public JsonNode optionalObject(JsonNode body) {
    if (body == null || body.isNull() || body.isMissingNode()) return JsonNodeFactory.instance.objectNode();
    return object(body);
  }

  public String string(JsonNode obj, String field, int min, int max, boolean trim, boolean required) {
    String path = "body/" + field;
    JsonNode v = obj.get(field);
    if (v == null || v.isMissingNode()) {
      if (required) issue(path, "Invalid input: expected string, received undefined");
      return null;
    }
    if (!v.isTextual()) {
      issue(path, "Invalid input: expected string");
      return null;
    }
    String s = trim ? JsText.trim(v.asText()) : v.asText();
    int len = s.length();
    if (len < min) {
      issue(path, "Too small: expected string to have >=" + min + " characters");
      return null;
    }
    if (len > max) {
      issue(path, "Too big: expected string to have <=" + max + " characters");
      return null;
    }
    return s;
  }

  /** Zod .strict(): reject keys the schema does not name. */
  public void strict(JsonNode obj, String... allowed) {
    if (obj == null || !obj.isObject()) return;
    Set<String> ok = Set.of(allowed);
    obj.fieldNames().forEachRemaining(f -> {
      if (!ok.contains(f)) issue("body", "Unrecognized key: \"" + f + "\"");
    });
  }

  public String email(JsonNode obj, String field) {
    String s = string(obj, field, 0, Integer.MAX_VALUE, true, true);
    if (s == null) return null;
    s = s.toLowerCase(java.util.Locale.ROOT);
    if (!EMAIL_RE.matcher(s).matches()) {
      issue("body/" + field, "Invalid email address");
      return null;
    }
    if (s.length() > 254) {
      issue("body/" + field, "Too big: expected string to have <=254 characters");
      return null;
    }
    return s;
  }

  public Integer integer(JsonNode obj, String field, long min, long max, boolean required) {
    String path = "body/" + field;
    JsonNode v = obj.get(field);
    if (v == null) {
      if (required) issue(path, "Invalid input: expected number, received undefined");
      return null;
    }
    if (!v.isNumber() || !isIntegral(v)) {
      issue(path, "Invalid input: expected int");
      return null;
    }
    long n = v.asLong();
    if (n < min || n > max) {
      issue(path, "Number must be between " + min + " and " + max);
      return null;
    }
    return (int) n;
  }

  public Boolean bool(JsonNode obj, String field) {
    JsonNode v = obj.get(field);
    if (v == null) return null;
    if (!v.isBoolean()) {
      issue("body/" + field, "Invalid input: expected boolean");
      return null;
    }
    return v.asBoolean();
  }

  public String enumValue(JsonNode obj, String field, Set<String> allowed) {
    JsonNode v = obj.get(field);
    if (v == null || !v.isTextual() || !allowed.contains(v.asText())) {
      issue("body/" + field, "Invalid option: expected one of " + String.join("|", allowed));
      return null;
    }
    return v.asText();
  }

  public UUID uuidParam(String name, String raw) {
    if (raw == null || !UUID_RE.matcher(raw).matches()) {
      issue("params/" + name, "Invalid UUID");
      return null;
    }
    return UUID.fromString(raw);
  }

  public String uuidBody(JsonNode obj, String field) {
    String s = string(obj, field, 0, Integer.MAX_VALUE, false, true);
    if (s != null && !UUID_RE.matcher(s).matches()) {
      issue("body/" + field, "Invalid UUID");
      return null;
    }
    return s;
  }

  /** z.coerce.number().int().min(min).max(max).default(def) on a query string value. */
  public int queryInt(String name, String raw, int min, int max, int def) {
    if (raw == null) return def;
    try {
      double d = raw.isBlank() ? 0 : Double.parseDouble(raw.strip());
      if (d != Math.rint(d) || Double.isInfinite(d)) throw new NumberFormatException();
      if (d < min || d > max) {
        issue("querystring/" + name, "Number must be between " + min + " and " + max);
        return def;
      }
      return (int) d;
    } catch (NumberFormatException e) {
      issue("querystring/" + name, "Invalid input: expected int");
      return def;
    }
  }

  public String queryString(String name, String raw, int max) {
    if (raw != null && raw.length() > max) {
      issue("querystring/" + name, "Too big: expected string to have <=" + max + " characters");
      return null;
    }
    return raw;
  }

  public String queryEnum(String name, String raw, Set<String> allowed, String def) {
    if (raw == null) return def;
    if (!allowed.contains(raw)) {
      issue("querystring/" + name, "Invalid option: expected one of " + String.join("|", allowed));
      return def;
    }
    return raw;
  }

  public static boolean isIntegral(JsonNode v) {
    if (v.isIntegralNumber()) return true;
    double d = v.asDouble();
    return !Double.isInfinite(d) && d == Math.rint(d);
  }
}
