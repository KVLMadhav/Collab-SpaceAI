package com.collabspace.collab.yjs;

import java.util.HashSet;
import java.util.Objects;
import java.util.Set;

/** An item in a type's list or map (yjs/src/structs/Item.js, without undo/redo and search markers). */
final class Item extends AbstractStruct {
  ID origin;
  Item left;
  Item right;
  ID rightOrigin;
  /** A YType once resolved; an ID (or a YType for root types) while still a decoded ref; null to GC. */
  Object parent;
  String parentSub;
  Content content;
  boolean deleted;
  /** Set by getMissing when the left or right neighbour was garbage collected. */
  private boolean gcNeighbour;

  Item(ID id, Item left, ID origin, Item right, ID rightOrigin, Object parent, String parentSub, Content content) {
    super(id, content.getLength());
    this.left = left;
    this.origin = origin;
    this.right = right;
    this.rightOrigin = rightOrigin;
    this.parent = parent;
    this.parentSub = parentSub;
    this.content = content;
  }

  boolean countable() {
    return content.isCountable();
  }

  YType parentType() {
    return (YType) parent;
  }

  @Override
  boolean deleted() {
    return deleted;
  }

  @Override
  long getMissing(Transaction transaction, StructStore store) {
    if (origin != null && origin.client() != id.client() && origin.clock() >= store.getState(origin.client())) {
      return origin.client();
    }
    if (rightOrigin != null && rightOrigin.client() != id.client() && rightOrigin.clock() >= store.getState(rightOrigin.client())) {
      return rightOrigin.client();
    }
    if (parent instanceof ID p && id.client() != p.client() && p.clock() >= store.getState(p.client())) {
      return p.client();
    }
    if (origin != null) {
      AbstractStruct l = store.getItemCleanEnd(transaction, origin);
      origin = l.lastId();
      if (l instanceof Item li) {
        left = li;
      } else {
        left = null;
        gcNeighbour = true;
      }
    }
    if (rightOrigin != null) {
      AbstractStruct r = store.getItemCleanStart(transaction, rightOrigin);
      rightOrigin = r.id;
      if (r instanceof Item ri) {
        right = ri;
      } else {
        right = null;
        gcNeighbour = true;
      }
    }
    if (gcNeighbour) {
      parent = null;
    } else if (parent == null) {
      if (left != null) {
        parent = left.parent;
        parentSub = left.parentSub;
      } else if (right != null) {
        parent = right.parent;
        parentSub = right.parentSub;
      }
    } else if (parent instanceof ID p) {
      AbstractStruct parentItem = store.find(p);
      if (parentItem instanceof Item pi && pi.content instanceof Content.Type t) {
        parent = t.type;
      } else {
        parent = null;
      }
    }
    return -1;
  }

  @Override
  void integrate(Transaction transaction, int offset) {
    StructStore store = transaction.doc.store;
    if (offset > 0) {
      id = new ID(id.client(), id.clock() + offset);
      AbstractStruct l = store.getItemCleanEnd(transaction, new ID(id.client(), id.clock() - 1));
      origin = l.lastId();
      if (l instanceof Item li) {
        left = li;
      } else {
        left = null;
        parent = null;
      }
      content = content.splice(offset);
      length -= offset;
    }
    if (parent instanceof YType p) {
      if ((left == null && (right == null || right.left != null)) || (left != null && left.right != right)) {
        Item l = left;
        Item o;
        if (l != null) {
          o = l.right;
        } else if (parentSub != null) {
          o = p.map.get(parentSub);
          while (o != null && o.left != null) {
            o = o.left;
          }
        } else {
          o = p.start;
        }
        Set<Item> conflictingItems = new HashSet<>();
        Set<Item> itemsBeforeOrigin = new HashSet<>();
        while (o != null && o != right) {
          itemsBeforeOrigin.add(o);
          conflictingItems.add(o);
          if (Objects.equals(origin, o.origin)) {
            if (o.id.client() < id.client()) {
              l = o;
              conflictingItems.clear();
            } else if (Objects.equals(rightOrigin, o.rightOrigin)) {
              break;
            }
          } else if (o.origin != null && itemsBeforeOrigin.contains(store.find(o.origin))) {
            if (!conflictingItems.contains(store.find(o.origin))) {
              l = o;
              conflictingItems.clear();
            }
          } else {
            break;
          }
          o = o.right;
        }
        left = l;
      }
      if (left != null) {
        right = left.right;
        left.right = this;
      } else {
        Item r;
        if (parentSub != null) {
          r = p.map.get(parentSub);
          while (r != null && r.left != null) {
            r = r.left;
          }
        } else {
          r = p.start;
          p.start = this;
        }
        right = r;
      }
      if (right != null) {
        right.left = this;
      } else if (parentSub != null) {
        p.map.put(parentSub, this);
        if (left != null) {
          left.delete(transaction);
        }
      }
      if (parentSub == null && countable() && !deleted) {
        p.length += length;
      }
      store.addStruct(this);
      content.integrate(transaction, this);
      if ((p.item != null && p.item.deleted) || (parentSub != null && right != null)) {
        delete(transaction);
      }
    } else {
      new GC(id, length).integrate(transaction, 0);
    }
  }

  void delete(Transaction transaction) {
    if (!deleted) {
      YType p = parentType();
      if (countable() && parentSub == null) {
        p.length -= length;
      }
      deleted = true;
      transaction.deleteSet.add(id.client(), id.clock(), length);
      content.delete(transaction);
    }
  }

  void gc(StructStore store, boolean parentGCd) {
    if (!deleted) {
      throw new IllegalStateException("only deleted items can be garbage collected");
    }
    content.gc(store);
    if (parentGCd) {
      store.replaceStruct(this, new GC(id, length));
    } else {
      content = new Content.Deleted(length);
    }
  }

  @Override
  boolean mergeWith(AbstractStruct r) {
    if (r instanceof Item rightItem
        && Objects.equals(rightItem.origin, lastId())
        && right == rightItem
        && Objects.equals(rightOrigin, rightItem.rightOrigin)
        && id.client() == rightItem.id.client()
        && id.clock() + length == rightItem.id.clock()
        && deleted == rightItem.deleted
        && content.getClass() == rightItem.content.getClass()
        && content.mergeWith(rightItem.content)) {
      right = rightItem.right;
      if (right != null) {
        right.left = this;
      }
      length += rightItem.length;
      return true;
    }
    return false;
  }

  @Override
  void write(Lib0Encoder encoder, int offset) {
    ID o = offset > 0 ? new ID(id.client(), id.clock() + offset - 1) : origin;
    int info = (content.getRef() & 31) | (o == null ? 0 : 0x80) | (rightOrigin == null ? 0 : 0x40) | (parentSub == null ? 0 : 0x20);
    encoder.writeUint8(info);
    if (o != null) {
      encoder.writeVarUint(o.client());
      encoder.writeVarUint(o.clock());
    }
    if (rightOrigin != null) {
      encoder.writeVarUint(rightOrigin.client());
      encoder.writeVarUint(rightOrigin.clock());
    }
    if (o == null && rightOrigin == null) {
      if (parent instanceof YType p) {
        if (p.item == null) {
          encoder.writeVarUint(1);
          encoder.writeVarString(p.rootKey);
        } else {
          encoder.writeVarUint(0);
          encoder.writeVarUint(p.item.id.client());
          encoder.writeVarUint(p.item.id.clock());
        }
      } else if (parent instanceof ID p) {
        encoder.writeVarUint(0);
        encoder.writeVarUint(p.client());
        encoder.writeVarUint(p.clock());
      } else {
        throw new IllegalStateException("item without parent");
      }
      if (parentSub != null) {
        encoder.writeVarString(parentSub);
      }
    }
    content.write(encoder, offset);
  }

  /** Splits this item at diff, returning the new right half (splitItem in Item.js). */
  Item split(Transaction transaction, int diff) {
    long client = id.client();
    long clock = id.clock();
    Item rightItem = new Item(new ID(client, clock + diff), this, new ID(client, clock + diff - 1), right, rightOrigin, parent, parentSub, content.splice(diff));
    if (deleted) {
      rightItem.deleted = true;
    }
    right = rightItem;
    if (rightItem.right != null) {
      rightItem.right.left = rightItem;
    }
    transaction.mergeStructs.add(rightItem);
    if (rightItem.parentSub != null && rightItem.right == null) {
      ((YType) rightItem.parent).map.put(rightItem.parentSub, rightItem);
    }
    length = diff;
    return rightItem;
  }
}
