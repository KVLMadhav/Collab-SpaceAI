package com.collabspace.common;

/** JavaScript String.prototype.trim(), which Zod's .trim() uses (Java's strip() misses U+FEFF). */
public final class JsText {
  private JsText() {}

  static boolean isJsWhitespace(char c) {
    return c == '\t' || c == '\n' || c == 0x0B || c == '\f' || c == '\r' || c == ' ' || c == 0xA0 || c == 0x1680
        || (c >= 0x2000 && c <= 0x200A) || c == 0x2028 || c == 0x2029 || c == 0x202F || c == 0x205F || c == 0x3000 || c == 0xFEFF;
  }

  public static String trim(String s) {
    int a = 0;
    int b = s.length();
    while (a < b && isJsWhitespace(s.charAt(a))) a++;
    while (b > a && isJsWhitespace(s.charAt(b - 1))) b--;
    return s.substring(a, b);
  }
}
