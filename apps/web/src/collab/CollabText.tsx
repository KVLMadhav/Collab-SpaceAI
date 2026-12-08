import { useLayoutEffect, useRef, useState, type TextareaHTMLAttributes } from 'react';
import { diffSplice, mapIndex, type TextPath } from '@collab/shared';
import { fieldName, type Peer } from './useCollabSheet.ts';

export interface CollabBinding {
  /** Raw text sources of rich text blocks, keyed by block ID. */
  sources: Record<string, string>;
  setText: (path: TextPath, before: string, after: string) => void;
  setCursor: (path: TextPath | null, anchor?: number, head?: number) => void;
  peers: Peer[];
  readOnly: boolean;
}

const MIRROR_PROPS = [
  'boxSizing', 'width', 'height', 'overflowX', 'overflowY', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize',
  'lineHeight', 'fontFamily', 'textAlign', 'textTransform', 'textIndent', 'letterSpacing', 'wordSpacing', 'tabSize',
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
  ...rest
}: { path: TextPath; value: string; binding: CollabBinding } & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'>) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const shown = useRef(value);
  const typed = useRef<string | null>(null);
  const sel = useRef<[number, number]>([value.length, value.length]);
  const [, force] = useState(0);
  const field = fieldName(path);

  useLayoutEffect(() => {
    const el = ref.current;
    const before = shown.current;
    shown.current = value;
    if (!el || before === value) return;
    if (typed.current === value) {
      typed.current = null;
      return; // our own keystroke: the browser already placed the caret
    }
    typed.current = null;
    if (document.activeElement !== el) return;
    const splice = diffSplice(before, value);
    const [a, b] = sel.current;
    const na = mapIndex(a, splice);
    const nb = mapIndex(b, splice);
    el.setSelectionRange(na, nb);
    sel.current = [na, nb];
  }, [value]);

  const report = () => {
    const el = ref.current;
    if (!el) return;
    sel.current = [el.selectionStart, el.selectionEnd];
    binding.setCursor(path, el.selectionStart, el.selectionEnd);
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
          typed.current = next;
          const before = shown.current;
          binding.setText(path, before, next);
          sel.current = [e.target.selectionStart, e.target.selectionEnd];
          binding.setCursor(path, e.target.selectionStart, e.target.selectionEnd);
        }}
        onSelect={report}
        onKeyUp={report}
        onClick={report}
        onScroll={() => force((n) => n + 1)}
        onFocus={(e) => {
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
            <span key={p.clientId} aria-hidden="true" className="remote-caret" data-peer={p.user.name} style={{ top: c.top, left: c.left, height: c.height, borderColor: p.user.color }}>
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
