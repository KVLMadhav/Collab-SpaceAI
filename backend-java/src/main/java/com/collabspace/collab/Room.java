package com.collabspace.collab;

import com.collabspace.collab.yjs.YDoc;
import com.collabspace.common.ApiException;
import com.collabspace.identity.Actor;
import com.collabspace.sheets.Dtos;
import com.collabspace.sheets.content.SheetType;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The live document of one sheet on this API instance.
 *
 * <p>Concurrency: every change to the document, awareness, connections and pending list happens
 * while holding this object's monitor. Database work (persist, snapshot, compaction) runs outside
 * the monitor on the hub's scheduler, serialized by its own lock, so a slow database never blocks
 * message handling.
 */
public final class Room {
  private static final Logger log = LoggerFactory.getLogger(Room.class);

  /** Origin of an update merged from a REST save (no connection). */
  record UserOrigin(UUID userId) {}

  private record Pending(byte[] update, Conn conn, long n, UUID userId, long at) {}

  final CollabHub hub;
  final UUID workspaceId;
  final UUID sheetId;
  final SheetType type;
  final YDoc doc = new YDoc();
  final Awareness awareness = new Awareness(System::currentTimeMillis);
  final Set<Conn> conns = new LinkedHashSet<>();
  int epoch;
  boolean disposed;

  private final List<Pending> pending = new ArrayList<>();
  /** Arrival time of the oldest edit in the batch being written now, or Long.MAX_VALUE (persist-lag metric). */
  private long inFlightSince = Long.MAX_VALUE;
  private UUID lastEditor;
  private int rowsSinceCompact;
  private ScheduledFuture<?> persistTimer;
  private ScheduledFuture<?> snapshotTimer;
  private ScheduledFuture<?> idleTimer;
  private ScheduledFuture<?> awarenessTimer;
  private long snapshotFirstRequest;
  private boolean snapshotRunning;
  private boolean snapshotAgain;
  private final ReentrantLock persistLock = new ReentrantLock();
  private final ReentrantLock snapshotLock = new ReentrantLock();

  Room(CollabHub hub, UUID workspaceId, UUID sheetId, SheetType type) {
    this.hub = hub;
    this.workspaceId = workspaceId;
    this.sheetId = sheetId;
    this.type = type;
  }

  /** Load (or create) the durable document, then start relaying changes. */
  void load() {
    CollabStore.StoredDocument stored = hub.store.loadOrCreate(workspaceId, sheetId, type);
    synchronized (this) {
      epoch = stored.epoch();
      rowsSinceCompact = stored.updates().size();
      doc.applyUpdate(stored.snapshot(), "load");
      for (CollabStore.Update u : stored.updates()) {
        doc.applyUpdate(u.data(), "load");
      }
      doc.onUpdate(this::onDocUpdate);
      awareness.onUpdate(this::onAwarenessUpdate);
      awarenessTimer = hub.scheduler.scheduleWithFixedDelay(() -> {
        synchronized (this) {
          if (!disposed) {
            awareness.removeOutdated();
          }
        }
      }, 3, 3, TimeUnit.SECONDS);
    }
  }

  // Called with the monitor held (documents are only changed under it).
  private void onDocUpdate(byte[] update, Object origin) {
    byte[] frame = Protocol.syncFrame(Protocol.SYNC_UPDATE, update);
    for (Conn c : conns) {
      if (c != origin) {
        c.send(frame);
      }
    }
    if ("redis".equals(origin) || "load".equals(origin)) {
      return;
    }
    Conn conn = origin instanceof Conn c ? c : null;
    UUID userId = conn != null ? conn.userId : origin instanceof UserOrigin u ? u.userId() : null;
    if (userId != null) {
      lastEditor = userId;
    }
    pending.add(new Pending(update, conn, conn == null ? 0 : conn.received, userId, System.currentTimeMillis()));
    hub.relay(sheetId, CollabHub.RELAY_UPDATE, update);
    schedulePersist();
    scheduleSnapshot();
  }

  private void onAwarenessUpdate(Awareness.Change change, Object origin) {
    byte[] update = awareness.encodeUpdate(change.all());
    byte[] frame = Protocol.awarenessFrame(update);
    for (Conn c : conns) {
      c.send(frame);
    }
    if (!"redis".equals(origin)) {
      hub.relay(sheetId, CollabHub.RELAY_AWARENESS, update);
    }
  }

  /** When the oldest edit still waiting for the update log arrived ({@code Long.MAX_VALUE} when none). */
  synchronized long oldestPendingAt() {
    return Math.min(inFlightSince, pending.isEmpty() ? Long.MAX_VALUE : pending.get(0).at());
  }

  synchronized boolean hasPendingFrom(Conn c) {
    for (Pending p : pending) {
      if (p.conn() == c) {
        return true;
      }
    }
    return false;
  }

  private void schedulePersist() {
    if (persistTimer == null || persistTimer.isDone()) {
      persistTimer = hub.scheduler.schedule(this::persistSafely, hub.opts.persistDelayMs(), TimeUnit.MILLISECONDS);
    }
  }

  private void persistSafely() {
    try {
      persist();
    } catch (RuntimeException e) {
      log.warn("collab: persist failed for sheet {}: {}", sheetId, e.toString());
    }
  }

  /**
   * Append everything pending as ONE merged update row, then acknowledge it to the connections
   * that sent it. On a database error the batch goes back to the front and is retried.
   */
  void persist() {
    persistLock.lock();
    try {
      List<Pending> batch;
      int ep;
      synchronized (this) {
        if (pending.isEmpty() || disposed && !closing) {
          return;
        }
        batch = new ArrayList<>(pending);
        pending.clear();
        inFlightSince = batch.get(0).at();
        ep = epoch;
      }
      UUID author = null;
      List<byte[]> updates = new ArrayList<>();
      for (Pending p : batch) {
        updates.add(p.update());
        if (p.userId() != null) {
          author = p.userId();
        }
      }
      boolean ok;
      try {
        ok = hub.store.appendUpdate(workspaceId, sheetId, ep, YDoc.mergeUpdates(updates), author);
      } catch (RuntimeException e) {
        hub.metrics.collabPersistFailure();
        synchronized (this) {
          inFlightSince = Long.MAX_VALUE;
          pending.addAll(0, batch);
          if (!disposed) {
            persistTimer = hub.scheduler.schedule(this::persistSafely, 1, TimeUnit.SECONDS);
          }
        }
        throw e;
      }
      synchronized (this) {
        inFlightSince = Long.MAX_VALUE;
      }
      if (!ok) {
        // The epoch moved on (a restore on another instance): this copy is obsolete.
        log.warn("collab: sheet {} epoch {} is gone, resetting the room", sheetId, ep);
        hub.resetRoom(sheetId, null);
        return;
      }
      long savedAt = System.currentTimeMillis();
      for (Pending p : batch) hub.metrics.collabEditSaved(savedAt - p.at());
      boolean compactNow;
      synchronized (this) {
        rowsSinceCompact++;
        Map<Conn, Long> acks = new LinkedHashMap<>();
        for (Pending p : batch) {
          if (p.conn() != null) {
            acks.merge(p.conn(), p.n(), Math::max);
          }
        }
        for (Map.Entry<Conn, Long> e : acks.entrySet()) {
          Conn c = e.getKey();
          long n = hasPendingFrom(c) ? e.getValue() : c.received;
          c.control(Map.of("t", "saved", "n", n));
        }
        compactNow = rowsSinceCompact >= hub.opts.compactAfterUpdates();
      }
      if (compactNow) {
        hub.scheduler.execute(() -> {
          try {
            compact();
          } catch (RuntimeException e) {
            log.warn("collab: compaction failed for sheet {}: {}", sheetId, e.toString());
          }
        });
      }
    } finally {
      persistLock.unlock();
    }
  }

  void compact() {
    byte[] extra;
    int ep;
    synchronized (this) {
      extra = doc.encodeStateAsUpdate();
      ep = epoch;
    }
    CollabStore.Compacted c = hub.store.compact(workspaceId, sheetId, ep, extra);
    if (c != null) {
      synchronized (this) {
        rowsSinceCompact = 0;
      }
    }
  }

  /** Debounced snapshot, at most snapshotMaxWaitMs after the first change in a burst. */
  synchronized void scheduleSnapshot() {
    if (disposed) {
      return;
    }
    long now = System.currentTimeMillis();
    if (snapshotFirstRequest == 0) {
      snapshotFirstRequest = now;
    }
    long delay = Math.min(hub.opts.snapshotDebounceMs(), Math.max(0, snapshotFirstRequest + hub.opts.snapshotMaxWaitMs() - now));
    if (snapshotTimer != null) {
      snapshotTimer.cancel(false);
    }
    snapshotTimer = hub.scheduler.schedule(() -> {
      try {
        snapshot(SnapshotMode.AUTO, null, null);
      } catch (RuntimeException e) {
        log.warn("collab: snapshot failed for sheet {}: {}", sheetId, e.toString());
      }
    }, delay, TimeUnit.MILLISECONDS);
  }

  enum SnapshotMode {
    /** Debounced background snapshot: skipped (and repeated later) when one is already running. */
    AUTO,
    /** Wait for a running snapshot, then write one (restore and room unload). */
    FLUSH,
    /** A named checkpoint revision requested by a user: errors reach the caller. */
    CHECKPOINT
  }

  private volatile boolean closing;

  /**
   * Materialize the document and write it to the head through the same write path as a REST save.
   * Validation failures are reported to the room; transient failures are retried.
   */
  Dtos.SaveSheetContentResponse snapshot(SnapshotMode mode, String label, Actor actor) {
    boolean checkpoint = mode == SnapshotMode.CHECKPOINT;
    synchronized (this) {
      if (snapshotRunning && mode == SnapshotMode.AUTO) {
        snapshotAgain = true;
        return null;
      }
    }
    snapshotLock.lock();
    Dtos.SaveSheetContentResponse result = null;
    try {
      synchronized (this) {
        snapshotRunning = true;
        snapshotFirstRequest = 0;
        if (snapshotTimer != null) {
          snapshotTimer.cancel(false);
        }
      }
      try {
        persist();
        ObjectNode content;
        UUID editor;
        synchronized (this) {
          content = CollabDoc.materialize(doc, type, CollabDoc.Mode.STORAGE);
          editor = lastEditor;
        }
        Actor who = actor != null ? actor : editor == null ? null : new Actor(editor, null, "collab-" + sheetId, null);
        if (who == null) {
          return null;
        }
        try {
          result = hub.contents.writeFromCollaboration(who, workspaceId, sheetId, content, checkpoint, label);
          if (result != null && !result.unchanged()) {
            Map<String, Object> msg = new LinkedHashMap<>();
            msg.put("t", "snapshot");
            msg.put("version", result.version());
            msg.put("checksum", result.checksum());
            broadcast(msg);
          }
        } catch (ApiException e) {
          if (e.status() == 400 || e.status() == 413) {
            log.warn("collab: snapshot of sheet {} rejected by validation: {}", sheetId, e.code());
            hub.metrics.collabSnapshotFailure("validation");
            Map<String, Object> msg = new LinkedHashMap<>();
            msg.put("t", "snapshot_failed");
            msg.put("code", e.code());
            msg.put("message", e.getMessage());
            broadcast(msg);
            if (checkpoint) {
              throw e;
            }
            return null;
          }
          if (e.status() == 404) {
            return null; // sheet deleted meanwhile
          }
          throw e;
        }
      } catch (RuntimeException e) {
        if (checkpoint) {
          throw e;
        }
        log.warn("collab: snapshot of sheet {} failed, will retry: {}", sheetId, e.toString());
        hub.metrics.collabSnapshotFailure("error");
        // The CRDT log already holds the edits, so retrying the snapshot is safe and idempotent.
        synchronized (this) {
          if (!disposed) {
            snapshotAgain = true;
          }
        }
      }
      return result;
    } finally {
      boolean again;
      synchronized (this) {
        snapshotRunning = false;
        again = snapshotAgain && !disposed;
        snapshotAgain = false;
      }
      snapshotLock.unlock();
      if (again) {
        scheduleSnapshot();
      }
    }
  }

  synchronized void broadcast(Object msg) {
    for (Conn c : conns) {
      c.control(msg);
    }
  }

  /** Returns false when the room was disposed meanwhile (the caller joins again). */
  synchronized boolean add(Conn c) {
    if (disposed) {
      return false;
    }
    if (idleTimer != null) {
      idleTimer.cancel(false);
      idleTimer = null;
    }
    conns.add(c);
    return true;
  }

  synchronized void remove(Conn c) {
    if (!conns.remove(c)) {
      return;
    }
    if (!c.clientIds.isEmpty()) {
      awareness.removeStates(List.copyOf(c.clientIds), c);
    }
    if (conns.isEmpty() && !disposed) {
      idleTimer = hub.scheduler.schedule(() -> hub.unload(this), hub.opts.roomIdleMs(), TimeUnit.MILLISECONDS);
    }
  }

  synchronized ObjectNode content(CollabDoc.Mode mode) {
    return CollabDoc.materialize(doc, type, mode);
  }

  /** Flush everything durable (when {@code persistFirst}), then stop all timers. */
  void close(boolean persistFirst) {
    synchronized (this) {
      if (disposed && !persistFirst) {
        disposed = true;
        cancelTimers();
        return;
      }
      cancelTimers();
    }
    if (persistFirst) {
      closing = true;
      try {
        snapshot(SnapshotMode.FLUSH, null, null);
        boolean compactNow;
        synchronized (this) {
          compactNow = rowsSinceCompact > 0;
        }
        if (compactNow) {
          compact();
        }
      } catch (RuntimeException e) {
        log.warn("collab: final flush failed for sheet {}: {}", sheetId, e.toString());
      } finally {
        closing = false;
      }
    }
    synchronized (this) {
      disposed = true;
      cancelTimers();
    }
  }

  private void cancelTimers() {
    for (ScheduledFuture<?> t : new ScheduledFuture<?>[] {persistTimer, snapshotTimer, idleTimer, awarenessTimer}) {
      if (t != null) {
        t.cancel(false);
      }
    }
  }
}
