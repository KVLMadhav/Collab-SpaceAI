package com.collabspace.collab.yjs;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** Deleted clock ranges per client (yjs/src/utils/DeleteSet.js). */
final class DeleteSet {
  static final class Range {
    final long clock;
    long len;

    Range(long clock, long len) {
      this.clock = clock;
      this.len = len;
    }
  }

  final Map<Long, List<Range>> clients = new HashMap<>();

  void add(long client, long clock, long len) {
    clients.computeIfAbsent(client, k -> new ArrayList<>()).add(new Range(clock, len));
  }

  boolean isEmpty() {
    return clients.isEmpty();
  }

  void sortAndMerge() {
    clients.values().forEach(dels -> {
      dels.sort(Comparator.comparingLong(r -> r.clock));
      int j = 1;
      for (int i = 1; i < dels.size(); i++) {
        Range left = dels.get(j - 1);
        Range right = dels.get(i);
        if (left.clock + left.len >= right.clock) {
          left.len = Math.max(left.len, right.clock + right.len - left.clock);
        } else {
          if (j < i) {
            dels.set(j, right);
          }
          j++;
        }
      }
      while (dels.size() > j) {
        dels.remove(dels.size() - 1);
      }
    });
  }

  void addAll(DeleteSet other) {
    other.clients.forEach((client, ranges) -> ranges.forEach(r -> add(client, r.clock, r.len)));
  }

  static DeleteSet fromStructStore(StructStore store) {
    DeleteSet ds = new DeleteSet();
    store.clients.forEach((client, structs) -> {
      List<Range> items = new ArrayList<>();
      for (int i = 0; i < structs.size(); i++) {
        AbstractStruct struct = structs.get(i);
        if (struct.deleted()) {
          long clock = struct.id.clock();
          long len = struct.length;
          while (i + 1 < structs.size() && structs.get(i + 1).deleted()) {
            len += structs.get(++i).length;
          }
          items.add(new Range(clock, len));
        }
      }
      if (!items.isEmpty()) {
        ds.clients.put(client, items);
      }
    });
    return ds;
  }

  void write(Lib0Encoder encoder) {
    encoder.writeVarUint(clients.size());
    clients.entrySet().stream()
        .sorted((a, b) -> Long.compare(b.getKey(), a.getKey()))
        .forEach(e -> {
          encoder.writeVarUint(e.getKey());
          encoder.writeVarUint(e.getValue().size());
          for (Range r : e.getValue()) {
            encoder.writeVarUint(r.clock);
            encoder.writeVarUint(r.len);
          }
        });
  }

  static DeleteSet read(Lib0Decoder decoder) {
    DeleteSet ds = new DeleteSet();
    int numClients = decoder.readLength();
    if (numClients > decoder.remaining()) {
      throw new YjsException("unexpected end of message");
    }
    for (int i = 0; i < numClients; i++) {
      long client = decoder.readVarUint();
      int n = decoder.readLength();
      if (n > decoder.remaining()) {
        throw new YjsException("unexpected end of message");
      }
      for (int k = 0; k < n; k++) {
        long clock = decoder.readVarUint();
        long len = decoder.readVarUint();
        ds.add(client, clock, len);
      }
    }
    return ds;
  }
}
