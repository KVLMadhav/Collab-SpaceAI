package com.collabspace.collab.yjs;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.Arrays;
import java.util.Iterator;
import java.util.Map;

/** Byte-compatible subset of lib0/encoding.js. */
public final class Lib0Encoder {
  private static final double BITS31 = 0x7fffffff;
  private byte[] buf = new byte[64];
  private int len;

  private void ensure(int n) {
    if (len + n > buf.length) {
      buf = Arrays.copyOf(buf, Math.max(buf.length * 2, len + n));
    }
  }

  public void writeUint8(int b) {
    ensure(1);
    buf[len++] = (byte) b;
  }

  public void writeVarUint(long num) {
    if (num < 0) {
      throw new IllegalArgumentException("negative varuint");
    }
    while (num > 127) {
      writeUint8((int) (0x80 | (num & 0x7f)));
      num >>>= 7;
    }
    writeUint8((int) num);
  }

  public void writeVarInt(long num) {
    boolean negative = num < 0;
    if (negative) {
      num = -num;
    }
    writeUint8((int) ((num > 63 ? 0x80 : 0) | (negative ? 0x40 : 0) | (num & 0x3f)));
    num >>>= 6;
    while (num > 0) {
      writeUint8((int) ((num > 127 ? 0x80 : 0) | (num & 0x7f)));
      num >>>= 7;
    }
  }

  public void writeBytes(byte[] bytes) {
    ensure(bytes.length);
    System.arraycopy(bytes, 0, buf, len, bytes.length);
    len += bytes.length;
  }

  public void writeVarUint8Array(byte[] bytes) {
    writeVarUint(bytes.length);
    writeBytes(bytes);
  }

  public void writeVarString(String s) {
    writeVarUint8Array(utf8(s));
  }

  /** UTF-8 like TextEncoder: a lone surrogate becomes U+FFFD. */
  static byte[] utf8(String s) {
    byte[] out = new byte[s.length() * 3];
    int n = 0;
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      int cp;
      if (Character.isHighSurrogate(c) && i + 1 < s.length() && Character.isLowSurrogate(s.charAt(i + 1))) {
        cp = Character.toCodePoint(c, s.charAt(++i));
      } else if (Character.isSurrogate(c)) {
        cp = 0xfffd;
      } else {
        cp = c;
      }
      if (cp < 0x80) {
        out[n++] = (byte) cp;
      } else if (cp < 0x800) {
        out[n++] = (byte) (0xc0 | (cp >> 6));
        out[n++] = (byte) (0x80 | (cp & 0x3f));
      } else if (cp < 0x10000) {
        out[n++] = (byte) (0xe0 | (cp >> 12));
        out[n++] = (byte) (0x80 | ((cp >> 6) & 0x3f));
        out[n++] = (byte) (0x80 | (cp & 0x3f));
      } else {
        out[n++] = (byte) (0xf0 | (cp >> 18));
        out[n++] = (byte) (0x80 | ((cp >> 12) & 0x3f));
        out[n++] = (byte) (0x80 | ((cp >> 6) & 0x3f));
        out[n++] = (byte) (0x80 | (cp & 0x3f));
      }
    }
    return Arrays.copyOf(out, n);
  }

  private void writeLongBE(long v, int bytes) {
    for (int i = bytes - 1; i >= 0; i--) {
      writeUint8((int) (v >>> (8 * i)));
    }
  }

  /** lib0 writeAny for JSON-like values; a MissingNode stands for JS undefined. */
  public void writeAny(JsonNode v) {
    if (v == null || v.isNull()) {
      writeUint8(126);
    } else if (v.isMissingNode()) {
      writeUint8(127);
    } else if (v.isBoolean()) {
      writeUint8(v.booleanValue() ? 120 : 121);
    } else if (v.isTextual()) {
      writeUint8(119);
      writeVarString(v.textValue());
    } else if (v.isBigInteger()) {
      writeUint8(122);
      writeLongBE(v.bigIntegerValue().longValue(), 8);
    } else if (v.isNumber()) {
      double d = v.doubleValue();
      if (d == Math.rint(d) && !Double.isInfinite(d) && Math.abs(d) <= BITS31) {
        writeUint8(125);
        writeVarInt((long) d);
      } else if ((double) (float) d == d) {
        writeUint8(124);
        writeLongBE(Float.floatToRawIntBits((float) d) & 0xffffffffL, 4);
      } else {
        writeUint8(123);
        writeLongBE(Double.doubleToRawLongBits(d), 8);
      }
    } else if (v.isBinary()) {
      writeUint8(116);
      try {
        writeVarUint8Array(v.binaryValue());
      } catch (java.io.IOException e) {
        throw new IllegalStateException(e);
      }
    } else if (v.isArray()) {
      writeUint8(117);
      writeVarUint(v.size());
      for (JsonNode item : v) {
        writeAny(item);
      }
    } else if (v.isObject()) {
      writeUint8(118);
      writeVarUint(v.size());
      for (Iterator<Map.Entry<String, JsonNode>> it = v.fields(); it.hasNext(); ) {
        Map.Entry<String, JsonNode> e = it.next();
        writeVarString(e.getKey());
        writeAny(e.getValue());
      }
    } else {
      writeUint8(127);
    }
  }

  public int length() {
    return len;
  }

  public byte[] toByteArray() {
    return Arrays.copyOf(buf, len);
  }
}
