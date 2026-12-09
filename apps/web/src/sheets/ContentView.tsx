import { Link } from 'react-router-dom';
import {
  sortedRows,
  taskStatus,
  type CellValue,
  type DiagramContent,
  type NoteContent,
  type RichTextBlock,
  type RichTextContent,
  type SheetType,
  type Span,
  type TableColumn,
  type TableContent,
  type TaskBoardContent,
} from '@collab/shared';
import type { SheetContext } from './common.tsx';

/** Renders formatted spans. URLs were validated as http/https/mailto on the server and here. */
export function Spans({ spans, ctx }: { spans: Span[]; ctx: SheetContext }) {
  return (
    <>
      {spans.map((s, i) => {
        let node: React.ReactNode = s.text;
        const marks = s.marks ?? [];
        if (marks.includes('code')) node = <code>{node}</code>;
        if (marks.includes('bold')) node = <strong>{node}</strong>;
        if (marks.includes('italic')) node = <em>{node}</em>;
        if (marks.includes('underline')) node = <u>{node}</u>;
        if (marks.includes('strike')) node = <s>{node}</s>;
        if (s.link?.kind === 'url') {
          node = (
            <a href={s.link.href} target="_blank" rel="noopener noreferrer">
              {node}
            </a>
          );
        } else if (s.link?.kind === 'sheet') {
          const target = ctx.sheets.find((x) => x.id === (s.link as { sheetId: string }).sheetId);
          node = target ? (
            <Link to={`/w/${ctx.workspaceId}/s/${target.id}`}>{node}</Link>
          ) : (
            <span className="missing-link" title="The linked sheet was deleted or is not available">
              {node}
            </span>
          );
        }
        return <span key={i}>{node}</span>;
      })}
    </>
  );
}

function Block({ block, ctx }: { block: RichTextBlock; ctx: SheetContext }) {
  switch (block.type) {
    case 'heading': {
      const H = `h${block.level + 1}` as 'h2' | 'h3' | 'h4';
      return (
        <H data-item-id={block.id}>
          <Spans spans={block.spans} ctx={ctx} />
        </H>
      );
    }
    case 'paragraph':
      return (
        <p data-item-id={block.id}>
          <Spans spans={block.spans} ctx={ctx} />
        </p>
      );
    case 'bulleted_list_item':
    case 'numbered_list_item':
      return (
        <div data-item-id={block.id} className="list-item" style={{ marginLeft: block.indent * 20 }}>
          <span aria-hidden="true">{block.type === 'bulleted_list_item' ? '• ' : '# '}</span>
          <Spans spans={block.spans} ctx={ctx} />
        </div>
      );
    case 'quote':
      return (
        <blockquote data-item-id={block.id}>
          <Spans spans={block.spans} ctx={ctx} />
        </blockquote>
      );
    case 'code':
      return (
        <pre data-item-id={block.id} aria-label={block.language ? `${block.language} code` : 'code'}>
          <code>{block.text}</code>
        </pre>
      );
    case 'divider':
      return <hr data-item-id={block.id} />;
  }
}

export function RichTextView({ content, ctx }: { content: RichTextContent; ctx: SheetContext }) {
  if (content.blocks.length === 0) return <p className="meta">This document is empty.</p>;
  return (
    <div className="rich-text">
      {content.blocks.map((b) => (
        <Block key={b.id} block={b} ctx={ctx} />
      ))}
    </div>
  );
}

export function cellText(col: TableColumn, v: CellValue | undefined): string {
  if (v === null || v === undefined) return '';
  if (col.type === 'select') return col.options?.find((o) => o.id === v)?.label ?? '';
  if (col.type === 'boolean') return v ? 'Yes' : 'No';
  return String(v);
}

export function TableView({ content }: { content: TableContent }) {
  if (content.columns.length === 0) return <p className="meta">This table has no columns yet.</p>;
  return (
    <table className="data-table">
      <thead>
        <tr>
          {content.columns.map((c) => (
            <th key={c.id} scope="col">
              {c.name}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {sortedRows(content).map((r) => (
          <tr key={r.id} data-item-id={r.id}>
            {content.columns.map((c) => (
              <td key={c.id}>{cellText(c, r.cells[c.id])}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function memberName(ctx: SheetContext, id: string) {
  return ctx.members.find((m) => m.userId === id)?.displayName ?? 'Former member';
}

export function TaskBoardView({ content, ctx }: { content: TaskBoardContent; ctx: SheetContext }) {
  if (content.columns.length === 0) return <p className="meta">This board has no columns yet.</p>;
  return (
    <div className="board">
      {content.columns.map((col) => (
        <section key={col.id} className="board-column" aria-label={col.name}>
          <h2>{col.name}</h2>
          {content.tasks
            .filter((t) => t.columnId === col.id)
            .map((t) => (
              <article key={t.id} className="task" data-item-id={t.id}>
                <strong>{t.title}</strong>
                <div className="meta">
                  Status: {taskStatus(content, t)}
                  {t.dueDate && ` · due ${t.dueDate}`}
                  {t.assigneeIds.length > 0 && ` · ${t.assigneeIds.map((a) => memberName(ctx, a)).join(', ')}`}
                </div>
                {t.labelIds.map((l) => {
                  const label = content.labels.find((x) => x.id === l);
                  return label ? (
                    <span key={l} className="label" style={{ borderColor: label.color }}>
                      {label.name}
                    </span>
                  ) : null;
                })}
                {t.description && <p>{t.description}</p>}
              </article>
            ))}
        </section>
      ))}
    </div>
  );
}

export function DiagramCanvas({ content }: { content: DiagramContent }) {
  if (content.nodes.length === 0) return <p className="meta">This diagram is empty.</p>;
  const xs = content.nodes.flatMap((n) => [n.x, n.x + n.width]);
  const ys = content.nodes.flatMap((n) => [n.y, n.y + n.height]);
  const minX = Math.min(...xs) - 20;
  const minY = Math.min(...ys) - 20;
  const w = Math.max(...xs) - minX + 20;
  const h = Math.max(...ys) - minY + 20;
  const center = (id: string) => {
    const n = content.nodes.find((x) => x.id === id)!;
    return { x: n.x + n.width / 2, y: n.y + n.height / 2 };
  };
  return (
    <svg className="diagram" viewBox={`${minX} ${minY} ${w} ${h}`} role="img" aria-label={`Diagram with ${content.nodes.length} shapes`}>
      <defs>
        <marker id="arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" />
        </marker>
      </defs>
      {content.edges.map((e) => {
        const a = center(e.from);
        const b = center(e.to);
        return (
          <g key={e.id} data-item-id={e.id}>
            <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#444" markerEnd={e.type === 'arrow' ? 'url(#arrow)' : undefined} />
            {e.label && (
              <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 4} textAnchor="middle" fontSize="12">
                {e.label}
              </text>
            )}
          </g>
        );
      })}
      {content.nodes.map((n) => (
        <g key={n.id} data-item-id={n.id}>
          {n.type === 'ellipse' ? (
            <ellipse cx={n.x + n.width / 2} cy={n.y + n.height / 2} rx={n.width / 2} ry={n.height / 2} fill="#eef" stroke="#447" />
          ) : n.type === 'diamond' ? (
            <polygon
              points={`${n.x + n.width / 2},${n.y} ${n.x + n.width},${n.y + n.height / 2} ${n.x + n.width / 2},${n.y + n.height} ${n.x},${n.y + n.height / 2}`}
              fill="#efe"
              stroke="#474"
            />
          ) : n.type === 'text' ? null : (
            <rect
              x={n.x}
              y={n.y}
              width={n.width}
              height={n.height}
              rx={n.type === 'sticky' ? 2 : 6}
              fill={n.type === 'sticky' ? '#ffd' : '#fff'}
              stroke="#444"
            />
          )}
          <text x={n.x + n.width / 2} y={n.y + n.height / 2 + 4} textAnchor="middle" fontSize="13">
            {n.label}
          </text>
        </g>
      ))}
    </svg>
  );
}

export function NoteView({ content, ctx }: { content: NoteContent; ctx: SheetContext }) {
  return (
    <div>
      <p className="note-text">{content.text || <span className="meta">Empty note.</span>}</p>
      {content.links.length > 0 && <LinkedSheetList ids={content.links} ctx={ctx} />}
    </div>
  );
}

export function LinkedSheetList({ ids, ctx }: { ids: string[]; ctx: SheetContext }) {
  return (
    <ul aria-label="Linked sheets">
      {ids.map((id) => {
        const s = ctx.sheets.find((x) => x.id === id);
        return (
          <li key={id}>
            {s ? (
              <Link to={`/w/${ctx.workspaceId}/s/${id}`}>{s.title}</Link>
            ) : (
              <span className="missing-link">Deleted or unavailable sheet</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function ContentView({ type, content, ctx }: { type: SheetType; content: unknown; ctx: SheetContext }) {
  switch (type) {
    case 'RICH_TEXT':
      return <RichTextView content={content as RichTextContent} ctx={ctx} />;
    case 'TABLE':
      return <TableView content={content as TableContent} />;
    case 'TASK_BOARD':
      return <TaskBoardView content={content as TaskBoardContent} ctx={ctx} />;
    case 'DIAGRAM':
      return <DiagramCanvas content={content as DiagramContent} />;
    case 'NOTE':
      return <NoteView content={content as NoteContent} ctx={ctx} />;
  }
}
