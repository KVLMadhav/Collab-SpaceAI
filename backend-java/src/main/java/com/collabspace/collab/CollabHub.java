package com.collabspace.collab;

import com.collabspace.collab.yjs.Lib0Decoder;
import com.collabspace.collab.yjs.Lib0Encoder;
import com.collabspace.collab.yjs.YDoc;
import com.collabspace.common.ApiException;
import com.collabspace.common.AuthChanges;
import com.collabspace.identity.Actor;
import com.collabspace.identity.IdentityService;
import com.collabspace.sheets.ContentService;
import com.collabspace.sheets.Dtos;
import com.collabspace.sheets.SheetRows;
import com.collabspace.sheets.content.SheetType;
import com.collabspace.workspace.Policy;
import com.collabspace.workspace.Role;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.annotation.PreDestroy;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.connection.Message;
import org.springframework.data.redis.connection.MessageListener;
import org.springframework.data.redis.connection.RedisConnection;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.listener.ChannelTopic;
import org.springframework.data.redis.listener.PatternTopic;
import org.springframework.data.redis.listener.RedisMessageListenerContainer;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.WebSocketSession;

/**
 * The collaboration hub of one API instance: rooms,
 * connections, the Redis relay between instances, expiring presence and permission rechecks.
 *
 * <p>Rooms subscribe to one Redis pattern ({@code <prefix>:sheet:*}) instead of one channel per
 * loaded sheet (messages for sheets that are not loaded here are ignored), and a restore's flush
 * waits for a running snapshot instead of skipping it.
 */
@Component
public class CollabHub implements ContentService.CollabHooks, MessageListener {
  private static final Logger log = LoggerFactory.getLogger(CollabHub.class);

  static final int RELAY_UPDATE = 1;
  static final int RELAY_AWARENESS = 2;
  static final int RELAY_RESET = 3;
  static final int RELAY_COMMENTS = 4;

  private static final Pattern UUIDISH = Pattern.compile("^[0-9a-fA-F-]{1,64}$");
  private static final Pattern FIELD = Pattern.compile("^[A-Za-z0-9:/_.-]{1,200}$");
  private static final Pattern THREAD_ID = Pattern.compile("^[0-9a-f-]{36}$");

  final CollabProperties opts;
  /** Set when shutdown starts; new sockets are refused from then on. */
  private volatile boolean draining;
  final CollabStore store;
  final ContentService contents;
  final ScheduledExecutorService scheduler;
  private final JdbcTemplate db;
  private final Policy policy;
  private final SheetRows sheets;
  private final IdentityService identity;
  private final StringRedisTemplate redis;
  private final RedisConnectionFactory redisFactory;
  private final RedisMessageListenerContainer listener;
  private final ObjectMapper mapper;
  final com.collabspace.observability.Metrics metrics;

  private final String instanceId = UUID.randomUUID().toString();
  private final byte[] instanceBytes;
  private final String prefix;
  private final Map<UUID, Room> rooms = new ConcurrentHashMap<>();
  private final Object joinLock = new Object();
  final Set<Conn> conns = ConcurrentHashMap.newKeySet();
  private final Map<UUID, AtomicInteger> perUser = new ConcurrentHashMap<>();
  private volatile long lastRecheck = System.currentTimeMillis();

  public CollabHub(CollabProperties opts, CollabStore store, ContentService contents, JdbcTemplate db, Policy policy, SheetRows sheets,
                   IdentityService identity, StringRedisTemplate redis, RedisConnectionFactory redisFactory, ObjectMapper mapper,
                   AuthChanges authChanges, com.collabspace.discussion.DiscussionService discussion,
                   com.collabspace.observability.Metrics metrics) {
    this.opts = opts;
    this.metrics = metrics;
    this.store = store;
    this.contents = contents;
    this.db = db;
    this.policy = policy;
    this.sheets = sheets;
    this.identity = identity;
    this.redis = redis;
    this.redisFactory = redisFactory;
    this.mapper = mapper;
    UUID inst = UUID.fromString(instanceId);
    this.instanceBytes = ByteBuffer.allocate(16).putLong(inst.getMostSignificantBits()).putLong(inst.getLeastSignificantBits()).array();
    int dbIndex = redisFactory instanceof LettuceConnectionFactory l ? l.getDatabase() : 0;
    this.prefix = "collab:" + dbIndex;
    AtomicInteger n = new AtomicInteger();
    this.scheduler = Executors.newScheduledThreadPool(4, r -> {
      Thread t = new Thread(r, "collab-" + n.incrementAndGet());
      t.setDaemon(true);
      return t;
    });
    this.listener = new RedisMessageListenerContainer();
    listener.setConnectionFactory(redisFactory);
    listener.addMessageListener(this, List.of(new ChannelTopic(prefix + ":auth"), new PatternTopic(prefix + ":sheet:*")));
    listener.afterPropertiesSet();
    listener.start();
    scheduler.scheduleWithFixedDelay(this::tickSafely, opts.heartbeatMs(), opts.heartbeatMs(), TimeUnit.MILLISECONDS);
    contents.setCollabHooks(this);
    metrics.gauge("csa.collab.connections.active", "Open real-time WebSocket connections on this instance", null, conns::size);
    metrics.gauge("csa.collab.rooms.active", "Sheets with a live collaborative document in memory on this instance", null, rooms::size);
    metrics.gauge("csa.collab.persist.lag", "Age of the oldest live edit not yet written to PostgreSQL (0 when none)", "seconds",
        this::persistLagSeconds);
    discussion.setHooks(new com.collabspace.discussion.DiscussionService.Hooks() {
      @Override
      public JsonNode liveContent(UUID workspaceId, UUID sheetId) {
        return CollabHub.this.liveContent(workspaceId, sheetId);
      }

      @Override
      public void signalComments(UUID sheetId, String threadId) {
        CollabHub.this.signalComments(sheetId, threadId);
      }
    });
    authChanges.setListener(this::notifyAuthChange);
  }

  String json(Object msg) {
    try {
      return mapper.writeValueAsString(msg);
    } catch (JsonProcessingException e) {
      throw new IllegalStateException(e);
    }
  }

  private static Map<String, Object> msg(Object... kv) {
    Map<String, Object> m = new LinkedHashMap<>();
    for (int i = 0; i < kv.length; i += 2) {
      m.put((String) kv[i], kv[i + 1]);
    }
    return m;
  }

  // ---------------------------------------------------------------------------- Redis relay
  void relay(UUID sheetId, int kind, byte[] payload) {
    byte[] msg = new byte[17 + payload.length];
    msg[0] = (byte) kind;
    System.arraycopy(instanceBytes, 0, msg, 1, 16);
    System.arraycopy(payload, 0, msg, 17, payload.length);
    publish(prefix + ":sheet:" + sheetId, msg);
  }

  private void publish(String channel, byte[] msg) {
    scheduler.execute(() -> {
      try (RedisConnection c = redisFactory.getConnection()) {
        c.publish(channel.getBytes(StandardCharsets.UTF_8), msg);
      } catch (RuntimeException e) {
        log.warn("collab: redis publish failed: {}", e.toString());
      }
    });
  }

  @Override
  public void onMessage(Message message, byte[] pattern) {
    String channel = new String(message.getChannel(), StandardCharsets.UTF_8);
    byte[] body = message.getBody();
    try {
      if (channel.equals(prefix + ":auth")) {
        JsonNode ev = mapper.readTree(body);
        if (instanceId.equals(ev.path("from").asText())) {
          return;
        }
        handleAuthEvent(new AuthChanges.Event(ev.path("workspaceId").asText(), uuidOrNull(ev.get("userId")), uuidOrNull(ev.get("sessionId")),
            uuidOrNull(ev.get("sheetId"))));
        return;
      }
      String sheetPrefix = prefix + ":sheet:";
      if (!channel.startsWith(sheetPrefix) || body.length < 17) {
        return;
      }
      for (int i = 0; i < 16; i++) {
        if (body[1 + i] != instanceBytes[i]) {
          break;
        }
        if (i == 15) {
          return; // our own message
        }
      }
      UUID sheetId = UUID.fromString(channel.substring(sheetPrefix.length()));
      int kind = body[0];
      byte[] payload = java.util.Arrays.copyOfRange(body, 17, body.length);
      switch (kind) {
        case RELAY_RESET -> resetRoom(sheetId, null);
        case RELAY_COMMENTS -> signalLocal(sheetId, new String(payload, StandardCharsets.UTF_8));
        case RELAY_UPDATE, RELAY_AWARENESS -> {
          Room room = rooms.get(sheetId);
          if (room == null) {
            return;
          }
          synchronized (room) {
            if (room.disposed) {
              return;
            }
            if (kind == RELAY_UPDATE) {
              room.doc.applyUpdate(payload, "redis");
            } else {
              room.awareness.applyUpdate(payload, "redis");
            }
          }
        }
        default -> {
        }
      }
    } catch (Exception e) {
      log.warn("collab: bad relay message on {}: {}", channel, e.toString());
    }
  }

  private static UUID uuidOrNull(JsonNode n) {
    if (n == null || !n.isTextual()) {
      return null;
    }
    try {
      return UUID.fromString(n.asText());
    } catch (IllegalArgumentException e) {
      return null;
    }
  }

  // ---------------------------------------------------------------------------- rooms
  Room join(UUID workspaceId, UUID sheetId, SheetType type) {
    Room room = rooms.get(sheetId);
    if (room != null && !room.disposed) {
      return room;
    }
    synchronized (joinLock) {
      room = rooms.get(sheetId);
      if (room != null && !room.disposed) {
        return room;
      }
      room = new Room(this, workspaceId, sheetId, type);
      room.load();
      rooms.put(sheetId, room);
      return room;
    }
  }

  void unload(Room room) {
    synchronized (joinLock) {
      synchronized (room) {
        if (!room.conns.isEmpty() || room.disposed) {
          return;
        }
        room.disposed = true;
      }
      rooms.remove(room.sheetId, room);
    }
    scheduler.execute(() -> room.close(true));
  }

  /** Drop the live copy of a sheet and close its connections (they reconnect to the new epoch). */
  void resetRoom(UUID sheetId, Integer epoch) {
    Room room;
    synchronized (joinLock) {
      room = rooms.remove(sheetId);
    }
    if (room == null) {
      return;
    }
    List<Conn> toClose;
    synchronized (room) {
      room.disposed = true;
      toClose = new ArrayList<>(room.conns);
    }
    for (Conn c : toClose) {
      if (epoch != null) {
        c.control(msg("t", "reset", "epoch", epoch, "reason", "restored"));
      }
      c.close(Protocol.EPOCH_CHANGED, "epoch changed");
    }
    room.close(false);
  }

  // ---------------------------------------------------------------------------- content hooks
  @Override
  public void afterRestSave(UUID workspaceId, UUID sheetId, SheetType type, JsonNode content, Actor actor) {
    Room room = rooms.get(sheetId);
    if (room != null) {
      synchronized (room) {
        if (!room.disposed) {
          room.doc.transactVoid(tr -> CollabDoc.reconcile(tr, room.doc, type, content, null), new Room.UserOrigin(actor.userId()));
          return;
        }
      }
    }
    CollabStore.Loaded loaded = store.loadDoc(workspaceId, sheetId);
    if (loaded == null) {
      return; // no collaborative document yet: it is built from the head on first use
    }
    List<byte[]> updates = new ArrayList<>();
    loaded.doc().onUpdate((u, origin) -> updates.add(u));
    loaded.doc().transactVoid(tr -> CollabDoc.reconcile(tr, loaded.doc(), type, content, null), "rest");
    if (updates.isEmpty()) {
      return;
    }
    byte[] merged = YDoc.mergeUpdates(updates);
    if (store.appendUpdate(workspaceId, sheetId, loaded.epoch(), merged, actor.userId())) {
      relay(sheetId, RELAY_UPDATE, merged);
    }
  }

  @Override
  public void afterEpochReset(UUID workspaceId, UUID sheetId, int epoch) {
    relay(sheetId, RELAY_RESET, new byte[0]);
    resetRoom(sheetId, epoch);
  }

  @Override
  public void flush(UUID workspaceId, UUID sheetId) {
    Room room = rooms.get(sheetId);
    if (room != null && !room.disposed) {
      room.snapshot(Room.SnapshotMode.FLUSH, null, null);
    }
  }

  /** Save a named version of what is in the live document right now (POST .../checkpoint). */
  public Dtos.SaveSheetContentResponse checkpoint(Actor actor, UUID workspaceId, UUID sheetId, String label) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_UPDATE);
    SheetRows.SheetRow sheet = sheets.load(workspaceId, sheetId, false);
    Room room = rooms.get(sheetId);
    if (room != null && !room.disposed && room.workspaceId.equals(workspaceId)) {
      Dtos.SaveSheetContentResponse res = room.snapshot(Room.SnapshotMode.CHECKPOINT, label, actor);
      if (res != null) {
        return res;
      }
    }
    CollabStore.Loaded loaded = store.loadDoc(workspaceId, sheetId);
    JsonNode content = loaded != null ? CollabDoc.materialize(loaded.doc(), sheet.type(), CollabDoc.Mode.STORAGE)
        : contents.get(actor, workspaceId, sheetId).content();
    return contents.writeFromCollaboration(actor, workspaceId, sheetId, content, true, label);
  }

  /** Tell everyone looking at the sheet that a comment thread changed (no comment data is sent). */
  public void signalComments(UUID sheetId, String threadId) {
    signalLocal(sheetId, threadId);
    relay(sheetId, RELAY_COMMENTS, threadId.getBytes(StandardCharsets.UTF_8));
  }

  private void signalLocal(UUID sheetId, String threadId) {
    if (!THREAD_ID.matcher(threadId).matches()) {
      return;
    }
    Room room = rooms.get(sheetId);
    if (room != null) {
      room.broadcast(msg("t", "comments", "threadId", threadId));
    }
  }

  /** Content of the live document held by this instance, or null. */
  public JsonNode liveContent(UUID workspaceId, UUID sheetId) {
    Room room = rooms.get(sheetId);
    if (room == null || room.disposed || !room.workspaceId.equals(workspaceId)) {
      return null;
    }
    return room.content(CollabDoc.Mode.STORAGE);
  }

  // ---------------------------------------------------------------------------- permission changes
  public void notifyAuthChange(AuthChanges.Event ev) {
    handleAuthEvent(ev);
    Map<String, Object> m = new LinkedHashMap<>();
    m.put("workspaceId", ev.workspaceId());
    if (ev.userId() != null) m.put("userId", ev.userId().toString());
    if (ev.sessionId() != null) m.put("sessionId", ev.sessionId().toString());
    if (ev.sheetId() != null) m.put("sheetId", ev.sheetId().toString());
    m.put("from", instanceId);
    publish(prefix + ":auth", json(m).getBytes(StandardCharsets.UTF_8));
  }

  private void handleAuthEvent(AuthChanges.Event ev) {
    for (Conn c : conns) {
      if (!"*".equals(ev.workspaceId()) && !c.room.workspaceId.toString().equals(ev.workspaceId())) continue;
      if (ev.userId() != null && !ev.userId().equals(c.userId)) continue;
      if (ev.sessionId() != null && !ev.sessionId().equals(c.sessionId)) continue;
      if (ev.sheetId() != null && !ev.sheetId().equals(c.room.sheetId)) continue;
      scheduleRecheck(c);
    }
  }

  private void scheduleRecheck(Conn c) {
    scheduler.execute(() -> {
      try {
        recheck(c);
      } catch (RuntimeException e) {
        log.warn("collab: recheck failed: {}", e.toString());
        c.close(Protocol.GOING_AWAY, "recheck failed");
      }
    });
  }

  void recheck(Conn c) {
    if (c.closed) {
      return;
    }
    synchronized (c.authLock) {
      if (!identity.isSessionActive(c.sessionId, c.userId)) {
        c.control(msg("t", "error", "code", "UNAUTHENTICATED", "message", "Your session ended"));
        c.close(Protocol.UNAUTHENTICATED, "session ended");
        return;
      }
      Role role;
      try {
        role = policy.authorize(c.userId, c.room.workspaceId, Role.Action.SHEET_READ);
      } catch (ApiException e) {
        c.control(msg("t", "error", "code", "ACCESS_REVOKED", "message", "You no longer have access to this sheet"));
        c.close(Protocol.ACCESS_REVOKED, "access revoked");
        return;
      }
      SheetRows.SheetRow sheet;
      try {
        sheet = sheets.load(c.room.workspaceId, c.room.sheetId, false);
      } catch (ApiException e) {
        c.control(msg("t", "error", "code", "NOT_FOUND", "message", "This sheet was deleted"));
        c.close(Protocol.NOT_FOUND, "sheet deleted");
        return;
      }
      String status = sheet.dto().status();
      boolean canEdit = role.can(Role.Action.SHEET_UPDATE) && "ACTIVE".equals(status);
      boolean changed = canEdit != c.canEdit || !role.name().equals(c.role) || !status.equals(c.sheetStatus);
      c.canEdit = canEdit;
      c.role = role.name();
      c.sheetStatus = status;
      if (changed) {
        c.control(msg("t", "permission", "canEdit", canEdit, "role", role.name(), "sheetStatus", status));
      }
    }
  }

  // ---------------------------------------------------------------------------- connections
  /** Per-socket state until the hello message arrives. */
  static final class Setup {
    final UUID userId;
    final UUID sessionId;
    final UUID workspaceId;
    final Role role;
    final SheetRows.SheetRow sheet;
    final String name;
    volatile Conn conn;
    volatile boolean gotHello;
    volatile java.util.concurrent.ScheduledFuture<?> helloTimeout;
    volatile boolean released;

    Setup(UUID userId, UUID sessionId, UUID workspaceId, Role role, SheetRows.SheetRow sheet, String name) {
      this.userId = userId;
      this.sessionId = sessionId;
      this.workspaceId = workspaceId;
      this.role = role;
      this.sheet = sheet;
      this.name = name;
    }
  }

  private void fail(WebSocketSession socket, int code, String errCode, String message) {
    try {
      if (socket.isOpen()) {
        socket.sendMessage(new org.springframework.web.socket.BinaryMessage(
            Protocol.controlFrame(json(msg("t", "error", "code", errCode, "message", message)))));
      }
      socket.close(new org.springframework.web.socket.CloseStatus(code, errCode.toLowerCase()));
    } catch (Exception ignored) {
      // closed
    }
  }

  /** First step after the upgrade: limits and authorization. Returns null when the socket was rejected. */
  Setup open(WebSocketSession socket, UUID userId, UUID sessionId, UUID workspaceId, UUID sheetId) {
    if (conns.size() >= opts.maxConnections()) {
      metrics.collabRejected("TOO_MANY_CONNECTIONS");
      fail(socket, Protocol.TOO_MANY_CONNECTIONS, "TOO_MANY_CONNECTIONS", "Server is busy");
      return null;
    }
    AtomicInteger count = perUser.computeIfAbsent(userId, k -> new AtomicInteger());
    if (count.incrementAndGet() > opts.maxConnectionsPerUser()) {
      release(userId);
      metrics.collabRejected("TOO_MANY_CONNECTIONS");
      fail(socket, Protocol.TOO_MANY_CONNECTIONS, "TOO_MANY_CONNECTIONS", "Too many open sheets for this user");
      return null;
    }
    Setup s;
    try {
      Role role = policy.authorize(userId, workspaceId, Role.Action.SHEET_READ);
      SheetRows.SheetRow sheet = sheets.load(workspaceId, sheetId, false);
      List<String> names = db.queryForList("SELECT display_name FROM users WHERE id = ?", String.class, userId);
      s = new Setup(userId, sessionId, workspaceId, role, sheet, names.isEmpty() ? "Member" : names.get(0));
    } catch (ApiException e) {
      release(userId);
      metrics.collabRejected("NOT_FOUND");
      fail(socket, Protocol.NOT_FOUND, "NOT_FOUND", "Sheet not found");
      return null;
    }
    s.helloTimeout = scheduler.schedule(() -> {
      if (!s.gotHello) {
        metrics.collabRejected("BAD_MESSAGE");
        fail(socket, Protocol.BAD_MESSAGE, "BAD_MESSAGE", "Expected hello");
      }
    }, 10, TimeUnit.SECONDS);
    return s;
  }

  private void release(UUID userId) {
    perUser.computeIfPresent(userId, (k, v) -> v.decrementAndGet() <= 0 ? null : v);
  }

  /** Every binary frame of a socket, in order (Tomcat delivers one session's frames serially). */
  void onFrame(WebSocketSession socket, Setup s, byte[] buf) {
    if (!s.gotHello) {
      Integer epoch = null;
      boolean hello = false;
      if (buf.length > 0 && buf[0] == Protocol.MSG_CONTROL) {
        try {
          JsonNode m = mapper.readTree(new String(buf, 1, buf.length - 1, StandardCharsets.UTF_8));
          if ("hello".equals(m.path("t").asText())) {
            hello = true;
            JsonNode e = m.get("epoch");
            if (e != null && e.isIntegralNumber()) {
              epoch = e.intValue();
            }
          }
        } catch (Exception ignored) {
          // not JSON
        }
      }
      if (!hello) {
        metrics.collabRejected("BAD_MESSAGE");
        closeQuietly(socket, Protocol.BAD_MESSAGE, "expected hello");
        return;
      }
      s.gotHello = true;
      if (s.helloTimeout != null) {
        s.helloTimeout.cancel(false);
      }
      start(socket, s, epoch);
      return;
    }
    Conn c = s.conn;
    if (c == null) {
      return;
    }
    if (!c.allow()) {
      metrics.collabUpdateError("rate_limited");
      c.control(msg("t", "error", "code", "RATE_LIMITED", "message", "Too many messages"));
      c.close(Protocol.RATE_LIMITED, "rate limited");
      return;
    }
    try {
      handle(c, buf);
    } catch (Exception e) {
      log.debug("collab: bad message: {}", e.toString());
      metrics.collabUpdateError("bad_message");
      c.close(Protocol.BAD_MESSAGE, "bad message");
    }
  }

  private void start(WebSocketSession socket, Setup s, Integer knownEpoch) {
    if (!socket.isOpen()) {
      return;
    }
    if (draining) {
      metrics.collabRejected("SHUTTING_DOWN");
      fail(socket, Protocol.GOING_AWAY, "SHUTTING_DOWN", "The server is restarting");
      return;
    }
    Room room;
    Conn c;
    while (true) {
      room = join(s.workspaceId, s.sheet.id(), s.sheet.type());
      synchronized (room) {
        if (room.disposed) {
          continue;
        }
        if (room.conns.size() >= opts.maxConnectionsPerRoom()) {
          metrics.collabRejected("TOO_MANY_CONNECTIONS");
          fail(socket, Protocol.TOO_MANY_CONNECTIONS, "TOO_MANY_CONNECTIONS", "Too many people in this sheet");
          return;
        }
        ObjectNode peer = mapper.createObjectNode();
        peer.put("id", s.userId.toString());
        peer.put("name", s.name);
        peer.put("color", Protocol.colorForUser(s.userId.toString()));
        c = new Conn(this, socket, s.userId, s.sessionId, peer, room);
        c.role = s.role.name();
        c.sheetStatus = s.sheet.dto().status();
        c.canEdit = s.role.can(Role.Action.SHEET_UPDATE) && "ACTIVE".equals(c.sheetStatus);
        room.add(c);
        conns.add(c);
        s.conn = c;
        if (knownEpoch != null && knownEpoch != room.epoch) {
          c.control(msg("t", "reset", "epoch", room.epoch, "reason", "epoch_mismatch"));
        }
        c.control(msg("t", "welcome", "epoch", room.epoch, "canEdit", c.canEdit, "role", c.role, "user", peer, "sheetStatus", c.sheetStatus));
        c.send(Protocol.syncFrame(Protocol.SYNC_STEP1, room.doc.encodeStateVector()));
        metrics.collabOpened();
        if (!room.awareness.states().isEmpty()) {
          c.send(Protocol.awarenessFrame(room.awareness.encodeUpdate(new ArrayList<>(room.awareness.states().keySet()))));
        }
        break;
      }
    }
    if (!socket.isOpen()) {
      closed(s);
      return;
    }
    Conn conn = c;
    scheduler.execute(() -> presenceAdd(conn));
  }

  /** The socket closed: forget the connection. */
  void closed(Setup s) {
    if (s == null) {
      return;
    }
    synchronized (s) {
      if (s.released) {
        return;
      }
      s.released = true;
    }
    if (s.helloTimeout != null) {
      s.helloTimeout.cancel(false);
    }
    release(s.userId);
    Conn c = s.conn;
    if (c != null) {
      c.closed = true;
      conns.remove(c);
      c.room.remove(c);
      scheduler.execute(() -> presenceRemove(c));
    }
  }

  void pong(Setup s) {
    Conn c = s.conn;
    if (c != null) {
      c.alive = true;
    }
  }

  private static void closeQuietly(WebSocketSession socket, int code, String reason) {
    try {
      socket.close(new org.springframework.web.socket.CloseStatus(code, reason));
    } catch (Exception ignored) {
      // closed
    }
  }

  private void handle(Conn c, byte[] buf) {
    if (c.closed) {
      return;
    }
    Room room = c.room;
    if (room.disposed) {
      return;
    }
    Lib0Decoder d = new Lib0Decoder(buf);
    long kind = d.readVarUint();
    if (kind == Protocol.MSG_SYNC) {
      long type = d.readVarUint();
      if (type == Protocol.SYNC_STEP1) {
        byte[] sv = d.readVarUint8Array();
        synchronized (room) {
          c.send(Protocol.syncFrame(Protocol.SYNC_STEP2, room.doc.encodeStateAsUpdate(sv)));
        }
        return;
      }
      if (type != Protocol.SYNC_STEP2 && type != Protocol.SYNC_UPDATE) {
        throw new IllegalArgumentException("unknown sync type");
      }
      byte[] update = d.readVarUint8Array();
      synchronized (c.authLock) { // a membership change is being rechecked: wait for it
        synchronized (room) {
          c.received++;
          if (c.closed || room.disposed) {
            return;
          }
          if (!c.canEdit) {
            if (wouldChange(room.doc, update)) {
              metrics.collabUpdateError("read_only");
              c.control(msg("t", "error", "code", "READ_ONLY", "message", "You can view this sheet but not edit it"));
              // The client's copy now holds edits the server refused: make it start over from the server state.
              c.control(msg("t", "reset", "epoch", room.epoch, "reason", "epoch_mismatch"));
              c.close(Protocol.EPOCH_CHANGED, "read only");
            }
            c.control(msg("t", "saved", "n", c.received));
            return;
          }
          room.doc.applyUpdate(update, c);
          metrics.collabUpdate();
          if (!room.hasPendingFrom(c)) {
            c.control(msg("t", "saved", "n", c.received));
          }
        }
      }
      return;
    }
    if (kind == Protocol.MSG_AWARENESS) {
      byte[] update = d.readVarUint8Array();
      synchronized (room) {
        byte[] clean = sanitizeAwareness(c, update);
        if (clean != null) {
          room.awareness.applyUpdate(clean, c);
        }
      }
      return;
    }
    if (kind == Protocol.MSG_CONTROL) {
      JsonNode m;
      try {
        m = mapper.readTree(new String(buf, 1, buf.length - 1, StandardCharsets.UTF_8));
      } catch (JsonProcessingException e) {
        throw new IllegalArgumentException("bad control message");
      }
      if ("ping".equals(m.path("t").asText())) {
        c.control(msg("t", "pong", "at", m.get("at")));
      }
      return;
    }
    throw new IllegalArgumentException("unknown message kind");
  }

  /** Would applying {@code update} change the document? (Used only for read-only connections.) */
  private static boolean wouldChange(YDoc doc, byte[] update) {
    YDoc probe = new YDoc();
    probe.applyUpdate(doc.encodeStateAsUpdate(), null);
    boolean[] changed = {false};
    probe.onUpdate((u, o) -> changed[0] = true);
    probe.applyUpdate(update, null);
    return changed[0];
  }

  /**
   * Rebuild an awareness update with only allowed fields. The user's name and colour come from the
   * server (never from the client), emails are never included, and a connection may only speak for
   * Yjs client ids that nobody else is using, on this instance or another. Called with the room monitor held.
   */
  byte[] sanitizeAwareness(Conn c, byte[] update) {
    Lib0Decoder d = new Lib0Decoder(update);
    long n = d.readVarUint();
    if (n > 8) {
      return null;
    }
    List<Object[]> out = new ArrayList<>();
    for (int i = 0; i < n; i++) {
      long id = d.readVarUint();
      long clock = d.readVarUint();
      String raw = d.readVarString();
      if (raw.length() > 4096) continue;
      boolean ownedElsewhere = false;
      for (Conn o : c.room.conns) {
        if (o != c && o.clientIds.contains(id)) {
          ownedElsewhere = true;
          break;
        }
      }
      if (ownedElsewhere || shownForSomeoneElse(c, id)) continue;
      if (!c.clientIds.contains(id)) {
        if (c.clientIds.size() >= 4) continue;
        c.clientIds.add(id);
      }
      JsonNode state;
      try {
        state = mapper.readTree(raw);
      } catch (JsonProcessingException e) {
        continue;
      }
      if (state == null || state.isMissingNode()) continue;
      if (state.isNull()) {
        out.add(new Object[] {id, clock, "null"});
        continue;
      }
      JsonNode cursor = state.get("cursor");
      ObjectNode cleanCursor = null;
      if (cursor != null && cursor.isObject() && cursor.path("field").isTextual() && FIELD.matcher(cursor.get("field").asText()).matches()) {
        ArrayNode pair = mapper.createArrayNode();
        pair.add(cursor.has("anchor") ? cursor.get("anchor") : null);
        pair.add(cursor.has("head") ? cursor.get("head") : null);
        if (json(pair).length() <= 600) {
          cleanCursor = mapper.createObjectNode();
          cleanCursor.put("field", cursor.get("field").asText());
          cleanCursor.set("anchor", cursor.has("anchor") ? cursor.get("anchor") : mapper.nullNode());
          cleanCursor.set("head", cursor.has("head") ? cursor.get("head") : mapper.nullNode());
        }
      }
      JsonNode focus = state.get("focus");
      ObjectNode cleanFocus = null;
      if (focus != null && focus.isObject() && focus.path("itemId").isTextual() && UUIDISH.matcher(focus.get("itemId").asText()).matches()) {
        cleanFocus = mapper.createObjectNode();
        cleanFocus.put("itemId", focus.get("itemId").asText());
        if (focus.path("field").isTextual() && FIELD.matcher(focus.get("field").asText()).matches()) {
          cleanFocus.put("field", focus.get("field").asText());
        }
      }
      ObjectNode clean = mapper.createObjectNode();
      clean.set("user", c.peer);
      clean.set("cursor", cleanCursor == null ? mapper.nullNode() : cleanCursor);
      clean.set("focus", cleanFocus == null ? mapper.nullNode() : cleanFocus);
      out.add(new Object[] {id, clock, json(clean)});
    }
    if (out.isEmpty()) {
      return null;
    }
    Lib0Encoder e = new Lib0Encoder();
    e.writeVarUint(out.size());
    for (Object[] o : out) {
      e.writeVarUint((Long) o[0]);
      e.writeVarUint((Long) o[1]);
      e.writeVarString((String) o[2]);
    }
    return e.toByteArray();
  }

  /**
   * Is this client id already on screen for another person? Their connection may be on another instance, where
   * {@code clientIds} cannot see it. The same person may take it over: a reconnect keeps its Yjs client id.
   */
  private boolean shownForSomeoneElse(Conn c, long id) {
    String shown = c.room.awareness.states().get(id);
    if (shown == null) return false;
    try {
      return !c.userId.toString().equals(mapper.readTree(shown).at("/user/id").asText());
    } catch (JsonProcessingException e) {
      return true;
    }
  }

  // ---------------------------------------------------------------------------- presence (Redis, expiring)
  private String presenceKey(UUID workspaceId) {
    return "presence:" + workspaceId;
  }

  private void presenceAdd(Conn c) {
    try {
      String key = presenceKey(c.room.workspaceId);
      redis.opsForZSet().add(key, c.userId + "|" + c.room.sheetId + "|" + c.id, System.currentTimeMillis() + Protocol.PRESENCE_TTL_MS);
      redis.expire(key, Duration.ofMillis(Protocol.PRESENCE_TTL_MS * 2));
    } catch (RuntimeException ignored) {
      // presence is best effort
    }
  }

  private void presenceRemove(Conn c) {
    try {
      redis.opsForZSet().remove(presenceKey(c.room.workspaceId), c.userId + "|" + c.room.sheetId + "|" + c.id);
    } catch (RuntimeException ignored) {
      // presence is best effort
    }
  }

  public record PresenceItem(UUID userId, String displayName, String color, List<String> sheetIds) {}

  /** Who has which sheet open right now (entries expire after PRESENCE_TTL_MS without a heartbeat). */
  public List<PresenceItem> presence(Actor actor, UUID workspaceId) {
    policy.authorize(actor.userId(), workspaceId, Role.Action.SHEET_READ);
    String key = presenceKey(workspaceId);
    redis.opsForZSet().removeRangeByScore(key, Double.NEGATIVE_INFINITY, System.currentTimeMillis());
    Set<String> members = redis.opsForZSet().range(key, 0, -1);
    Map<String, Set<String>> seen = new LinkedHashMap<>();
    if (members != null) {
      for (String m : members) {
        String[] parts = m.split("\\|");
        if (parts.length < 2 || parts[0].isEmpty() || parts[1].isEmpty()) continue;
        seen.computeIfAbsent(parts[0], k -> new LinkedHashSet<>()).add(parts[1]);
      }
    }
    if (seen.isEmpty()) {
      return List.of();
    }
    // Only current members are shown, with display names only (no emails).
    List<String[]> rows = db.query("""
        SELECT m.user_id::text, u.display_name FROM workspace_members m JOIN users u ON u.id = m.user_id
         WHERE m.workspace_id = ? AND m.user_id = ANY(?::uuid[]) ORDER BY u.display_name, m.user_id""",
        (rs, i) -> new String[] {rs.getString(1), rs.getString(2)}, workspaceId, seen.keySet().toArray(String[]::new));
    Set<String> allSheets = new LinkedHashSet<>();
    seen.values().forEach(allSheets::addAll);
    Set<String> valid = new java.util.HashSet<>(db.queryForList("SELECT id::text FROM sheets WHERE workspace_id = ? AND id = ANY(?::uuid[])",
        String.class, workspaceId, allSheets.toArray(String[]::new)));
    List<PresenceItem> items = new ArrayList<>();
    for (String[] r : rows) {
      TreeSet<String> ids = new TreeSet<>();
      for (String s : seen.get(r[0])) if (valid.contains(s)) ids.add(s);
      items.add(new PresenceItem(UUID.fromString(r[0]), r[1], Protocol.colorForUser(r[0]), List.copyOf(ids)));
    }
    return items;
  }

  // ---------------------------------------------------------------------------- heartbeat
  private void tickSafely() {
    try {
      tick();
    } catch (RuntimeException e) {
      log.warn("collab: heartbeat failed: {}", e.toString());
    }
  }

  private void tick() {
    boolean recheck = System.currentTimeMillis() - lastRecheck >= opts.authRecheckMs();
    if (recheck) {
      lastRecheck = System.currentTimeMillis();
    }
    for (Conn c : conns) {
      if (!c.alive) {
        c.close(Protocol.GOING_AWAY, "no pong");
        continue;
      }
      c.alive = false;
      c.ping();
      presenceAdd(c);
      if (recheck) {
        scheduleRecheck(c);
      }
    }
  }

  /** Seconds since the oldest edit that is in memory but not yet in the update log, over all rooms; 0 when none. */
  public double persistLagSeconds() {
    long oldest = Long.MAX_VALUE;
    for (Room r : rooms.values()) oldest = Math.min(oldest, r.oldestPendingAt());
    return oldest == Long.MAX_VALUE ? 0 : Math.max(0, System.currentTimeMillis() - oldest) / 1000.0;
  }

  /** Number of live rooms on this instance (tests and diagnostics). */
  public int roomCount() {
    return rooms.size();
  }

  /**
   * First step of shutdown, while the web server still runs (see {@code ShutdownDrain}): refuse new sockets,
   * tell every open socket the server is going away (close code 1001, so browsers reconnect to another
   * instance), then write every live room to the database. Safe to call more than once.
   */
  public void drain() {
    draining = true;
    for (Conn c : conns) {
      c.close(Protocol.GOING_AWAY, "server shutting down");
    }
    for (Room r : List.copyOf(rooms.values())) {
      try {
        r.close(true);
      } catch (RuntimeException e) {
        log.warn("collab: final flush failed: {}", e.toString());
      }
    }
    rooms.clear();
  }

  @PreDestroy
  public void shutdown() {
    drain();
    try {
      listener.stop();
      listener.destroy();
    } catch (Exception ignored) {
      // shutting down
    }
    scheduler.shutdownNow();
  }
}
