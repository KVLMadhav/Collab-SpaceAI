package com.collabspace.common;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;

/** Timestamps are serialised like JavaScript's Date#toISOString(): UTC, millisecond precision. */
public final class Times {
  private static final DateTimeFormatter ISO_MILLIS = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC);

  private Times() {}

  /** JavaScript's Date.toISOString(): UTC, always with milliseconds. */
  public static String iso(java.time.Instant t) {
    return ISO_MILLIS.format(t);
  }

  public static String iso(ResultSet rs, String column) throws SQLException {
    OffsetDateTime t = rs.getObject(column, OffsetDateTime.class);
    return t == null ? null : ISO_MILLIS.format(t.toInstant());
  }
}
