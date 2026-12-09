import { useState } from 'react';
import { DIAGRAM_EDGE_TYPES, DIAGRAM_NODE_TYPES, type DiagramContent } from '@collab/shared';
import { newId, type EditorProps } from '../common.tsx';
import { DiagramCanvas } from '../ContentView.tsx';

type Node = DiagramContent['nodes'][number];
type Edge = DiagramContent['edges'][number];
const num = (v: string, min: number, max: number, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== '' ? Math.max(min, Math.min(max, n)) : fallback;
};

export function DiagramEditor({ content, onChange }: EditorProps<DiagramContent>) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const setNode = (n: Node) => onChange({ ...content, nodes: content.nodes.map((x) => (x.id === n.id ? n : x)) });
  const setEdge = (e: Edge) => onChange({ ...content, edges: content.edges.map((x) => (x.id === e.id ? e : x)) });
  const label = (id: string) => content.nodes.find((n) => n.id === id)?.label || 'unnamed';

  function addNode() {
    const i = content.nodes.length;
    onChange({ ...content, nodes: [...content.nodes, { id: newId(), type: 'rectangle', label: `Shape ${i + 1}`, x: (i % 4) * 200, y: Math.floor(i / 4) * 120, width: 140, height: 60 }] });
  }

  return (
    <div className="editor diagram-editor">
      <DiagramCanvas content={content} />
      <h3>Shapes</h3>
      <ul className="item-list">
        {content.nodes.map((n, i) => (
          <li key={n.id} data-item-id={n.id}>
            <input aria-label={`Shape ${i + 1} label`} value={n.label} onChange={(e) => setNode({ ...n, label: e.target.value })} />
            <select aria-label={`Shape ${i + 1} type`} value={n.type} onChange={(e) => setNode({ ...n, type: e.target.value as Node['type'] })}>
              {DIAGRAM_NODE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            {(['x', 'y', 'width', 'height'] as const).map((k) => (
              <input
                key={k}
                aria-label={`Shape ${i + 1} ${k}`}
                type="number"
                className="narrow"
                value={n[k]}
                onChange={(e) => setNode({ ...n, [k]: k === 'x' || k === 'y' ? num(e.target.value, -100_000, 100_000, n[k]) : num(e.target.value, 10, 5_000, n[k]) })}
              />
            ))}
            <button
              aria-label={`Delete shape ${n.label || i + 1}`}
              onClick={() => onChange({ nodes: content.nodes.filter((x) => x.id !== n.id), edges: content.edges.filter((e) => e.from !== n.id && e.to !== n.id), schemaVersion: 2 })}
            >
              ✕
            </button>
          </li>
        ))}
      </ul>
      <button onClick={addNode}>Add shape</button>
      <h3>Connections</h3>
      <ul className="item-list">
        {content.edges.map((e, i) => (
          <li key={e.id} data-item-id={e.id}>
            {label(e.from)} → {label(e.to)}
            <input aria-label={`Connection ${i + 1} label`} value={e.label} onChange={(ev) => setEdge({ ...e, label: ev.target.value })} />
            <select aria-label={`Connection ${i + 1} type`} value={e.type} onChange={(ev) => setEdge({ ...e, type: ev.target.value as Edge['type'] })}>
              {DIAGRAM_EDGE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <button aria-label={`Delete connection ${i + 1}`} onClick={() => onChange({ ...content, edges: content.edges.filter((x) => x.id !== e.id) })}>✕</button>
          </li>
        ))}
      </ul>
      <div className="toolbar">
        <label className="inline">
          From
          <select value={from} onChange={(e) => setFrom(e.target.value)}>
            <option value="">—</option>
            {content.nodes.map((n) => <option key={n.id} value={n.id}>{n.label || 'unnamed'}</option>)}
          </select>
        </label>
        <label className="inline">
          To
          <select value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">—</option>
            {content.nodes.map((n) => <option key={n.id} value={n.id}>{n.label || 'unnamed'}</option>)}
          </select>
        </label>
        <button
          disabled={!from || !to || !content.nodes.some((n) => n.id === from) || !content.nodes.some((n) => n.id === to)}
          onClick={() => onChange({ ...content, edges: [...content.edges, { id: newId(), type: 'arrow', from, to, label: '' }] })}
        >
          Connect
        </button>
      </div>
    </div>
  );
}
