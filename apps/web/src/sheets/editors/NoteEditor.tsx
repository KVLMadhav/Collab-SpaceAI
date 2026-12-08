import { useState } from 'react';
import type { NoteContent } from '@collab/shared';
import type { EditorProps } from '../common.tsx';
import { LinkedSheetList } from '../ContentView.tsx';
import { CollabTextarea } from '../../collab/CollabText.tsx';

export function NoteEditor({ content, onChange, ctx, collab }: EditorProps<NoteContent>) {
  const [target, setTarget] = useState('');
  const options = ctx.sheets.filter((s) => s.id !== ctx.sheetId && s.status === 'ACTIVE' && !content.links.includes(s.id));
  return (
    <div className="editor note-editor">
      <label>
        Note
        {collab ? (
          <CollabTextarea className="note" path={{ collection: null, field: 'text' }} value={content.text} binding={collab} rows={10} />
        ) : (
          <textarea className="note" value={content.text} onChange={(e) => onChange({ ...content, text: e.target.value })} rows={10} />
        )}
      </label>
      <h3>Linked sheets</h3>
      {content.links.length === 0 && <p className="meta">No linked sheets.</p>}
      {content.links.length > 0 && <LinkedSheetList ids={content.links} ctx={ctx} />}
      <ul className="item-list">
        {content.links.map((id) => (
          <li key={id}>
            <button aria-label={`Remove link to ${ctx.sheets.find((s) => s.id === id)?.title ?? 'deleted sheet'}`} onClick={() => onChange({ ...content, links: content.links.filter((x) => x !== id) })}>
              Remove link to {ctx.sheets.find((s) => s.id === id)?.title ?? 'deleted sheet'}
            </button>
          </li>
        ))}
      </ul>
      <div className="toolbar">
        <label className="inline">
          Link a sheet
          <select value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">Choose a sheet…</option>
            {options.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
          </select>
        </label>
        <button
          disabled={!target}
          onClick={() => {
            onChange({ ...content, links: [...content.links, target] });
            setTarget('');
          }}
        >
          Add link
        </button>
      </div>
    </div>
  );
}
