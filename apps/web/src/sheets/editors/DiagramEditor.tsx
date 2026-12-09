import { useState } from 'react';
import { DIAGRAM_EDGE_TYPES, DIAGRAM_NODE_TYPES, type DiagramContent } from '@collab/shared';
import { ConfirmDialog, newId, type EditorProps } from '../common.tsx';
import { DiagramCanvas } from '../ContentView.tsx';

type Node = DiagramContent['nodes'][number];
type Edge = DiagramContent['edges'][number];
const num = (v: string, min: number, max: number, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== '' ? Math.max(min, Math.min(max, n)) : fallback;
};

const STEP = 20;

export function DiagramEditor({ content, onChange, ctx }: EditorProps<DiagramContent>) {
  const [deleting, setDeleting] = useState<Node | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const setNode = (n: Node) => onChange({ ...content, nodes: content.nodes.map((x) => (x.id === n.id ? n : x)) });
  const setEdge = (e: Edge) => onChange({ ...content, edges: content.edges.map((x) => (x.id === e.id ? e : x)) });
  const label = (id: string) => content.nodes.find((n) => n.id === id)?.label || 'unnamed';

  const removeNode = (n: Node) =>
    onChange({
      nodes: content.nodes.filter((x) => x.id !== n.id),
      edges: content.edges.filter((e) => e.from !== n.id && e.to !== n.id),
      schemaVersion: 2,
    });
  const nudge = (n: Node, dx: number, dy: number) =>
    setNode({ ...n, x: Math.max(-100_000, Math.min(100_000, n.x + dx)), y: Math.max(-100_000, Math.min(100_000, n.y + dy)) });
  const links = (id: string) => content.edges.filter((e) => e.from === id || e.to === id);

  function addNode() {
    const i = content.nodes.length;
    onChange({
      ...content,
      nodes: [
        ...content.nodes,
        { id: newId(), type: 'rectangle', label: `Shape ${i + 1}`, x: (i % 4) * 200, y: Math.floor(i / 4) * 120, width: 140, height: 60 },
      ],
    });
  }

  return (
    <div className="editor diagram-editor">
      <DiagramCanvas content={content} />
      <h2>Shapes</h2>
      <ul className="item-list">
        {content.nodes.map((n, i) => (
          <li key={n.id} data-item-id={n.id}>
            <input aria-label={`Shape ${i + 1} label`} value={n.label} onChange={(e) => setNode({ ...n, label: e.target.value })} />
            <select
              aria-label={`Shape ${i + 1} type`}
              value={n.type}
              onChange={(e) => setNode({ ...n, type: e.target.value as Node['type'] })}
            >
              {DIAGRAM_NODE_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            {(['x', 'y', 'width', 'height'] as const).map((k) => (
              <input
                key={k}
                aria-label={`Shape ${i + 1} ${k}`}
                type="number"
                className="narrow"
                value={n[k]}
                onChange={(e) =>
                  setNode({
                    ...n,
                    [k]: k === 'x' || k === 'y' ? num(e.target.value, -100_000, 100_000, n[k]) : num(e.target.value, 10, 5_000, n[k]),
                  })
                }
              />
            ))}
            <span className="nudge" role="group" aria-label={`Move shape ${n.label || i + 1}`}>
              <button aria-label={`Move ${n.label || `shape ${i + 1}`} left`} onClick={() => nudge(n, -STEP, 0)}>
                ←
              </button>
              <button aria-label={`Move ${n.label || `shape ${i + 1}`} up`} onClick={() => nudge(n, 0, -STEP)}>
                ↑
              </button>
              <button aria-label={`Move ${n.label || `shape ${i + 1}`} down`} onClick={() => nudge(n, 0, STEP)}>
                ↓
              </button>
              <button aria-label={`Move ${n.label || `shape ${i + 1}`} right`} onClick={() => nudge(n, STEP, 0)}>
                →
              </button>
            </span>
            <span className="meta">
              {links(n.id).length === 0
                ? 'No connections'
                : `Connected to ${links(n.id)
                    .map((e) => label(e.from === n.id ? e.to : e.from))
                    .join(', ')}`}
            </span>
            {ctx.onComment && (
              <button aria-label={`Comment on shape ${n.label || i + 1}`} onClick={() => ctx.onComment!(n.id)}>
                Comment
              </button>
            )}
            <button aria-label={`Delete shape ${n.label || i + 1}`} onClick={() => (links(n.id).length ? setDeleting(n) : removeNode(n))}>
              ✕
            </button>
          </li>
        ))}
      </ul>
      <button onClick={addNode}>Add shape</button>
      <h2>Connections</h2>
      <ul className="item-list">
        {content.edges.map((e, i) => (
          <li key={e.id} data-item-id={e.id}>
            {label(e.from)} → {label(e.to)}
            <input aria-label={`Connection ${i + 1} label`} value={e.label} onChange={(ev) => setEdge({ ...e, label: ev.target.value })} />
            <select
              aria-label={`Connection ${i + 1} type`}
              value={e.type}
              onChange={(ev) => setEdge({ ...e, type: ev.target.value as Edge['type'] })}
            >
              {DIAGRAM_EDGE_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            <button
              aria-label={`Delete connection ${i + 1}`}
              onClick={() => onChange({ ...content, edges: content.edges.filter((x) => x.id !== e.id) })}
            >
              ✕
            </button>
          </li>
        ))}
      </ul>
      <div className="toolbar">
        <label className="inline">
          From
          <select value={from} onChange={(e) => setFrom(e.target.value)}>
            <option value="">—</option>
            {content.nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.label || 'unnamed'}
              </option>
            ))}
          </select>
        </label>
        <label className="inline">
          To
          <select value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">—</option>
            {content.nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.label || 'unnamed'}
              </option>
            ))}
          </select>
        </label>
        <button
          disabled={!from || !to || !content.nodes.some((n) => n.id === from) || !content.nodes.some((n) => n.id === to)}
          onClick={() => onChange({ ...content, edges: [...content.edges, { id: newId(), type: 'arrow', from, to, label: '' }] })}
        >
          Connect
        </button>
      </div>
      {deleting && (
        <ConfirmDialog
          title={`Delete shape “${deleting.label || 'unnamed'}”?`}
          confirmLabel="Delete shape and connections"
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            removeNode(deleting);
            setDeleting(null);
          }}
        >
          <p>Its {links(deleting.id).length} connection(s) are deleted too. Restore an earlier version from History to undo.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
