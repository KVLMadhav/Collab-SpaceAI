package com.collabspace.common;

import java.nio.charset.StandardCharsets;
import java.util.Base64;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

/** Opaque pagination cursors, encoded exactly like apps/api/src/lib/pagination.ts (base64url JSON). */
public final class Cursors {
  private static final ObjectMapper MAPPER = new ObjectMapper();

  private Cursors() {}

  public static String encode(Object value) {
    try {
      return Base64.getUrlEncoder().withoutPadding().encodeToString(MAPPER.writeValueAsBytes(value));
    } catch (Exception e) {
      throw new IllegalStateException(e);
    }
  }

  /** Returns null for no cursor; throws 400 INVALID_CURSOR for anything malformed. */
  public static JsonNode decode(String cursor) {
    if (cursor == null || cursor.isEmpty()) return null;
    try {
      return MAPPER.readTree(new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8));
    } catch (Exception e) {
      throw invalid();
    }
  }

  public static ApiException invalid() {
    return ApiException.badRequest("INVALID_CURSOR", "Invalid pagination cursor", null);
  }
}
