package com.collabspace.notification;

import java.io.IOException;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.connection.Message;
import org.springframework.data.redis.connection.MessageListener;
import org.springframework.data.redis.connection.RedisConnection;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory;
import org.springframework.data.redis.listener.ChannelTopic;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import com.collabspace.identity.IdentityService;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import jakarta.annotation.PreDestroy;

/**
 * Live in-app notifications over Server-Sent Events. 
 *
 * <ul>
 *   <li>The channel is the authenticated user: the route takes no user id.</li>
 *   <li>The worker publishes only {@code {userId, id}} on Redis ({@code notify:<db>:user}); each
 *       instance re-reads the row with the visibility rules before sending it.</li>
 *   <li>Reconnect: subscribe first, replay rows with id &gt; Last-Event-ID, then forward live events
 *       with id &gt; the last one sent, so each notification arrives once.</li>
 *   <li>The session is rechecked periodically; logout or revocation closes the stream.</li>
 * </ul>
 */
@Component
public class NotificationStreams implements MessageListener {
  private volatile boolean draining;
  private static final Logger log = LoggerFactory.getLogger(NotificationStreams.class);
  private static final MediaType JSON = MediaType.APPLICATION_JSON;

  private final RedisConnectionFactory redisFactory;
  private final NotificationService notifications;
  private final IdentityService identity;
  private final ObjectMapper mapper;
  private final NotifyProperties props;
  private final String channel;
  private final RedisMessageListenerContainer container;
  private final ScheduledExecutorService timers;
  private final ExecutorService workers;
  private final Map<UUID, Set<Stream>> listeners = new ConcurrentHashMap<>();

  public NotificationStreams(RedisConnectionFactory redisFactory, NotificationService notifications, IdentityService identity,
                             ObjectMapper mapper, NotifyProperties props) {
    this.redisFactory = redisFactory;
    this.notifications = notifications;
    this.identity = identity;
    this.mapper = mapper;
    this.props = props;
    int dbIndex = redisFactory instanceof LettuceConnectionFactory l ? l.getDatabase() : 0;
    this.channel = "notify:" + dbIndex + ":user";
    AtomicInteger n = new AtomicInteger();
    this.timers = Executors.newScheduledThreadPool(1, r -> daemon(r, "notify-timer"));
    this.workers = Executors.newFixedThreadPool(4, r -> daemon(r, "notify-" + n.incrementAndGet()));
    this.container = new RedisMessageListenerContainer();
    container.setConnectionFactory(redisFactory);
    container.addMessageListener(this, new ChannelTopic(channel));
    container.afterPropertiesSet();
    container.start();
  }

  private static Thread daemon(Runnable r, String name) {
    Thread t = new Thread(r, name);
    t.setDaemon(true);
    return t;
  }

  /** Called by the worker after commit, on any instance. */
  public void publish(UUID userId, String id) {
    byte[] msg;
    try {
      msg = mapper.writeValueAsBytes(Map.of("userId", userId.toString(), "id", id));
    } catch (JsonProcessingException e) {
      return;
    }
    workers.execute(() -> {
      try (RedisConnection c = redisFactory.getConnection()) {
        c.publish(channel.getBytes(StandardCharsets.UTF_8), msg);
      } catch (RuntimeException e) {
        log.warn("notifications: redis publish failed: {}", e.toString());
      }
    });
  }

  @Override
  public void onMessage(Message message, byte[] pattern) {
    try {
      JsonNode m = mapper.readTree(message.getBody());
      if (!m.path("userId").isTextual() || !m.path("id").isTextual() || !m.path("id").asText().matches("^\\d+$")) return;
      UUID userId = UUID.fromString(m.path("userId").asText());
      for (Stream s : listeners.getOrDefault(userId, Set.of())) s.push(m.path("id").asText());
    } catch (IOException | IllegalArgumentException e) {
      // ignore malformed
    }
  }

  public int count(UUID userId) {
    if (userId != null) return listeners.getOrDefault(userId, Set.of()).size();
    return listeners.values().stream().mapToInt(Set::size).sum();
  }

  /** Close every stream of a user (or of a session when {@code sessionId} is given). */
  public void closeFor(UUID userId, UUID sessionId) {
    for (Stream s : List.copyOf(listeners.getOrDefault(userId, Set.of()))) {
      if (sessionId == null || sessionId.equals(s.sessionId)) s.close();
    }
  }

  /** Reserve a slot for a new stream; null when the user already has the maximum open. */
  public Stream open(UUID userId, UUID sessionId, String lastEventId) {
    Set<Stream> set = listeners.computeIfAbsent(userId, k -> ConcurrentHashMap.newKeySet());
    synchronized (set) {
      if (set.size() >= props.streamMaxPerUser()) return null;
      Stream s = new Stream(userId, sessionId);
      set.add(s);
      listeners.put(userId, set);
      s.start(lastEventId);
      return s;
    }
  }

  /** One open stream. All sends run one at a time, in order, on the shared worker pool. */
  public final class Stream {
    final UUID userId;
    final UUID sessionId;
    final SseEmitter emitter = new SseEmitter(0L);
    private final ConcurrentLinkedQueue<Runnable> tasks = new ConcurrentLinkedQueue<>();
    private final AtomicBoolean draining = new AtomicBoolean();
    private final List<String> queued = new ArrayList<>();
    private volatile boolean closed;
    private volatile boolean replaying = true;
    private BigInteger lastSent = BigInteger.ZERO;
    private ScheduledFuture<?> heartbeat;
    private ScheduledFuture<?> recheck;

    Stream(UUID userId, UUID sessionId) {
      this.userId = userId;
      this.sessionId = sessionId;
      emitter.onCompletion(this::cleanup);
      emitter.onTimeout(this::close);
      emitter.onError(e -> cleanup());
    }

    public SseEmitter emitter() {
      return emitter;
    }

    private void enqueue(Runnable r) {
      tasks.add(r);
      drain();
    }

    private void drain() {
      if (!draining.compareAndSet(false, true)) return;
      workers.execute(() -> {
        try {
          Runnable r;
          while ((r = tasks.poll()) != null) {
            try {
              r.run();
            } catch (RuntimeException e) {
              log.warn("notification stream: send failed: {}", e.toString());
            }
          }
        } finally {
          draining.set(false);
          if (!tasks.isEmpty()) drain();
        }
      });
    }

    private void write(SseEmitter.SseEventBuilder ev) {
      if (closed) return;
      try {
        emitter.send(ev);
      } catch (IOException | IllegalStateException e) {
        close();
      }
    }

    private void send(NotificationService.NotificationDto n) {
      BigInteger id = new BigInteger(n.id());
      if (id.compareTo(lastSent) <= 0) return; // already delivered (replay / live overlap)
      lastSent = id;
      write(SseEmitter.event().id(n.id()).name("notification").data(n, JSON));
    }

    private void sendUnread() {
      write(SseEmitter.event().name("unread").data(Map.of("unreadCount", notifications.unreadCount(userId)), JSON));
    }

    void push(String id) {
      synchronized (queued) {
        if (replaying) {
          queued.add(id);
          return;
        }
      }
      enqueue(() -> {
        if (new BigInteger(id).compareTo(lastSent) <= 0) return;
        NotificationService.NotificationDto n = notifications.getVisible(userId, id);
        if (n != null) {
          send(n);
          sendUnread();
        }
      });
    }

    void start(String lastEventId) {
      heartbeat = timers.scheduleAtFixedRate(() -> enqueue(() -> write(SseEmitter.event().comment(" keep-alive"))),
          props.streamHeartbeatMs(), props.streamHeartbeatMs(), TimeUnit.MILLISECONDS);
      recheck = timers.scheduleAtFixedRate(() -> enqueue(() -> {
        boolean ok;
        try {
          ok = identity.isSessionActive(sessionId, userId);
        } catch (RuntimeException e) {
          close();
          return;
        }
        if (!ok) {
          write(SseEmitter.event().name("error").data(Map.of("code", "UNAUTHENTICATED"), JSON));
          close();
        }
      }), props.streamRecheckMs(), props.streamRecheckMs(), TimeUnit.MILLISECONDS);
      // 1) subscribed already (listener registered), 2) replay, 3) flush what arrived meanwhile.
      enqueue(() -> {
        write(SseEmitter.event().reconnectTime(3000));
        if (lastEventId != null && lastEventId.matches("^\\d{1,19}$")) {
          lastSent = new BigInteger(lastEventId);
          String after = lastEventId;
          // Bounded replay: at most 5 pages of 200. Older ones are in the REST list.
          for (int page = 0; page < 5; page++) {
            List<NotificationService.NotificationDto> rows = notifications.since(userId, after, 200);
            for (NotificationService.NotificationDto n : rows) send(n);
            if (rows.size() < 200) break;
            after = rows.get(rows.size() - 1).id();
          }
        } else {
          lastSent = new BigInteger(notifications.latestId(userId));
        }
        write(SseEmitter.event().name("ready").data(Map.of("lastId", lastSent.toString()), JSON));
        sendUnread();
        List<String> pending;
        synchronized (queued) {
          replaying = false;
          pending = new ArrayList<>(queued);
          queued.clear();
        }
        for (String id : pending) push(id);
      });
    }

    public void close() {
      if (closed) return;
      cleanup();
      try {
        emitter.complete();
      } catch (RuntimeException ignored) {
        // already completed
      }
    }

    private void cleanup() {
      if (closed) return;
      closed = true;
      if (heartbeat != null) heartbeat.cancel(false);
      if (recheck != null) recheck.cancel(false);
      Set<Stream> set = listeners.get(userId);
      if (set != null) {
        synchronized (set) {
          set.remove(this);
          if (set.isEmpty()) listeners.remove(userId, set);
        }
      }
    }
  }

  /**
   * First step of shutdown (see {@code ShutdownDrain}): end every open stream so graceful shutdown does not wait
   * for them. EventSource reconnects on its own and replays what it missed from Last-Event-ID.
   */
  public void drain() {
    draining = true;
    for (Set<Stream> set : List.copyOf(listeners.values())) for (Stream s : List.copyOf(set)) s.close();
  }

  /** True once shutdown has started; the controller then answers 503 instead of opening a stream. */
  public boolean draining() {
    return draining;
  }

  @PreDestroy
  public void shutdown() {
    drain();
    try {
      container.stop();
      container.destroy();
    } catch (Exception e) {
      log.debug("notifications: listener stop failed: {}", e.toString());
    }
    timers.shutdownNow();
    workers.shutdownNow();
  }
}
