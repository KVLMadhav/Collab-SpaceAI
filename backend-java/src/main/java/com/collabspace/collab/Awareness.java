package com.collabspace.collab;

import com.collabspace.collab.yjs.Lib0Decoder;
import com.collabspace.collab.yjs.Lib0Encoder;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.LongSupplier;

/**
 * Server side of the y-protocols awareness CRDT. The server has no local state; it only keeps the
 * (already sanitized) states of the clients in a room and relays changes. States are kept as the
 * JSON text the wire carries. Not thread-safe: the owning room serializes access.
 */
public final class Awareness {
  public static final long OUTDATED_TIMEOUT_MS = 30_000;

  public record Change(List<Long> added, List<Long> updated, List<Long> removed) {
    public List<Long> all() {
      List<Long> out = new ArrayList<>(added);
      out.addAll(updated);
      out.addAll(removed);
      return out;
    }

    boolean empty() {
      return added.isEmpty() && updated.isEmpty() && removed.isEmpty();
    }
  }

  public interface Listener {
    void onUpdate(Change change, Object origin);
  }

  private record Meta(long clock, long lastUpdated) {}

  private final Map<Long, String> states = new LinkedHashMap<>();
  private final Map<Long, Meta> meta = new HashMap<>();
  private final List<Listener> listeners = new ArrayList<>();
  private final LongSupplier clock;

  public Awareness(LongSupplier clock) {
    this.clock = clock;
  }

  public void onUpdate(Listener l) {
    listeners.add(l);
  }

  public Map<Long, String> states() {
    return states;
  }

  private void emit(Change change, Object origin) {
    if (change.empty()) {
      return;
    }
    for (Listener l : List.copyOf(listeners)) {
      l.onUpdate(change, origin);
    }
  }

  /** Same rule as y-protocols applyAwarenessUpdate. */
  public void applyUpdate(byte[] update, Object origin) {
    Lib0Decoder d = new Lib0Decoder(update);
    long now = clock.getAsLong();
    List<Long> added = new ArrayList<>();
    List<Long> updated = new ArrayList<>();
    List<Long> removed = new ArrayList<>();
    int len = d.readLength();
    for (int i = 0; i < len; i++) {
      long id = d.readVarUint();
      long c = d.readVarUint();
      String json = d.readVarString();
      String state = "null".equals(json) ? null : json;
      Meta m = meta.get(id);
      String prev = states.get(id);
      long currClock = m == null ? 0 : m.clock();
      if (currClock < c || (currClock == c && state == null && states.containsKey(id))) {
        if (state == null) {
          states.remove(id);
        } else {
          states.put(id, state);
        }
        meta.put(id, new Meta(c, now));
        if (m == null && state != null) {
          added.add(id);
        } else if (m != null && state == null) {
          removed.add(id);
        } else if (state != null && !state.equals(prev)) {
          updated.add(id);
        }
      }
    }
    emit(new Change(added, updated, removed), origin);
  }

  public byte[] encodeUpdate(Collection<Long> clients) {
    Lib0Encoder e = new Lib0Encoder();
    e.writeVarUint(clients.size());
    for (long id : clients) {
      Meta m = meta.get(id);
      e.writeVarUint(id);
      e.writeVarUint(m == null ? 0 : m.clock());
      String s = states.get(id);
      e.writeVarString(s == null ? "null" : s);
    }
    return e.toByteArray();
  }

  public void removeStates(Collection<Long> clients, Object origin) {
    List<Long> removed = new ArrayList<>();
    for (long id : clients) {
      if (states.containsKey(id)) {
        states.remove(id);
        Meta m = meta.get(id);
        meta.put(id, new Meta((m == null ? 0 : m.clock()) + 1, clock.getAsLong()));
        removed.add(id);
      }
    }
    emit(new Change(List.of(), List.of(), removed), origin);
  }

  /** The y-protocols outdated check (run every few seconds). */
  public void removeOutdated() {
    long now = clock.getAsLong();
    List<Long> stale = new ArrayList<>();
    for (Long id : states.keySet()) {
      Meta m = meta.get(id);
      if (m != null && OUTDATED_TIMEOUT_MS <= now - m.lastUpdated()) {
        stale.add(id);
      }
    }
    if (!stale.isEmpty()) {
      removeStates(stale, "timeout");
    }
  }
}
