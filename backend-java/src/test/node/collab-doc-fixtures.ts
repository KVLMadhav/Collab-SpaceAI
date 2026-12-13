/* eslint-disable @typescript-eslint/no-explicit-any -- fixture recorder over untyped sheet JSON; not shipped */
// Generates src/test/resources/yjs/collab-doc-fixtures.json from the real TypeScript port
// (packages/shared/src/collab/doc.ts). The Java CollabDoc test replays every scenario with the
// same client ids and checks byte-identical updates and identical materialized content.
//
// Run from the repo root:  pnpm exec tsx backend-java/src/test/node/collab-doc-fixtures.ts
import { writeFileSync } from 'node:fs';
import * as Y from '../../../../packages/shared/node_modules/yjs/dist/yjs.mjs';
import { docFromContent, materialize, reconcile } from '../../../../packages/shared/src/collab/doc.ts';
import type { SheetContent, SheetType } from '../../../../packages/shared/src/sheet-content.ts';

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

let counter = 0;
const uid = () => `00000000-0000-4000-8000-${(++counter).toString(16).padStart(12, '0')}`;
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');

type R = () => number;
const pick = <T>(r: R, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const words = ['alpha', 'beta', 'gamma', '**bold**', '_it_', '`code`', 'naïve', '😀', 'x', '[link](https://example.com/a)', '\\*', ''];
const phrase = (r: R) => Array.from({ length: 1 + Math.floor(r() * 3) }, () => pick(r, words)).join(' ');
const editText = (r: R, s: string) => {
  const at = Math.floor(r() * (s.length + 1));
  const cut = Math.floor(r() * 3);
  let next = s.slice(0, at) + (r() < 0.7 ? pick(r, words) : '') + s.slice(Math.min(s.length, at + cut));
  // never leave a lone surrogate
  next = next.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '');
  return next;
};

function mutateList<T extends { id: string }>(r: R, items: T[], make: () => T, change: (x: T) => T): T[] {
  const out = [...items];
  const n = 1 + Math.floor(r() * 3);
  for (let k = 0; k < n; k++) {
    const op = r();
    if (op < 0.3 || out.length === 0) out.splice(Math.floor(r() * (out.length + 1)), 0, make());
    else if (op < 0.45) out.splice(Math.floor(r() * out.length), 1);
    else if (op < 0.65) {
      const [x] = out.splice(Math.floor(r() * out.length), 1);
      out.splice(Math.floor(r() * (out.length + 1)), 0, x!);
    } else {
      const i = Math.floor(r() * out.length);
      out[i] = change(structuredClone(out[i]!));
    }
  }
  return out;
}

function block(r: R, id = uid()): any {
  const type = pick(r, ['heading', 'paragraph', 'bulleted_list_item', 'numbered_list_item', 'quote', 'code', 'divider'] as const);
  const spans = () => {
    const t = phrase(r);
    return t ? [{ text: t, ...(r() < 0.3 ? { marks: ['bold'] } : {}) }] : [];
  };
  switch (type) {
    case 'heading':
      return { id, type, level: pick(r, [1, 2, 3]), spans: spans() };
    case 'bulleted_list_item':
    case 'numbered_list_item':
      return { id, type, indent: Math.floor(r() * 4), spans: spans() };
    case 'code':
      return { id, type, language: pick(r, ['ts', 'java', '']), text: phrase(r) };
    case 'divider':
      return { id, type };
    default:
      return { id, type, spans: spans() };
  }
}

function edit(r: R, type: SheetType, c: any): any {
  c = structuredClone(c);
  switch (type) {
    case 'RICH_TEXT':
      c.blocks = mutateList(
        r,
        c.blocks,
        () => block(r),
        (b) =>
          r() < 0.3
            ? block(r, b.id)
            : 'spans' in b
              ? { ...b, spans: [{ text: editText(r, b.spans.map((s: any) => s.text).join('')) }].filter((s) => s.text) }
              : b.type === 'code'
                ? { ...b, text: editText(r, b.text) }
                : block(r, b.id),
      );
      return c;
    case 'TABLE': {
      if (r() < 0.3 || c.columns.length === 0) {
        c.columns = mutateList(
          r,
          c.columns,
          () => {
            const t = pick(r, ['text', 'number', 'boolean', 'date', 'select'] as const);
            return {
              id: uid(),
              name: phrase(r) || 'Col',
              type: t,
              ...(t === 'select'
                ? {
                    options: [
                      { id: uid(), label: 'A' },
                      { id: uid(), label: 'B' },
                    ],
                  }
                : {}),
            };
          },
          (col) => ({ ...col, name: editText(r, col.name) || 'Col' }),
        );
        const ids = new Set(c.columns.map((x: any) => x.id));
        for (const row of c.rows) for (const k of Object.keys(row.cells)) if (!ids.has(k)) delete row.cells[k];
        if (c.sort && !ids.has(c.sort.columnId)) c.sort = null;
      }
      const cell = (col: any) => {
        switch (col.type) {
          case 'number':
            return pick(r, [1, 2.5, -3, 1e9, 0.1]);
          case 'boolean':
            return r() < 0.5;
          case 'date':
            return pick(r, ['2026-01-02', '2027-12-31']);
          case 'select':
            return col.options.length ? pick(r, col.options).id : null;
          default:
            return phrase(r);
        }
      };
      c.rows = mutateList(
        r,
        c.rows,
        () => ({ id: uid(), cells: {} }),
        (row) => {
          if (c.columns.length) {
            const col = pick(r, c.columns);
            if (r() < 0.2) delete row.cells[col.id];
            else row.cells[col.id] = cell(col);
          }
          return row;
        },
      );
      if (r() < 0.2)
        c.sort = c.columns.length && r() < 0.7 ? { columnId: pick(r, c.columns).id, direction: pick(r, ['asc', 'desc']) } : null;
      return c;
    }
    case 'TASK_BOARD': {
      if (r() < 0.25 || c.columns.length === 0)
        c.columns = mutateList(
          r,
          c.columns,
          () => ({ id: uid(), name: phrase(r) || 'Todo', category: pick(r, ['todo', 'in_progress', 'done']) }),
          (x) => ({ ...x, name: editText(r, x.name) || 'Col', category: pick(r, ['todo', 'in_progress', 'done']) }),
        );
      if (r() < 0.25)
        c.labels = mutateList(
          r,
          c.labels,
          () => ({ id: uid(), name: 'bug', color: pick(r, ['#ff0000', '#00AA00']) }),
          (x) => ({ ...x, name: editText(r, x.name) || 'L' }),
        );
      const colIds = c.columns.map((x: any) => x.id);
      const labelIds = c.labels.map((x: any) => x.id);
      c.tasks = c.tasks
        .filter((t: any) => colIds.includes(t.columnId))
        .map((t: any) => ({ ...t, labelIds: t.labelIds.filter((l: string) => labelIds.includes(l)) }));
      if (colIds.length)
        c.tasks = mutateList(
          r,
          c.tasks,
          () => ({
            id: uid(),
            columnId: pick(r, colIds),
            title: phrase(r) || 'T',
            description: phrase(r),
            assigneeIds: r() < 0.5 ? [uid()] : [],
            dueDate: r() < 0.5 ? '2026-12-31' : null,
            labelIds: labelIds.length && r() < 0.5 ? [pick(r, labelIds)] : [],
          }),
          (t) => ({
            ...t,
            columnId: pick(r, colIds),
            title: editText(r, t.title) || 'T',
            description: editText(r, t.description),
            assigneeIds: r() < 0.3 ? [...t.assigneeIds, uid()].slice(0, 10) : t.assigneeIds,
            dueDate: r() < 0.3 ? null : t.dueDate,
          }),
        );
      return c;
    }
    case 'DIAGRAM': {
      c.nodes = mutateList(
        r,
        c.nodes,
        () => ({
          id: uid(),
          type: pick(r, ['rectangle', 'ellipse', 'diamond', 'text', 'sticky']),
          label: phrase(r),
          x: Math.floor(r() * 500) - 100,
          y: r() * 300,
          width: 140,
          height: 60,
        }),
        (n) => ({ ...n, label: editText(r, n.label), x: n.x + 10.5, width: Math.max(10, n.width - 7) }),
      );
      const ids = c.nodes.map((n: any) => n.id);
      c.edges = c.edges.filter((e: any) => ids.includes(e.from) && ids.includes(e.to));
      if (ids.length >= 2)
        c.edges = mutateList(
          r,
          c.edges,
          () => ({ id: uid(), type: pick(r, ['arrow', 'line']), from: pick(r, ids), to: pick(r, ids), label: phrase(r) }),
          (e) => ({ ...e, label: editText(r, e.label), type: pick(r, ['arrow', 'line']) }),
        );
      return c;
    }
    case 'NOTE':
      c.text = editText(r, editText(r, c.text));
      if (r() < 0.4)
        c.links = mutateList(
          r,
          c.links.map((id: string) => ({ id })),
          () => ({ id: uid() }),
          (x) => x,
        ).map((x: any) => x.id);
      return c;
  }
}

const EMPTY: Record<SheetType, any> = {
  RICH_TEXT: { schemaVersion: 2, blocks: [] },
  TABLE: { schemaVersion: 2, columns: [], rows: [], sort: null },
  TASK_BOARD: { schemaVersion: 2, columns: [], labels: [], tasks: [] },
  DIAGRAM: { schemaVersion: 2, nodes: [], edges: [] },
  NOTE: { schemaVersion: 2, text: '', links: [] },
};

const TYPES: SheetType[] = ['RICH_TEXT', 'TABLE', 'TASK_BOARD', 'DIAGRAM', 'NOTE'];
const scenarios: any[] = [];
for (let s = 0; s < 60; s++) {
  const r = rng(7000 + s);
  const type = TYPES[s % TYPES.length]!;
  let seed = EMPTY[type];
  for (let k = 0; k < 3; k++) seed = edit(r, type, seed);
  // Round trip through storage materialization so the seed is exactly what the server stores.
  seed = materialize(docFromContent(type, seed), type, { mode: 'storage' });
  const seedDoc = new Y.Doc();
  seedDoc.clientID = 1;
  docFromContent(type, seed as SheetContent, seedDoc);
  const seedUpdate = Y.encodeStateAsUpdate(seedDoc);
  const n = 2 + (s % 2);
  const replicas = Array.from({ length: n }, (_, i) => {
    const doc = new Y.Doc();
    doc.clientID = 1000 + i;
    const outbox: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array, origin: unknown) => {
      if (origin !== 'remote') outbox.push(u);
    });
    Y.applyUpdate(doc, seedUpdate, 'remote');
    return { doc, outbox };
  });
  const steps: any[] = [];
  for (let k = 0; k < 12; k++) {
    const op = r();
    if (op < 0.6) {
      const i = Math.floor(r() * n);
      const rep = replicas[i]!;
      // Sometimes edit from a stale view: the base is what this replica showed a while ago.
      const base = materialize(rep.doc, type);
      const desired = edit(r, type, base);
      const before = rep.outbox.length;
      rep.doc.transact(() => reconcile(rep.doc, type, desired, base));
      steps.push({ op: 'edit', r: i, base, desired, update: rep.outbox.length > before ? b64(rep.outbox[rep.outbox.length - 1]!) : null });
    } else if (op < 0.85) {
      const from = Math.floor(r() * n);
      const to = (from + 1 + Math.floor(r() * (n - 1))) % n;
      const sent = replicas[from]!.outbox.splice(0);
      for (const u of sent) Y.applyUpdate(replicas[to]!.doc, u, 'remote');
      steps.push({ op: 'deliver', from, to });
    } else {
      const a = Math.floor(r() * n);
      const b = (a + 1) % n;
      const da = replicas[a]!.doc;
      const db = replicas[b]!.doc;
      const forB = Y.encodeStateAsUpdate(da, Y.encodeStateVector(db));
      const forA = Y.encodeStateAsUpdate(db, Y.encodeStateVector(da));
      Y.applyUpdate(db, forB, 'remote');
      Y.applyUpdate(da, forA, 'remote');
      steps.push({ op: 'sync', a, b });
    }
  }
  // Also a REST-style save: reconcile without base on replica 0.
  const rep0 = replicas[0]!;
  const restDesired = edit(r, type, materialize(rep0.doc, type, { mode: 'storage' }));
  const before = rep0.outbox.length;
  rep0.doc.transact(() => reconcile(rep0.doc, type, restDesired, null));
  steps.push({
    op: 'edit',
    r: 0,
    base: null,
    desired: restDesired,
    update: rep0.outbox.length > before ? b64(rep0.outbox[rep0.outbox.length - 1]!) : null,
  });
  for (let a = 0; a < n; a++)
    for (let b = a + 1; b < n; b++) {
      const da = replicas[a]!.doc;
      const db = replicas[b]!.doc;
      Y.applyUpdate(db, Y.encodeStateAsUpdate(da, Y.encodeStateVector(db)), 'remote');
      Y.applyUpdate(da, Y.encodeStateAsUpdate(db, Y.encodeStateVector(da)), 'remote');
    }
  steps.push({ op: 'syncAll' });
  scenarios.push({
    name: `${type.toLowerCase()}-${s}`,
    type,
    seed,
    seedUpdate: b64(seedUpdate),
    replicas: n,
    steps,
    final: replicas.map((x) => ({ display: materialize(x.doc, type), storage: materialize(x.doc, type, { mode: 'storage' }) })),
  });
}
const out = new URL('../resources/yjs/collab-doc-fixtures.json', import.meta.url);
writeFileSync(out, JSON.stringify({ scenarios }));
console.log(`wrote ${scenarios.length} scenarios`);
