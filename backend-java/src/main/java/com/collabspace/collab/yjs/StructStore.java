package com.collabspace.collab.yjs;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** Per-client sorted struct lists (yjs/src/utils/StructStore.js). */
final class StructStore {
  final Map<Long, List<AbstractStruct>> clients = new HashMap<>();

  Map<Long, Long> getStateVector() {
    Map<Long, Long> sv = new HashMap<>();
    clients.forEach((client, structs) -> {
      AbstractStruct last = structs.get(structs.size() - 1);
      sv.put(client, last.id.clock() + last.length);
    });
    return sv;
  }

  long getState(long client) {
    List<AbstractStruct> structs = clients.get(client);
    if (structs == null) {
      return 0;
    }
    AbstractStruct last = structs.get(structs.size() - 1);
    return last.id.clock() + last.length;
  }

  void addStruct(AbstractStruct struct) {
    List<AbstractStruct> structs = clients.computeIfAbsent(struct.id.client(), k -> new ArrayList<>());
    if (!structs.isEmpty()) {
      AbstractStruct last = structs.get(structs.size() - 1);
      if (last.id.clock() + last.length != struct.id.clock()) {
        throw new IllegalStateException("struct store out of order");
      }
    }
    structs.add(struct);
  }

  static int findIndexSS(List<AbstractStruct> structs, long clock) {
    int left = 0;
    int right = structs.size() - 1;
    AbstractStruct mid = structs.get(right);
    long midclock = mid.id.clock();
    if (midclock == clock) {
      return right;
    }
    int midindex = (int) Math.floor(((double) clock / (midclock + mid.length - 1)) * right);
    if (midindex < 0 || midindex > right) {
      midindex = (left + right) / 2;
    }
    while (left <= right) {
      mid = structs.get(midindex);
      midclock = mid.id.clock();
      if (midclock <= clock) {
        if (clock < midclock + mid.length) {
          return midindex;
        }
        left = midindex + 1;
      } else {
        right = midindex - 1;
      }
      midindex = (left + right) / 2;
    }
    throw new IllegalStateException("struct not found for clock " + clock);
  }

  AbstractStruct find(ID id) {
    List<AbstractStruct> structs = clients.get(id.client());
    if (structs == null) {
      throw new IllegalStateException("unknown client " + id.client());
    }
    return structs.get(findIndexSS(structs, id.clock()));
  }

  static int findIndexCleanStart(Transaction transaction, List<AbstractStruct> structs, long clock) {
    int index = findIndexSS(structs, clock);
    AbstractStruct struct = structs.get(index);
    if (struct.id.clock() < clock && struct instanceof Item item) {
      structs.add(index + 1, item.split(transaction, (int) (clock - item.id.clock())));
      return index + 1;
    }
    return index;
  }

  AbstractStruct getItemCleanStart(Transaction transaction, ID id) {
    List<AbstractStruct> structs = clients.get(id.client());
    return structs.get(findIndexCleanStart(transaction, structs, id.clock()));
  }

  AbstractStruct getItemCleanEnd(Transaction transaction, ID id) {
    List<AbstractStruct> structs = clients.get(id.client());
    int index = findIndexSS(structs, id.clock());
    AbstractStruct struct = structs.get(index);
    if (id.clock() != struct.id.clock() + struct.length - 1 && struct instanceof Item item) {
      structs.add(index + 1, item.split(transaction, (int) (id.clock() - item.id.clock() + 1)));
    }
    return struct;
  }

  void replaceStruct(AbstractStruct struct, AbstractStruct newStruct) {
    List<AbstractStruct> structs = clients.get(struct.id.client());
    structs.set(findIndexSS(structs, struct.id.clock()), newStruct);
  }
}
