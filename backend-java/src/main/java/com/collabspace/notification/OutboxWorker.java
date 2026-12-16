package com.collabspace.notification;

import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.DoubleSupplier;
import java.util.function.Supplier;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

import com.collabspace.common.ApiException;
import com.collabspace.discussion.CommentBodies;
import com.collabspace.workspace.Policy;
import com.collabspace.workspace.Role;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import jakarta.annotation.PreDestroy;

/**
 * Background worker for the transactional outbox. 
 *
 * <p>Delivery contract:
 * <ul>
 *   <li>At-least-once: an event is claimed with a lease ({@code locked_until}). If the worker dies,
 *       the lease expires and another worker claims it again.</li>
 *   <li>Exactly-once effect: every notification carries an idempotency key derived from the event
 *       (UNIQUE (user_id, idempotency_key)), inserted in the same transaction that marks the event
 *       done, guarded by "I still hold the lease".</li>
 *   <li>Live push (Redis publish) happens after that commit; replay on reconnect covers a crash in
 *       between.</li>
 *   <li>Failures retry with exponential backoff and jitter; after {@code max_attempts} the event is
 *       parked as {@code failed} with its last error.</li>
 * </ul>
 * Time comes from a settable clock so tests control retry timing without sleeping.
 */
@Component
public class OutboxWorker {
  private static final Logger log = LoggerFactory.getLogger(OutboxWorker.class);

  /** A notification to insert. {@code key} is unique per user. */
  public record NewNotification(UUID userId, String type, UUID workspaceId, UUID actorId, UUID sheetId, UUID threadId,
                                Map<String, Object> payload, String key) {}

  public record EventRow(String id, String type, UUID workspaceId, JsonNode payload, String idempotencyKey, int attempts, int maxAttempts,
                         Instant createdAt) {}

  public record Created(UUID userId, String id) {}

  /** Test hooks: simulate a crash at a given point. */
  public interface Hooks {
    /** Inside the delivery transaction, after notifications were inserted, before commit. */
    default void beforeCommit(String eventId) {}

    /** After commit, before the live push. */
    default void afterCommit(String eventId) {}
  }

  /** Raised when the lease was lost (another worker took the event over). Not an error to retry. */
  static final class LeaseLost extends RuntimeException {
    LeaseLost() {
      super("lease lost", null, false, false);
    }
  }

  private final JdbcTemplate db;
  private final TransactionTemplate tx;
  private final Policy policy;
  private final ObjectMapper mapper;
  private final NotifyProperties props;
  private final NotificationStreams streams;
  private final String id = "worker-" + UUID.randomUUID().toString().substring(0, 8);
  private final ExecutorService runner;
  private final ScheduledExecutorService timer;

  private final com.collabspace.observability.Metrics metrics;
  private volatile Supplier<Instant> clock = Instant::now;
  private volatile DoubleSupplier random = Math::random;
  private volatile Hooks hooks = new Hooks() {};
  private ScheduledFuture<?> poll;
  private boolean running;
  private boolean again;
  private volatile boolean stopped;

  public OutboxWorker(JdbcTemplate db, TransactionTemplate tx, Policy policy, ObjectMapper mapper, NotifyProperties props,
                      NotificationStreams streams, Outbox outbox, com.collabspace.observability.Metrics metrics) {
    this.db = db;
    this.metrics = metrics;
    this.tx = tx;
    this.policy = policy;
    this.mapper = mapper;
    this.props = props;
    this.streams = streams;
    this.runner = Executors.newSingleThreadExecutor(r -> daemon(r, "outbox-worker"));
    this.timer = Executors.newSingleThreadScheduledExecutor(r -> daemon(r, "outbox-poll"));
    if (props.outboxWorkerEnabled()) outbox.setKicker(this::kick);
  }

  private static Thread daemon(Runnable r, String name) {
    Thread t = new Thread(r, name);
    t.setDaemon(true);
    return t;
  }

  public String id() {
    return id;
  }

  public void setClock(Supplier<Instant> clock) {
    this.clock = clock;
  }

  public void setRandom(DoubleSupplier random) {
    this.random = random;
  }

  public void setHooks(Hooks hooks) {
    this.hooks = hooks == null ? new Hooks() {} : hooks;
  }

  private OffsetDateTime now() {
    return OffsetDateTime.ofInstant(clock.get(), ZoneOffset.UTC);
  }

  /** base * 2^(attempt-1), capped, times (0.5 + 0.5 * random). */
  public static long backoffMs(int attempt, long base, long max, double random) {
    double raw = Math.min((double) max, base * Math.pow(2, Math.max(0, attempt - 1)));
    return Math.round(raw * (0.5 + 0.5 * Math.min(1, Math.max(0, random))));
  }

  // ------------------------------------------------------------------------------- claim/deliver

  /** Claim due events (pending and due, or processing with an expired lease). */
  public List<EventRow> claim() {
    List<EventRow> rows = new ArrayList<>(db.query("""
        UPDATE outbox_events SET status = 'processing', attempts = attempts + 1, locked_by = ?,
               locked_until = ?::timestamptz + (?::int * interval '1 millisecond')
         WHERE id IN (
           SELECT id FROM outbox_events
            WHERE (status = 'pending' AND next_attempt_at <= ?) OR (status = 'processing' AND locked_until <= ?)
            ORDER BY id LIMIT ? FOR UPDATE SKIP LOCKED)
         RETURNING id::text AS id, event_type, workspace_id, payload::text AS payload, idempotency_key, attempts, max_attempts, created_at""",
        (rs, n) -> new EventRow(rs.getString("id"), rs.getString("event_type"), rs.getObject("workspace_id", UUID.class),
            readJson(rs.getString("payload")), rs.getString("idempotency_key"), rs.getInt("attempts"), rs.getInt("max_attempts"),
            rs.getTimestamp("created_at").toInstant()),
        id, now(), (int) props.outboxLeaseMs(), now(), now(), 20));
    rows.sort(Comparator.comparingLong(r -> Long.parseLong(r.id())));
    return rows;
  }

  private JsonNode readJson(String s) {
    try {
      return mapper.readTree(s);
    } catch (JsonProcessingException e) {
      return mapper.createObjectNode();
    }
  }

  /** Process one claimed event. Returns the notifications created. */
  public List<Created> deliver(EventRow ev) {
    List<Created> created = tx.execute(s -> {
      int done = db.update("""
          UPDATE outbox_events SET status = 'done', processed_at = ?, locked_until = NULL, last_error = NULL
           WHERE id = ?::bigint AND locked_by = ? AND status = 'processing'""", now(), ev.id(), id);
      if (done != 1) throw new LeaseLost();
      List<Created> out = new ArrayList<>();
      for (NewNotification n : notificationsFor(ev)) {
        String json;
        try {
          json = mapper.writeValueAsString(n.payload());
        } catch (JsonProcessingException e) {
          throw new IllegalStateException(e);
        }
        List<String> ids = db.queryForList("""
            INSERT INTO notifications (user_id, workspace_id, type, actor_id, sheet_id, thread_id, payload, idempotency_key, created_at)
            VALUES (?, ?, ?::notification_type, ?, ?, ?, ?::jsonb, ?, ?)
            ON CONFLICT (user_id, idempotency_key) DO NOTHING RETURNING id::text""", String.class, n.userId(), n.workspaceId(), n.type(),
            n.actorId(), n.sheetId(), n.threadId(), json, n.key(), now());
        if (!ids.isEmpty()) out.add(new Created(n.userId(), ids.get(0)));
      }
      hooks.beforeCommit(ev.id());
      return out;
    });
    hooks.afterCommit(ev.id());
    metrics.outboxJob("done");
    // Real time, not the settable clock: this measures how long people waited.
    if (!created.isEmpty() && ev.createdAt() != null) metrics.notificationDelay(java.time.Duration.between(ev.createdAt(), Instant.now()));
    for (Created c : created) streams.publish(c.userId(), c.id());
    return created;
  }

  private void fail(EventRow ev, Throwable err) {
    String message = String.valueOf(err.getMessage() == null ? err.toString() : err.getMessage());
    if (message.length() > 500) message = message.substring(0, 499) + "…";
    boolean exhausted = ev.attempts() >= ev.maxAttempts();
    long delay = backoffMs(ev.attempts(), props.outboxBackoffBaseMs(), props.outboxBackoffMaxMs(), random.getAsDouble());
    db.update("""
        UPDATE outbox_events SET status = ?::outbox_status, locked_until = NULL, last_error = ?,
               next_attempt_at = ?::timestamptz + (?::bigint * interval '1 millisecond')
         WHERE id = ?::bigint AND locked_by = ? AND status = 'processing'""", exhausted ? "failed" : "pending", message, now(), delay,
        ev.id(), id);
    metrics.outboxJob(exhausted ? "dead" : "retry");
    if (exhausted) {
      log.error("outbox: event {} ({}) failed permanently after {} attempts", ev.id(), ev.type(), ev.attempts());
    } else {
      log.warn("outbox: delivery of event {} ({}) failed, retry in {} ms", ev.id(), ev.type(), delay);
    }
  }

  /** Claim and process one batch. Returns how many events were claimed. */
  public int runOnce() {
    List<EventRow> events = claim();
    for (EventRow ev : events) {
      try {
        deliver(ev);
      } catch (LeaseLost e) {
        // another worker owns it now
      } catch (RuntimeException e) {
        try {
          fail(ev, e);
        } catch (RuntimeException e2) {
          log.error("outbox: could not record failure of event {}", ev.id(), e2);
        }
      }
    }
    return events.size();
  }

  /** Process until nothing is due (bounded). */
  public void drain() {
    for (int i = 0; i < 50; i++) if (runOnce() == 0) return;
  }

  /** Run soon (after a business change committed an event). Coalesces concurrent calls. */
  public void kick() {
    synchronized (this) {
      if (stopped) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
    }
    runner.execute(() -> {
      try {
        runOnce();
      } catch (RuntimeException e) {
        log.error("outbox: worker round failed", e);
      } finally {
        boolean rerun;
        synchronized (this) {
          running = false;
          rerun = again;
          again = false;
        }
        if (rerun) kick();
      }
    });
  }

  @EventListener(ApplicationReadyEvent.class)
  public void start() {
    if (!props.outboxWorkerEnabled()) return;
    synchronized (this) {
      stopped = false;
      if (poll == null) poll = timer.scheduleWithFixedDelay(this::kick, 0, props.outboxPollMs(), TimeUnit.MILLISECONDS);
    }
  }

  @PreDestroy
  public void stop() {
    synchronized (this) {
      stopped = true;
      if (poll != null) poll.cancel(false);
      poll = null;
    }
    timer.shutdownNow();
    runner.shutdown();
    try {
      runner.awaitTermination(5, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
  }

  // ------------------------------------------------------------------------- event → notifications

  private static String clip(String s, int n) {
    return s.length() > n ? s.substring(0, n - 1) + "…" : s;
  }

  private String workspaceName(UUID ws) {
    if (ws == null) return null;
    List<String> rows = db.queryForList("SELECT name FROM workspaces WHERE id = ?", String.class, ws);
    return rows.isEmpty() ? null : rows.get(0);
  }

  private String sheetTitle(UUID ws, String sheetId) {
    List<String> rows = db.queryForList("SELECT title FROM sheets WHERE workspace_id = ? AND id = ?::uuid", String.class, ws, sheetId);
    return rows.isEmpty() ? null : rows.get(0);
  }

  private Map<String, String> names(List<String> ids) {
    Map<String, String> out = new HashMap<>();
    if (ids.isEmpty()) return out;
    db.query("SELECT id::text AS id, display_name FROM users WHERE id = ANY(?::uuid[])",
        (java.sql.ResultSet rs) -> {
          out.put(rs.getString("id"), rs.getString("display_name"));
        }, (Object) ids.stream().filter(i -> i.matches("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")).toArray(String[]::new));
    return out;
  }

  private boolean canRead(UUID userId, UUID workspaceId) {
    try {
      policy.authorize(userId, workspaceId, Role.Action.SHEET_READ);
      return true;
    } catch (ApiException e) {
      return false;
    }
  }

  private static UUID uuid(JsonNode n) {
    return n == null || !n.isTextual() ? null : UUID.fromString(n.asText());
  }

  /** Turn one event into notification rows. Runs inside the delivery transaction. */
  public List<NewNotification> notificationsFor(EventRow ev) {
    UUID ws = ev.workspaceId();
    JsonNode p = ev.payload();
    List<NewNotification> out = new ArrayList<>();
    switch (ev.type()) {
      case "comment.created", "comment.edited" -> {
        String commentId = p.path("commentId").asText();
        List<Object[]> rows = db.query("""
            SELECT c.body, c.deleted_at IS NOT NULL AS deleted, t.created_by::text AS thread_created_by
              FROM comments c JOIN comment_threads t ON t.workspace_id = c.workspace_id AND t.id = c.thread_id
             WHERE c.workspace_id = ? AND c.id = ?::uuid""",
            (rs, n) -> new Object[] {rs.getString("body"), rs.getBoolean("deleted"), rs.getString("thread_created_by")}, ws, commentId);
        if (rows.isEmpty() || (boolean) rows.get(0)[1]) return List.of(); // deleted before delivery: nothing to say
        String body = (String) rows.get(0)[0];
        String threadCreatedBy = (String) rows.get(0)[2];
        String sheetId = p.path("sheetId").asText();
        String title = sheetTitle(ws, sheetId);
        if (title == null) return List.of();
        List<String> mentionedList = CommentBodies.mentionIds(body);
        Set<String> mentioned = new LinkedHashSet<>(mentionedList);
        List<String> targets = new ArrayList<>();
        if (ev.type().equals("comment.edited")) {
          for (JsonNode a : p.path("addedMentionIds")) if (mentioned.contains(a.asText())) targets.add(a.asText());
        } else {
          targets.addAll(mentionedList);
        }
        String text = CommentBodies.excerpt(body, names(mentionedList));
        String authorId = p.path("authorId").asText();
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("sheetTitle", title);
        payload.put("excerpt", text);
        payload.put("commentId", commentId);
        payload.put("workspaceName", workspaceName(ws));
        UUID actor = uuid(p.get("authorId"));
        UUID sheet = UUID.fromString(sheetId);
        UUID thread = uuid(p.get("threadId"));
        for (String userId : targets) {
          if (userId.equals(authorId)) continue;
          // One mention notification per (comment, user), however often it is edited or redelivered.
          out.add(new NewNotification(UUID.fromString(userId), "mention", ws, actor, sheet, thread, payload, "mention:" + commentId));
        }
        if (ev.type().equals("comment.created") && p.path("isReply").asBoolean(false)) {
          Set<String> participants = new LinkedHashSet<>(db.queryForList("""
              SELECT DISTINCT author_id::text FROM comments
               WHERE workspace_id = ? AND thread_id = ?::uuid AND id <> ?::uuid AND author_id IS NOT NULL AND deleted_at IS NULL""",
              String.class, ws, p.path("threadId").asText(), commentId));
          if (threadCreatedBy != null) participants.add(threadCreatedBy);
          for (String userId : participants) {
            if (userId.equals(authorId) || mentioned.contains(userId)) continue;
            out.add(new NewNotification(UUID.fromString(userId), "comment_reply", ws, actor, sheet, thread, payload, "reply:" + commentId));
          }
        }
      }
      case "task.assigned" -> {
        String userId = p.path("userId").asText();
        if (userId.equals(p.path("actorId").asText())) return List.of();
        String sheetId = p.path("sheetId").asText();
        String title = sheetTitle(ws, sheetId);
        if (title == null) return List.of();
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("sheetTitle", title);
        payload.put("taskId", p.path("taskId").asText());
        payload.put("taskTitle", clip(p.path("taskTitle").asText(""), 160));
        payload.put("workspaceName", workspaceName(ws));
        out.add(new NewNotification(UUID.fromString(userId), "assignment", ws, uuid(p.get("actorId")), UUID.fromString(sheetId), null,
            payload, "assignment:" + p.path("assignmentEventId").asText()));
      }
      case "member.permission_changed" -> {
        String userId = p.path("userId").asText();
        String change = p.path("change").asText();
        if (userId.equals(p.path("actorId").asText()) && !change.equals("ownership_given")) return List.of();
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("workspaceName", workspaceName(ws));
        payload.put("change", change);
        payload.put("from", p.path("from").isTextual() ? p.path("from").asText() : null);
        payload.put("to", p.path("to").isTextual() ? p.path("to").asText() : null);
        out.add(new NewNotification(UUID.fromString(userId), "permission_change", ws, uuid(p.get("actorId")), null, null, payload,
            "permission:" + ev.idempotencyKey()));
      }
      case "sheet.restored" -> {
        String sheetId = p.path("sheetId").asText();
        String title = sheetTitle(ws, sheetId);
        if (title == null) return List.of();
        // People who worked on the sheet: its creator, revision authors and live editors.
        List<String> users = db.queryForList("""
            SELECT created_by::text FROM sheets WHERE workspace_id = ? AND id = ?::uuid
            UNION SELECT created_by::text FROM sheet_versions WHERE sheet_id = ?::uuid
            UNION SELECT created_by::text FROM sheet_crdt_updates WHERE workspace_id = ? AND sheet_id = ?::uuid AND created_by IS NOT NULL
            UNION SELECT author_id::text FROM comments c JOIN comment_threads t ON t.id = c.thread_id
                   WHERE t.workspace_id = ? AND t.sheet_id = ?::uuid AND c.author_id IS NOT NULL
            LIMIT 200""", String.class, ws, sheetId, sheetId, ws, sheetId, ws, sheetId);
        String actorId = p.path("actorId").asText();
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("sheetTitle", title);
        payload.put("restoredRevisionNumber", p.path("restoredRevisionNumber").numberValue());
        payload.put("newRevisionNumber", p.path("newRevisionNumber").numberValue());
        payload.put("workspaceName", workspaceName(ws));
        for (String u : users) {
          if (u == null || u.equals(actorId)) continue;
          out.add(new NewNotification(UUID.fromString(u), "sheet_restored", ws, uuid(p.get("actorId")), UUID.fromString(sheetId), null,
              payload, "restored:" + p.path("revisionId").asText()));
        }
      }
      default -> throw new IllegalStateException("unknown outbox event type " + ev.type());
    }

    // Recipient filter at delivery time: muted types are skipped, and workspace notifications go only
    // to people who can still read the workspace. A permission change is always delivered.
    List<NewNotification> kept = new ArrayList<>();
    for (NewNotification n : out) {
      if (!NotificationService.MANDATORY.contains(n.type())) {
        List<Boolean> pref = db.queryForList(
            "SELECT in_app FROM notification_preferences WHERE user_id = ? AND type = ?::notification_type", Boolean.class, n.userId(),
            n.type());
        if (!pref.isEmpty() && !pref.get(0)) continue;
        if (n.workspaceId() != null && !canRead(n.userId(), n.workspaceId())) continue;
      }
      kept.add(n);
    }
    return kept;
  }
}
