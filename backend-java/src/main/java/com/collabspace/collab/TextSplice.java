package com.collabspace.collab;

import com.collabspace.collab.yjs.Transaction;
import com.collabspace.collab.yjs.YType;

/** Port of packages/shared/src/collab/text.ts. */
public final class TextSplice {
  private TextSplice() {}

  public record Splice(int index, int remove, String insert) {}

  public static Splice diff(String a, String b) {
    if (a.equals(b)) {
      return null;
    }
    int min = Math.min(a.length(), b.length());
    int start = 0;
    while (start < min && a.charAt(start) == b.charAt(start)) {
      start++;
    }
    if (start > 0 && Character.isHighSurrogate(a.charAt(start - 1))) {
      start--;
    }
    int endA = a.length();
    int endB = b.length();
    while (endA > start && endB > start && a.charAt(endA - 1) == b.charAt(endB - 1)) {
      endA--;
      endB--;
    }
    if (endA < a.length() && Character.isLowSurrogate(a.charAt(endA))) {
      endA++;
      endB++;
    }
    return new Splice(start, endA - start, b.substring(start, endB));
  }

  public static int mapIndex(int pos, Splice s) {
    if (s == null || pos <= s.index()) {
      return pos;
    }
    if (pos >= s.index() + s.remove()) {
      return pos - s.remove() + s.insert().length();
    }
    return s.index() + s.insert().length();
  }

  /** Apply the edit base -> desired to text, shifting it past changes others made since base. */
  public static void apply(Transaction tr, YType text, String base, String desired) {
    Splice ours = diff(base, desired);
    if (ours == null) {
      return;
    }
    String current = text.toString();
    int index = ours.index();
    int remove = ours.remove();
    if (!current.equals(base)) {
      Splice theirs = diff(base, current);
      int end = mapIndex(index + remove, theirs);
      index = mapIndex(index, theirs);
      remove = Math.max(0, end - index);
    }
    index = Math.min(index, current.length());
    remove = Math.min(remove, current.length() - index);
    if (remove > 0) {
      text.deleteText(tr, index, remove);
    }
    if (!ours.insert().isEmpty()) {
      text.insert(tr, index, ours.insert());
    }
  }
}
