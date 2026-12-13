package com.collabspace.collab.yjs;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** A change to a YDoc; the doc emits one update per transaction. */
public final class Transaction {
  final YDoc doc;
  final Object origin;
  final boolean local;
  final Map<Long, Long> beforeState;
  final DeleteSet deleteSet = new DeleteSet();
  final List<AbstractStruct> mergeStructs = new ArrayList<>();

  Transaction(YDoc doc, Object origin, boolean local) {
    this.doc = doc;
    this.origin = origin;
    this.local = local;
    this.beforeState = doc.store.getStateVector();
  }

  public YDoc doc() {
    return doc;
  }

  public Object origin() {
    return origin;
  }
}
