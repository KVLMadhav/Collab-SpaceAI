package com.collabspace.collab.yjs;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/**
 * A shared type. One class serves Y.Map and Y.Text (and keeps other type refs opaque): every type has
 * a map of keyed entries and a list of items, as AbstractType does in yjs.
 */
public final class YType {
  static final int ARRAY = 0;
  public static final int MAP = 1;
  public static final int TEXT = 2;
  static final int XML_ELEMENT = 3;
  static final int XML_FRAGMENT = 4;
  static final int XML_HOOK = 5;
  static final int XML_TEXT = 6;

  final int typeRef;
  final String name;
  YDoc doc;
  Item item;
  Item start;
  final Map<String, Item> map = new HashMap<>();
  int length;
  String rootKey;

  YType(int typeRef, String name) {
    this.typeRef = typeRef;
    this.name = name;
  }

  public int typeRef() {
    return typeRef;
  }

  // ---- map ----

  /** The live value at key: a JsonNode, a YType, a byte[] or null. */
  public Object get(String key) {
    Item v = map.get(key);
    if (v == null || v.deleted) {
      return null;
    }
    return v.content.valueAt(v.length - 1);
  }

  public YType getType(String key) {
    return get(key) instanceof YType t ? t : null;
  }

  public JsonNode getJson(String key) {
    return get(key) instanceof JsonNode n ? n : null;
  }

  public boolean has(String key) {
    Item v = map.get(key);
    return v != null && !v.deleted;
  }

  /** Live keys in sorted order (deterministic iteration). */
  public List<String> keys() {
    List<String> keys = new ArrayList<>();
    new TreeMap<>(map).forEach((k, v) -> {
      if (!v.deleted) {
        keys.add(k);
      }
    });
    return keys;
  }

  public void set(Transaction tr, String key, JsonNode value) {
    mapSet(tr, key, new Content.Any(new ArrayList<>(List.of(value == null ? Json.MAPPER.nullNode() : value))));
  }

  /** Sets key to a new nested type and returns it, already integrated. */
  public YType setType(Transaction tr, String key, int typeRef) {
    YType child = new YType(typeRef, null);
    mapSet(tr, key, new Content.Type(child));
    return child;
  }

  private void mapSet(Transaction tr, String key, Content content) {
    Item left = map.get(key);
    long client = tr.doc.clientId;
    new Item(new ID(client, tr.doc.store.getState(client)), left, left == null ? null : left.lastId(), null, null, this, key, content).integrate(tr, 0);
  }

  public void delete(Transaction tr, String key) {
    Item c = map.get(key);
    if (c != null) {
      c.delete(tr);
    }
  }

  // ---- text ----

  public int length() {
    return length;
  }

  @Override
  public String toString() {
    StringBuilder sb = new StringBuilder();
    for (Item n = start; n != null; n = n.right) {
      if (!n.deleted && n.content instanceof Content.Str s) {
        sb.append(s.str);
      }
    }
    return sb.toString();
  }

  private record Pos(Item left, Item right) {}

  private Pos findPosition(Transaction tr, int index) {
    Item left = null;
    Item right = start;
    int count = index;
    while (right != null && count > 0) {
      if (!right.deleted) {
        if (count < right.length) {
          tr.doc.store.getItemCleanStart(tr, new ID(right.id.client(), right.id.clock() + count));
        }
        count -= right.length;
      }
      left = right;
      right = right.right;
    }
    return new Pos(left, right);
  }

  public void insert(Transaction tr, int index, String text) {
    if (text.isEmpty()) {
      return;
    }
    if (index < 0 || index > length) {
      throw new IndexOutOfBoundsException("text index " + index);
    }
    Pos pos = findPosition(tr, index);
    Item left = pos.left;
    Item right = pos.right;
    // Skip deleted items to the right, as minimizeAttributeChanges does without formatting.
    while (right != null && right.deleted) {
      left = right;
      right = right.right;
    }
    long client = tr.doc.clientId;
    new Item(new ID(client, tr.doc.store.getState(client)), left, left == null ? null : left.lastId(), right, right == null ? null : right.id, this, null, new Content.Str(text)).integrate(tr, 0);
  }

  public void deleteText(Transaction tr, int index, int len) {
    if (len <= 0) {
      return;
    }
    Pos pos = findPosition(tr, index);
    Item right = pos.right;
    int remaining = len;
    while (remaining > 0 && right != null) {
      if (!right.deleted && right.countable()) {
        if (remaining < right.length) {
          tr.doc.store.getItemCleanStart(tr, new ID(right.id.client(), right.id.clock() + remaining));
        }
        remaining -= right.length;
        right.delete(tr);
      }
      right = right.right;
    }
  }
}
