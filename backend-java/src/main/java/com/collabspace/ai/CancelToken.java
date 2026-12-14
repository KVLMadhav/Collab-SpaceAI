package com.collabspace.ai;

/**
 * Caller-side cancellation for an AI request (the Java counterpart of the AbortSignal the TS routes
 * pass in). The service checks it before and while the model call runs; cancelling stops the call
 * with 499 AI_CANCELLED. HTTP requests use {@link #NONE}: a servlet request has no portable
 * "client went away" event, so a client disconnect does not cancel the call (the time limit still
 * applies).
 */
public final class CancelToken {
  public static final CancelToken NONE = new CancelToken();

  private volatile boolean cancelled;

  public void cancel() {
    if (this != NONE) cancelled = true;
  }

  public boolean isCancelled() {
    return cancelled;
  }
}
