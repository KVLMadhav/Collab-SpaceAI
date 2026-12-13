package com.collabspace.collab.yjs;

/** Base of GC, Skip and Item structs (yjs/src/structs/AbstractStruct.js). */
abstract class AbstractStruct {
  ID id;
  int length;

  AbstractStruct(ID id, int length) {
    this.id = id;
    this.length = length;
  }

  abstract boolean deleted();

  abstract boolean mergeWith(AbstractStruct right);

  abstract void write(Lib0Encoder encoder, int offset);

  abstract void integrate(Transaction transaction, int offset);

  /** Returns the client whose update is missing, or -1 when every dependency is present. */
  long getMissing(Transaction transaction, StructStore store) {
    return -1;
  }

  ID lastId() {
    return new ID(id.client(), id.clock() + length - 1);
  }
}
