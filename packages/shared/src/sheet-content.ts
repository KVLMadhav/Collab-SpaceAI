import { z } from 'zod';

/**
 * Sheet content contracts.
 *
 * Every sheet type has a versioned, strict Zod schema. The server validates content with the
 * CURRENT schema before storing it, and upgrades older stored snapshots (schemaVersion 1 from
 * Day 1) to the current shape when reading them. Unknown keys, unknown node types, wrong
 * schema versions and dangling internal references are rejected.
 *
 * Stable IDs: every block, column, row, option, label, task, node and edge carries a UUID that
 * clients must keep when editing. Comments (Day 4) and AI source references (Day 5) point at
 * `(sheetId, itemId)`, so an ID must never be reused for a different item inside one sheet.
 *
 * Attachments: there is no file storage yet, so no schema accepts an attachment node. Any
 * attachment-like key is rejected by the strict schemas instead of being stored unchecked.
 */
export const SHEET_TYPES = ['RICH_TEXT', 'TABLE', 'TASK_BOARD', 'DIAGRAM', 'NOTE'] as const;
export type SheetType = (typeof SHEET_TYPES)[number];

/** Content written today must use this schema version. */
export const CONTENT_SCHEMA_VERSION = 2;
/** Maximum size of one sheet's content, measured as UTF-8 bytes of its JSON. */
export const MAX_CONTENT_BYTES = 512 * 1024;

const itemId = z.string().uuid();
const sheetId = z.string().uuid();

function isRealDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(isRealDate, 'Not a real calendar date');

/** Only http, https and mailto links are stored. `javascript:` and friends are rejected. */
export function isSafeUrl(href: string): boolean {
  try {
    const u = new URL(href);
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:';
  } catch {
    return false;
  }
}

/** Adds an issue for every ID that appears more than once across the given lists. */
function requireUniqueIds(ctx: z.RefinementCtx, lists: Array<[path: string, items: readonly { id: string }[]]>) {
  const seen = new Set<string>();
  for (const [path, items] of lists) {
    items.forEach((item, i) => {
      if (seen.has(item.id)) ctx.addIssue({ code: 'custom', message: `Duplicate item id ${item.id}`, path: [path, i, 'id'] });
      seen.add(item.id);
    });
  }
}
function uniqueStrings(list: readonly string[]): boolean {
  return new Set(list).size === list.length;
}

// ---------------------------------------------------------------------------------------------
// RICH_TEXT
// ---------------------------------------------------------------------------------------------
export const TEXT_MARKS = ['bold', 'italic', 'underline', 'strike', 'code'] as const;
export type TextMark = (typeof TEXT_MARKS)[number];

export const linkSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('url'), href: z.string().max(2048).refine(isSafeUrl, 'Only http, https and mailto links are allowed') })
    .strict(),
  z.object({ kind: z.literal('sheet'), sheetId }).strict(),
]);
export type ContentLink = z.infer<typeof linkSchema>;

export const spanSchema = z
  .object({
    text: z.string().min(1).max(20_000),
    marks: z.array(z.enum(TEXT_MARKS)).max(TEXT_MARKS.length).refine(uniqueStrings, 'Duplicate mark').optional(),
    link: linkSchema.optional(),
  })
  .strict();
export type Span = z.infer<typeof spanSchema>;
const spans = z.array(spanSchema).max(1_000);
const indent = z.number().int().min(0).max(5);

export const RICH_TEXT_BLOCK_TYPES = [
  'heading',
  'paragraph',
  'bulleted_list_item',
  'numbered_list_item',
  'quote',
  'code',
  'divider',
] as const;
export type RichTextBlockType = (typeof RICH_TEXT_BLOCK_TYPES)[number];

export const richTextBlockSchema = z.discriminatedUnion('type', [
  z.object({ id: itemId, type: z.literal('heading'), level: z.union([z.literal(1), z.literal(2), z.literal(3)]), spans }).strict(),
  z.object({ id: itemId, type: z.literal('paragraph'), spans }).strict(),
  z.object({ id: itemId, type: z.literal('bulleted_list_item'), indent, spans }).strict(),
  z.object({ id: itemId, type: z.literal('numbered_list_item'), indent, spans }).strict(),
  z.object({ id: itemId, type: z.literal('quote'), spans }).strict(),
  z
    .object({
      id: itemId,
      type: z.literal('code'),
      language: z
        .string()
        .max(40)
        .regex(/^[A-Za-z0-9+#._-]*$/),
      text: z.string().max(50_000),
    })
    .strict(),
  z.object({ id: itemId, type: z.literal('divider') }).strict(),
]);
export type RichTextBlock = z.infer<typeof richTextBlockSchema>;

export const richTextContentV2 = z
  .object({ schemaVersion: z.literal(2), blocks: z.array(richTextBlockSchema).max(5_000) })
  .strict()
  .superRefine((c, ctx) => requireUniqueIds(ctx, [['blocks', c.blocks]]));
export type RichTextContent = z.infer<typeof richTextContentV2>;

// ---------------------------------------------------------------------------------------------
// TABLE (typed columns; no formulas)
// ---------------------------------------------------------------------------------------------
export const COLUMN_TYPES = ['text', 'number', 'boolean', 'date', 'select'] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

export const tableColumnSchema = z
  .object({
    id: itemId,
    name: z.string().trim().min(1).max(200),
    type: z.enum(COLUMN_TYPES),
    options: z
      .array(z.object({ id: itemId, label: z.string().trim().min(1).max(100) }).strict())
      .max(100)
      .optional(),
  })
  .strict();
export type TableColumn = z.infer<typeof tableColumnSchema>;

export const cellValueSchema = z.union([z.string().max(10_000), z.number().finite(), z.boolean(), z.null()]);
export type CellValue = z.infer<typeof cellValueSchema>;

export const tableRowSchema = z.object({ id: itemId, cells: z.record(itemId, cellValueSchema) }).strict();
export type TableRow = z.infer<typeof tableRowSchema>;

export const tableSortSchema = z.object({ columnId: itemId, direction: z.enum(['asc', 'desc']) }).strict();

/** Does `value` fit a cell of this column? `null` (empty) always fits. */
export function cellFits(column: TableColumn, value: CellValue): boolean {
  if (value === null) return true;
  switch (column.type) {
    case 'text':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number';
    case 'boolean':
      return typeof value === 'boolean';
    case 'date':
      return typeof value === 'string' && isoDateSchema.safeParse(value).success;
    case 'select':
      return typeof value === 'string' && (column.options ?? []).some((o) => o.id === value);
  }
}

export const tableContentV2 = z
  .object({
    schemaVersion: z.literal(2),
    columns: z.array(tableColumnSchema).max(200),
    rows: z.array(tableRowSchema).max(10_000),
    sort: tableSortSchema.nullable(),
  })
  .strict()
  .superRefine((c, ctx) => {
    requireUniqueIds(ctx, [
      ['columns', c.columns],
      ['rows', c.rows],
      ['options', c.columns.flatMap((col) => col.options ?? [])],
    ]);
    const byId = new Map(c.columns.map((col) => [col.id, col]));
    c.columns.forEach((col, i) => {
      if (col.type !== 'select' && col.options) {
        ctx.addIssue({ code: 'custom', message: 'Only select columns have options', path: ['columns', i, 'options'] });
      }
    });
    c.rows.forEach((row, r) => {
      for (const [colId, value] of Object.entries(row.cells)) {
        const col = byId.get(colId);
        if (!col) ctx.addIssue({ code: 'custom', message: `Cell refers to unknown column ${colId}`, path: ['rows', r, 'cells', colId] });
        else if (!cellFits(col, value)) {
          ctx.addIssue({
            code: 'custom',
            message: `Value does not fit ${col.type} column "${col.name}"`,
            path: ['rows', r, 'cells', colId],
          });
        }
      }
    });
    if (c.sort && !byId.has(c.sort.columnId)) {
      ctx.addIssue({ code: 'custom', message: 'Sort refers to unknown column', path: ['sort', 'columnId'] });
    }
  });
export type TableContent = z.infer<typeof tableContentV2>;

/** Rows in display order. Sorting is metadata: the stored row order never changes because of it. */
export function sortedRows(table: TableContent): TableRow[] {
  const sort = table.sort;
  if (!sort) return table.rows;
  const dir = sort.direction === 'asc' ? 1 : -1;
  const col = table.columns.find((c) => c.id === sort.columnId);
  const label = (v: CellValue) => (col?.type === 'select' ? (col.options?.find((o) => o.id === v)?.label ?? '') : v);
  return table.rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const x = label(a.row.cells[sort.columnId] ?? null);
      const y = label(b.row.cells[sort.columnId] ?? null);
      if (x === y) return a.index - b.index; // stable
      if (x === null) return 1; // empty cells last in both directions
      if (y === null) return -1;
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir;
      return String(x).localeCompare(String(y)) * dir;
    })
    .map((e) => e.row);
}

// ---------------------------------------------------------------------------------------------
// TASK_BOARD
// ---------------------------------------------------------------------------------------------
export const TASK_STATUS_CATEGORIES = ['todo', 'in_progress', 'done'] as const;
export type TaskStatusCategory = (typeof TASK_STATUS_CATEGORIES)[number];

export const taskColumnSchema = z
  .object({ id: itemId, name: z.string().trim().min(1).max(200), category: z.enum(TASK_STATUS_CATEGORIES) })
  .strict();
export const taskLabelSchema = z
  .object({ id: itemId, name: z.string().trim().min(1).max(50), color: z.string().regex(/^#[0-9a-fA-F]{6}$/) })
  .strict();
export const taskSchema = z
  .object({
    id: itemId,
    columnId: itemId,
    title: z.string().trim().min(1).max(500),
    description: z.string().max(10_000),
    assigneeIds: z.array(z.string().uuid()).max(10).refine(uniqueStrings, 'Duplicate assignee'),
    dueDate: isoDateSchema.nullable(),
    labelIds: z.array(itemId).max(20).refine(uniqueStrings, 'Duplicate label'),
  })
  .strict();
export type Task = z.infer<typeof taskSchema>;

/**
 * Ordering: a task's position is its index in `tasks` among tasks with the same `columnId`.
 * A task's status is the `category` of its column.
 */
export const taskBoardContentV2 = z
  .object({
    schemaVersion: z.literal(2),
    columns: z.array(taskColumnSchema).max(50),
    labels: z.array(taskLabelSchema).max(100),
    tasks: z.array(taskSchema).max(5_000),
  })
  .strict()
  .superRefine((c, ctx) => {
    requireUniqueIds(ctx, [
      ['columns', c.columns],
      ['labels', c.labels],
      ['tasks', c.tasks],
    ]);
    const cols = new Set(c.columns.map((x) => x.id));
    const labels = new Set(c.labels.map((x) => x.id));
    c.tasks.forEach((t, i) => {
      if (!cols.has(t.columnId)) ctx.addIssue({ code: 'custom', message: 'Task is in an unknown column', path: ['tasks', i, 'columnId'] });
      t.labelIds.forEach((l, j) => {
        if (!labels.has(l)) ctx.addIssue({ code: 'custom', message: 'Unknown label', path: ['tasks', i, 'labelIds', j] });
      });
    });
  });
export type TaskBoardContent = z.infer<typeof taskBoardContentV2>;

export function taskStatus(board: TaskBoardContent, task: Task): TaskStatusCategory | null {
  return board.columns.find((c) => c.id === task.columnId)?.category ?? null;
}

// ---------------------------------------------------------------------------------------------
// DIAGRAM
// ---------------------------------------------------------------------------------------------
export const DIAGRAM_NODE_TYPES = ['rectangle', 'ellipse', 'diamond', 'text', 'sticky'] as const;
export const DIAGRAM_EDGE_TYPES = ['arrow', 'line'] as const;
const coord = z.number().finite().min(-100_000).max(100_000);
const extent = z.number().finite().min(10).max(5_000);

export const diagramNodeSchema = z
  .object({ id: itemId, type: z.enum(DIAGRAM_NODE_TYPES), label: z.string().max(500), x: coord, y: coord, width: extent, height: extent })
  .strict();
export const diagramEdgeSchema = z
  .object({ id: itemId, type: z.enum(DIAGRAM_EDGE_TYPES), from: itemId, to: itemId, label: z.string().max(200) })
  .strict();

export const diagramContentV2 = z
  .object({ schemaVersion: z.literal(2), nodes: z.array(diagramNodeSchema).max(5_000), edges: z.array(diagramEdgeSchema).max(10_000) })
  .strict()
  .superRefine((c, ctx) => {
    requireUniqueIds(ctx, [
      ['nodes', c.nodes],
      ['edges', c.edges],
    ]);
    const nodes = new Set(c.nodes.map((n) => n.id));
    c.edges.forEach((e, i) => {
      if (!nodes.has(e.from)) ctx.addIssue({ code: 'custom', message: 'Edge starts at an unknown node', path: ['edges', i, 'from'] });
      if (!nodes.has(e.to)) ctx.addIssue({ code: 'custom', message: 'Edge ends at an unknown node', path: ['edges', i, 'to'] });
    });
  });
export type DiagramContent = z.infer<typeof diagramContentV2>;

// ---------------------------------------------------------------------------------------------
// NOTE
// ---------------------------------------------------------------------------------------------
export const noteContentV2 = z
  .object({
    schemaVersion: z.literal(2),
    text: z.string().max(100_000),
    links: z.array(sheetId).max(100).refine(uniqueStrings, 'Duplicate link'),
  })
  .strict();
export type NoteContent = z.infer<typeof noteContentV2>;

// ---------------------------------------------------------------------------------------------
// Day 1 (schemaVersion 1) shapes, kept only so stored snapshots can be upgraded on read.
// ---------------------------------------------------------------------------------------------
const v1 = {
  RICH_TEXT: z
    .object({
      schemaVersion: z.literal(1),
      blocks: z.array(z.object({ id: itemId, kind: z.enum(['paragraph', 'heading']), text: z.string().max(20_000) }).strict()).max(5_000),
    })
    .strict(),
  TABLE: z
    .object({
      schemaVersion: z.literal(1),
      columns: z.array(z.object({ id: itemId, name: z.string().min(1).max(200) }).strict()).max(200),
      rows: z.array(z.object({ id: itemId, cells: z.record(z.string(), z.string().max(10_000)) }).strict()).max(10_000),
    })
    .strict(),
  TASK_BOARD: z
    .object({
      schemaVersion: z.literal(1),
      columns: z.array(z.object({ id: itemId, name: z.string().min(1).max(200) }).strict()).max(50),
      cards: z.array(z.object({ id: itemId, columnId: itemId, title: z.string().min(1).max(500) }).strict()).max(5_000),
    })
    .strict(),
  DIAGRAM: z
    .object({
      schemaVersion: z.literal(1),
      nodes: z
        .array(z.object({ id: itemId, label: z.string().max(500), x: z.number().finite(), y: z.number().finite() }).strict())
        .max(5_000),
      edges: z.array(z.object({ id: itemId, from: itemId, to: itemId }).strict()).max(10_000),
    })
    .strict(),
  NOTE: z.object({ schemaVersion: z.literal(1), text: z.string().max(100_000) }).strict(),
};

const clamp = (n: number) => Math.max(-100_000, Math.min(100_000, n));
const upgradeV1: { [K in SheetType]: (c: z.infer<(typeof v1)[K]>) => unknown } = {
  RICH_TEXT: (c) => ({
    schemaVersion: 2,
    blocks: c.blocks.map((b) =>
      b.kind === 'heading'
        ? { id: b.id, type: 'heading', level: 1, spans: b.text ? [{ text: b.text }] : [] }
        : { id: b.id, type: 'paragraph', spans: b.text ? [{ text: b.text }] : [] },
    ),
  }),
  TABLE: (c) => ({
    schemaVersion: 2,
    columns: c.columns.map((col) => ({ id: col.id, name: col.name, type: 'text' })),
    rows: c.rows.map((r) => ({
      id: r.id,
      cells: Object.fromEntries(Object.entries(r.cells).filter(([k]) => c.columns.some((col) => col.id === k))),
    })),
    sort: null,
  }),
  TASK_BOARD: (c) => ({
    schemaVersion: 2,
    columns: c.columns.map((col) => ({ id: col.id, name: col.name, category: 'todo' })),
    labels: [],
    tasks: c.cards
      .filter((card) => c.columns.some((col) => col.id === card.columnId))
      .map((card) => ({ ...card, description: '', assigneeIds: [], dueDate: null, labelIds: [] })),
  }),
  DIAGRAM: (c) => ({
    schemaVersion: 2,
    nodes: c.nodes.map((n) => ({ ...n, type: 'rectangle', x: clamp(n.x), y: clamp(n.y), width: 160, height: 60 })),
    edges: c.edges
      .filter((e) => c.nodes.some((n) => n.id === e.from) && c.nodes.some((n) => n.id === e.to))
      .map((e) => ({ ...e, type: 'arrow', label: '' })),
  }),
  NOTE: (c) => ({ schemaVersion: 2, text: c.text, links: [] }),
};

// ---------------------------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------------------------
export const SHEET_CONTENT_REGISTRY = {
  RICH_TEXT: { type: 'RICH_TEXT', schema: richTextContentV2, empty: (): RichTextContent => ({ schemaVersion: 2, blocks: [] }) },
  TABLE: { type: 'TABLE', schema: tableContentV2, empty: (): TableContent => ({ schemaVersion: 2, columns: [], rows: [], sort: null }) },
  TASK_BOARD: {
    type: 'TASK_BOARD',
    schema: taskBoardContentV2,
    empty: (): TaskBoardContent => ({ schemaVersion: 2, columns: [], labels: [], tasks: [] }),
  },
  DIAGRAM: { type: 'DIAGRAM', schema: diagramContentV2, empty: (): DiagramContent => ({ schemaVersion: 2, nodes: [], edges: [] }) },
  NOTE: { type: 'NOTE', schema: noteContentV2, empty: (): NoteContent => ({ schemaVersion: 2, text: '', links: [] }) },
} as const;

export interface SheetContentByType {
  RICH_TEXT: RichTextContent;
  TABLE: TableContent;
  TASK_BOARD: TaskBoardContent;
  DIAGRAM: DiagramContent;
  NOTE: NoteContent;
}
export type SheetContent = SheetContentByType[SheetType];

/** Validate content written today (current schema version only). Throws a ZodError when invalid. */
export function parseSheetContent<T extends SheetType>(type: T, content: unknown): SheetContentByType[T] {
  return SHEET_CONTENT_REGISTRY[type].schema.parse(content) as SheetContentByType[T];
}

/** Read a stored snapshot of any supported schema version and return it in the current shape. */
export function upgradeSheetContent<T extends SheetType>(type: T, stored: unknown): SheetContentByType[T] {
  const version = (stored as { schemaVersion?: unknown } | null)?.schemaVersion;
  if (version === 1) {
    const old = v1[type].parse(stored);
    return parseSheetContent(type, (upgradeV1[type] as (c: unknown) => unknown)(old));
  }
  return parseSheetContent(type, stored);
}

/** UTF-8 size of the JSON the client sent. */
export function contentByteSize(content: unknown): number {
  return new TextEncoder().encode(JSON.stringify(content)).length;
}

// ---------------------------------------------------------------------------------------------
// References to other sheets and to workspace members (validated by the server)
// ---------------------------------------------------------------------------------------------
export function collectSheetRefs(type: SheetType, content: SheetContent): string[] {
  const ids = new Set<string>();
  if (type === 'RICH_TEXT') {
    for (const b of (content as RichTextContent).blocks) {
      if ('spans' in b) for (const s of b.spans) if (s.link?.kind === 'sheet') ids.add(s.link.sheetId);
    }
  } else if (type === 'NOTE') {
    for (const id of (content as NoteContent).links) ids.add(id);
  }
  return [...ids];
}

export function collectAssigneeIds(type: SheetType, content: SheetContent): string[] {
  if (type !== 'TASK_BOARD') return [];
  return [...new Set((content as TaskBoardContent).tasks.flatMap((t) => t.assigneeIds))];
}

// ---------------------------------------------------------------------------------------------
// Comparison metadata between two versions of the same sheet, keyed by stable IDs
// ---------------------------------------------------------------------------------------------
/** JSON with object keys sorted, so equal content always serialises the same way. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

const COLLECTIONS: Record<SheetType, string[]> = {
  RICH_TEXT: ['blocks'],
  TABLE: ['columns', 'rows'],
  TASK_BOARD: ['columns', 'labels', 'tasks'],
  DIAGRAM: ['nodes', 'edges'],
  NOTE: [],
};

export interface CollectionDiff {
  name: string;
  added: string[];
  removed: string[];
  changed: string[];
  reordered: boolean;
}
export interface ContentDiff {
  identical: boolean;
  collections: CollectionDiff[];
  /** Top-level fields that are not ID collections (e.g. table sort, note text). */
  fieldsChanged: string[];
}

export function diffContent(type: SheetType, from: SheetContent, to: SheetContent): ContentDiff {
  const a = from as unknown as Record<string, unknown>;
  const b = to as unknown as Record<string, unknown>;
  const collections = COLLECTIONS[type].map((name): CollectionDiff => {
    const before = (a[name] as { id: string }[]) ?? [];
    const after = (b[name] as { id: string }[]) ?? [];
    const beforeById = new Map(before.map((x) => [x.id, canonicalJson(x)]));
    const afterIds = new Set(after.map((x) => x.id));
    const added = after.filter((x) => !beforeById.has(x.id)).map((x) => x.id);
    const removed = before.filter((x) => !afterIds.has(x.id)).map((x) => x.id);
    const changed = after.filter((x) => beforeById.has(x.id) && beforeById.get(x.id) !== canonicalJson(x)).map((x) => x.id);
    const keptBefore = before.map((x) => x.id).filter((id) => afterIds.has(id));
    const keptAfter = after.map((x) => x.id).filter((id) => beforeById.has(id));
    const reordered = keptBefore.some((id, i) => keptAfter[i] !== id);
    return { name, added, removed, changed, reordered };
  });
  const fields = new Set([...Object.keys(a), ...Object.keys(b)].filter((k) => !COLLECTIONS[type].includes(k)));
  const fieldsChanged = [...fields].filter((k) => canonicalJson(a[k]) !== canonicalJson(b[k])).sort();
  const identical =
    fieldsChanged.length === 0 && collections.every((c) => !c.added.length && !c.removed.length && !c.changed.length && !c.reordered);
  return { identical, collections, fieldsChanged };
}
