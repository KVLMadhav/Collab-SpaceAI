package com.collabspace.common;

import java.util.UUID;
import org.springframework.stereotype.Component;

/**
 * Signals that someone's access may have changed (role change, removal, logout, sheet archived or
 * deleted). Services call {@link #notify}; the collaboration hub listens and rechecks the open
 * connections that match. Kept separate from the hub so services do not depend on it.
 *
 * <p>{@code workspaceId} "*" matches every workspace (logout). Null fields match everything.
 */
@Component
public class AuthChanges {
  public record Event(String workspaceId, UUID userId, UUID sessionId, UUID sheetId) {
    public static Event member(UUID workspaceId, UUID userId) {
      return new Event(workspaceId.toString(), userId, null, null);
    }

    public static Event sheet(UUID workspaceId, UUID sheetId) {
      return new Event(workspaceId.toString(), null, null, sheetId);
    }

    public static Event session(UUID sessionId) {
      return new Event("*", null, sessionId, null);
    }
  }

  public interface Listener {
    void onAuthChange(Event ev);
  }

  private volatile Listener listener = ev -> {};

  public void setListener(Listener l) {
    this.listener = l;
  }

  /** Runs after the surrounding transaction commits (rechecks must see the new state), else now. */
  public void notify(Event ev) {
    if (org.springframework.transaction.support.TransactionSynchronizationManager.isSynchronizationActive()) {
      org.springframework.transaction.support.TransactionSynchronizationManager.registerSynchronization(
          new org.springframework.transaction.support.TransactionSynchronization() {
            @Override
            public void afterCommit() {
              fire(ev);
            }
          });
      return;
    }
    fire(ev);
  }

  private void fire(Event ev) {
    try {
      listener.onAuthChange(ev);
    } catch (RuntimeException ignored) {
      // Best effort: the periodic recheck catches anything missed here.
    }
  }
}
