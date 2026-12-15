import * as Y from 'yjs';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import {
  CONTENT_SCHEMA_VERSION,
  COLUMN_TYPES,
  DIAGRAM_EDGE_TYPES,
  DIAGRAM_NODE_TYPES,
  RICH_TEXT_BLOCK_TYPES,
  SHEET_CONTENT_REGISTRY,
  TASK_STATUS_CATEGORIES,
  canonicalJson,
  cellFits,
  isSafeUrl,
  isoDateSchema,
} from '../sheet-content.js';
import { markdownToSpans, normalizeSpans, spansToMarkdown } from '../rich-text-inline.js';
import { applyTextChange } from './text.js';

export const COLLAB_SPEC = {
  RICH_TEXT: {
    collections: [{ name: 'blocks', fields: { type: 'value', level: 'value', indent: 'value', language: 'value', text: 'text' } }],
    values: [],
    texts: [],
  },
  TABLE: {
    collections: [
      { name: 'columns', fields: { name: 'value', type: 'value', options: 'value' } },
      { name: 'rows', fields: { cells: 'map' } },
    ],
    values: ['sort'],
    texts: [],
  },
  TASK_BOARD: {
    collections: [
      { name: 'columns', fields: { name: 'value', category: 'value' } },
      { name: 'labels', fields: { name: 'value', color: 'value' } },
      {
        name: 'tasks',
        fields: { columnId: 'value', title: 'text', description: 'text', assigneeIds: 'value', dueDate: 'value', labelIds: 'value' },
      },
    ],
    values: [],
    texts: [],
  },
  DIAGRAM: {
    collections: [
      { name: 'nodes', fields: { type: 'value', label: 'text', pos: 'value', size: 'value' } },
      { name: 'edges', fields: { type: 'value', from: 'value', to: 'value', label: 'text' } },
    ],
    values: [],
    texts: [],
  },
  NOTE: { collections: [{ name: 'links', fields: {} }], values: [], texts: ['text'] },
};

const ORDER = 'o';
const collectionMap = (doc, name) => doc.getMap(`c:${name}`);
const metaMap = (doc) => doc.getMap('meta');
const rootText = (doc, name) => doc.getText(`t:${name}`);

function blockSource(b) {
  if ('spans' in b) return spansToMarkdown(b.spans);
  if (b.type === 'code') return b.text;
  return '';
}

/** Flatten validated content into the field records stored in the Y.Doc. */
export function flattenContent(type, content) {
  const out = { collections: {}, values: {}, texts: {} };
  const put = (name, items, f) => {
    out.collections[name] = items.map((x) => ({ id: x.id, flat: f(x) }));
  };
  switch (type) {
    case 'RICH_TEXT': {
      const c = content;
      put('blocks', c.blocks, (b) => ({
        type: b.type,
        level: b.type === 'heading' ? b.level : null,
        indent: b.type === 'bulleted_list_item' || b.type === 'numbered_list_item' ? b.indent : null,
        language: b.type === 'code' ? b.language : null,
        text: blockSource(b),
      }));
      break;
    }
    case 'TABLE': {
      const c = content;
      put('columns', c.columns, (col) => ({ name: col.name, type: col.type, options: col.options ?? null }));
      put('rows', c.rows, (r) => ({ cells: r.cells }));
      out.values.sort = c.sort;
      break;
    }
    case 'TASK_BOARD': {
      const c = content;
      put('columns', c.columns, (col) => ({ name: col.name, category: col.category }));
      put('labels', c.labels, (l) => ({ name: l.name, color: l.color }));
      put('tasks', c.tasks, (t) => ({
        columnId: t.columnId,
        title: t.title,
        description: t.description,
        assigneeIds: t.assigneeIds,
        dueDate: t.dueDate,
        labelIds: t.labelIds,
      }));
      break;
    }
    case 'DIAGRAM': {
      const c = content;
      put('nodes', c.nodes, (n) => ({
        type: n.type,
        label: n.label,
        pos: { x: n.x, y: n.y },
        size: { width: n.width, height: n.height },
      }));
      put('edges', c.edges, (e) => ({ type: e.type, from: e.from, to: e.to, label: e.label }));
      break;
    }
    case 'NOTE': {
      const c = content;
      out.collections.links = c.links.map((id) => ({ id, flat: {} }));
      out.texts.text = c.text;
      break;
    }
  }
  return out;
}

function readFlat(y, fields) {
  const flat = {};
  for (const [f, kind] of Object.entries(fields)) {
    const v = y.get(f);
    if (kind === 'text') flat[f] = v instanceof Y.Text ? v.toString() : '';
    else if (kind === 'map') flat[f] = v instanceof Y.Map ? Object.fromEntries(v.entries()) : {};
    else flat[f] = v === undefined ? null : v;
  }
  return flat;
}

const orderKeyOf = (y) => {
  const o = y?.get(ORDER);
  return typeof o === 'string' ? o : null;
};

/** Items of a collection in display order: by order key, then by ID (deterministic tie-break). */
function sortedEntries(ymap) {
  return [...ymap.entries()]
    .filter(([, y]) => y instanceof Y.Map)
    .sort(([a, x], [b, y]) => {
      const ka = orderKeyOf(x) ?? '';
      const kb = orderKeyOf(y) ?? '';
      if (ka !== kb) return ka < kb ? -1 : 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
}

/** Read the raw field records from the Y.Doc. */
export function readFlatContent(doc, type) {
  const spec = COLLAB_SPEC[type];
  const out = { collections: {}, values: {}, texts: {} };
  for (const c of spec.collections) {
    out.collections[c.name] = sortedEntries(collectionMap(doc, c.name)).map(([id, y]) => ({ id, flat: readFlat(y, c.fields) }));
  }
  const meta = metaMap(doc);
  for (const v of spec.values) out.values[v] = meta.get(v) ?? null;
  for (const t of spec.texts) out.texts[t] = rootText(doc, t).toString();
  return out;
}

const str = (v, fallback = '') => (typeof v === 'string' ? v : fallback);
const oneOf = (v, allowed, fallback) => (typeof v === 'string' && allowed.includes(v) ? v : fallback);
const num = (v, fallback, min, max) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback);
const uniqueStrings = (v) => (Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string'))] : []);
const required = (v, fallback, mode) => (mode === 'storage' && v.trim() === '' ? fallback : v);

/** Drop links that are not allowed (for example javascript: URLs); keep their text. */
function safeSpans(spans) {
  return normalizeSpans(
    spans.map((s) =>
      s.link?.kind === 'url' && (!isSafeUrl(s.link.href) || s.link.href.length > 2048)
        ? { text: s.text, ...(s.marks ? { marks: s.marks } : {}) }
        : s,
    ),
  );
}

function blockFrom(id, f) {
  const type = oneOf(f.type, RICH_TEXT_BLOCK_TYPES, 'paragraph');
  const source = str(f.text);
  const spans = () => safeSpans(markdownToSpans(source));
  switch (type) {
    case 'heading':
      return { id, type, level: f.level === 2 || f.level === 3 ? f.level : 1, spans: spans() };
    case 'bulleted_list_item':
    case 'numbered_list_item':
      return { id, type, indent: Math.round(num(f.indent, 0, 0, 5)), spans: spans() };
    case 'code':
      return {
        id,
        type,
        language: str(f.language)
          .replace(/[^A-Za-z0-9+#._-]/g, '')
          .slice(0, 40),
        text: source,
      };
    case 'divider':
      return { id, type };
    default:
      return { id, type, spans: spans() };
  }
}

function contentFromFlat(type, flat, opts) {
  const col = (name) => flat.collections[name] ?? [];
  const mode = opts.mode;
  switch (type) {
    case 'RICH_TEXT':
      return { schemaVersion: 2, blocks: col('blocks').map(({ id, flat: f }) => blockFrom(id, f)) };
    case 'TABLE': {
      const optionIds = new Set();
      const columns = col('columns').map(({ id, flat: f }) => {
        const t = oneOf(f.type, COLUMN_TYPES, 'text');
        const c = { id, name: required(str(f.name), 'Untitled', mode), type: t };
        if (t === 'select') {
          const raw = Array.isArray(f.options) ? f.options : [];
          c.options = raw
            .filter((o) => typeof o?.id === 'string' && typeof o.label === 'string' && o.label.trim() !== '' && !optionIds.has(o.id))
            .map((o) => {
              optionIds.add(o.id);
              return { id: o.id, label: o.label };
            });
        }
        return c;
      });
      const byId = new Map(columns.map((c) => [c.id, c]));
      const rows = col('rows').map(({ id, flat: f }) => {
        const cells = {};
        for (const [k, v] of Object.entries(f.cells ?? {})) {
          const c = byId.get(k);
          const value = v === undefined ? null : v;
          // Cells for deleted columns or values that no longer fit a retyped column are dropped.
          if (
            c &&
            (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') &&
            cellFits(c, value)
          ) {
            cells[k] = value;
          }
        }
        return { id, cells };
      });
      const s = flat.values.sort;
      const sort =
        s && typeof s.columnId === 'string' && byId.has(s.columnId)
          ? { columnId: s.columnId, direction: oneOf(s.direction, ['asc', 'desc'], 'asc') }
          : null;
      return { schemaVersion: 2, columns, rows, sort };
    }
    case 'TASK_BOARD': {
      const columns = col('columns').map(({ id, flat: f }) => ({
        id,
        name: required(str(f.name), 'Untitled', mode),
        category: oneOf(f.category, TASK_STATUS_CATEGORIES, 'todo'),
      }));
      const labels = col('labels').map(({ id, flat: f }) => ({
        id,
        name: required(str(f.name), 'Label', mode),
        color: typeof f.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(f.color) ? f.color : '#888888',
      }));
      const colIds = new Set(columns.map((c) => c.id));
      const labelIds = new Set(labels.map((l) => l.id));
      const first = columns[0]?.id;
      const tasks = col('tasks').flatMap(({ id, flat: f }) => {
        // A task whose column was deleted concurrently moves to the first column. With no
        // columns at all it is hidden (it stays in the CRDT and reappears when a column exists).
        const columnId = typeof f.columnId === 'string' && colIds.has(f.columnId) ? f.columnId : first;
        if (!columnId) return [];
        const due = typeof f.dueDate === 'string' && isoDateSchema.safeParse(f.dueDate).success ? f.dueDate : null;
        return [
          {
            id,
            columnId,
            title: required(str(f.title), 'Untitled task', mode),
            description: str(f.description),
            assigneeIds: uniqueStrings(f.assigneeIds).slice(0, 10),
            dueDate: due,
            labelIds: uniqueStrings(f.labelIds).filter((l) => labelIds.has(l)),
          },
        ];
      });
      return { schemaVersion: 2, columns, labels, tasks };
    }
    case 'DIAGRAM': {
      const nodes = col('nodes').map(({ id, flat: f }) => {
        const pos = f.pos ?? {};
        const size = f.size ?? {};
        return {
          id,
          type: oneOf(f.type, DIAGRAM_NODE_TYPES, 'rectangle'),
          label: str(f.label),
          x: num(pos.x, 0, -100_000, 100_000),
          y: num(pos.y, 0, -100_000, 100_000),
          width: num(size.width, 140, 10, 5_000),
          height: num(size.height, 60, 10, 5_000),
        };
      });
      const nodeIds = new Set(nodes.map((n) => n.id));
      // An edge whose shape was deleted by someone else at the same time is dropped.
      const edges = col('edges')
        .map(({ id, flat: f }) => ({
          id,
          type: oneOf(f.type, DIAGRAM_EDGE_TYPES, 'arrow'),
          from: str(f.from),
          to: str(f.to),
          label: str(f.label),
        }))
        .filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));
      return { schemaVersion: 2, nodes, edges };
    }
    case 'NOTE':
      return { schemaVersion: 2, text: flat.texts.text ?? '', links: col('links').map((l) => l.id) };
  }
}

/** Read sheet content out of a Y.Doc. The result is deterministic for a given document state. */
export function materialize(doc, type, opts = { mode: 'display' }) {
  return contentFromFlat(type, readFlatContent(doc, type), opts);
}

/** Raw text sources of rich text blocks (the shorthand the person types), keyed by block ID. */
export function blockSources(doc) {
  const out = {};
  for (const [id, y] of collectionMap(doc, 'blocks').entries()) {
    const t = y instanceof Y.Map ? y.get('text') : null;
    out[id] = t instanceof Y.Text ? t.toString() : '';
  }
  return out;
}

/** The shared text behind one field, for example a block's source or the note body. */
export function sharedText(doc, path) {
  if (path.collection === null) return rootText(doc, path.field);
  const y = collectionMap(doc, path.collection).get(path.itemId);
  const t = y instanceof Y.Map ? y.get(path.field) : null;
  return t instanceof Y.Text ? t : null;
}

/** Validate display content with the strict schema (used to warn, never to block typing). */
export function contentProblems(type, content) {
  const r = SHEET_CONTENT_REGISTRY[type].schema.safeParse(content);
  return r.success ? [] : r.error.issues.slice(0, 5).map((i) => `${i.message}${i.path.length ? ` (at ${i.path.join('.')})` : ''}`);
}

// ---------------------------------------------------------------------------------------------
// Reconcile: apply "what the person changed" (base -> desired) to the shared document
// ---------------------------------------------------------------------------------------------
const same = (a, b) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

function writeField(y, field, kind, base, desired, isNew) {
  if (kind === 'text') {
    let t = y.get(field);
    if (!(t instanceof Y.Text)) {
      t = new Y.Text();
      y.set(field, t);
      t.insert(0, str(desired));
      return;
    }
    applyTextChange(t, isNew ? t.toString() : str(base), str(desired));
  } else if (kind === 'map') {
    let m = y.get(field);
    if (!(m instanceof Y.Map)) {
      m = new Y.Map();
      y.set(field, m);
    }
    const ym = m;
    const b = (isNew ? Object.fromEntries(ym.entries()) : base) ?? {};
    const d = desired ?? {};
    for (const k of Object.keys(b)) if (!(k in d) && ym.has(k)) ym.delete(k);
    for (const [k, v] of Object.entries(d)) if (!same(b[k], v) || !ym.has(k)) ym.set(k, v === undefined ? null : v);
  } else if (isNew || !same(base, desired)) {
    if (!same(y.get(field), desired)) y.set(field, desired === undefined ? null : desired);
  }
}

/** Longest increasing subsequence of `seq`; returns the positions (in `seq`) that belong to it. */
function lisPositions(seq) {
  const tails = [];
  const prev = new Array(seq.length).fill(-1);
  for (let i = 0; i < seq.length; i++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (seq[tails[mid]] < seq[i]) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const keep = new Set();
  let k = tails.length ? tails[tails.length - 1] : -1;
  while (k >= 0) {
    keep.add(k);
    k = prev[k];
  }
  return keep;
}

function reconcileCollection(ymap, spec, base, desired) {
  const baseById = new Map(base.map((x) => [x.id, x.flat]));
  const desiredIds = new Set(desired.map((x) => x.id));
  for (const { id } of base) if (!desiredIds.has(id) && ymap.has(id)) ymap.delete(id);

  const placed = new Set(); // items that need a new order key
  for (const { id, flat } of desired) {
    const b = baseById.get(id);
    let y = ymap.get(id);
    if (!(y instanceof Y.Map)) {
      // Edited locally but deleted by someone else at the same time: the delete wins.
      if (b) continue;
      y = new Y.Map();
      ymap.set(id, y);
      for (const [f, kind] of Object.entries(spec.fields)) writeField(y, f, kind, undefined, flat[f], true);
      placed.add(id);
      continue;
    }
    for (const [f, kind] of Object.entries(spec.fields)) writeField(y, f, kind, b?.[f], flat[f], !b);
    if (orderKeyOf(y) === null) placed.add(id);
  }

  // Order: keep the longest run of items whose relative order did not change; re-key the rest.
  const desiredPresent = desired.filter((x) => ymap.get(x.id) instanceof Y.Map).map((x) => x.id);
  const baseIndex = new Map(base.map((x, i) => [x.id, i]));
  const candidates = desiredPresent.map((id, pos) => ({ id, pos })).filter((x) => baseIndex.has(x.id) && !placed.has(x.id));
  const keep = lisPositions(candidates.map((x) => baseIndex.get(x.id)));
  const stable = new Set(candidates.filter((_, i) => keep.has(i)).map((x) => x.id));
  const moved = desiredPresent.filter((id) => !stable.has(id));
  if (moved.length === 0) return;
  const movedSet = new Set(moved);

  // Current document order of items that are not being moved (includes remote items we never saw).
  const fixed = sortedEntries(ymap).filter(([id, y]) => !movedSet.has(id) && orderKeyOf(y) !== null);
  const fixedKeys = fixed.map(([, y]) => orderKeyOf(y));
  const fixedIndex = new Map(fixed.map(([id], i) => [id, i]));

  let i = 0;
  while (i < desiredPresent.length) {
    const id = desiredPresent[i];
    if (stable.has(id)) {
      i++;
      continue;
    }
    // A run of moved items placed after the nearest stable predecessor (the "anchor").
    const run = [];
    let j = i;
    while (j < desiredPresent.length && !stable.has(desiredPresent[j])) run.push(desiredPresent[j++]);
    const anchor = i > 0 ? desiredPresent[i - 1] : null;
    const anchorPos = anchor !== null ? fixedIndex.get(anchor) : -1;
    const lo = anchorPos >= 0 ? fixedKeys[anchorPos] : null;
    // Upper bound: first fixed item after the anchor with a strictly greater key.
    let hi = null;
    for (let k = anchorPos + 1; k < fixedKeys.length; k++) {
      if (lo === null || fixedKeys[k] > lo) {
        hi = fixedKeys[k];
        break;
      }
    }
    const keys = generateNKeysBetween(lo, hi, run.length);
    run.forEach((rid, k) => ymap.get(rid).set(ORDER, keys[k]));
    i = j;
  }
}

/**
 * Make the shared document reflect a local edit.
 *
 * Three-way: only the differences between `base` (what the editor showed) and `desired` (what the
 * editor wants) are written. Parts the person did not touch are left alone, so a remote change that
 * arrived a moment earlier is never reverted. Without `base`, the document's current content is the
 * base (used to build a document from stored content, and for REST saves).
 *
 * Call inside `doc.transact(...)` so the edit is one update.
 */
export function reconcile(doc, type, desired, base) {
  const spec = COLLAB_SPEC[type];
  const d = flattenContent(type, desired);
  const b = base ? flattenContent(type, base) : readFlatContent(doc, type);
  const meta = metaMap(doc);
  if (meta.get('schemaVersion') !== CONTENT_SCHEMA_VERSION) meta.set('schemaVersion', CONTENT_SCHEMA_VERSION);
  for (const c of spec.collections)
    reconcileCollection(collectionMap(doc, c.name), c, b.collections[c.name] ?? [], d.collections[c.name] ?? []);
  for (const v of spec.values)
    if (!same(b.values[v], d.values[v]) || !meta.has(v)) {
      if (!same(meta.get(v), d.values[v])) meta.set(v, d.values[v] ?? null);
    }
  for (const t of spec.texts) applyTextChange(rootText(doc, t), b.texts[t] ?? '', d.texts[t] ?? '');
}

/** Build a fresh document from stored content. */
export function docFromContent(type, content, doc = new Y.Doc()) {
  doc.transact(() => reconcile(doc, type, content, null), 'load');
  return doc;
}

/** Re-export for callers that want a key between two neighbours (tests). */
export { generateKeyBetween };
