import type * as Y from 'yjs';

/** One contiguous change between two strings: remove `remove` chars at `index`, then insert `insert`. */
export interface Splice {
  index: number;
  remove: number;
  insert: string;
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/**
 * Smallest single splice turning `a` into `b` (common prefix and suffix are kept).
 * Never splits a UTF-16 surrogate pair, so emoji stay intact in the CRDT text.
 */
export function diffSplice(a: string, b: string): Splice | null {
  if (a === b) return null;
  const min = Math.min(a.length, b.length);
  let start = 0;
  while (start < min && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  if (start > 0 && isHigh(a.charCodeAt(start - 1))) start--;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
    endA--;
    endB--;
  }
  if (endA < a.length && isLow(a.charCodeAt(endA))) {
    endA++;
    endB++;
  }
  return { index: start, remove: endA - start, insert: b.slice(start, endB) };
}

/** Where does position `pos` in `base` end up after `splice` was applied to `base`? */
export function mapIndex(pos: number, splice: Splice | null): number {
  if (!splice) return pos;
  if (pos <= splice.index) return pos;
  if (pos >= splice.index + splice.remove) return pos - splice.remove + splice.insert.length;
  return splice.index + splice.insert.length;
}

/**
 * Apply the local edit `base -> desired` to a shared Y.Text.
 *
 * `base` is the text the person was looking at. If remote edits arrived in the meantime
 * (`ytext` no longer equals `base`), the local splice is shifted past them instead of
 * overwriting them, so both people's typing survives.
 */
export function applyTextChange(ytext: Y.Text, base: string, desired: string): void {
  const ours = diffSplice(base, desired);
  if (!ours) return;
  const current = ytext.toString();
  let { index, remove } = ours;
  if (current !== base) {
    const theirs = diffSplice(base, current);
    const end = mapIndex(index + remove, theirs);
    index = mapIndex(index, theirs);
    remove = Math.max(0, end - index);
  }
  index = Math.min(index, current.length);
  remove = Math.min(remove, current.length - index);
  if (remove > 0) ytext.delete(index, remove);
  if (ours.insert) ytext.insert(index, ours.insert);
}
