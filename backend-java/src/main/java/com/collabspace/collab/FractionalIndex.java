package com.collabspace.collab;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/** Port of fractional-indexing 4.0.0 (generateKeyBetween / generateNKeysBetween, default digits). */
public final class FractionalIndex {
  private static final String DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  private static final String INT_DIGITS = DIGITS.substring(10);
  private static final int[] LOOKUP = lookup(DIGITS);
  private static final int[] INT_LOOKUP = lookup(INT_DIGITS);
  private static final String SMALLEST_INTEGER = INT_DIGITS.charAt(0) + "0".repeat(INT_DIGITS.length() / 2);

  private FractionalIndex() {}

  private static int[] lookup(String digits) {
    int[] m = new int[256];
    for (int i = 0; i < digits.length(); i++) {
      m[digits.charAt(i)] = i;
    }
    return m;
  }

  private static int idx(int[] lookup, char c) {
    return c < 256 ? lookup[c] : 0;
  }

  private static char last(String s) {
    return s.charAt(s.length() - 1);
  }

  private static String midpoint(String a, String b) {
    char zero = DIGITS.charAt(0);
    if (b != null && a.compareTo(b) >= 0) {
      throw new IllegalArgumentException(a + " >= " + b);
    }
    if ((!a.isEmpty() && last(a) == zero) || (b != null && !b.isEmpty() && last(b) == zero)) {
      throw new IllegalArgumentException("trailing zero");
    }
    if (b != null && !b.isEmpty()) {
      int n = 0;
      while (n < b.length() && (n < a.length() ? a.charAt(n) : zero) == b.charAt(n)) {
        n++;
      }
      if (n > 0) {
        return b.substring(0, n) + midpoint(a.length() > n ? a.substring(n) : "", b.substring(n));
      }
    }
    int digitA = !a.isEmpty() ? idx(LOOKUP, a.charAt(0)) : 0;
    int digitB = b != null ? (b.isEmpty() ? 0 : idx(LOOKUP, b.charAt(0))) : DIGITS.length();
    if (digitB - digitA > 1) {
      return String.valueOf(DIGITS.charAt((int) Math.round(0.5 * (digitA + digitB))));
    }
    if (b != null && b.length() > 1) {
      return b.substring(0, 1);
    }
    return DIGITS.charAt(digitA) + midpoint(a.length() > 1 ? a.substring(1) : "", null);
  }

  private static int integerLength(char head) {
    int i = idx(INT_LOOKUP, head);
    if (INT_DIGITS.charAt(i) == head) {
      int half = INT_DIGITS.length() / 2;
      return i < half ? half - i + 1 : i - half + 2;
    }
    throw new IllegalArgumentException("invalid order key head: " + head);
  }

  private static String integerPart(String key) {
    int len = integerLength(key.charAt(0));
    if (len > key.length()) {
      throw new IllegalArgumentException("invalid order key: " + key);
    }
    return key.substring(0, len);
  }

  private static void validateOrderKey(String key) {
    if (key.isEmpty() || key.equals(SMALLEST_INTEGER)) {
      throw new IllegalArgumentException("invalid order key: " + key);
    }
    String i = integerPart(key);
    String f = key.substring(i.length());
    if (!f.isEmpty() && last(f) == DIGITS.charAt(0)) {
      throw new IllegalArgumentException("invalid order key: " + key);
    }
  }

  private static String incrementInteger(String x) {
    if (x.length() != integerLength(x.charAt(0))) {
      throw new IllegalArgumentException("invalid integer part of order key: " + x);
    }
    char head = x.charAt(0);
    String trailing = "";
    for (int i = x.length() - 1; i >= 1; i--) {
      int d = idx(LOOKUP, x.charAt(i)) + 1;
      if (d == DIGITS.length()) {
        trailing = DIGITS.charAt(0) + trailing;
      } else {
        return head + x.substring(1, i) + DIGITS.charAt(d) + trailing;
      }
    }
    int headIndex = idx(INT_LOOKUP, head);
    if (headIndex == INT_DIGITS.length() - 1) {
      return null;
    }
    char h = INT_DIGITS.charAt(headIndex + 1);
    int delta = integerLength(h) - integerLength(head);
    return h + (delta > 0 ? trailing + DIGITS.charAt(0) : delta < 0 ? trailing.substring(1) : trailing);
  }

  private static String decrementInteger(String x) {
    if (x.length() != integerLength(x.charAt(0))) {
      throw new IllegalArgumentException("invalid integer part of order key: " + x);
    }
    char head = x.charAt(0);
    char lastDigit = last(DIGITS);
    String trailing = "";
    for (int i = x.length() - 1; i >= 1; i--) {
      int d = idx(LOOKUP, x.charAt(i)) - 1;
      if (d == -1) {
        trailing = lastDigit + trailing;
      } else {
        return head + x.substring(1, i) + DIGITS.charAt(d) + trailing;
      }
    }
    int headIndex = idx(INT_LOOKUP, head);
    if (headIndex == 0) {
      return null;
    }
    char h = INT_DIGITS.charAt(headIndex - 1);
    int delta = integerLength(h) - integerLength(head);
    return h + (delta > 0 ? trailing + lastDigit : delta < 0 ? trailing.substring(1) : trailing);
  }

  public static String keyBetween(String a, String b) {
    if (a != null) {
      validateOrderKey(a);
    }
    if (b != null) {
      validateOrderKey(b);
    }
    if (a != null && b != null && a.compareTo(b) > 0) {
      String t = a;
      a = b;
      b = t;
    }
    if (a == null) {
      if (b == null) {
        return INT_DIGITS.charAt(INT_DIGITS.length() / 2) + "" + DIGITS.charAt(0);
      }
      String ib = integerPart(b);
      String fb = b.substring(ib.length());
      if (ib.equals(SMALLEST_INTEGER)) {
        return ib + midpoint("", fb);
      }
      if (ib.compareTo(b) < 0) {
        return ib;
      }
      String res = decrementInteger(ib);
      if (res == null) {
        throw new IllegalArgumentException("cannot decrement any more");
      }
      return res;
    }
    if (b == null) {
      String ia = integerPart(a);
      String fa = a.substring(ia.length());
      String i = incrementInteger(ia);
      return i == null ? ia + midpoint(fa, null) : i;
    }
    String ia = integerPart(a);
    String fa = a.substring(ia.length());
    String ib = integerPart(b);
    String fb = b.substring(ib.length());
    if (ia.equals(ib)) {
      return ia + midpoint(fa, fb);
    }
    String i = incrementInteger(ia);
    if (i == null) {
      throw new IllegalArgumentException("cannot increment any more");
    }
    if (i.compareTo(b) < 0) {
      return i;
    }
    return ia + midpoint(fa, null);
  }

  public static List<String> nKeysBetween(String a, String b, int n) {
    if (n == 0) {
      return new ArrayList<>();
    }
    if (n == 1) {
      return new ArrayList<>(List.of(keyBetween(a, b)));
    }
    if (b == null) {
      String c = keyBetween(a, null);
      List<String> result = new ArrayList<>(List.of(c));
      for (int i = 0; i < n - 1; i++) {
        c = keyBetween(c, null);
        result.add(c);
      }
      return result;
    }
    if (a == null) {
      String c = keyBetween(null, b);
      List<String> result = new ArrayList<>(List.of(c));
      for (int i = 0; i < n - 1; i++) {
        c = keyBetween(null, c);
        result.add(c);
      }
      Collections.reverse(result);
      return result;
    }
    int mid = n / 2;
    String c = keyBetween(a, b);
    List<String> result = new ArrayList<>(nKeysBetween(a, c, mid));
    result.add(c);
    result.addAll(nKeysBetween(c, b, n - mid - 1));
    return result;
  }
}
