import { useEffect, useRef, useState } from 'react';
import {
  RICH_TEXT_BLOCK_TYPES,
  canonicalJson,
  markdownToSpans,
  spansToMarkdown,
  type RichTextBlock,
  type RichTextBlockType,
  type RichTextContent,
  type Span,
} from '@collab/shared';
import { newId, swap, type EditorProps } from '../common.tsx';
import { RichTextView } from '../ContentView.tsx';
import { CollabTextarea } from '../../collab/CollabText.tsx';
import { FORMATS, formatForKey, toggleFormat, type TextEdit } from '../format.ts';

const shortcut = (
  e: { key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean },
  text: string,
  start: number,
  end: number,
): TextEdit | null => {
  const f = formatForKey(e);
  return f ? toggleFormat(text, start, end, f) : null;
};

const BLOCK_LABEL: Record<RichTextBlockType, string> = {
  heading: 'Heading',
  paragraph: 'Paragraph',
  bulleted_list_item: 'Bulleted item',
  numbered_list_item: 'Numbered item',
  quote: 'Quote',
  code: 'Code',
  divider: 'Divider',
};

/** Convert a block to another type, keeping its ID (comments anchored to it survive) and its text. */
function convert(block: RichTextBlock, type: RichTextBlockType): RichTextBlock {
  const spans: Span[] = 'spans' in block ? block.spans : block.type === 'code' && block.text ? [{ text: block.text }] : [];
  const plain = spans.map((s) => s.text).join('');
  switch (type) {
    case 'heading':
      return { id: block.id, type, level: 1, spans };
    case 'bulleted_list_item':
    case 'numbered_list_item':
      return { id: block.id, type, indent: 0, spans };
    case 'code':
      return { id: block.id, type, language: '', text: plain };
    case 'divider':
      return { id: block.id, type };
    default:
      return { id: block.id, type, spans };
  }
}

/**
 * Text box editing one block's spans through the inline shorthand. It keeps the raw text the
 * person typed (so a half-typed "**" does not vanish) and only resyncs when the spans change
 * from outside, for example after a restore.
 */
function SpanInput({
  spans,
  onChange,
  label,
  onFocus,
  editRef,
}: {
  spans: Span[];
  onChange: (s: Span[]) => void;
  label: string;
  onFocus: () => void;
  editRef: EditRef;
}) {
  const [raw, setRaw] = useState(() => spansToMarkdown(spans));
  const box = useRef<HTMLTextAreaElement>(null);
  const apply = (edit: TextEdit) => {
    setRaw(edit.text);
    onChange(markdownToSpans(edit.text));
    requestAnimationFrame(() => box.current?.setSelectionRange(edit.start, edit.end));
  };
  useEffect(() => {
    if (canonicalJson(markdownToSpans(raw)) !== canonicalJson(spans)) setRaw(spansToMarkdown(spans));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spans]);
  return (
    <textarea
      ref={box}
      aria-label={label}
      aria-describedby="format-help"
      value={raw}
      rows={Math.min(8, 1 + raw.split('\n').length)}
      onKeyDown={(e) => {
        const edit = shortcut(e, e.currentTarget.value, e.currentTarget.selectionStart, e.currentTarget.selectionEnd);
        if (!edit) return;
        e.preventDefault();
        apply(edit);
      }}
      onFocus={() => {
        editRef.current = (fn) => {
          const el = box.current;
          if (el) apply(fn(el.value, el.selectionStart, el.selectionEnd));
        };
        onFocus();
      }}
      onChange={(e) => {
        setRaw(e.target.value);
        onChange(markdownToSpans(e.target.value));
      }}
    />
  );
}

type EditRef = { current: ((fn: (text: string, start: number, end: number) => TextEdit) => void) | null };

export function RichTextEditor({ content, onChange, ctx, collab }: EditorProps<RichTextContent>) {
  const [focused, setFocused] = useState<string | null>(null);
  // The text box that last had focus applies toolbar formatting to its own selection.
  const editRef = useRef<((fn: (text: string, start: number, end: number) => TextEdit) => void) | null>(null);
  const [linkTarget, setLinkTarget] = useState('');
  const blocks = content.blocks;
  const set = (next: RichTextBlock[]) => onChange({ ...content, blocks: next });
  const update = (i: number, b: RichTextBlock) => set(blocks.map((x, j) => (j === i ? b : x)));
  const linkable = ctx.sheets.filter((s) => s.id !== ctx.sheetId && s.status === 'ACTIVE');

  function insertSheetLink() {
    const target = linkable.find((s) => s.id === linkTarget);
    if (!target) return;
    const link: Span = { text: target.title, link: { kind: 'sheet', sheetId: target.id } };
    const i = blocks.findIndex((b) => b.id === focused && 'spans' in b);
    if (collab && i >= 0) {
      // Append the link's shorthand to the shared text, so concurrent typing in the block is kept.
      const before = collab.sources[blocks[i]!.id] ?? '';
      collab.setText({ collection: 'blocks', itemId: blocks[i]!.id, field: 'text' }, before, `${before} ${spansToMarkdown([link])}`);
      return;
    }
    if (i >= 0) {
      const b = blocks[i] as Extract<RichTextBlock, { spans: Span[] }>;
      update(i, { ...b, spans: [...b.spans, { text: ' ' }, link] });
    } else {
      set([...blocks, { id: newId(), type: 'paragraph', spans: [link] }]);
    }
  }

  return (
    <div className="editor rich-text-editor">
      <p className="meta" id="format-help">
        Select text and use the buttons or Ctrl/Cmd+B bold, +I italic, +U underline, +Shift+X strikethrough, +E code. Shorthand also works:
        **bold**, *italic*, __underline__, ~~strike~~, `code`, [text](https://link).
      </p>
      <div className="toolbar" role="toolbar" aria-label="Text formatting">
        {FORMATS.map((f) => (
          <button
            key={f.id}
            type="button"
            title={`${f.label} (${f.keys})`}
            aria-keyshortcuts={f.keys.replace('Ctrl', 'Control')}
            disabled={!focused}
            // Keep focus (and the selection) in the text box.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => editRef.current?.((text, start, end) => toggleFormat(text, start, end, f.id))}
          >
            {f.label}
          </button>
        ))}
      </div>
      <ol className="block-list">
        {blocks.map((b, i) => (
          <li key={b.id} data-item-id={b.id} className="block-row">
            <div className="block-tools">
              <select
                aria-label={`Block ${i + 1} type`}
                value={b.type}
                onChange={(e) => update(i, convert(b, e.target.value as RichTextBlockType))}
              >
                {RICH_TEXT_BLOCK_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {BLOCK_LABEL[t]}
                  </option>
                ))}
              </select>
              {b.type === 'heading' && (
                <select
                  aria-label={`Block ${i + 1} heading level`}
                  value={b.level}
                  onChange={(e) => update(i, { ...b, level: Number(e.target.value) as 1 | 2 | 3 })}
                >
                  <option value={1}>H1</option>
                  <option value={2}>H2</option>
                  <option value={3}>H3</option>
                </select>
              )}
              {(b.type === 'bulleted_list_item' || b.type === 'numbered_list_item') && (
                <>
                  <button
                    aria-label={`Outdent block ${i + 1}`}
                    disabled={b.indent === 0}
                    onClick={() => update(i, { ...b, indent: b.indent - 1 })}
                  >
                    ⇤
                  </button>
                  <button
                    aria-label={`Indent block ${i + 1}`}
                    disabled={b.indent === 5}
                    onClick={() => update(i, { ...b, indent: b.indent + 1 })}
                  >
                    ⇥
                  </button>
                </>
              )}
              <button aria-label={`Move block ${i + 1} up`} disabled={i === 0} onClick={() => set(swap(blocks, i, i - 1))}>
                ↑
              </button>
              <button
                aria-label={`Move block ${i + 1} down`}
                disabled={i === blocks.length - 1}
                onClick={() => set(swap(blocks, i, i + 1))}
              >
                ↓
              </button>
              <button aria-label={`Delete block ${i + 1}`} onClick={() => set(blocks.filter((_, j) => j !== i))}>
                ✕
              </button>
            </div>
            {'spans' in b &&
              (collab ? (
                <CollabTextarea
                  aria-label={`Block ${i + 1} text`}
                  path={{ collection: 'blocks', itemId: b.id, field: 'text' }}
                  value={collab.sources[b.id] ?? ''}
                  rows={Math.min(8, 1 + (collab.sources[b.id] ?? '').split('\n').length)}
                  binding={collab}
                  aria-describedby="format-help"
                  transform={shortcut}
                  editRef={editRef}
                  onFocus={() => setFocused(b.id)}
                />
              ) : (
                <SpanInput
                  label={`Block ${i + 1} text`}
                  spans={b.spans}
                  editRef={editRef}
                  onFocus={() => setFocused(b.id)}
                  onChange={(spans) => update(i, { ...b, spans })}
                />
              ))}
            {b.type === 'code' && (
              <>
                <input
                  aria-label={`Block ${i + 1} language`}
                  placeholder="language"
                  value={b.language}
                  onChange={(e) => update(i, { ...b, language: e.target.value.replace(/[^A-Za-z0-9+#._-]/g, '').slice(0, 40) })}
                />
                {collab ? (
                  <CollabTextarea
                    aria-label={`Block ${i + 1} code`}
                    className="code"
                    path={{ collection: 'blocks', itemId: b.id, field: 'text' }}
                    value={b.text}
                    binding={collab}
                  />
                ) : (
                  <textarea
                    aria-label={`Block ${i + 1} code`}
                    className="code"
                    value={b.text}
                    onChange={(e) => update(i, { ...b, text: e.target.value })}
                  />
                )}
              </>
            )}
          </li>
        ))}
      </ol>
      <div className="toolbar">
        <button onClick={() => set([...blocks, { id: newId(), type: 'paragraph', spans: [] }])}>Add paragraph</button>
        <button onClick={() => set([...blocks, { id: newId(), type: 'heading', level: 2, spans: [] }])}>Add heading</button>
        <button onClick={() => set([...blocks, { id: newId(), type: 'bulleted_list_item', indent: 0, spans: [] }])}>Add list item</button>
        <label className="inline">
          Link to sheet
          <select value={linkTarget} onChange={(e) => setLinkTarget(e.target.value)}>
            <option value="">Choose a sheet…</option>
            {linkable.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
        </label>
        <button disabled={!linkTarget} onClick={insertSheetLink}>
          Insert link
        </button>
      </div>
      <h2 className="preview-heading">Preview</h2>
      <RichTextView content={content} ctx={ctx} />
    </div>
  );
}
