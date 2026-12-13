package com.collabspace.collab.yjs;

/** A garbage-collected range of structs. */
final class GC extends AbstractStruct {
  GC(ID id, int length) {
    super(id, length);
  }

  @Override
  boolean deleted() {
    return true;
  }

  @Override
  boolean mergeWith(AbstractStruct right) {
    if (right.getClass() != GC.class) {
      return false;
    }
    length += right.length;
    return true;
  }

  @Override
  void integrate(Transaction transaction, int offset) {
    if (offset > 0) {
      id = new ID(id.client(), id.clock() + offset);
      length -= offset;
    }
    transaction.doc.store.addStruct(this);
  }

  @Override
  void write(Lib0Encoder encoder, int offset) {
    encoder.writeUint8(0);
    encoder.writeVarUint(length - offset);
  }
}
