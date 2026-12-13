package com.collabspace.collab.yjs;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.MissingNode;
import com.fasterxml.jackson.databind.node.TextNode;
import java.util.ArrayList;
import java.util.List;

/**
 * Item content (yjs/src/structs/Content*.js). Supported refs: 1 Deleted, 2 JSON, 3 Binary, 4 String,
 * 7 Type, 8 Any. Embed (5), Format (6) and Doc (9) are rejected: the sheet document model never uses
 * them, and the web client never sends them.
 */
abstract class Content {
  abstract int getLength();

  abstract boolean isCountable();

  abstract int getRef();

  /** Splits at offset, keeping [0, offset) here and returning the rest. */
  abstract Content splice(int offset);

  boolean mergeWith(Content right) {
    return false;
  }

  void integrate(Transaction transaction, Item item) {}

  void delete(Transaction transaction) {}

  void gc(StructStore store) {}

  abstract void write(Lib0Encoder encoder, int offset);

  /** The values of this content, as typeMapGet sees them. */
  Object valueAt(int index) {
    return null;
  }

  static Content read(Lib0Decoder decoder, int ref, YDoc doc) {
    switch (ref) {
      case 1:
        return new Deleted(decoder.readLength());
      case 2: {
        int n = decoder.readLength();
        List<JsonNode> values = new ArrayList<>();
        for (int i = 0; i < n; i++) {
          String s = decoder.readVarString();
          values.add("undefined".equals(s) ? MissingNode.getInstance() : Json.parse(s));
        }
        return new JsonContent(values);
      }
      case 3:
        return new Binary(decoder.readVarUint8Array());
      case 4:
        return new Str(decoder.readVarString());
      case 7: {
        long typeRef = decoder.readVarUint();
        String name = null;
        if (typeRef == YType.XML_ELEMENT || typeRef == YType.XML_HOOK) {
          name = decoder.readVarString();
        } else if (typeRef > YType.XML_TEXT) {
          throw new YjsException("unsupported type ref " + typeRef);
        }
        return new Type(new YType((int) typeRef, name));
      }
      case 8: {
        int n = decoder.readLength();
        if (n > decoder.remaining()) {
          throw new YjsException("unexpected end of message");
        }
        List<JsonNode> values = new ArrayList<>(n);
        for (int i = 0; i < n; i++) {
          values.add(decoder.readAny());
        }
        return new Any(values);
      }
      default:
        throw new YjsException("unsupported content type " + ref);
    }
  }

  static final class Deleted extends Content {
    int len;

    Deleted(int len) {
      this.len = len;
    }

    @Override
    int getLength() {
      return len;
    }

    @Override
    boolean isCountable() {
      return false;
    }

    @Override
    int getRef() {
      return 1;
    }

    @Override
    Content splice(int offset) {
      Deleted right = new Deleted(len - offset);
      len = offset;
      return right;
    }

    @Override
    boolean mergeWith(Content right) {
      len += ((Deleted) right).len;
      return true;
    }

    @Override
    void integrate(Transaction transaction, Item item) {
      transaction.deleteSet.add(item.id.client(), item.id.clock(), len);
      item.deleted = true;
    }

    @Override
    void write(Lib0Encoder encoder, int offset) {
      encoder.writeVarUint(len - offset);
    }
  }

  static final class Str extends Content {
    String str;

    Str(String str) {
      this.str = str;
    }

    @Override
    int getLength() {
      return str.length();
    }

    @Override
    boolean isCountable() {
      return true;
    }

    @Override
    int getRef() {
      return 4;
    }

    @Override
    Content splice(int offset) {
      Str right = new Str(str.substring(offset));
      str = str.substring(0, offset);
      // Never split a surrogate pair: replace both halves like yjs does.
      if (offset > 0 && Character.isHighSurrogate(str.charAt(offset - 1))) {
        str = str.substring(0, offset - 1) + '�';
        right.str = '�' + right.str.substring(1);
      }
      return right;
    }

    @Override
    boolean mergeWith(Content right) {
      str = str + ((Str) right).str;
      return true;
    }

    @Override
    void write(Lib0Encoder encoder, int offset) {
      encoder.writeVarString(offset == 0 ? str : str.substring(offset));
    }

    @Override
    Object valueAt(int index) {
      return TextNode.valueOf(String.valueOf(str.charAt(index)));
    }
  }

  static final class Any extends Content {
    List<JsonNode> values;

    Any(List<JsonNode> values) {
      this.values = values;
    }

    @Override
    int getLength() {
      return values.size();
    }

    @Override
    boolean isCountable() {
      return true;
    }

    @Override
    int getRef() {
      return 8;
    }

    @Override
    Content splice(int offset) {
      Any right = new Any(new ArrayList<>(values.subList(offset, values.size())));
      values = new ArrayList<>(values.subList(0, offset));
      return right;
    }

    @Override
    boolean mergeWith(Content right) {
      List<JsonNode> merged = new ArrayList<>(values);
      merged.addAll(((Any) right).values);
      values = merged;
      return true;
    }

    @Override
    void write(Lib0Encoder encoder, int offset) {
      encoder.writeVarUint(values.size() - offset);
      for (int i = offset; i < values.size(); i++) {
        encoder.writeAny(values.get(i));
      }
    }

    @Override
    Object valueAt(int index) {
      return values.get(index);
    }
  }

  static final class JsonContent extends Content {
    List<JsonNode> values;

    JsonContent(List<JsonNode> values) {
      this.values = values;
    }

    @Override
    int getLength() {
      return values.size();
    }

    @Override
    boolean isCountable() {
      return true;
    }

    @Override
    int getRef() {
      return 2;
    }

    @Override
    Content splice(int offset) {
      JsonContent right = new JsonContent(new ArrayList<>(values.subList(offset, values.size())));
      values = new ArrayList<>(values.subList(0, offset));
      return right;
    }

    @Override
    boolean mergeWith(Content right) {
      List<JsonNode> merged = new ArrayList<>(values);
      merged.addAll(((JsonContent) right).values);
      values = merged;
      return true;
    }

    @Override
    void write(Lib0Encoder encoder, int offset) {
      encoder.writeVarUint(values.size() - offset);
      for (int i = offset; i < values.size(); i++) {
        JsonNode v = values.get(i);
        encoder.writeVarString(v.isMissingNode() ? "undefined" : Json.stringify(v));
      }
    }

    @Override
    Object valueAt(int index) {
      return values.get(index);
    }
  }

  static final class Binary extends Content {
    final byte[] bytes;

    Binary(byte[] bytes) {
      this.bytes = bytes;
    }

    @Override
    int getLength() {
      return 1;
    }

    @Override
    boolean isCountable() {
      return true;
    }

    @Override
    int getRef() {
      return 3;
    }

    @Override
    Content splice(int offset) {
      throw new IllegalStateException("binary content cannot be split");
    }

    @Override
    void write(Lib0Encoder encoder, int offset) {
      encoder.writeVarUint8Array(bytes);
    }

    @Override
    Object valueAt(int index) {
      return bytes;
    }
  }

  static final class Type extends Content {
    final YType type;

    Type(YType type) {
      this.type = type;
    }

    @Override
    int getLength() {
      return 1;
    }

    @Override
    boolean isCountable() {
      return true;
    }

    @Override
    int getRef() {
      return 7;
    }

    @Override
    Content splice(int offset) {
      throw new IllegalStateException("type content cannot be split");
    }

    @Override
    void integrate(Transaction transaction, Item item) {
      type.doc = transaction.doc;
      type.item = item;
    }

    @Override
    void delete(Transaction transaction) {
      for (Item item = type.start; item != null; item = item.right) {
        if (!item.deleted) {
          item.delete(transaction);
        } else if (item.id.clock() < transaction.beforeState.getOrDefault(item.id.client(), 0L)) {
          transaction.mergeStructs.add(item);
        }
      }
      for (Item item : type.map.values()) {
        if (!item.deleted) {
          item.delete(transaction);
        } else if (item.id.clock() < transaction.beforeState.getOrDefault(item.id.client(), 0L)) {
          transaction.mergeStructs.add(item);
        }
      }
    }

    @Override
    void gc(StructStore store) {
      for (Item item = type.start; item != null; item = item.right) {
        item.gc(store, true);
      }
      type.start = null;
      for (Item last : type.map.values()) {
        for (Item item = last; item != null; item = item.left) {
          item.gc(store, true);
        }
      }
      type.map.clear();
    }

    @Override
    void write(Lib0Encoder encoder, int offset) {
      encoder.writeVarUint(type.typeRef);
      if (type.typeRef == YType.XML_ELEMENT || type.typeRef == YType.XML_HOOK) {
        encoder.writeVarString(type.name);
      }
    }

    @Override
    Object valueAt(int index) {
      return type;
    }
  }
}
