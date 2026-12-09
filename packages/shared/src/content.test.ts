import { randomUUID as uuid } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CONTENT_SCHEMA_VERSION,
  collectAssigneeIds,
  collectSheetRefs,
  diffContent,
  markdownToSpans,
  normalizeSpans,
  parseSheetContent,
  sortedRows,
  spansToMarkdown,
  upgradeSheetContent,
  type Span,
  type TableContent,
} from './index.ts';

const fails = (type: Parameters<typeof parseSheetContent>[0], content: unknown) => expect(() => parseSheetContent(type, content)).toThrow();

describe('RICH_TEXT schema', () => {
  const ok = {
    schemaVersion: 2,
    blocks: [
      { id: uuid(), type: 'heading', level: 2, spans: [{ text: 'Plan' }] },
      {
        id: uuid(),
        type: 'paragraph',
        spans: [
          { text: 'Bold', marks: ['bold'] },
          { text: ' link', link: { kind: 'url', href: 'https://example.com' } },
        ],
      },
      { id: uuid(), type: 'bulleted_list_item', indent: 1, spans: [{ text: 'item' }] },
      { id: uuid(), type: 'numbered_list_item', indent: 0, spans: [] },
      { id: uuid(), type: 'quote', spans: [{ text: 'q' }] },
      { id: uuid(), type: 'code', language: 'ts', text: 'let x = 1' },
      { id: uuid(), type: 'divider' },
    ],
  };
  it('accepts headings, paragraphs, lists, links, formatting, quotes, code and dividers', () => {
    expect(parseSheetContent('RICH_TEXT', ok).blocks).toHaveLength(7);
  });
  it('rejects unsafe links, unknown node types, unknown marks, duplicate IDs and non-UUID IDs', () => {
    const p = (b: unknown) => ({ schemaVersion: 2, blocks: [b] });
    fails('RICH_TEXT', p({ id: uuid(), type: 'paragraph', spans: [{ text: 'x', link: { kind: 'url', href: 'javascript:alert(1)' } }] }));
    fails('RICH_TEXT', p({ id: uuid(), type: 'image', src: 'https://x' }));
    fails('RICH_TEXT', p({ id: uuid(), type: 'attachment', fileId: uuid() }));
    fails('RICH_TEXT', p({ id: uuid(), type: 'paragraph', spans: [{ text: 'x', marks: ['blink'] }] }));
    fails('RICH_TEXT', p({ id: 'block-1', type: 'paragraph', spans: [] }));
    fails('RICH_TEXT', p({ id: uuid(), type: 'heading', level: 7, spans: [] }));
    const id = uuid();
    fails('RICH_TEXT', {
      schemaVersion: 2,
      blocks: [
        { id, type: 'divider' },
        { id, type: 'divider' },
      ],
    });
    fails('RICH_TEXT', { schemaVersion: 1, blocks: [] }); // writes must use the current version
  });
});

describe('TABLE schema', () => {
  const name = uuid();
  const amount = uuid();
  const done = uuid();
  const due = uuid();
  const status = uuid();
  const open = uuid();
  const table = (cells: Record<string, unknown>, extra: Partial<TableContent> = {}) => ({
    schemaVersion: 2,
    columns: [
      { id: name, name: 'Name', type: 'text' },
      { id: amount, name: 'Amount', type: 'number' },
      { id: done, name: 'Done', type: 'boolean' },
      { id: due, name: 'Due', type: 'date' },
      { id: status, name: 'Status', type: 'select', options: [{ id: open, label: 'Open' }] },
    ],
    rows: [{ id: uuid(), cells }],
    sort: null,
    ...extra,
  });
  it('accepts typed cells and empty cells', () => {
    expect(() =>
      parseSheetContent('TABLE', table({ [name]: 'a', [amount]: 3.5, [done]: true, [due]: '2026-12-31', [status]: open })),
    ).not.toThrow();
    expect(() => parseSheetContent('TABLE', table({ [amount]: null }))).not.toThrow();
  });
  it('rejects values that do not fit the column type, unknown columns and bad sort metadata', () => {
    fails('TABLE', table({ [amount]: 'three' }));
    fails('TABLE', table({ [done]: 'yes' }));
    fails('TABLE', table({ [due]: '2026-02-30' }));
    fails('TABLE', table({ [status]: uuid() }));
    fails('TABLE', table({ [uuid()]: 'orphan' }));
    fails('TABLE', table({}, { sort: { columnId: uuid(), direction: 'asc' } }));
    fails('TABLE', { ...table({}), formulas: ['=SUM(A1:A2)'] });
  });
  it('sorts for display without changing stored order, keeps empty cells last', () => {
    const t = parseSheetContent('TABLE', {
      schemaVersion: 2,
      columns: [{ id: amount, name: 'Amount', type: 'number' }],
      rows: [
        { id: uuid(), cells: { [amount]: 2 } },
        { id: uuid(), cells: {} },
        { id: uuid(), cells: { [amount]: 1 } },
      ],
      sort: { columnId: amount, direction: 'desc' },
    });
    expect(sortedRows(t).map((r) => r.cells[amount] ?? null)).toEqual([2, 1, null]);
    expect(t.rows.map((r) => r.cells[amount] ?? null)).toEqual([2, null, 1]);
  });
});

describe('TASK_BOARD schema', () => {
  it('validates columns, labels, assignees, due dates and references', () => {
    const col = uuid();
    const label = uuid();
    const user = uuid();
    const task = {
      id: uuid(),
      columnId: col,
      title: 'Ship',
      description: '',
      assigneeIds: [user],
      dueDate: '2027-01-15',
      labelIds: [label],
    };
    const board = (t: unknown) => ({
      schemaVersion: 2,
      columns: [{ id: col, name: 'Doing', category: 'in_progress' }],
      labels: [{ id: label, name: 'p1', color: '#ff0000' }],
      tasks: [t],
    });
    const parsed = parseSheetContent('TASK_BOARD', board(task));
    expect(collectAssigneeIds('TASK_BOARD', parsed)).toEqual([user]);
    fails('TASK_BOARD', board({ ...task, columnId: uuid() }));
    fails('TASK_BOARD', board({ ...task, labelIds: [uuid()] }));
    fails('TASK_BOARD', board({ ...task, assigneeIds: [user, user] }));
    fails('TASK_BOARD', board({ ...task, dueDate: 'tomorrow' }));
    fails('TASK_BOARD', board({ ...task, title: '  ' }));
  });
});

describe('DIAGRAM schema', () => {
  it('validates node types, positions and edge endpoints', () => {
    const a = { id: uuid(), type: 'rectangle', label: 'A', x: 0, y: 0, width: 100, height: 50 };
    const b = { ...a, id: uuid(), type: 'ellipse', label: 'B', x: 200 };
    const edge = { id: uuid(), type: 'arrow', from: a.id, to: b.id, label: '' };
    expect(() => parseSheetContent('DIAGRAM', { schemaVersion: 2, nodes: [a, b], edges: [edge] })).not.toThrow();
    fails('DIAGRAM', { schemaVersion: 2, nodes: [a], edges: [edge] });
    fails('DIAGRAM', { schemaVersion: 2, nodes: [{ ...a, type: 'hexagon' }], edges: [] });
    fails('DIAGRAM', { schemaVersion: 2, nodes: [{ ...a, x: Number.POSITIVE_INFINITY }], edges: [] });
  });
});

describe('NOTE schema', () => {
  it('stores text and links to other sheets', () => {
    const target = uuid();
    const note = parseSheetContent('NOTE', { schemaVersion: 2, text: 'hi', links: [target] });
    expect(collectSheetRefs('NOTE', note)).toEqual([target]);
    fails('NOTE', { schemaVersion: 2, text: 'hi', links: [target, target] });
    fails('NOTE', { schemaVersion: 2, text: 'hi', links: ['not-a-uuid'] });
  });
});

describe('schema versions', () => {
  it('upgrades Day 1 (version 1) snapshots to the current version on read', () => {
    const id = uuid();
    const rt = upgradeSheetContent('RICH_TEXT', { schemaVersion: 1, blocks: [{ id, kind: 'heading', text: 'Title' }] });
    expect(rt).toEqual({ schemaVersion: CONTENT_SCHEMA_VERSION, blocks: [{ id, type: 'heading', level: 1, spans: [{ text: 'Title' }] }] });
    expect(upgradeSheetContent('NOTE', { schemaVersion: 1, text: 'x' })).toEqual({ schemaVersion: 2, text: 'x', links: [] });
    expect(upgradeSheetContent('TABLE', { schemaVersion: 1, columns: [], rows: [] })).toEqual({
      schemaVersion: 2,
      columns: [],
      rows: [],
      sort: null,
    });
    expect(() => upgradeSheetContent('NOTE', { schemaVersion: 99, text: 'x' })).toThrow();
  });
});

describe('diffContent', () => {
  it('reports added, removed, changed and reordered items by stable ID', () => {
    const [a, b, c] = [uuid(), uuid(), uuid()];
    const p = (id: string, text: string) => ({ id, type: 'paragraph' as const, spans: [{ text }] });
    const before = parseSheetContent('RICH_TEXT', { schemaVersion: 2, blocks: [p(a, 'one'), p(b, 'two')] });
    const after = parseSheetContent('RICH_TEXT', { schemaVersion: 2, blocks: [p(b, 'TWO'), p(a, 'one'), p(c, 'three')] });
    const d = diffContent('RICH_TEXT', before, after);
    expect(d.collections[0]).toEqual({ name: 'blocks', added: [c], removed: [], changed: [b], reordered: true });
    expect(d.identical).toBe(false);
    expect(diffContent('RICH_TEXT', before, before).identical).toBe(true);
    const n1 = parseSheetContent('NOTE', { schemaVersion: 2, text: 'a', links: [] });
    expect(diffContent('NOTE', n1, { ...n1, text: 'b' }).fieldsChanged).toEqual(['text']);
  });
});

describe('inline formatting shorthand', () => {
  it('parses marks, links and sheet links into structured spans', () => {
    const sheet = uuid();
    expect(markdownToSpans('a **b** *c* [d](https://x.test) [e](sheet:' + sheet + ') `f*`')).toEqual([
      { text: 'a ' },
      { text: 'b', marks: ['bold'] },
      { text: ' ' },
      { text: 'c', marks: ['italic'] },
      { text: ' ' },
      { text: 'd', link: { kind: 'url', href: 'https://x.test' } },
      { text: ' ' },
      { text: 'e', link: { kind: 'sheet', sheetId: sheet } },
      { text: ' ' },
      { text: 'f*', marks: ['code'] },
    ]);
    expect(markdownToSpans('2 \\* 3')).toEqual([{ text: '2 * 3' }]);
  });

  it('round-trips random formatted spans', () => {
    const marks = ['bold', 'italic', 'underline', 'strike', 'code'] as const;
    const texts = ['a', 'b c', '*', '_x_', '`', '[y]', '\\', '~', 'z)'];
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let trial = 0; trial < 300; trial++) {
      const spans: Span[] = Array.from({ length: 1 + rand(5) }, () => {
        const m = marks.filter(() => rand(3) === 0);
        const link = rand(5) === 0 ? { kind: 'url' as const, href: 'https://example.com/a' } : undefined;
        return { text: texts[rand(texts.length)]!, ...(m.length ? { marks: [...m] } : {}), ...(link ? { link } : {}) };
      });
      const md = spansToMarkdown(spans);
      expect(markdownToSpans(md), md).toEqual(normalizeSpans(spans));
    }
  });
});
