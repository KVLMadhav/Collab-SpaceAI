package com.collabspace.observability;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Supplier;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/**
 * Day 7: gauges that read shared database state when Prometheus scrapes (no bookkeeping on the hot path). Every API
 * instance reports the same values, so alert rules use {@code max()}, not {@code sum()}. Each value is cached for
 * 10 s so frequent scrapes or several scrapers cost at most one query per value per 10 s. A failed query reports NaN.
 */
@Component
public class DatabaseGauges {
  private static final long TTL_MS = 10_000;

  private record Cached(long at, Number value) {}

  private final Map<String, Cached> cache = new ConcurrentHashMap<>();

  public DatabaseGauges(Metrics metrics, JdbcTemplate db) {
    metrics.gauge("csa.outbox.dead.letters", "Outbox events that failed permanently after all retries", null,
        cached("dead", () -> db.queryForObject("SELECT count(*) FROM outbox_events WHERE status = 'failed'", Long.class)));
    metrics.gauge("csa.outbox.pending", "Outbox events waiting for delivery (pending or processing)", null,
        cached("pending", () -> db.queryForObject("SELECT count(*) FROM outbox_events WHERE status IN ('pending', 'processing')", Long.class)));
    // Same definition as the indexer's work list: active sheets whose index is missing or older than the content.
    metrics.gauge("csa.ai.index.lag.sheets", "Active sheets whose search index is older than their content (capped at 1000)", null,
        cached("indexlag", () -> db.queryForObject("""
            SELECT count(*) FROM (
              SELECT 1 FROM sheets s JOIN sheet_contents c ON c.sheet_id = s.id AND c.workspace_id = s.workspace_id
                LEFT JOIN ai_index_state x ON x.sheet_id = s.id
               WHERE s.status = 'ACTIVE' AND (x.sheet_id IS NULL OR x.content_version < c.version)
               LIMIT 1000) t""", Long.class)));
  }

  private Supplier<Number> cached(String key, Supplier<Number> read) {
    return () -> {
      long now = System.currentTimeMillis();
      Cached c = cache.get(key);
      if (c != null && now - c.at() < TTL_MS) return c.value();
      Number v;
      try {
        v = read.get();
      } catch (RuntimeException e) {
        v = Double.NaN;
      }
      cache.put(key, new Cached(now, v));
      return v;
    };
  }
}
