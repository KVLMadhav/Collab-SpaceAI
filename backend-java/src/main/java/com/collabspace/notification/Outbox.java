package com.collabspace.notification;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.Map;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * Transactional outbox (port of notification/outbox.ts). {@link #enqueue} MUST run inside the
 * transaction of the business change, so the change and its event commit together or not at all.
 * The background worker turns events into notifications later.
 */
@Component
public class Outbox {
  /** Lets code that just committed an event ask the local worker to run soon (lower latency). */
  public interface Kicker {
    void kick();
  }

  private final JdbcTemplate db;
  private final ObjectMapper mapper;
  private volatile Kicker kicker = () -> {};

  public Outbox(JdbcTemplate db, ObjectMapper mapper) {
    this.db = db;
    this.mapper = mapper;
  }

  public void setKicker(Kicker k) {
    this.kicker = k;
  }

  public void kick() {
    kicker.kick();
  }

  /**
   * Insert an event. {@code idempotencyKey} names the business change; enqueueing the same key twice
   * keeps one event. The local worker is kicked after the surrounding transaction commits.
   */
  public void enqueue(String idempotencyKey, String type, UUID workspaceId, Map<String, ?> payload) {
    String json;
    try {
      json = mapper.writeValueAsString(payload);
    } catch (JsonProcessingException e) {
      throw new IllegalStateException(e);
    }
    db.update("""
        INSERT INTO outbox_events (event_type, workspace_id, payload, idempotency_key)
        VALUES (?, ?, ?::jsonb, ?) ON CONFLICT (idempotency_key) DO NOTHING""", type, workspaceId, json, idempotencyKey);
    if (TransactionSynchronizationManager.isSynchronizationActive()) {
      TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override
        public void afterCommit() {
          kick();
        }
      });
    }
  }
}
