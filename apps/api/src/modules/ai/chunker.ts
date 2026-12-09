import {
  splitMentions,
  type AiSourceType,
  type DiagramContent,
  type NoteContent,
  type RichTextContent,
  type SheetContent,
  type SheetType,
  type TableContent,
  type TaskBoardContent,
} from '@collab/shared';

/**
 * Turns one sheet (head content + comment threads) into search chunks along meaningful boundaries:
 *
 * | Sheet type | One chunk per | item_id |
 * | RICH_TEXT  | heading section (heading + following blocks), split at ~CHUNK_CHARS | first block of the chunk |
 * | TABLE      | row, written as "Column: value" pairs (select ids become labels) | row id |
 * | TASK_BOARD | task: title, status column, assignee NAMES, due date, labels, description | task id |
 * | DIAGRAM    | labelled node, plus the labelled connections that touch it | node id |
 * | NOTE       | group of paragraphs up to ~CHUNK_CHARS | none (notes have no item ids) |
 * | comments   | thread: anchor, open/resolved, each non-deleted comment as "Name: text" | thread id |
 *
 * Never indexed: e-mail addresses, user ids, audit events, notifications, invitations, deleted
 * comments, CRDT state. Assignees and comment authors appear by display name only.
 * Pure function: no database access, so it is unit-tested directly.
 */
export const CHUNK_CHARS = 1200;
export const MAX_CHUNKS_PER_SHEET = 500;

export interface ChunkInput {
  sourceType: AiSourceType;
  itemId: string | null;
  ordinal: number;
  label: string;
  body: string;
  itemUpdatedAt: Date;
}

export interface ThreadInput {
  id: string;
  anchorLabel: string;
  anchorQuote: string;
  resolved: boolean;
  updatedAt: Date;
  comments: Array<{ authorName: string; body: string; createdAt: Date }>;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Pack pieces into chunks of at most `max` characters without splitting a piece unless it alone is too long. */
function pack(pieces: Array<{ id: string | null; text: string }>, max = CHUNK_CHARS): Array<{ id: string | null; text: string }> {
  const out: Array<{ id: string | null; text: string }> = [];
  let cur: { id: string | null; text: string } | null = null;
  for (const p of pieces) {
    const text = p.text.trim();
    if (!text) continue;
    if (text.length > max) {
      if (cur) out.push(cur);
      cur = null;
      for (let i = 0; i < text.length; i += max) out.push({ id: p.id, text: text.slice(i, i + max) });
      continue;
    }
    if (cur && cur.text.length + 1 + text.length <= max) cur.text += `\n${text}`;
    else {
      if (cur) out.push(cur);
      cur = { id: p.id, text };
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function chunkSheet(
  sheet: { type: SheetType; updatedAt: Date },
  content: SheetContent,
  names: Map<string, string>,
  threads: ThreadInput[],
): ChunkInput[] {
  const chunks: ChunkInput[] = [];
  const at = sheet.updatedAt;
  const push = (sourceType: AiSourceType, itemId: string | null, label: string, body: string, updated = at) => {
    const text = body.trim();
    if (!text) return;
    chunks.push({
      sourceType,
      itemId,
      ordinal: chunks.filter((c) => c.sourceType === sourceType).length,
      label: clip(oneLine(label), 300),
      body: clip(text, 2000),
      itemUpdatedAt: updated,
    });
  };

  switch (sheet.type) {
    case 'RICH_TEXT': {
      const blocks = (content as RichTextContent).blocks;
      // Sections start at each heading.
      const sections: Array<{ heading: string; pieces: Array<{ id: string; text: string }> }> = [];
      for (const b of blocks) {
        const text = 'spans' in b ? b.spans.map((s) => s.text).join('') : b.type === 'code' ? b.text : '';
        if (b.type === 'heading' || sections.length === 0)
          sections.push({ heading: b.type === 'heading' ? oneLine(text) : '', pieces: [] });
        sections[sections.length - 1]!.pieces.push({ id: b.id, text });
      }
      for (const s of sections) {
        for (const part of pack(s.pieces))
          push('rich_text_section', part.id, s.heading ? `Section “${clip(s.heading, 80)}”` : 'Text', part.text);
      }
      break;
    }
    case 'TABLE': {
      const t = content as TableContent;
      t.rows.forEach((row, i) => {
        const pairs = t.columns
          .map((col) => {
            const v = row.cells[col.id];
            if (v === undefined || v === null || v === '') return null;
            const shown = col.type === 'select' ? (col.options?.find((o) => o.id === v)?.label ?? '') : String(v);
            return shown ? `${col.name}: ${shown}` : null;
          })
          .filter((x): x is string => !!x);
        const first = pairs[0]?.split(': ').slice(1).join(': ') ?? '';
        push('table_row', row.id, `Row ${i + 1}${first ? ` “${clip(first, 60)}”` : ''}`, pairs.join('; '));
      });
      break;
    }
    case 'TASK_BOARD': {
      const b = content as TaskBoardContent;
      for (const task of b.tasks) {
        const col = b.columns.find((c) => c.id === task.columnId);
        const status = col?.category === 'done' ? 'done' : col?.category === 'in_progress' ? 'in progress' : 'to do';
        const labels = task.labelIds.map((l) => b.labels.find((x) => x.id === l)?.name).filter(Boolean);
        const lines = [
          `Task: ${task.title}.`,
          `Status: ${status} (column ${col?.name ?? 'unknown'}).`,
          task.assigneeIds.length
            ? `Assigned to: ${task.assigneeIds.map((u) => names.get(u) ?? 'a former member').join(', ')}.`
            : 'Unassigned.',
          task.dueDate ? `Due: ${task.dueDate}.` : 'No due date.',
          labels.length ? `Labels: ${labels.join(', ')}.` : '',
          task.description,
        ];
        push('task', task.id, `Task “${clip(task.title, 60)}”`, lines.filter(Boolean).join('\n'));
      }
      break;
    }
    case 'DIAGRAM': {
      const d = content as DiagramContent;
      const byId = new Map(d.nodes.map((n) => [n.id, n]));
      for (const n of d.nodes) {
        if (!n.label.trim()) continue;
        const links = d.edges
          .filter((e) => e.from === n.id || e.to === n.id)
          .map((e) => {
            const from = byId.get(e.from)?.label || 'shape';
            const to = byId.get(e.to)?.label || 'shape';
            return `${from} → ${to}${e.label ? ` (${e.label})` : ''}`;
          });
        push('diagram_node', n.id, `Shape “${clip(oneLine(n.label), 60)}”`, [n.label, ...links.map((l) => `Connection: ${l}.`)].join('\n'));
      }
      break;
    }
    case 'NOTE': {
      const paragraphs = (content as NoteContent).text.split(/\n\s*\n/).map((text) => ({ id: null, text }));
      pack(paragraphs).forEach((p, i) => push('note_section', null, `Note part ${i + 1}`, p.text));
      break;
    }
  }

  for (const th of threads) {
    const visible = th.comments.filter((c) => c.body.trim());
    if (!visible.length) continue;
    const lines = [
      `Comment thread on ${th.anchorLabel}${th.anchorQuote ? ` (“${clip(oneLine(th.anchorQuote), 120)}”)` : ''}. Status: ${th.resolved ? 'resolved' : 'open'}.`,
      ...visible.map((c) => `${c.authorName}: ${oneLine(c.body)}`),
    ];
    push(
      'comment_thread',
      th.id,
      `Comments on ${clip(th.anchorLabel, 80)}${th.resolved ? ' (resolved)' : ' (open)'}`,
      lines.join('\n'),
      th.updatedAt,
    );
  }
  return chunks.slice(0, MAX_CHUNKS_PER_SHEET);
}

/** Comment body with `<@id>` tokens rendered as `@Name` (ids never reach the index). */
export function renderMentions(body: string, names: Map<string, string>): string {
  return splitMentions(body)
    .map((p) => ('text' in p ? p.text : `@${names.get(p.userId) ?? 'someone'}`))
    .join('');
}
