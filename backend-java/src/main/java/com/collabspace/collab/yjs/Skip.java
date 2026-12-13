package com.collabspace.collab.yjs;

/** Placeholder for a range an update does not contain. Never stored. */
final class Skip extends AbstractStruct {
  Skip(ID id, int length) {
    super(id, length);
  }

  @Override
  boolean deleted() {
    return true;
  }

  @Override
  boolean mergeWith(AbstractStruct right) {
    if (right.getClass() != Skip.class) {
      return false;
    }
    length += right.length;
    return true;
  }

  @Override
  void integrate(Transaction transaction, int offset) {
    throw new YjsException("skip structs cannot be integrated");
  }

  @Override
  void write(Lib0Encoder encoder, int offset) {
    encoder.writeUint8(10);
    encoder.writeVarUint(length - offset);
  }
}
