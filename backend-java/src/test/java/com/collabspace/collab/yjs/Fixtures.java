package com.collabspace.collab.yjs;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.fasterxml.jackson.databind.node.TextNode;

final class Fixtures {
  private Fixtures() {}

  /** Like Y.Map#toJSON with sorted keys; nested texts become strings. */
  static JsonNode toJson(YType map) {
    ObjectNode o = JsonNodeFactory.instance.objectNode();
    for (String key : map.keys()) {
      Object v = map.get(key);
      if (v instanceof YType t) {
        o.set(key, t.typeRef() == YType.TEXT ? TextNode.valueOf(t.toString()) : toJson(t));
      } else if (v instanceof JsonNode n) {
        o.set(key, n);
      }
    }
    return o;
  }
}
