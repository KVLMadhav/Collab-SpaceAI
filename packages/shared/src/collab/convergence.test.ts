import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  SHEET_CONTENT_REGISTRY,
  canonicalJson,
  type DiagramContent,
  type NoteContent,
  type RichTextContent,
  type SheetContent,
  type SheetType,
  type TableContent,
  type TaskBoardContent,
} from '../sheet-content.ts';
import { docFromContent, materialize, reconcile, sharedText } from './doc.ts';
import { applyTextChange, diffSplice } from './text.ts';

/**
 * Deterministic convergence tests. No network, no mocks of Yjs: real Y.Docs exchange real binary
 * updates. "Converged" means every replica materializes byte-identical canonical JSON and the
 * storage materialization passes the strict content schema.
 */

// Seeded PRNG (mulberry32) so every run is reproducible.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let idCounter = 0;
const uid = () => {
  idCounter++;
  const hex = idCounter.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
};

/** A replica: a Y.Doc plus an outbox of the updates it produced (like a client's socket). */
class Replica {
  doc: Y.Doc;
  outbox: Uint8Array[] = [];
  constructor(
    public type: SheetType,
    clientId: number,
  ) {
    this.doc = new Y.Doc();
    this.doc.clientID = clientId;
    this.doc.on('update', (u: Uint8Array, origin: unknown) => {
      if (origin !== 'remote') this.outbox.push(u);
    });
  }
  view(): SheetContent {
    return materialize(this.doc, this.type);
  }
  edit(f: (c: SheetContent) => SheetContent) {
    const base = this.view();
    const next = f(structuredClone(base));
    this.doc.transact(() => reconcile(this.doc, this.type, next, base));
  }
  receive(u: Uint8Array) {
    Y.applyUpdate(this.doc, u, 'remote');
  }
  take(): Uint8Array[] {
    const out = this.outbox;
    this.outbox = [];
    return out;
  }
}

/** Full state-vector exchange, as done after a reconnect (sync step 1 + step 2 both ways). */
function syncPair(a: Replica, b: Replica) {
  const forB = Y.encodeStateAsUpdate(a.doc, Y.encodeStateVector(b.doc));
  const forA = Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc));
  b.receive(forB);
  a.receive(forA);
}

function expectConverged(type: SheetType, replicas: Replica[]) {
  const views = replicas.map((r) => canonicalJson(r.view()));
  for (const v of views) expect(v).toBe(views[0]);
  for (const r of replicas) {
    const stored = materialize(r.doc, type, { mode: 'storage' });
    const parsed = SHEET_CONTENT_REGISTRY[type].schema.safeParse(stored);
    expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues.slice(0, 3))).toBe(true);
  }
  // A brand new document built from the merged state vector agrees too (what the server persists).
  const merged = Y.mergeUpdates(replicas.map((r) => Y.encodeStateAsUpdate(r.doc)));
  const fresh = new Y.Doc();
  Y.applyUpdate(fresh, merged);
  expect(canonicalJson(materialize(fresh, type))).toBe(views[0]);
}

function start(type: SheetType, content: SheetContent, n = 2): Replica[] {
  const seed = docFromContent(type, content);
  const state = Y.encodeStateAsUpdate(seed);
  return Array.from({ length: n }, (_, i) => {
    const r = new Replica(type, 1000 + i);
    r.receive(state);
    return r;
  });
}

const para = (text: string, id = uid()) => ({ id, type: 'paragraph' as const, spans: text ? [{ text }] : [] });

describe('text splice helpers', () => {
  it('finds the minimal splice and never splits surrogate pairs', () => {
    expect(diffSplice('hello', 'help')).toEqual({ index: 3, remove: 2, insert: 'p' });
    expect(diffSplice('a😀b', 'a😁b')).toEqual({ index: 1, remove: 2, insert: '😁' });
    expect(diffSplice('same', 'same')).toBeNull();
  });

  it('shifts a local edit past a remote edit that arrived first', () => {
    const doc = new Y.Doc();
    const t = doc.getText('x');
    t.insert(0, 'hello world');
    t.insert(0, '>> '); // remote edit the person had not seen yet
    applyTextChange(t, 'hello world', 'hello brave world');
    expect(t.toString()).toBe('>> hello brave world');
  });
});

describe('round trip: stored content -> Y.Doc -> content', () => {
  const samples: Array<[SheetType, SheetContent]> = [
    [
      'RICH_TEXT',
      {
        schemaVersion: 2,
        blocks: [
          { id: uid(), type: 'heading', level: 2, spans: [{ text: 'Title ' }, { text: 'bold', marks: ['bold'] }] },
          {
            id: uid(),
            type: 'bulleted_list_item',
            indent: 1,
            spans: [{ text: 'link', link: { kind: 'url', href: 'https://example.com' } }],
          },
          { id: uid(), type: 'code', language: 'ts', text: 'const a = 1;\n**not bold**' },
          { id: uid(), type: 'divider' },
          { id: uid(), type: 'quote', spans: [{ text: 'q', marks: ['italic', 'strike'] }] },
        ],
      } satisfies RichTextContent,
    ],
    [
      'TABLE',
      (() => {
        const c1 = uid();
        const c2 = uid();
        const o1 = uid();
        return {
          schemaVersion: 2,
          columns: [
            { id: c1, name: 'Name', type: 'text' },
            { id: c2, name: 'State', type: 'select', options: [{ id: o1, label: 'Open' }] },
          ],
          rows: [
            { id: uid(), cells: { [c1]: 'a', [c2]: o1 } },
            { id: uid(), cells: {} },
          ],
          sort: { columnId: c1, direction: 'desc' },
        } satisfies TableContent;
      })(),
    ],
    [
      'TASK_BOARD',
      (() => {
        const col = uid();
        const label = uid();
        return {
          schemaVersion: 2,
          columns: [{ id: col, name: 'Todo', category: 'todo' }],
          labels: [{ id: label, name: 'bug', color: '#ff0000' }],
          tasks: [{ id: uid(), columnId: col, title: 'T1', description: 'd', assigneeIds: [], dueDate: '2026-12-31', labelIds: [label] }],
        } satisfies TaskBoardContent;
      })(),
    ],
    [
      'DIAGRAM',
      (() => {
        const a = uid();
        const b = uid();
        return {
          schemaVersion: 2,
          nodes: [
            { id: a, type: 'ellipse', label: 'A', x: -5, y: 10.5, width: 100, height: 50 },
            { id: b, type: 'sticky', label: 'B', x: 200, y: 0, width: 80, height: 80 },
          ],
          edges: [{ id: uid(), type: 'line', from: a, to: b, label: 'x' }],
        } satisfies DiagramContent;
      })(),
    ],
    ['NOTE', { schemaVersion: 2, text: 'hello\nworld', links: [uid(), uid()] } satisfies NoteContent],
  ];
  for (const [type, content] of samples) {
    it(`${type} keeps every field and stable ID`, () => {
      const doc = docFromContent(type, content);
      expect(canonicalJson(materialize(doc, type, { mode: 'storage' }))).toBe(canonicalJson(content));
      // Rebuilding from the encoded state gives the same content (what the server stores and reloads).
      const again = new Y.Doc();
      Y.applyUpdate(again, Y.encodeStateAsUpdate(doc));
      expect(canonicalJson(materialize(again, type))).toBe(canonicalJson(content));
    });
  }
});

describe('two clients editing the same rich text block', () => {
  it('simultaneous typing at different places keeps both', () => {
    const block = para('The quick fox');
    const [a, b] = start('RICH_TEXT', { schemaVersion: 2, blocks: [block] });
    const id = block.id;
    const typeAt = (r: Replica, at: number, s: string) => {
      const t = sharedText(r.doc, { collection: 'blocks', itemId: id, field: 'text' })!;
      const before = t.toString();
      r.doc.transact(() => applyTextChange(t, before, before.slice(0, at) + s + before.slice(at)));
    };
    typeAt(a!, 4, 'very ');
    typeAt(b!, 13, ' jumps');
    for (const u of a!.take()) b!.receive(u);
    for (const u of b!.take()) a!.receive(u);
    expectConverged('RICH_TEXT', [a!, b!]);
    const text = (a!.view() as RichTextContent).blocks[0]!;
    expect('spans' in text && text.spans.map((s) => s.text).join('')).toBe('The very quick fox jumps');
  });

  it('typing at the same position keeps both insertions (order decided deterministically)', () => {
    const block = para('ab');
    const [a, b] = start('RICH_TEXT', { schemaVersion: 2, blocks: [block] });
    a!.edit((c) => ({ ...c, blocks: [para('aXXb', block.id)] }) as RichTextContent);
    b!.edit((c) => ({ ...c, blocks: [para('aYYb', block.id)] }) as RichTextContent);
    for (const u of a!.take()) b!.receive(u);
    for (const u of b!.take()) a!.receive(u);
    expectConverged('RICH_TEXT', [a!, b!]);
    const text = JSON.stringify(a!.view());
    expect(text).toMatch(/aXXYYb|aYYXXb/);
  });

  it('concurrent moves never duplicate or lose a block', () => {
    const blocks = ['1', '2', '3', '4'].map((t) => para(t));
    const [a, b] = start('RICH_TEXT', { schemaVersion: 2, blocks });
    a!.edit((c) => {
      const bl = (c as RichTextContent).blocks;
      return { ...c, blocks: [...bl.slice(1), bl[0]!] } as RichTextContent; // 1 to the end
    });
    b!.edit((c) => {
      const bl = (c as RichTextContent).blocks;
      return { ...c, blocks: [bl[3]!, ...bl.slice(0, 3)] } as RichTextContent; // 4 to the start
    });
    syncPair(a!, b!);
    expectConverged('RICH_TEXT', [a!, b!]);
    const ids = (a!.view() as RichTextContent).blocks.map((x) => x.id);
    expect(new Set(ids).size).toBe(4);
    expect(ids.sort()).toEqual(blocks.map((x) => x.id).sort());
  });

  it('an edit based on a stale view does not revert a remote change it never saw', () => {
    const b1 = para('one');
    const b2 = para('two');
    const [a, b] = start('RICH_TEXT', { schemaVersion: 2, blocks: [b1, b2] });
    const staleBase = a!.view();
    // B renames block 2; A has not rendered it yet.
    b!.edit((c) => ({ ...c, blocks: [b1, para('TWO', b2.id)] }) as RichTextContent);
    for (const u of b!.take()) a!.receive(u);
    // A edits block 1 starting from its stale view.
    const desired = { ...staleBase, blocks: [para('ONE', b1.id), b2] } as RichTextContent;
    a!.doc.transact(() => reconcile(a!.doc, 'RICH_TEXT', desired, staleBase));
    for (const u of a!.take()) b!.receive(u);
    expectConverged('RICH_TEXT', [a!, b!]);
    expect(JSON.stringify(a!.view())).toContain('"TWO"');
    expect(JSON.stringify(a!.view())).toContain('"ONE"');
  });
});

describe('structured sheets', () => {
  it('table: different cells merge; the same cell converges to one value; deleted column drops its cells', () => {
    const name = uid();
    const qty = uid();
    const row = uid();
    const [a, b] = start('TABLE', {
      schemaVersion: 2,
      columns: [
        { id: name, name: 'Name', type: 'text' },
        { id: qty, name: 'Qty', type: 'number' },
      ],
      rows: [{ id: row, cells: {} }],
      sort: null,
    });
    a!.edit((c) => ({ ...(c as TableContent), rows: [{ id: row, cells: { [name]: 'apples' } }] }));
    b!.edit((c) => ({ ...(c as TableContent), rows: [{ id: row, cells: { [qty]: 3 } }] }));
    syncPair(a!, b!);
    expect((a!.view() as TableContent).rows[0]!.cells).toEqual({ [name]: 'apples', [qty]: 3 });

    a!.edit((c) => ({ ...(c as TableContent), rows: [{ id: row, cells: { [name]: 'apples', [qty]: 5 } }] }));
    b!.edit((c) => ({ ...(c as TableContent), rows: [{ id: row, cells: { [name]: 'apples', [qty]: 7 } }] }));
    syncPair(a!, b!);
    expectConverged('TABLE', [a!, b!]);
    expect([5, 7]).toContain((a!.view() as TableContent).rows[0]!.cells[qty]);

    // A deletes the Qty column while B edits a Qty cell: the column is gone and the cell is dropped.
    a!.edit((c) => ({
      ...(c as TableContent),
      columns: (c as TableContent).columns.filter((x) => x.id !== qty),
      rows: [{ id: row, cells: { [name]: 'apples' } }],
    }));
    b!.edit((c) => ({ ...(c as TableContent), rows: [{ id: row, cells: { [name]: 'apples', [qty]: 9 } }] }));
    syncPair(a!, b!);
    expectConverged('TABLE', [a!, b!]);
    expect((b!.view() as TableContent).rows[0]!.cells).toEqual({ [name]: 'apples' });
  });

  it('task board: two people moving the same task to different columns leaves exactly one task', () => {
    const todo = uid();
    const doing = uid();
    const done = uid();
    const task = uid();
    const [a, b] = start('TASK_BOARD', {
      schemaVersion: 2,
      columns: [
        { id: todo, name: 'Todo', category: 'todo' },
        { id: doing, name: 'Doing', category: 'in_progress' },
        { id: done, name: 'Done', category: 'done' },
      ],
      labels: [],
      tasks: [{ id: task, columnId: todo, title: 'Ship', description: '', assigneeIds: [], dueDate: null, labelIds: [] }],
    });
    const move = (to: string) => (c: SheetContent) => {
      const board = c as TaskBoardContent;
      const t = board.tasks.find((x) => x.id === task)!;
      return { ...board, tasks: [...board.tasks.filter((x) => x.id !== task), { ...t, columnId: to }] };
    };
    a!.edit(move(doing));
    b!.edit(move(done));
    syncPair(a!, b!);
    expectConverged('TASK_BOARD', [a!, b!]);
    const tasks = (a!.view() as TaskBoardContent).tasks;
    expect(tasks).toHaveLength(1);
    expect([doing, done]).toContain(tasks[0]!.columnId);
  });

  it('task board: a column deleted while a task is added to it moves the task to the first column', () => {
    const c1 = uid();
    const c2 = uid();
    const [a, b] = start('TASK_BOARD', {
      schemaVersion: 2,
      columns: [
        { id: c1, name: 'A', category: 'todo' },
        { id: c2, name: 'B', category: 'done' },
      ],
      labels: [],
      tasks: [],
    });
    a!.edit((c) => ({ ...(c as TaskBoardContent), columns: [(c as TaskBoardContent).columns[0]!] }));
    b!.edit((c) => ({
      ...(c as TaskBoardContent),
      tasks: [{ id: uid(), columnId: c2, title: 'New', description: '', assigneeIds: [], dueDate: null, labelIds: [] }],
    }));
    syncPair(a!, b!);
    expectConverged('TASK_BOARD', [a!, b!]);
    expect((a!.view() as TaskBoardContent).tasks[0]!.columnId).toBe(c1);
  });

  it('diagram: concurrent moves of one shape keep x and y together; an edge to a deleted shape is dropped', () => {
    const n1 = uid();
    const n2 = uid();
    const [a, b] = start('DIAGRAM', {
      schemaVersion: 2,
      nodes: [
        { id: n1, type: 'rectangle', label: 'A', x: 0, y: 0, width: 100, height: 50 },
        { id: n2, type: 'rectangle', label: 'B', x: 300, y: 0, width: 100, height: 50 },
      ],
      edges: [],
    });
    const moveTo = (x: number, y: number) => (c: SheetContent) => {
      const d = c as DiagramContent;
      return { ...d, nodes: d.nodes.map((n) => (n.id === n1 ? { ...n, x, y } : n)) };
    };
    a!.edit(moveTo(10, 20));
    b!.edit(moveTo(500, 600));
    syncPair(a!, b!);
    expectConverged('DIAGRAM', [a!, b!]);
    const n = (a!.view() as DiagramContent).nodes.find((x) => x.id === n1)!;
    expect([`10,20`, `500,600`]).toContain(`${n.x},${n.y}`);

    a!.edit((c) => ({ ...(c as DiagramContent), nodes: (c as DiagramContent).nodes.filter((x) => x.id !== n2) }));
    b!.edit((c) => ({ ...(c as DiagramContent), edges: [{ id: uid(), type: 'arrow', from: n1, to: n2, label: '' }] }));
    syncPair(a!, b!);
    expectConverged('DIAGRAM', [a!, b!]);
    expect((a!.view() as DiagramContent).edges).toHaveLength(0);
  });

  it('note: concurrent typing and concurrent link adds merge', () => {
    const [a, b] = start('NOTE', { schemaVersion: 2, text: 'start', links: [] });
    const l1 = uid();
    const l2 = uid();
    a!.edit((c) => ({ ...(c as NoteContent), text: 'A: start', links: [l1] }));
    b!.edit((c) => ({ ...(c as NoteContent), text: 'start :B', links: [l2] }));
    syncPair(a!, b!);
    expectConverged('NOTE', [a!, b!]);
    expect((a!.view() as NoteContent).text).toBe('A: start :B');
    expect((a!.view() as NoteContent).links.sort()).toEqual([l1, l2].sort());
  });
});

describe('delivery order, duplicates and reconnect', () => {
  it('updates applied in different orders and delivered twice give the same document', () => {
    const [a, b, c] = start('RICH_TEXT', { schemaVersion: 2, blocks: [para('x')] }, 3);
    const updates: Uint8Array[] = [];
    for (let i = 0; i < 10; i++) {
      a!.edit((cc) => ({ ...cc, blocks: [...(cc as RichTextContent).blocks, para(`a${i}`)] }) as RichTextContent);
      updates.push(...a!.take());
    }
    // b: in order, twice. c: reversed (later updates wait for their dependencies), with duplicates.
    for (const u of [...updates, ...updates]) b!.receive(u);
    for (const u of [...updates].reverse()) c!.receive(u);
    for (const u of updates.filter((_, i) => i % 2 === 0)) c!.receive(u);
    expectConverged('RICH_TEXT', [a!, b!, c!]);
    expect((c!.view() as RichTextContent).blocks).toHaveLength(11);
  });

  it('a client that missed updates while disconnected catches up through state vectors and keeps its offline edits', () => {
    const block = para('shared');
    const [a, b] = start('RICH_TEXT', { schemaVersion: 2, blocks: [block] });
    // b goes offline: nothing is exchanged.
    for (let i = 0; i < 20; i++)
      a!.edit((c) => ({ ...c, blocks: [...(c as RichTextContent).blocks, para(`online ${i}`)] }) as RichTextContent);
    b!.edit(
      (c) =>
        ({
          ...c,
          blocks: [para('shared (edited offline)', block.id), ...(c as RichTextContent).blocks.slice(1), para('offline')],
        }) as RichTextContent,
    );
    a!.take();
    b!.take(); // these were "lost" with the dropped socket
    syncPair(a!, b!);
    expectConverged('RICH_TEXT', [a!, b!]);
    const texts = JSON.stringify(a!.view());
    expect(texts).toContain('shared (edited offline)');
    expect(texts).toContain('online 19');
    expect(texts).toContain('"offline"');
  });
});

// ---------------------------------------------------------------------------------------------
// Randomized (seeded) model check: 3 replicas, random edits, random partial delivery with
// reordering and duplicates, then a final full sync. Every type, many seeds.
// ---------------------------------------------------------------------------------------------
function randomEdit(type: SheetType, c: SheetContent, r: () => number): SheetContent {
  const pick = <T>(xs: readonly T[]): T | undefined => xs[Math.floor(r() * xs.length)];
  const word = () => ['alpha', 'beta', 'gamma', '**b**', '*i*', ' ', 'x'][Math.floor(r() * 7)]!;
  const mutateText = (s: string) => {
    const at = Math.floor(r() * (s.length + 1));
    return r() < 0.7 ? s.slice(0, at) + word() + s.slice(at) : s.slice(0, at) + s.slice(at + 1 + Math.floor(r() * 3));
  };
  const reorder = <T>(xs: T[]) => {
    if (xs.length < 2) return xs;
    const i = Math.floor(r() * xs.length);
    const j = Math.floor(r() * xs.length);
    const out = [...xs];
    const [m] = out.splice(i, 1);
    out.splice(j, 0, m!);
    return out;
  };
  const op = r();
  switch (type) {
    case 'RICH_TEXT': {
      const d = c as RichTextContent;
      let blocks = [...d.blocks];
      if (op < 0.25 || blocks.length === 0) blocks.splice(Math.floor(r() * (blocks.length + 1)), 0, para(word()));
      else if (op < 0.35) blocks.splice(Math.floor(r() * blocks.length), 1);
      else if (op < 0.5) blocks = reorder(blocks);
      else if (op < 0.6) {
        const i = Math.floor(r() * blocks.length);
        const b = blocks[i]!;
        blocks[i] =
          r() < 0.5
            ? { id: b.id, type: 'heading', level: 2, spans: 'spans' in b ? b.spans : [] }
            : { id: b.id, type: 'code', language: 'js', text: 'code' };
      } else {
        const i = Math.floor(r() * blocks.length);
        const b = blocks[i]!;
        if ('spans' in b) blocks[i] = { ...b, spans: [{ text: mutateText(b.spans.map((s) => s.text).join('')) || 'y' }] };
        else if (b.type === 'code') blocks[i] = { ...b, text: mutateText(b.text) };
      }
      return { ...d, blocks };
    }
    case 'TABLE': {
      const d = c as TableContent;
      if (op < 0.15 || d.columns.length === 0) {
        const t = pick(['text', 'number', 'boolean'] as const)!;
        return { ...d, columns: [...d.columns, { id: uid(), name: word() || 'c', type: t }] };
      }
      if (op < 0.2) {
        const col = pick(d.columns)!;
        return {
          ...d,
          columns: d.columns.filter((x) => x.id !== col.id),
          rows: d.rows.map((row) => ({ ...row, cells: Object.fromEntries(Object.entries(row.cells).filter(([k]) => k !== col.id)) })),
          sort: d.sort?.columnId === col.id ? null : d.sort,
        };
      }
      if (op < 0.25) {
        // retype a column (cells that no longer fit are cleared, like the editor does)
        const col = pick(d.columns)!;
        const type = pick(['text', 'number', 'boolean'] as const)!;
        return {
          ...d,
          columns: d.columns.map((x) => (x.id === col.id ? { id: x.id, name: x.name, type } : x)),
          rows: d.rows.map((row) => ({ ...row, cells: Object.fromEntries(Object.entries(row.cells).filter(([k]) => k !== col.id)) })),
        };
      }
      if (op < 0.4 || d.rows.length === 0) return { ...d, rows: [...d.rows, { id: uid(), cells: {} }] };
      if (op < 0.45) return { ...d, rows: d.rows.slice(1) };
      if (op < 0.5) return { ...d, rows: reorder(d.rows), sort: r() < 0.5 ? null : { columnId: pick(d.columns)!.id, direction: 'asc' } };
      const row = pick(d.rows)!;
      const col = pick(d.columns)!;
      const value = col.type === 'number' ? Math.floor(r() * 100) : col.type === 'boolean' ? r() < 0.5 : word();
      return { ...d, rows: d.rows.map((x) => (x.id === row.id ? { ...x, cells: { ...x.cells, [col.id]: value } } : x)) };
    }
    case 'TASK_BOARD': {
      const d = c as TaskBoardContent;
      if (op < 0.1 || d.columns.length === 0)
        return { ...d, columns: [...d.columns, { id: uid(), name: 'Col', category: pick(['todo', 'in_progress', 'done'] as const)! }] };
      if (op < 0.15 && d.columns.length > 1) {
        const col = pick(d.columns)!;
        return { ...d, columns: d.columns.filter((x) => x.id !== col.id), tasks: d.tasks.filter((t) => t.columnId !== col.id) };
      }
      if (op < 0.2) return { ...d, labels: [...d.labels, { id: uid(), name: 'L', color: '#123456' }] };
      if (op < 0.4 || d.tasks.length === 0) {
        return {
          ...d,
          tasks: [
            ...d.tasks,
            {
              id: uid(),
              columnId: pick(d.columns)!.id,
              title: `T ${word()}`,
              description: '',
              assigneeIds: [],
              dueDate: null,
              labelIds: d.labels.length ? [pick(d.labels)!.id] : [],
            },
          ],
        };
      }
      const t = pick(d.tasks)!;
      if (op < 0.6) return { ...d, tasks: [...d.tasks.filter((x) => x.id !== t.id), { ...t, columnId: pick(d.columns)!.id }] };
      if (op < 0.7) return { ...d, tasks: reorder(d.tasks) };
      if (op < 0.75) return { ...d, tasks: d.tasks.filter((x) => x.id !== t.id) };
      return {
        ...d,
        tasks: d.tasks.map((x) =>
          x.id === t.id ? { ...x, title: mutateText(x.title) || 'z', description: mutateText(x.description) } : x,
        ),
      };
    }
    case 'DIAGRAM': {
      const d = c as DiagramContent;
      if (op < 0.25 || d.nodes.length < 2)
        return {
          ...d,
          nodes: [
            ...d.nodes,
            { id: uid(), type: 'rectangle', label: word(), x: Math.floor(r() * 500), y: Math.floor(r() * 500), width: 100, height: 50 },
          ],
        };
      if (op < 0.35) {
        const n = pick(d.nodes)!;
        return { ...d, nodes: d.nodes.filter((x) => x.id !== n.id), edges: d.edges.filter((e) => e.from !== n.id && e.to !== n.id) };
      }
      if (op < 0.55) {
        const [a, b] = [pick(d.nodes)!, pick(d.nodes)!];
        return { ...d, edges: [...d.edges, { id: uid(), type: 'arrow', from: a.id, to: b.id, label: '' }] };
      }
      const n = pick(d.nodes)!;
      return {
        ...d,
        nodes: d.nodes.map((x) =>
          x.id === n.id ? { ...x, x: Math.floor(r() * 900), y: Math.floor(r() * 900), label: mutateText(x.label) } : x,
        ),
      };
    }
    case 'NOTE': {
      const d = c as NoteContent;
      if (op < 0.2) return { ...d, links: [...d.links, uid()] };
      if (op < 0.3 && d.links.length) return { ...d, links: d.links.slice(1) };
      return { ...d, text: mutateText(d.text) };
    }
  }
}

describe('randomized convergence (seeded, reproducible)', () => {
  const types: SheetType[] = ['RICH_TEXT', 'TABLE', 'TASK_BOARD', 'DIAGRAM', 'NOTE'];
  for (const type of types) {
    it(`${type}: 60 seeds x 3 replicas x 40 random edits with reordered, duplicated and dropped deliveries converge`, () => {
      const sizes: number[] = [];
      for (let seed = 1; seed <= 60; seed++) {
        const r = rng(seed * 7919 + type.length);
        const replicas = start(type, SHEET_CONTENT_REGISTRY[type].empty(), 3);
        const inflight: Array<{ to: number; u: Uint8Array }> = [];
        for (let step = 0; step < 40; step++) {
          const who = Math.floor(r() * 3);
          replicas[who]!.edit((c) => randomEdit(type, c, r));
          for (const u of replicas[who]!.take()) {
            for (let to = 0; to < 3; to++) {
              if (to === who) continue;
              if (r() < 0.15) continue; // dropped (recovered by the final state-vector sync)
              inflight.push({ to, u });
              if (r() < 0.1) inflight.push({ to, u }); // duplicated
            }
          }
          // Deliver a random subset in random order.
          while (inflight.length && r() < 0.6) {
            const [m] = inflight.splice(Math.floor(r() * inflight.length), 1);
            replicas[m!.to]!.receive(m!.u);
          }
        }
        for (const m of inflight) replicas[m.to]!.receive(m.u);
        // Reconnect: pairwise state-vector sync, twice around the ring.
        for (let k = 0; k < 2; k++) for (let i = 0; i < 3; i++) syncPair(replicas[i]!, replicas[(i + 1) % 3]!);
        expectConverged(type, replicas);
        sizes.push(JSON.stringify(replicas[0]!.view()).length);
      }
      // Guard against a vacuous test: the replicas really built non-trivial documents.
      expect(Math.max(...sizes)).toBeGreaterThan(400);
    });
  }
});
