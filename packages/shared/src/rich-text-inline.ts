import type { ContentLink, Span, TextMark } from './sheet-content.ts';

/**
 * Inline shorthand used by the Day 2 block editor. The STORED format is always structured
 * spans; this text form exists only so a plain text box can edit formatted text.
 *
 *   **bold**  *italic*  __underline__  ~~strike~~  `code`  [label](https://example.com)
 *   [label](sheet:<sheet uuid>)   links to another sheet in the same workspace
 *   \*  escapes a marker character
 *
 * Markers toggle formatting on and off. An unclosed marker formats to the end of the block.
 */
const MARKERS: Array<[string, TextMark]> = [
  ['**', 'bold'],
  ['__', 'underline'],
  ['~~', 'strike'],
  ['*', 'italic'],
];
const MARK_ORDER: TextMark[] = ['bold', 'italic', 'underline', 'strike', 'code'];
const OPEN: Record<Exclude<TextMark, 'code'>, string> = { bold: '**', italic: '*', underline: '__', strike: '~~' };
const SPECIAL = /[\\*_~`[\]]/g;

function sameFormat(a: Span, b: Span): boolean {
  return (a.marks ?? []).join() === (b.marks ?? []).join() && JSON.stringify(a.link ?? null) === JSON.stringify(b.link ?? null);
}

/** Merge neighbours with the same formatting and drop empty spans; sort marks. */
export function normalizeSpans(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const s of spans) {
    if (!s.text) continue;
    const marks = MARK_ORDER.filter((m) => s.marks?.includes(m));
    const span: Span = { text: s.text, ...(marks.length ? { marks } : {}), ...(s.link ? { link: s.link } : {}) };
    const last = out[out.length - 1];
    if (last && sameFormat(last, span)) last.text += span.text;
    else out.push(span);
  }
  return out;
}

function parseHref(raw: string): ContentLink | null {
  const href = raw.trim();
  const m = /^sheet:([0-9a-f-]{36})$/i.exec(href);
  if (m) return { kind: 'sheet', sheetId: m[1]!.toLowerCase() };
  return href ? { kind: 'url', href } : null;
}

export function markdownToSpans(input: string): Span[] {
  const out: Span[] = [];
  const active = new Set<TextMark>();
  let buf = '';
  let link: ContentLink | undefined;
  const flush = () => {
    if (buf) out.push({ text: buf, marks: MARK_ORDER.filter((m) => active.has(m)), ...(link ? { link } : {}) });
    buf = '';
  };

  let i = 0;
  // Pre-scan link closings so "[" without a matching "](...)" stays literal.
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      buf += input[i + 1];
      i += 2;
      continue;
    }
    if (active.has('code')) {
      if (ch === '`') {
        flush();
        active.delete('code');
      } else buf += ch;
      i += 1;
      continue;
    }
    if (ch === '`') {
      flush();
      active.add('code');
      i += 1;
      continue;
    }
    if (ch === '[' && !link) {
      const close = findLinkEnd(input, i);
      if (close) {
        flush();
        const parsed = parseHref(close.href);
        link = parsed ?? undefined;
        // Parse the label with the current marks, then continue after ")".
        const inner = markdownToSpans(close.label);
        for (const s of inner) {
          out.push({
            text: s.text,
            marks: MARK_ORDER.filter((m) => active.has(m) || s.marks?.includes(m)),
            ...(link ? { link } : {}),
          });
        }
        link = undefined;
        i = close.end;
        continue;
      }
    }
    const marker = MARKERS.find(([m]) => input.startsWith(m, i));
    if (marker) {
      flush();
      if (active.has(marker[1])) active.delete(marker[1]);
      else active.add(marker[1]);
      i += marker[0].length;
      continue;
    }
    buf += ch;
    i += 1;
  }
  flush();
  return normalizeSpans(out);
}

function findLinkEnd(s: string, start: number): { label: string; href: string; end: number } | null {
  let depth = 0;
  for (let j = start; j < s.length; j++) {
    if (s[j] === '\\') {
      j++;
      continue;
    }
    if (s[j] === '[') depth++;
    if (s[j] === ']') {
      depth--;
      if (depth === 0) {
        if (s[j + 1] !== '(') return null;
        const close = s.indexOf(')', j + 2);
        if (close < 0) return null;
        return { label: s.slice(start + 1, j), href: s.slice(j + 2, close), end: close + 1 };
      }
    }
  }
  return null;
}

function escapeText(text: string, inCode: boolean): string {
  return inCode ? text.replace(/[\\`]/g, (c) => `\\${c}`) : text.replace(SPECIAL, (c) => `\\${c}`);
}

/**
 * Emits only the marker toggles needed between neighbouring spans. Each mark toggles at most
 * once per boundary, so adjacent markers (for example "***") always parse back the same way.
 */
export function spansToMarkdown(spans: Span[]): string {
  let out = '';
  let active = new Set<TextMark>();
  const toggleTo = (next: Set<TextMark>) => {
    const codeChanges = active.has('code') !== next.has('code');
    const others = MARK_ORDER.filter((m) => m !== 'code' && active.has(m) !== next.has(m));
    if (active.has('code') && (codeChanges || others.length)) out += '`';
    for (const m of others) out += OPEN[m as keyof typeof OPEN];
    if (next.has('code') && (codeChanges || others.length)) out += '`';
    active = next;
  };
  for (const s of normalizeSpans(spans)) {
    const marks = new Set(s.marks ?? []);
    if (s.link) {
      toggleTo(new Set());
      const href = s.link.kind === 'sheet' ? `sheet:${s.link.sheetId}` : s.link.href.replace(/\)/g, '%29');
      out += `[${spansToMarkdown([{ text: s.text, marks: [...marks] }])}](${href})`;
      continue;
    }
    toggleTo(marks);
    out += escapeText(s.text, marks.has('code'));
  }
  toggleTo(new Set());
  return out;
}
