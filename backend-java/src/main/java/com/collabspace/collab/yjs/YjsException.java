package com.collabspace.collab.yjs;

/** Thrown when an update, state vector or other binary message is malformed or unsupported. */
public final class YjsException extends RuntimeException {
  public YjsException(String message) {
    super(message);
  }
}
