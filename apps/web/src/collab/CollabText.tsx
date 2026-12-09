import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MutableRefObject, type TextareaHTMLAttributes } from 'react';
import type { TextEdit } from '../sheets/format.ts';
import { diffSplice, mapIndex, type TextPath } from '@collab/shared';
import { fieldName, type Peer } from './useCollabSheet.ts';

export interface CollabBinding {
  /** Raw text sources of rich text blocks, keyed by block ID. */
  sources: Record<string, string>;
  setText: (path: TextPath, before: string, after: string) => void;
  setCursor: (path: TextPath | null, anchor?: number, head?: number) => void;
  /** Anchor a caret index to the shared text (survives concurrent edits), and resolve it back. */
  anchor: (path: TextPath, index: number) => unknown;
  resolve: (path: TextPath, anchor: unknown) => number | null;
  /** Current shared text of a field. */
  current: (path: TextPath) => string | null;
  peers: Peer[];
  readOnly: boolean;
}

const MIRROR_PROPS = [
  'boxSizing',
  'width',
  'height',
  'overflowX',
  'overflowY',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'fontStyle',
  'fontVariant',
  'fontWeight',
  'fontStretch',
  'fontSize',
  'lineHeight',
  'fontFamily',
  'textAlign',
  'textTransform',
  'textIndent',
  'letterSpacing',
  'wordSpacing',
  'tabSize',
] as const;

/** Pixel position of character `index` inside a textarea (mirror-element technique). */
export function caretCoordinates(el: HTMLTextAreaElement, index: number): { top: number; left: number; height: number } {
  const div = document.createElement('div');
  const style = window.getComputedStyle(el);
  for (const p of MIRROR_PROPS) div.style[p] = style[p];
  div.style.position = 'absolute';
  div.style.visibility = 'hidden';
  div.style.whiteSpace = 'pre-wrap';
  div.style.overflowWrap = 'break-word';
  div.textContent = el.value.slice(0, index);
  const span = document.createElement('span');
  span.textContent = el.value.slice(index) || '.';
  div.appendChild(span);
  document.body.appendChild(div);
  const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2 || 16;
  const out = {
    top: span.offsetTop + parseFloat(style.borderTopWidth || '0') - el.scrollTop,
    left: span.offsetLeft + parseFloat(style.borderLeftWidth || '0') - el.scrollLeft,
    height: lineHeight,
  };
  div.remove();
  return out;
}

/**
 * A textarea bound to one shared Y.Text.
 *
 * - Typing sends only the changed range (`setText(path, before, after)`), merged character by character.
 * - When a remote edit changes the text while this box has focus, the caret and selection are moved
 *   through that edit instead of jumping to the end.
 * - The local caret is published as awareness; other people's carets are drawn on top, in their colour.
 */
export function CollabTextarea({
  path,
  value,
  binding,
  onFocus,
  transform,
  editRef,
  ...rest
}: {
  path: TextPath;
  value: string;
  binding: CollabBinding;
  /** Keyboard transform (e.g. Ctrl+B): return the new text and selection, or null to let the key through. */
  transform?: (e: KeyboardEvent<HTMLTextAreaElement>, text: string, start: number, end: number) => TextEdit | null;
  /** Set while this box has focus: applies an edit computed from its text and selection (toolbar buttons). */
  editRef?: MutableRefObject<((fn: (text: string, start: number, end: number) => TextEdit) => void) | null>;
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'>) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const shown = useRef(value);
  // The local selection, anchored to characters of the shared text (Yjs relative positions), so a
  // remote edit landing in the same render as a local keystroke cannot move it to the wrong place.
  const anchors = useRef<[unknown, unknown] | null>(null);
  const [, force] = useState(0);
  const field = fieldName(path);

  /**
   * Anchor a selection given in the box's own text. Remote text may already be in the shared text
   * but not yet rendered, so indices are moved through that difference first; anchoring raw box
   * indices against newer shared text would put the caret in the wrong place.
   */
  const remember = (boxText: string, start: number, end: number): [number, number] => {
    const now = binding.current(path);
    const d = now === null || now === boxText ? null : diffSplice(boxText, now);
    const s = mapIndex(start, d);
    const e = mapIndex(end, d);
    anchors.current = [binding.anchor(path, s), binding.anchor(path, e)];
    return [s, e];
  };

  useLayoutEffect(() => {
    const el = ref.current;
    shown.current = value;
    if (!el || document.activeElement !== el || !anchors.current) return;
    const a = binding.resolve(path, anchors.current[0]);
    const b = binding.resolve(path, anchors.current[1]);
    if (a === null || b === null) return;
    if (el.selectionStart !== a || el.selectionEnd !== b) el.setSelectionRange(a, b);
  });

  const report = () => {
    const el = ref.current;
    if (!el) return;
    const [start, end] = remember(el.value, el.selectionStart, el.selectionEnd);
    binding.setCursor(path, start, end);
  };

  /** Apply a whole-text edit through the shared text, then keep the new selection anchored. */
  const apply = (edit: TextEdit) => {
    if (binding.readOnly) return;
    binding.setText(path, shown.current, edit.text);
    const [start, end] = remember(edit.text, edit.start, edit.end);
    binding.setCursor(path, start, end);
    force((n) => n + 1);
  };

  const carets = binding.peers.filter((p) => p.cursor?.field === field);
  const el = ref.current;

  return (
    <div className="collab-text">
      <textarea
        {...rest}
        ref={ref}
        value={value}
        readOnly={binding.readOnly || rest.readOnly}
        onChange={(e) => {
          const next = e.target.value;
          const before = shown.current;
          binding.setText(path, before, next);
          const [start, end] = remember(next, e.target.selectionStart, e.target.selectionEnd);
          binding.setCursor(path, start, end);
        }}
        onKeyDown={(e) => {
          rest.onKeyDown?.(e);
          if (e.defaultPrevented || !transform) return;
          const edit = transform(e, e.currentTarget.value, e.currentTarget.selectionStart, e.currentTarget.selectionEnd);
          if (!edit) return;
          e.preventDefault();
          apply(edit);
        }}
        onSelect={report}
        onKeyUp={report}
        onClick={report}
        onScroll={() => force((n) => n + 1)}
        onFocus={(e) => {
          if (editRef)
            editRef.current = (fn) => {
              const box = ref.current;
              if (box) apply(fn(box.value, box.selectionStart, box.selectionEnd));
            };
          report();
          onFocus?.(e);
        }}
        onBlur={() => binding.setCursor(null)}
      />
      {el &&
        carets.map((p) => {
          const at = Math.min(p.cursor!.head, el.value.length);
          const c = caretCoordinates(el, at);
          const selecting = Math.abs(p.cursor!.head - p.cursor!.anchor);
          return (
            <span
              key={p.clientId}
              aria-hidden="true"
              className="remote-caret"
              data-peer={p.user.name}
              style={{ top: c.top, left: c.left, height: c.height, borderColor: p.user.color }}
            >
              <span className="remote-caret-label" style={{ background: p.user.color }}>
                {p.user.name}
                {selecting ? ` (${selecting} selected)` : ''}
              </span>
            </span>
          );
        })}
    </div>
  );
}
