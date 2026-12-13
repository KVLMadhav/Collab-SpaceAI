package com.collabspace.collab;

import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.util.LinkedHashSet;
import java.util.Set;
import java.util.UUID;
import org.springframework.web.socket.BinaryMessage;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.PingMessage;
import org.springframework.web.socket.WebSocketSession;

/** One open WebSocket in a room. */
public final class Conn {
  final String id = UUID.randomUUID().toString();
  final WebSocketSession socket;
  final UUID userId;
  final UUID sessionId;
  final ObjectNode peer;
  final Room room;
  final CollabHub hub;
  /** Yjs client ids this connection may speak for in awareness (at most 4). */
  final Set<Long> clientIds = new LinkedHashSet<>();
  /** Held while a permission recheck runs; updates wait for it. */
  final Object authLock = new Object();
  volatile boolean canEdit;
  volatile String role;
  volatile String sheetStatus;
  volatile boolean alive = true;
  volatile boolean closed;
  /** Count of document updates received from this connection (acknowledged with "saved"). */
  long received;
  private double tokens = Protocol.RATE_BURST;
  private long lastRefill = System.nanoTime();

  Conn(CollabHub hub, WebSocketSession socket, UUID userId, UUID sessionId, ObjectNode peer, Room room) {
    this.hub = hub;
    this.socket = socket;
    this.userId = userId;
    this.sessionId = sessionId;
    this.peer = peer;
    this.room = room;
  }

  /** Token bucket: COLLAB_RATE_PER_SECOND sustained, COLLAB_RATE_BURST burst. */
  synchronized boolean allow() {
    long now = System.nanoTime();
    tokens = Math.min(Protocol.RATE_BURST, tokens + (now - lastRefill) / 1e9 * Protocol.RATE_PER_SECOND);
    lastRefill = now;
    if (tokens < 1) {
      return false;
    }
    tokens -= 1;
    return true;
  }

  void send(byte[] frame) {
    if (closed || !socket.isOpen()) {
      return;
    }
    try {
      socket.sendMessage(new BinaryMessage(frame));
    } catch (IOException | RuntimeException e) {
      close(Protocol.GOING_AWAY, "send failed");
    }
  }

  void control(Object msg) {
    send(Protocol.controlFrame(hub.json(msg)));
  }

  void ping() {
    try {
      socket.sendMessage(new PingMessage());
    } catch (IOException | RuntimeException ignored) {
      // closed
    }
  }

  void close(int code, String reason) {
    closed = true;
    try {
      socket.close(new CloseStatus(code, reason));
    } catch (IOException | RuntimeException ignored) {
      // already closed
    }
  }
}
