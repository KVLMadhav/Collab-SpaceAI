import { z } from 'zod';
import type { DiagramContent, RichTextContent, SheetContent, SheetType, TableContent, TaskBoardContent } from './sheet-content.ts';

/**
 * Day 4: comments, mentions, assignments, notifications and membership changes.
 *
 * Comment bodies are PLAIN TEXT. A mention is the token `<@user-uuid>`; the server keeps only
 * tokens that name a current member of the workspace (anything else is rejected), and the client
 * renders the body as text nodes with the member's display name, never as HTML.
 */

export const COMMENT_MAX_CHARS = 5000;
export const MAX_MENTIONS_PER_COMMENT = 20;
export const ANCHOR_QUOTE_MAX = 300;

export const ANCHOR_KINDS = ['sheet', 'block', 'cell', 'task', 'node', 'edge'] as const;
export type AnchorKind = (typeof ANCHOR_KINDS)[number];

const uuid = z.string().uuid();
/** Cell anchors are "<rowId>:<columnId>". */
export const anchorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('sheet') }).strict(),
  z.object({ kind: z.literal('block'), id: uuid }).strict(),
  z.object({ kind: z.literal('task'), id: uuid }).strict(),
  z.object({ kind: z.literal('node'), id: uuid }).strict(),
  z.object({ kind: z.literal('edge'), id: uuid }).strict(),
  z.object({ kind: z.literal('cell'), rowId: uuid, columnId: uuid }).strict(),
]);
export type Anchor = z.infer<typeof anchorSchema>;

/** Which anchor kinds make sense for which sheet type. */
export const ANCHOR_KINDS_BY_TYPE: Record<SheetType, readonly AnchorKind[]> = {
  RICH_TEXT: ['sheet', 'block'],
  TABLE: ['sheet', 'cell'],
  TASK_BOARD: ['sheet', 'task'],
  DIAGRAM: ['sheet', 'node', 'edge'],
  NOTE: ['sheet'],
};

export function anchorKey(a: Anchor): string | null {
  if (a.kind === 'sheet') return null;
  if (a.kind === 'cell') return `${a.rowId}:${a.columnId}`;
  return a.id;
}

export function anchorFromStored(kind: AnchorKind, id: string | null): Anchor {
  if (kind === 'sheet' || !id) return { kind: 'sheet' };
  if (kind === 'cell') {
    const [rowId = '', columnId = ''] = id.split(':');
    return { kind: 'cell', rowId, columnId };
  }
  return { kind, id };
}

const clip = (s: string, n = ANCHOR_QUOTE_MAX) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Describe an anchor in the given content: `null` when the item no longer exists (the thread is
 * then shown as detached with its stored quote). Used by the server when a thread is created (to
 * capture the quote) and on every read (to compute `detached`).
 */
export function describeAnchor(type: SheetType, content: SheetContent, a: Anchor): { label: string; quote: string } | null {
  if (a.kind === 'sheet') return { label: 'Whole sheet', quote: '' };
  if (type === 'RICH_TEXT' && a.kind === 'block') {
    const blocks = (content as RichTextContent).blocks;
    const i = blocks.findIndex((b) => b.id === a.id);
    const b = blocks[i];
    if (!b) return null;
    const text = 'spans' in b ? b.spans.map((s) => s.text).join('') : b.type === 'code' ? b.text : '';
    return { label: `Block ${i + 1} (${b.type.replace(/_/g, ' ')})`, quote: clip(text) };
  }
  if (type === 'TABLE' && a.kind === 'cell') {
    const t = content as TableContent;
    const ri = t.rows.findIndex((r) => r.id === a.rowId);
    const col = t.columns.find((c) => c.id === a.columnId);
    const row = t.rows[ri];
    if (!row || !col) return null;
    const v = row.cells[col.id];
    const shown =
      v === undefined || v === null ? '' : col.type === 'select' ? (col.options?.find((o) => o.id === v)?.label ?? String(v)) : String(v);
    return { label: `Row ${ri + 1} · ${col.name}`, quote: clip(shown) };
  }
  if (type === 'TASK_BOARD' && a.kind === 'task') {
    const task = (content as TaskBoardContent).tasks.find((x) => x.id === a.id);
    return task ? { label: `Task “${clip(task.title, 60)}”`, quote: clip(task.title) } : null;
  }
  if (type === 'DIAGRAM' && a.kind === 'node') {
    const n = (content as DiagramContent).nodes.find((x) => x.id === a.id);
    return n ? { label: `Shape “${clip(n.label || n.type, 60)}”`, quote: clip(n.label) } : null;
  }
  if (type === 'DIAGRAM' && a.kind === 'edge') {
    const e = (content as DiagramContent).edges.find((x) => x.id === a.id);
    return e ? { label: `Connector${e.label ? ` “${clip(e.label, 60)}”` : ''}`, quote: clip(e.label) } : null;
  }
  return null;
}

/** Every commentable item of a sheet, for the anchor picker. */
export function listAnchors(type: SheetType, content: SheetContent): Array<{ anchor: Anchor; label: string; quote: string }> {
  const out: Array<{ anchor: Anchor; label: string; quote: string }> = [];
  const add = (anchor: Anchor) => {
    const d = describeAnchor(type, content, anchor);
    if (d) out.push({ anchor, ...d });
  };
  add({ kind: 'sheet' });
  if (type === 'RICH_TEXT') for (const b of (content as RichTextContent).blocks) if (b.type !== 'divider') add({ kind: 'block', id: b.id });
  if (type === 'TABLE') {
    const t = content as TableContent;
    for (const r of t.rows) for (const c of t.columns) add({ kind: 'cell', rowId: r.id, columnId: c.id });
  }
  if (type === 'TASK_BOARD') for (const t of (content as TaskBoardContent).tasks) add({ kind: 'task', id: t.id });
  if (type === 'DIAGRAM') {
    for (const n of (content as DiagramContent).nodes) add({ kind: 'node', id: n.id });
    for (const e of (content as DiagramContent).edges) add({ kind: 'edge', id: e.id });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Comment bodies and mentions
// ---------------------------------------------------------------------------------------------
const MENTION = /<@([0-9a-fA-F-]{36})>/g;

/** User ids named by `<@uuid>` tokens, lower-cased and de-duplicated, in order of appearance. */
export function parseMentionIds(body: string): string[] {
  const ids: string[] = [];
  for (const m of body.matchAll(MENTION)) {
    const id = m[1]!.toLowerCase();
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Split a body into text and mention parts for rendering (as text nodes, never as HTML). */
export function splitMentions(body: string): Array<{ text: string } | { userId: string }> {
  const parts: Array<{ text: string } | { userId: string }> = [];
  let last = 0;
  for (const m of body.matchAll(MENTION)) {
    if (m.index! > last) parts.push({ text: body.slice(last, m.index) });
    parts.push({ userId: m[1]!.toLowerCase() });
    last = m.index! + m[0].length;
  }
  if (last < body.length) parts.push({ text: body.slice(last) });
  return parts;
}

/**
 * Comment body rules: trimmed, 1..5000 characters, no control characters except newline and tab
 * (CR is normalised), at most 20 distinct mentions. Bodies are stored as plain text.
 */
export const commentBodySchema = z
  .string()
  .transform((s) => s.replace(/\r\n?/g, '\n').trim())
  .pipe(
    z
      .string()
      .min(1, 'Comment cannot be empty')
      .max(COMMENT_MAX_CHARS, `Comments are at most ${COMMENT_MAX_CHARS} characters`)
      // eslint-disable-next-line no-control-regex
      .refine((s) => !/[\u0000-\u0008\u000B-\u001F\u007F‪-‮⁦-⁩]/.test(s), 'Comment contains control characters')
      .refine((s) => parseMentionIds(s).length <= MAX_MENTIONS_PER_COMMENT, `At most ${MAX_MENTIONS_PER_COMMENT} mentions per comment`),
  );

export const createThreadBody = z
  .object({
    anchor: anchorSchema,
    body: commentBodySchema,
    /** Same value on a retry = same thread and comment (no duplicate). */
    clientRequestId: uuid,
  })
  .strict();
export const replyBody = z.object({ body: commentBodySchema, clientRequestId: uuid }).strict();
export const editCommentBody = z.object({ body: commentBodySchema }).strict();
export const listThreadsQuery = z.object({
  status: z.enum(['open', 'resolved', 'all']).default('all'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});

export const mentionDto = z.object({ userId: z.string().uuid(), displayName: z.string() });
export const commentDto = z.object({
  id: z.string().uuid(),
  threadId: z.string().uuid(),
  authorId: z.string().uuid().nullable(),
  authorName: z.string(),
  /** Empty when deleted. */
  body: z.string(),
  mentions: z.array(mentionDto),
  createdAt: z.string(),
  editedAt: z.string().nullable(),
  deleted: z.boolean(),
});
export type CommentDto = z.infer<typeof commentDto>;

export const threadDto = z.object({
  id: z.string().uuid(),
  sheetId: z.string().uuid(),
  anchor: anchorSchema,
  /** Where the anchor is now (null when detached). */
  anchorLabel: z.string().nullable(),
  /** Text of the anchored item when the thread was opened (server-captured). */
  anchorQuote: z.string(),
  /** The anchored item was deleted: the quote is all that is left of it. */
  detached: z.boolean(),
  createdBy: z.string().uuid().nullable(),
  createdByName: z.string(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
  resolvedBy: z.string().uuid().nullable(),
  resolvedByName: z.string().nullable(),
  comments: z.array(commentDto),
  /** The caller may resolve / reopen this thread. */
  canResolve: z.boolean(),
});
export type ThreadDto = z.infer<typeof threadDto>;

export const assignmentEventDto = z.object({
  id: z.string(),
  taskId: z.string().uuid(),
  userId: z.string().uuid(),
  userName: z.string(),
  action: z.enum(['assigned', 'unassigned']),
  actorId: z.string().uuid().nullable(),
  actorName: z.string().nullable(),
  source: z.enum(['live', 'rest', 'restore']),
  createdAt: z.string(),
});
export type AssignmentEventDto = z.infer<typeof assignmentEventDto>;

// ---------------------------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------------------------
export const NOTIFICATION_TYPES = ['mention', 'comment_reply', 'assignment', 'permission_change', 'sheet_restored'] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];
/** Security-relevant: always delivered in-app, cannot be muted. */
export const MANDATORY_NOTIFICATION_TYPES: readonly NotificationType[] = ['permission_change'];

export const notificationDto = z.object({
  /** Monotonic id; also the live stream's event id (used for replay after a reconnect). */
  id: z.string(),
  type: z.enum(NOTIFICATION_TYPES),
  workspaceId: z.string().uuid().nullable(),
  sheetId: z.string().uuid().nullable(),
  threadId: z.string().uuid().nullable(),
  actorId: z.string().uuid().nullable(),
  actorName: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  readAt: z.string().nullable(),
});
export type NotificationDto = z.infer<typeof notificationDto>;

export const listNotificationsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  /** Return notifications with id < before (bounded pagination, newest first). */
  before: z
    .string()
    .regex(/^\d{1,19}$/)
    .optional(),
  unread: z.enum(['true', 'false']).optional(),
});
export const notificationPageDto = z.object({
  items: z.array(notificationDto),
  nextBefore: z.string().nullable(),
  unreadCount: z.number().int(),
});
export const markReadBody = z
  .object({
    ids: z
      .array(z.string().regex(/^\d{1,19}$/))
      .min(1)
      .max(100),
  })
  .strict();
export const markAllReadBody = z
  .object({
    upTo: z
      .string()
      .regex(/^\d{1,19}$/)
      .optional(),
  })
  .strict();

export const notificationPreferenceDto = z.object({
  type: z.enum(NOTIFICATION_TYPES),
  inApp: z.boolean(),
  email: z.boolean(),
  mandatory: z.boolean(),
});
export type NotificationPreferenceDto = z.infer<typeof notificationPreferenceDto>;
export const updatePreferencesBody = z
  .object({
    items: z
      .array(z.object({ type: z.enum(NOTIFICATION_TYPES), inApp: z.boolean(), email: z.boolean().default(false) }).strict())
      .min(1)
      .max(10),
  })
  .strict();

/** Live stream (Server-Sent Events) event names. */
export const NOTIFICATION_STREAM_EVENTS = { notification: 'notification', unread: 'unread', ready: 'ready' } as const;

// ---------------------------------------------------------------------------------------------
// Membership changes
// ---------------------------------------------------------------------------------------------
export const INVITATION_TTL_DAYS = 7;
export const createInvitationBody = z
  .object({ email: z.string().trim().toLowerCase().email().max(254), role: z.enum(['ADMIN', 'EDITOR', 'COMMENTER', 'VIEWER']) })
  .strict();
export const invitationDto = z.object({
  id: z.string().uuid(),
  email: z.string(),
  role: z.enum(['ADMIN', 'EDITOR', 'COMMENTER', 'VIEWER']),
  invitedBy: z.string().uuid().nullable(),
  createdAt: z.string(),
  expiresAt: z.string(),
  status: z.enum(['pending', 'accepted', 'revoked', 'expired']),
});
export type InvitationDto = z.infer<typeof invitationDto>;
/** The token is returned ONCE, at creation. Only its hash is stored. */
export const createdInvitationDto = invitationDto.extend({ token: z.string() });
export const acceptInvitationBody = z.object({ token: z.string().min(20).max(200) }).strict();
export const transferOwnershipBody = z.object({ userId: z.string().uuid() }).strict();
