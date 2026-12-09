/** Inline formatting shorthand used by rich text blocks (see markdownToSpans in @collab/shared). */
export const FORMATS = [
  { id: 'bold', marker: '**', label: 'Bold', keys: 'Ctrl+B' },
  { id: 'italic', marker: '*', label: 'Italic', keys: 'Ctrl+I' },
  { id: 'underline', marker: '__', label: 'Underline', keys: 'Ctrl+U' },
  { id: 'strike', marker: '~~', label: 'Strikethrough', keys: 'Ctrl+Shift+X' },
  { id: 'code', marker: '`', label: 'Inline code', keys: 'Ctrl+E' },
] as const;
export type FormatId = (typeof FORMATS)[number]['id'];

export interface TextEdit {
  text: string;
  start: number;
  end: number;
}

/** Which format a key press asks for (Ctrl on Windows/Linux, Cmd on macOS), or null. */
export function formatForKey(e: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): FormatId | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  const k = e.key.toLowerCase();
  if (e.shiftKey) return k === 'x' ? 'strike' : null;
  return k === 'b' ? 'bold' : k === 'i' ? 'italic' : k === 'u' ? 'underline' : k === 'e' ? 'code' : null;
}

/**
 * Toggle a format around the selection [start, end). If the selection is already wrapped in the
 * marker it is unwrapped; otherwise it is wrapped. An empty selection inserts an empty pair and
 * puts the caret between the markers. The selection stays on the same characters.
 */
export function toggleFormat(text: string, start: number, end: number, id: FormatId): TextEdit {
  const m = FORMATS.find((f) => f.id === id)!.marker;
  const [s, e] = start <= end ? [start, end] : [end, start];
  const before = text.slice(0, s);
  const middle = text.slice(s, e);
  const after = text.slice(e);
  // "*" must not mistake the inner half of "**bold**" for italic markers.
  const isItalicInsideBold = m === '*' && before.endsWith('**') && !before.endsWith('***');
  if (before.endsWith(m) && after.startsWith(m) && !isItalicInsideBold) {
    return { text: before.slice(0, -m.length) + middle + after.slice(m.length), start: s - m.length, end: e - m.length };
  }
  if (middle.length > m.length * 2 && middle.startsWith(m) && middle.endsWith(m)) {
    const inner = middle.slice(m.length, -m.length);
    return { text: before + inner + after, start: s, end: s + inner.length };
  }
  return { text: before + m + middle + m + after, start: s + m.length, end: e + m.length };
}
