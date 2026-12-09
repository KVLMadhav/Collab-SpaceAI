import { z } from 'zod';

/**
 * Type-specific sheet content lives behind this registry instead of one free-form JSON blob.
 * Each sheet type declares a versioned Zod schema and an "empty" factory. The backend validates
 * content with the matching schema before it is stored. Day 2 expands these schemas.
 */
export const SHEET_TYPES = ['RICH_TEXT', 'TABLE', 'TASK_BOARD', 'DIAGRAM', 'NOTE'] as const;
export type SheetType = (typeof SHEET_TYPES)[number];

const id = z.string().uuid();

export const richTextContentV1 = z
  .object({
    schemaVersion: z.literal(1),
    blocks: z
      .array(z.object({ id, kind: z.enum(['paragraph', 'heading']), text: z.string().max(20_000) }).strict())
      .max(5_000),
  })
  .strict();

export const tableContentV1 = z
  .object({
    schemaVersion: z.literal(1),
    columns: z.array(z.object({ id, name: z.string().min(1).max(200) }).strict()).max(200),
    rows: z.array(z.object({ id, cells: z.record(z.string(), z.string().max(10_000)) }).strict()).max(10_000),
  })
  .strict();

export const taskBoardContentV1 = z
  .object({
    schemaVersion: z.literal(1),
    columns: z.array(z.object({ id, name: z.string().min(1).max(200) }).strict()).max(50),
    cards: z
      .array(z.object({ id, columnId: id, title: z.string().min(1).max(500) }).strict())
      .max(5_000),
  })
  .strict();

export const diagramContentV1 = z
  .object({
    schemaVersion: z.literal(1),
    nodes: z
      .array(z.object({ id, label: z.string().max(500), x: z.number().finite(), y: z.number().finite() }).strict())
      .max(5_000),
    edges: z.array(z.object({ id, from: id, to: id }).strict()).max(10_000),
  })
  .strict();

export const noteContentV1 = z
  .object({ schemaVersion: z.literal(1), text: z.string().max(100_000) })
  .strict();

export interface SheetContentDefinition<S extends z.ZodTypeAny> {
  type: SheetType;
  schema: S;
  empty: () => z.infer<S>;
}

export const SHEET_CONTENT_REGISTRY = {
  RICH_TEXT: { type: 'RICH_TEXT', schema: richTextContentV1, empty: () => ({ schemaVersion: 1, blocks: [] }) },
  TABLE: { type: 'TABLE', schema: tableContentV1, empty: () => ({ schemaVersion: 1, columns: [], rows: [] }) },
  TASK_BOARD: {
    type: 'TASK_BOARD',
    schema: taskBoardContentV1,
    empty: () => ({ schemaVersion: 1, columns: [], cards: [] }),
  },
  DIAGRAM: { type: 'DIAGRAM', schema: diagramContentV1, empty: () => ({ schemaVersion: 1, nodes: [], edges: [] }) },
  NOTE: { type: 'NOTE', schema: noteContentV1, empty: () => ({ schemaVersion: 1, text: '' }) },
} as const satisfies { [K in SheetType]: SheetContentDefinition<z.ZodTypeAny> };

/** Validate content for a sheet type. Throws a ZodError when invalid. */
export function parseSheetContent(type: SheetType, content: unknown): unknown {
  return SHEET_CONTENT_REGISTRY[type].schema.parse(content);
}
