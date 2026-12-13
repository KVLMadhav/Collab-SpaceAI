package com.collabspace.collab.yjs;

import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import java.util.function.Function;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * A Yjs-compatible document: reads and writes update format v1, so it can sync with yjs clients.
 * Garbage collection is always on. Updates whose dependencies are missing are kept in memory and
 * applied once the dependencies arrive, as yjs does; they are not part of encodeStateAsUpdate.
 */
public final class YDoc {
  private static final Logger log = LoggerFactory.getLogger(YDoc.class);
  private static final SecureRandom RANDOM = new SecureRandom();
  private static final int MAX_PENDING_BYTES = 4 * 1024 * 1024;

  /** Called with each transaction's update and the transaction origin. */
  public interface UpdateListener {
    void onUpdate(byte[] update, Object origin);
  }

  long clientId;

  public YDoc() {
    this(randomClientId());
  }

  /** A document with a fixed client id (tests and deterministic replays only). */
  public YDoc(long clientId) {
    this.clientId = clientId & 0xffffffffL;
  }

  final StructStore store = new StructStore();
  private final Map<String, YType> share = new LinkedHashMap<>();
  private final List<UpdateListener> listeners = new ArrayList<>();
  private Transaction current;
  private List<byte[]> pendingStructs = new ArrayList<>();
  private Map<Long, Long> pendingMissing = new HashMap<>();
  private int pendingBytes;
  private DeleteSet pendingDs = new DeleteSet();

  static long randomClientId() {
    return RANDOM.nextInt() & 0xffffffffL;
  }

  public long clientId() {
    return clientId;
  }

  public void onUpdate(UpdateListener listener) {
    listeners.add(listener);
  }

  /** A root type. The first caller decides the type ref; later calls return the same instance. */
  public YType get(String key, int typeRef) {
    return share.computeIfAbsent(key, k -> {
      YType t = new YType(typeRef, null);
      t.doc = this;
      t.rootKey = k;
      return t;
    });
  }

  public YType getMap(String key) {
    return get(key, YType.MAP);
  }

  public YType getText(String key) {
    return get(key, YType.TEXT);
  }

  /** Root keys that have been created, in creation order. */
  public List<String> rootKeys() {
    return new ArrayList<>(share.keySet());
  }

  public boolean hasPending() {
    return !pendingStructs.isEmpty() || !pendingDs.isEmpty();
  }

  public <T> T transact(Function<Transaction, T> fn, Object origin) {
    return transact(fn, origin, true);
  }

  public void transactVoid(Consumer<Transaction> fn, Object origin) {
    transact(tr -> {
      fn.accept(tr);
      return null;
    }, origin, true);
  }

  private <T> T transact(Function<Transaction, T> fn, Object origin, boolean local) {
    if (current != null) {
      return fn.apply(current);
    }
    Transaction tr = new Transaction(this, origin, local);
    current = tr;
    try {
      return fn.apply(tr);
    } finally {
      current = null;
      cleanup(tr);
    }
  }

  // ---- encoding ----

  public Map<Long, Long> stateVector() {
    return store.getStateVector();
  }

  public byte[] encodeStateVector() {
    Lib0Encoder e = new Lib0Encoder();
    writeStateVector(e, store.getStateVector());
    return e.toByteArray();
  }

  static void writeStateVector(Lib0Encoder e, Map<Long, Long> sv) {
    e.writeVarUint(sv.size());
    sv.entrySet().stream().sorted((a, b) -> Long.compare(b.getKey(), a.getKey())).forEach(en -> {
      e.writeVarUint(en.getKey());
      e.writeVarUint(en.getValue());
    });
  }

  public static Map<Long, Long> decodeStateVector(byte[] bytes) {
    Lib0Decoder d = new Lib0Decoder(bytes);
    int n = d.readLength();
    if (n > d.remaining()) {
      throw new YjsException("unexpected end of message");
    }
    Map<Long, Long> sv = new HashMap<>();
    for (int i = 0; i < n; i++) {
      long client = d.readVarUint();
      sv.put(client, d.readVarUint());
    }
    return sv;
  }

  public byte[] encodeStateAsUpdate() {
    return encodeStateAsUpdate(Map.of());
  }

  public byte[] encodeStateAsUpdate(byte[] encodedTargetStateVector) {
    return encodeStateAsUpdate(decodeStateVector(encodedTargetStateVector));
  }

  /**
   * Every struct the target lacks plus the whole delete set (encodeStateAsUpdate). Like yjs, structs
   * and deletes still waiting for missing dependencies are included, so a peer that syncs from this
   * document also receives what this document could not apply yet.
   */
  public byte[] encodeStateAsUpdate(Map<Long, Long> targetStateVector) {
    Lib0Encoder e = new Lib0Encoder();
    writeClientsStructs(e, targetStateVector);
    DeleteSet.fromStructStore(store).write(e);
    byte[] main = e.toByteArray();
    if (pendingStructs.isEmpty() && pendingDs.isEmpty()) {
      return main;
    }
    List<byte[]> parts = new ArrayList<>();
    parts.add(main);
    if (!pendingDs.isEmpty()) {
      Lib0Encoder pe = new Lib0Encoder();
      pe.writeVarUint(0);
      pendingDs.sortAndMerge();
      pendingDs.write(pe);
      parts.add(pe.toByteArray());
    }
    parts.addAll(pendingStructs);
    return mergeAndDiff(parts, targetStateVector);
  }

  /** Merges v1 updates into one (mergeUpdates). Throws YjsException on a malformed update. */
  public static byte[] mergeUpdates(List<byte[]> updates) {
    return mergeAndDiff(updates, Map.of());
  }

  /** The part of an update that a peer with the given state vector lacks (diffUpdate). */
  public static byte[] diffUpdate(byte[] update, Map<Long, Long> stateVector) {
    return mergeAndDiff(List.of(update), stateVector);
  }

  private record Piece(AbstractStruct struct, int offset) {}

  private static byte[] mergeAndDiff(List<byte[]> updates, Map<Long, Long> sv) {
    YDoc scratch = new YDoc(0);
    Map<Long, List<AbstractStruct>> all = new HashMap<>();
    DeleteSet ds = new DeleteSet();
    for (byte[] u : updates) {
      Decoded d = scratch.decode(u);
      d.refs().forEach((client, structs) -> all.computeIfAbsent(client, k -> new ArrayList<>()).addAll(structs));
      ds.addAll(d.ds());
    }
    ds.sortAndMerge();
    Map<Long, List<Piece>> out = new HashMap<>();
    Map<Long, Long> firstClock = new HashMap<>();
    for (Map.Entry<Long, List<AbstractStruct>> en : all.entrySet()) {
      long client = en.getKey();
      // Structs with the same ID are identical in every update, so the merge is the union of the
      // clock ranges; gaps become Skip structs.
      List<AbstractStruct> structs = new ArrayList<>(en.getValue().stream().filter(x -> !(x instanceof Skip)).toList());
      structs.sort((a, b) -> a.id.clock() != b.id.clock() ? Long.compare(a.id.clock(), b.id.clock()) : Integer.compare(b.length, a.length));
      long cursor = sv.getOrDefault(client, 0L);
      List<Piece> pieces = new ArrayList<>();
      for (AbstractStruct s : structs) {
        long start = s.id.clock();
        long end = start + s.length;
        if (end <= cursor) {
          continue;
        }
        if (pieces.isEmpty()) {
          firstClock.put(client, Math.max(start, cursor));
          pieces.add(new Piece(s, (int) Math.max(0, cursor - start)));
        } else if (start > cursor) {
          pieces.add(new Piece(new Skip(new ID(client, cursor), (int) (start - cursor)), 0));
          pieces.add(new Piece(s, 0));
        } else {
          pieces.add(new Piece(s, (int) (cursor - start)));
        }
        cursor = end;
      }
      if (!pieces.isEmpty()) {
        out.put(client, pieces);
      }
    }
    Lib0Encoder e = new Lib0Encoder();
    e.writeVarUint(out.size());
    out.entrySet().stream().sorted((a, b) -> Long.compare(b.getKey(), a.getKey())).forEach(en -> {
      e.writeVarUint(en.getValue().size());
      e.writeVarUint(en.getKey());
      e.writeVarUint(firstClock.get(en.getKey()));
      for (Piece p : en.getValue()) {
        p.struct().write(e, p.offset());
      }
    });
    ds.write(e);
    return e.toByteArray();
  }

  private void writeClientsStructs(Lib0Encoder e, Map<Long, Long> target) {
    Map<Long, Long> sm = new HashMap<>();
    target.forEach((client, clock) -> {
      if (store.getState(client) > clock) {
        sm.put(client, clock);
      }
    });
    store.getStateVector().forEach((client, clock) -> {
      if (!target.containsKey(client)) {
        sm.put(client, 0L);
      }
    });
    e.writeVarUint(sm.size());
    sm.entrySet().stream().sorted((a, b) -> Long.compare(b.getKey(), a.getKey())).forEach(en -> {
      List<AbstractStruct> structs = store.clients.get(en.getKey());
      long clock = Math.max(en.getValue(), structs.get(0).id.clock());
      int startNew = StructStore.findIndexSS(structs, clock);
      e.writeVarUint(structs.size() - startNew);
      e.writeVarUint(en.getKey());
      e.writeVarUint(clock);
      AbstractStruct first = structs.get(startNew);
      first.write(e, (int) (clock - first.id.clock()));
      for (int i = startNew + 1; i < structs.size(); i++) {
        structs.get(i).write(e, 0);
      }
    });
  }

  // ---- applying updates ----

  /** Applies a v1 update. Throws YjsException, before changing anything, when it is malformed. */
  public void applyUpdate(byte[] update, Object origin) {
    Decoded decoded = decode(update);
    transact(tr -> {
      applyDecoded(tr, decoded);
      for (int round = 0; round < 1000 && !pendingStructs.isEmpty() && pendingReady(); round++) {
        List<byte[]> retry = pendingStructs;
        pendingStructs = new ArrayList<>();
        pendingMissing = new HashMap<>();
        pendingBytes = 0;
        for (byte[] u : retry) {
          applyDecoded(tr, decode(u));
        }
      }
      return null;
    }, origin, false);
  }

  private boolean pendingReady() {
    for (Map.Entry<Long, Long> e : pendingMissing.entrySet()) {
      if (e.getValue() < store.getState(e.getKey())) {
        return true;
      }
    }
    return false;
  }

  private record Decoded(Map<Long, List<AbstractStruct>> refs, DeleteSet ds) {}

  private Decoded decode(byte[] update) {
    Lib0Decoder d = new Lib0Decoder(update);
    Map<Long, List<AbstractStruct>> refs = readClientsStructRefs(d);
    DeleteSet ds = DeleteSet.read(d);
    return new Decoded(refs, ds);
  }

  private Map<Long, List<AbstractStruct>> readClientsStructRefs(Lib0Decoder d) {
    Map<Long, List<AbstractStruct>> clientRefs = new HashMap<>();
    int numStateUpdates = d.readLength();
    if (numStateUpdates > d.remaining()) {
      throw new YjsException("unexpected end of message");
    }
    for (int i = 0; i < numStateUpdates; i++) {
      int numStructs = d.readLength();
      if (numStructs > d.remaining()) {
        throw new YjsException("unexpected end of message");
      }
      long client = d.readVarUint();
      if (client > 0xffffffffL) {
        throw new YjsException("client id out of range");
      }
      long clock = d.readVarUint();
      List<AbstractStruct> refs = new ArrayList<>(numStructs);
      if (clientRefs.put(client, refs) != null) {
        throw new YjsException("duplicate client in update");
      }
      for (int k = 0; k < numStructs; k++) {
        int info = d.readUint8();
        switch (info & 31) {
          case 0: {
            int len = positive(d.readLength());
            refs.add(new GC(new ID(client, clock), len));
            clock += len;
            break;
          }
          case 10: {
            int len = positive(d.readLength());
            refs.add(new Skip(new ID(client, clock), len));
            clock += len;
            break;
          }
          default: {
            boolean cantCopyParentInfo = (info & 0xc0) == 0;
            ID origin = (info & 0x80) != 0 ? new ID(d.readVarUint(), d.readVarUint()) : null;
            ID rightOrigin = (info & 0x40) != 0 ? new ID(d.readVarUint(), d.readVarUint()) : null;
            Object parent = null;
            String parentSub = null;
            if (cantCopyParentInfo) {
              boolean rootParent = d.readVarUint() == 1;
              parent = rootParent ? get(d.readVarString(), YType.MAP) : new ID(d.readVarUint(), d.readVarUint());
              if ((info & 0x20) != 0) {
                parentSub = d.readVarString();
              }
            }
            Content content = Content.read(d, info & 31, this);
            if (content.getLength() == 0) {
              throw new YjsException("empty item");
            }
            Item item = new Item(new ID(client, clock), null, origin, null, rightOrigin, parent, parentSub, content);
            refs.add(item);
            clock += item.length;
          }
        }
        if (clock > Lib0Decoder.MAX_SAFE_INTEGER) {
          throw new YjsException("clock out of range");
        }
      }
    }
    return clientRefs;
  }

  private static int positive(int len) {
    if (len <= 0) {
      throw new YjsException("empty struct");
    }
    return len;
  }

  private static final class Target {
    List<AbstractStruct> refs;
    int i;

    Target(List<AbstractStruct> refs) {
      this.refs = refs;
    }
  }

  private void applyDecoded(Transaction tr, Decoded decoded) {
    integrateStructs(tr, decoded.refs);
    DeleteSet unapplied = applyDeleteSet(tr, decoded.ds);
    if (!pendingDs.isEmpty()) {
      DeleteSet previous = pendingDs;
      pendingDs = new DeleteSet();
      unapplied.addAll(applyDeleteSet(tr, previous));
    }
    unapplied.sortAndMerge();
    pendingDs = unapplied;
  }

  /** integrateStructs in Encoding.js; structs that cannot be applied yet go to pendingStructs. */
  private void integrateStructs(Transaction tr, Map<Long, List<AbstractStruct>> clientsStructRefs) {
    Map<Long, Target> targets = new HashMap<>();
    clientsStructRefs.forEach((client, refs) -> targets.put(client, new Target(refs)));
    List<Long> ids = new ArrayList<>(targets.keySet());
    ids.sort(Comparator.naturalOrder());
    if (ids.isEmpty()) {
      return;
    }
    List<AbstractStruct> stack = new ArrayList<>();
    Map<Long, List<AbstractStruct>> rest = new HashMap<>();
    Map<Long, Long> missingSV = new HashMap<>();
    Map<Long, Long> state = new HashMap<>();

    Target cur = nextTarget(targets, ids);
    if (cur == null) {
      return;
    }
    AbstractStruct stackHead = cur.refs.get(cur.i++);
    while (true) {
      if (!(stackHead instanceof Skip)) {
        AbstractStruct head = stackHead;
        long localClock = state.computeIfAbsent(head.id.client(), c -> store.getState(c));
        long offset = localClock - head.id.clock();
        if (offset < 0) {
          stack.add(head);
          minMissing(missingSV, head.id.client(), head.id.clock() - 1);
          addStackToRest(stack, targets, ids, rest);
        } else {
          long missing = head.getMissing(tr, store);
          if (missing != -1) {
            stack.add(head);
            Target structRefs = targets.get(missing);
            if (structRefs == null || structRefs.refs.size() == structRefs.i) {
              minMissing(missingSV, missing, store.getState(missing));
              addStackToRest(stack, targets, ids, rest);
            } else {
              stackHead = structRefs.refs.get(structRefs.i++);
              continue;
            }
          } else if (offset == 0 || offset < head.length) {
            head.integrate(tr, (int) offset);
            state.put(head.id.client(), head.id.clock() + head.length);
          }
        }
      }
      if (!stack.isEmpty()) {
        stackHead = stack.remove(stack.size() - 1);
      } else if (cur != null && cur.i < cur.refs.size()) {
        stackHead = cur.refs.get(cur.i++);
      } else {
        cur = nextTarget(targets, ids);
        if (cur == null) {
          break;
        }
        stackHead = cur.refs.get(cur.i++);
      }
    }
    if (!rest.isEmpty()) {
      Lib0Encoder e = new Lib0Encoder();
      e.writeVarUint(rest.size());
      rest.entrySet().stream().sorted((a, b) -> Long.compare(b.getKey(), a.getKey())).forEach(en -> {
        List<AbstractStruct> structs = en.getValue();
        e.writeVarUint(structs.size());
        e.writeVarUint(en.getKey());
        e.writeVarUint(structs.get(0).id.clock());
        for (AbstractStruct s : structs) {
          s.write(e, 0);
        }
      });
      e.writeVarUint(0);
      byte[] bytes = e.toByteArray();
      if (pendingBytes + bytes.length > MAX_PENDING_BYTES) {
        log.warn("dropping pending collaboration updates over the {} byte limit", MAX_PENDING_BYTES);
        pendingStructs = new ArrayList<>();
        pendingMissing = new HashMap<>();
        pendingBytes = 0;
        return;
      }
      pendingStructs.add(bytes);
      pendingBytes += bytes.length;
      missingSV.forEach((client, clock) -> minMissing(pendingMissing, client, clock));
    }
  }

  private static void minMissing(Map<Long, Long> sv, long client, long clock) {
    Long m = sv.get(client);
    if (m == null || m > clock) {
      sv.put(client, clock);
    }
  }

  private static Target nextTarget(Map<Long, Target> targets, List<Long> ids) {
    while (!ids.isEmpty()) {
      Target t = targets.get(ids.get(ids.size() - 1));
      if (t != null && t.i < t.refs.size()) {
        return t;
      }
      ids.remove(ids.size() - 1);
    }
    return null;
  }

  private static void addStackToRest(List<AbstractStruct> stack, Map<Long, Target> targets, List<Long> ids, Map<Long, List<AbstractStruct>> rest) {
    for (AbstractStruct item : stack) {
      long client = item.id.client();
      Target inapplicable = targets.get(client);
      if (inapplicable != null) {
        inapplicable.i--;
        rest.put(client, new ArrayList<>(inapplicable.refs.subList(inapplicable.i, inapplicable.refs.size())));
        targets.remove(client);
        inapplicable.i = 0;
        inapplicable.refs = List.of();
      } else {
        rest.put(client, new ArrayList<>(List.of(item)));
      }
      ids.removeIf(c -> c == client);
    }
    stack.clear();
  }

  /** readAndApplyDeleteSet: returns the ranges beyond the local state. */
  private DeleteSet applyDeleteSet(Transaction tr, DeleteSet ds) {
    DeleteSet unapplied = new DeleteSet();
    ds.clients.forEach((client, ranges) -> {
      List<AbstractStruct> structs = store.clients.getOrDefault(client, List.of());
      long state = store.getState(client);
      for (DeleteSet.Range range : ranges) {
        long clock = range.clock;
        long clockEnd = clock + range.len;
        if (range.len <= 0) {
          continue;
        }
        if (clock < state) {
          if (state < clockEnd) {
            unapplied.add(client, state, clockEnd - state);
          }
          int index = StructStore.findIndexSS(structs, clock);
          AbstractStruct struct = structs.get(index);
          if (!struct.deleted() && struct.id.clock() < clock) {
            structs.add(index + 1, ((Item) struct).split(tr, (int) (clock - struct.id.clock())));
            index++;
          }
          while (index < structs.size()) {
            struct = structs.get(index++);
            if (struct.id.clock() < clockEnd) {
              if (!struct.deleted()) {
                if (clockEnd < struct.id.clock() + struct.length) {
                  structs.add(index, ((Item) struct).split(tr, (int) (clockEnd - struct.id.clock())));
                }
                ((Item) struct).delete(tr);
              }
            } else {
              break;
            }
          }
        } else {
          unapplied.add(client, clock, clockEnd - clock);
        }
      }
    });
    return unapplied;
  }

  // ---- transaction cleanup ----

  private void cleanup(Transaction tr) {
    DeleteSet ds = tr.deleteSet;
    ds.sortAndMerge();
    Map<Long, Long> afterState = store.getStateVector();
    tryGcDeleteSet(ds);
    tryMergeDeleteSet(ds);
    afterState.forEach((client, clock) -> {
      long beforeClock = tr.beforeState.getOrDefault(client, 0L);
      if (beforeClock != clock) {
        List<AbstractStruct> structs = store.clients.get(client);
        int firstChangePos = Math.max(StructStore.findIndexSS(structs, beforeClock), 1);
        for (int i = structs.size() - 1; i >= firstChangePos; ) {
          i -= 1 + tryToMergeWithLefts(structs, i);
        }
      }
    });
    for (int i = tr.mergeStructs.size() - 1; i >= 0; i--) {
      ID id = tr.mergeStructs.get(i).id;
      List<AbstractStruct> structs = store.clients.get(id.client());
      int replacedStructPos = StructStore.findIndexSS(structs, id.clock());
      if (replacedStructPos + 1 < structs.size()) {
        if (tryToMergeWithLefts(structs, replacedStructPos + 1) > 1) {
          continue;
        }
      }
      if (replacedStructPos > 0) {
        tryToMergeWithLefts(structs, replacedStructPos);
      }
    }
    if (!tr.local && !afterState.getOrDefault(clientId, 0L).equals(tr.beforeState.getOrDefault(clientId, 0L))) {
      log.info("client id collision in a collaboration document, choosing a new one");
      clientId = randomClientId();
    }
    boolean stateChanged = false;
    for (Map.Entry<Long, Long> e : afterState.entrySet()) {
      if (!e.getValue().equals(tr.beforeState.get(e.getKey()))) {
        stateChanged = true;
        break;
      }
    }
    if ((ds.isEmpty() && !stateChanged) || listeners.isEmpty()) {
      return;
    }
    Lib0Encoder e = new Lib0Encoder();
    writeClientsStructs(e, tr.beforeState);
    ds.write(e);
    byte[] update = e.toByteArray();
    for (UpdateListener l : List.copyOf(listeners)) {
      l.onUpdate(update, tr.origin);
    }
  }

  private void tryGcDeleteSet(DeleteSet ds) {
    ds.clients.forEach((client, ranges) -> {
      List<AbstractStruct> structs = store.clients.get(client);
      for (int di = ranges.size() - 1; di >= 0; di--) {
        DeleteSet.Range r = ranges.get(di);
        long end = r.clock + r.len;
        for (int si = StructStore.findIndexSS(structs, r.clock); si < structs.size(); si++) {
          AbstractStruct struct = structs.get(si);
          if (struct.id.clock() >= end) {
            break;
          }
          if (struct instanceof Item item && item.deleted) {
            item.gc(store, false);
          }
        }
      }
    });
  }

  private void tryMergeDeleteSet(DeleteSet ds) {
    ds.clients.forEach((client, ranges) -> {
      List<AbstractStruct> structs = store.clients.get(client);
      for (int di = ranges.size() - 1; di >= 0; di--) {
        DeleteSet.Range r = ranges.get(di);
        int si = Math.min(structs.size() - 1, 1 + StructStore.findIndexSS(structs, r.clock + r.len - 1));
        while (si > 0 && structs.get(si).id.clock() >= r.clock) {
          si -= 1 + tryToMergeWithLefts(structs, si);
        }
      }
    });
  }

  private static int tryToMergeWithLefts(List<AbstractStruct> structs, int pos) {
    AbstractStruct right = structs.get(pos);
    AbstractStruct left = structs.get(pos - 1);
    int i = pos;
    for (; i > 0; right = left, left = i - 2 >= 0 ? structs.get(i - 2) : null, i--) {
      if (left.deleted() == right.deleted() && left.getClass() == right.getClass()) {
        if (left.mergeWith(right)) {
          if (right instanceof Item ri && ri.parentSub != null && ((YType) ri.parent).map.get(ri.parentSub) == ri) {
            ((YType) ri.parent).map.put(ri.parentSub, (Item) left);
          }
          continue;
        }
      }
      break;
    }
    int merged = pos - i;
    if (merged > 0) {
      structs.subList(pos + 1 - merged, pos + 1).clear();
    }
    return merged;
  }
}
