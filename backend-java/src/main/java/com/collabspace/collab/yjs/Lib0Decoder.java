package com.collabspace.collab.yjs;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.MissingNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;

/** Byte-compatible subset of lib0/decoding.js. Every read is bounds checked. */
public final class Lib0Decoder {
  static final long MAX_SAFE_INTEGER = 9007199254740991L;
  private static final int MAX_ANY_DEPTH = 64;
  private static final JsonNodeFactory F = JsonNodeFactory.instance;
  private final byte[] buf;
  private int pos;

  public Lib0Decoder(byte[] buf) {
    this.buf = buf;
  }

  public boolean hasContent() {
    return pos < buf.length;
  }

  public int remaining() {
    return buf.length - pos;
  }

  public int readUint8() {
    if (pos >= buf.length) {
      throw new YjsException("unexpected end of message");
    }
    return buf[pos++] & 0xff;
  }

  public long readVarUint() {
    long num = 0;
    int shift = 0;
    while (true) {
      int r = readUint8();
      num |= (long) (r & 0x7f) << shift;
      if (r < 0x80) {
        if (num > MAX_SAFE_INTEGER || num < 0) {
          throw new YjsException("integer out of range");
        }
        return num;
      }
      shift += 7;
      if (shift > 53) {
        throw new YjsException("integer out of range");
      }
    }
  }

  /** Reads a varuint that must fit a non-negative int (lengths and counts). */
  public int readLength() {
    long n = readVarUint();
    if (n > Integer.MAX_VALUE) {
      throw new YjsException("length out of range");
    }
    return (int) n;
  }

  public long readVarInt() {
    int r = readUint8();
    long num = r & 0x3f;
    int shift = 6;
    boolean negative = (r & 0x40) != 0;
    while ((r & 0x80) != 0) {
      r = readUint8();
      num |= (long) (r & 0x7f) << shift;
      shift += 7;
      if (shift > 60) {
        throw new YjsException("integer out of range");
      }
    }
    if (num > MAX_SAFE_INTEGER) {
      throw new YjsException("integer out of range");
    }
    return negative ? -num : num;
  }

  public byte[] readBytes(int n) {
    if (n < 0 || n > remaining()) {
      throw new YjsException("unexpected end of message");
    }
    byte[] out = new byte[n];
    System.arraycopy(buf, pos, out, 0, n);
    pos += n;
    return out;
  }

  public byte[] readVarUint8Array() {
    return readBytes(readLength());
  }

  public String readVarString() {
    return new String(readVarUint8Array(), StandardCharsets.UTF_8);
  }

  private long readLongBE(int bytes) {
    long v = 0;
    for (int i = 0; i < bytes; i++) {
      v = (v << 8) | readUint8();
    }
    return v;
  }

  public JsonNode readAny() {
    return readAny(0);
  }

  private JsonNode readAny(int depth) {
    if (depth > MAX_ANY_DEPTH) {
      throw new YjsException("value nested too deeply");
    }
    int tag = readUint8();
    switch (tag) {
      case 127:
        return MissingNode.getInstance();
      case 126:
        return F.nullNode();
      case 125:
        return F.numberNode(readVarInt());
      case 124:
        return number(Float.intBitsToFloat((int) readLongBE(4)));
      case 123:
        return number(Double.longBitsToDouble(readLongBE(8)));
      case 122:
        return F.numberNode(BigInteger.valueOf(readLongBE(8)));
      case 121:
        return F.booleanNode(false);
      case 120:
        return F.booleanNode(true);
      case 119:
        return F.textNode(readVarString());
      case 118: {
        int n = readLength();
        ObjectNode o = F.objectNode();
        for (int i = 0; i < n; i++) {
          String key = readVarString();
          o.set(key, readAny(depth + 1));
        }
        return o;
      }
      case 117: {
        int n = readLength();
        if (n > remaining()) {
          throw new YjsException("unexpected end of message");
        }
        ArrayNode a = F.arrayNode();
        for (int i = 0; i < n; i++) {
          a.add(readAny(depth + 1));
        }
        return a;
      }
      case 116:
        return F.binaryNode(readVarUint8Array());
      default:
        throw new YjsException("unknown value tag " + tag);
    }
  }

  /** JS has one number type: integral values come back as integers so JSON output matches. */
  static JsonNode number(double d) {
    if (d == Math.rint(d) && Math.abs(d) <= MAX_SAFE_INTEGER && !(d == 0 && 1 / d < 0)) {
      return F.numberNode((long) d);
    }
    return F.numberNode(d);
  }
}
