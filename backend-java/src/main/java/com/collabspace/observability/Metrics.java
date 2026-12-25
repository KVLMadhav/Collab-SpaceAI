package com.collabspace.observability;

import java.time.Duration;
import java.util.function.Supplier;

import org.springframework.stereotype.Component;

import io.micrometer.core.instrument.Counter;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;

/**
 * Day 7: the application metrics on the critical paths, exported in Prometheus format at {@code GET /metrics}
 * (see {@link MetricsController}). Micrometer names map to Prometheus names: {@code csa.http.requests} becomes
 * {@code csa_http_requests_total}, a timer {@code csa.http.request.duration} becomes
 * {@code csa_http_request_duration_seconds_*}.
 *
 * <p>Cardinality rule: tag values only come from small fixed sets (HTTP method, route TEMPLATE, status class,
 * error code, close reason, job result). Never a user, workspace, sheet, task, request id or e-mail
 * ({@code MetricsTest} checks the scrape output after real traffic).
 */
@Component
public class Metrics {
  private static final Duration[] HTTP_BUCKETS = seconds(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5);
  private static final Duration[] EDIT_BUCKETS = seconds(0.01, 0.025, 0.05, 0.1, 0.15, 0.2, 0.3, 0.5, 1, 2.5, 5, 30);
  private static final Duration[] DELAY_BUCKETS = seconds(0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 300);
  private static final Duration[] AI_BUCKETS = seconds(0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 60);

  private final MeterRegistry registry;
  private final Counter collabOpened;
  private final Counter collabUpdates;
  private final Counter collabPersistFailures;
  private final Timer collabEditSaved;

  public Metrics(MeterRegistry registry) {
    this.registry = registry;
    this.collabOpened = Counter.builder("csa.collab.connections.opened").description("WebSocket connections that reached welcome")
        .register(registry);
    this.collabUpdates = Counter.builder("csa.collab.updates").description("Document updates applied from clients").register(registry);
    this.collabPersistFailures = Counter.builder("csa.collab.persist.failures")
        .description("Failed writes of the CRDT update log (retried)").register(registry);
    this.collabEditSaved = Timer.builder("csa.collab.edit.save.duration")
        .description("Time from a live edit reaching this instance to its commit in PostgreSQL, when it is acknowledged as saved")
        .serviceLevelObjectives(EDIT_BUCKETS).register(registry);
    // Series the alert rules read start at zero, so a rule sees "no failures yet" instead of "no data".
    collabSnapshotCounter("validation");
    collabSnapshotCounter("error");
    for (String r : new String[] {"bad_message", "read_only", "rate_limited"}) collabUpdateErrorCounter(r);
    for (String r : new String[] {"done", "retry", "dead"}) outboxCounter(r);
    for (String r : new String[] {"indexed", "skipped", "failed"}) indexCounter(r);
    delayTimer();
  }

  private static Duration[] seconds(double... s) {
    Duration[] out = new Duration[s.length];
    for (int i = 0; i < s.length; i++) out[i] = Duration.ofNanos((long) (s[i] * 1e9));
    return out;
  }

  public MeterRegistry registry() {
    return registry;
  }

  // ------------------------------------------------------------------------------------------ HTTP

  public void httpRequest(String method, String route, int status, long nanos) {
    String cls = (status / 100) + "xx";
    Counter.builder("csa.http.requests").description("HTTP requests by method, route template and status class")
        .tags("method", method, "route", route, "status", cls).register(registry).increment();
    Timer.builder("csa.http.request.duration").description("HTTP request duration by method and route template")
        .tags("method", method, "route", route).serviceLevelObjectives(HTTP_BUCKETS).register(registry)
        .record(Duration.ofNanos(nanos));
  }

  /** Every structured API error by its stable code (UNAUTHENTICATED, FORBIDDEN, NOT_FOUND, RATE_LIMITED, ...). */
  public void apiError(String code) {
    Counter.builder("csa.api.errors")
        .description("Structured API errors by error code; authorization denials are UNAUTHENTICATED, FORBIDDEN and NOT_FOUND")
        .tag("code", code).register(registry).increment();
  }

  // -------------------------------------------------------------------------------- collaboration

  public void collabOpened() {
    collabOpened.increment();
  }

  public void collabRejected(String reason) {
    Counter.builder("csa.collab.connection.rejections").description("WebSocket connections refused during setup, by reason")
        .tag("reason", reason).register(registry).increment();
  }

  public void collabClosed(int code) {
    Counter.builder("csa.collab.connection.closes").description("WebSocket closes by close reason")
        .tag("code", closeReason(code)).register(registry).increment();
  }

  public void collabUpdate() {
    collabUpdates.increment();
  }

  /** {@code reason}: bad_message, read_only or rate_limited. */
  public void collabUpdateError(String reason) {
    collabUpdateErrorCounter(reason).increment();
  }

  private Counter collabUpdateErrorCounter(String reason) {
    return Counter.builder("csa.collab.update.errors")
        .description("Client messages that were refused (bad message, read only, rate limited)").tag("reason", reason).register(registry);
  }

  public void collabEditSaved(long millis) {
    collabEditSaved.record(Duration.ofMillis(Math.max(0, millis)));
  }

  public void collabPersistFailure() {
    collabPersistFailures.increment();
  }

  /** {@code kind}: validation (content refused, nothing to retry) or error (dependency failure, retried). */
  private Counter collabSnapshotCounter(String kind) {
    return Counter.builder("csa.collab.snapshot.failures")
        .description("Head snapshots that failed: validation (stored content would be invalid) or error (retried)").tag("kind", kind)
        .register(registry);
  }

  public void collabSnapshotFailure(String kind) {
    collabSnapshotCounter(kind).increment();
  }

  /** Stable, low-cardinality names for WebSocket close codes (see packages/shared/src/collab/protocol.js). */
  public static String closeReason(int code) {
    return switch (code) {
      case 1000 -> "normal";
      case 1001 -> "going_away";
      case 1006 -> "abnormal";
      case 1009 -> "too_large";
      case 1011 -> "server_error";
      case 4400 -> "protocol_mismatch";
      case 4401 -> "unauthenticated";
      case 4403 -> "access_revoked";
      case 4404 -> "not_found";
      case 4408 -> "timeout";
      case 4409 -> "epoch_changed";
      case 4422 -> "bad_message";
      case 4429 -> "rate_limited";
      case 4430 -> "too_many_connections";
      default -> "other";
    };
  }

  // ----------------------------------------------------------------------------------- background

  /** {@code result}: done, retry or dead. */
  public void outboxJob(String result) {
    outboxCounter(result).increment();
  }

  private Counter outboxCounter(String result) {
    return Counter.builder("csa.outbox.jobs").description("Outbox events processed by result (done, retry, dead)").tag("result", result)
        .register(registry);
  }

  public void notificationDelay(Duration delay) {
    delayTimer().record(delay.isNegative() ? Duration.ZERO : delay);
  }

  private Timer delayTimer() {
    return Timer.builder("csa.notification.delay").description("Time from the business change (outbox event created) to the stored notification")
        .serviceLevelObjectives(DELAY_BUCKETS).register(registry);
  }

  /** {@code result}: indexed, skipped or failed. */
  public void indexRun(String result) {
    indexCounter(result).increment();
  }

  private Counter indexCounter(String result) {
    return Counter.builder("csa.ai.index.runs").description("Sheet (re)index attempts by result").tag("result", result).register(registry);
  }

  public void aiRequest(String kind, String result, long nanos) {
    Counter.builder("csa.ai.requests").description("Assistant requests by kind and result").tags("kind", kind, "result", result)
        .register(registry).increment();
    Timer.builder("csa.ai.request.duration").description("Assistant request duration by kind (retrieval and model)").tag("kind", kind)
        .serviceLevelObjectives(AI_BUCKETS).register(registry).record(Duration.ofNanos(nanos));
  }

  // ---------------------------------------------------------------------------------------- gauges

  /** A gauge read when Prometheus scrapes. A failing read reports NaN instead of failing the scrape. */
  public void gauge(String name, String description, String baseUnit, Supplier<Number> read) {
    Gauge.builder(name, () -> {
      try {
        Number n = read.get();
        return n == null ? Double.NaN : n.doubleValue();
      } catch (RuntimeException e) {
        return Double.NaN;
      }
    }).description(description).baseUnit(baseUnit).strongReference(true).register(registry);
  }
}
