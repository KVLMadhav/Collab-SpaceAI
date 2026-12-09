import type pg from 'pg';
import {
  ANCHOR_KINDS_BY_TYPE,
  anchorFromStored,
  anchorKey,
  can,
  describeAnchor,
  parseMentionIds,
  upgradeSheetContent,
  type Anchor,
  type AnchorKind,
  type AssignmentEventDto,
  type CommentDto,
  type SheetContent,
  type ThreadDto,
  type WorkspaceRole,
} from '@collab/shared';
import { withTransaction, type Queryable } from '../../db/pool.ts';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.ts';
import { decodeCursor, encodeCursor } from '../../lib/pagination.ts';
import { recordAudit } from '../audit/service.ts';
import { authorize } from '../workspace/policy.ts';
import type { Actor } from '../workspace/service.ts';
import { loadSheetRow, type SheetRow } from '../sheets/rows.ts';
import { enqueue, type OutboxKicker } from '../notification/outbox.ts';

/**
 * Anchored comment threads.
 *
 * Permission matrix (role from authorize(), read from the database on every call):
 *   list / read threads ............ sheet.read     (every role)
 *   open thread / reply ............ sheet.comment  (OWNER, ADMIN, EDITOR, COMMENTER)
 *   edit own comment ............... sheet.comment + author
 *   delete comment ................. author (sheet.comment) or members.manage (moderation, audited)
 *   resolve / reopen ............... sheet.comment + (thread starter or sheet.update)
 * Outsiders, other workspaces' sheets and unknown ids all get 404.
 */
export interface DiscussionHooks {
  /** Live document of the sheet on this instance (fresher than the head), if loaded. */
  liveContent(workspaceId: string, sheetId: string): SheetContent | null;
  /** Comments of the sheet changed: tell open clients to re-read. Runs after commit. */
  signalComments(sheetId: string, threadId: string): void;
}

interface ThreadRow {
  id: string;
  sheet_id: string;
  anchor_kind: AnchorKind;
  anchor_id: string | null;
  anchor_quote: string;
  created_by: string | null;
  created_by_name: string | null;
  created_at: Date;
  resolved_at: Date | null;
  resolved_by: string | null;
  resolved_by_name: string | null;
  cursor_ts: string;
}

interface CommentRow {
  id: string;
  thread_id: string;
  author_id: string | null;
  author_name: string | null;
  body: string;
  created_at: Date;
  edited_at: Date | null;
  deleted_at: Date | null;
}

const THREAD_SELECT = `SELECT t.id, t.sheet_id, t.anchor_kind, t.anchor_id, t.anchor_quote, t.created_by, cu.display_name AS created_by_name,
    t.created_at, t.resolved_at, t.resolved_by, ru.display_name AS resolved_by_name,
    to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS cursor_ts
  FROM comment_threads t
  LEFT JOIN users cu ON cu.id = t.created_by
  LEFT JOIN users ru ON ru.id = t.resolved_by`;

type ThreadCursor = { t: string; i: string };
const isThreadCursor = (v: unknown): v is ThreadCursor =>
  !!v &&
  typeof v === 'object' &&
  typeof (v as ThreadCursor).t === 'string' &&
  /^[0-9a-f-]{36}$/.test(String((v as ThreadCursor).i)) &&
  !Number.isNaN(Date.parse((v as ThreadCursor).t));

export function createDiscussionService(pool: pg.Pool, kicker: OutboxKicker) {
  let hooks: DiscussionHooks | null = null;

  async function currentContent(db: Queryable, sheet: SheetRow): Promise<SheetContent> {
    const live = hooks?.liveContent(sheet.workspace_id, sheet.id);
    if (live) return live;
    const { rows } = await db.query<{ content: unknown }>('SELECT content FROM sheet_contents WHERE workspace_id = $1 AND sheet_id = $2', [
      sheet.workspace_id,
      sheet.id,
    ]);
    return upgradeSheetContent(sheet.type, rows[0]?.content);
  }

  /** Mentions must name current members of this workspace. Unknown and outside ids get the same answer. */
  async function validateMentions(db: Queryable, workspaceId: string, body: string): Promise<string[]> {
    const ids = parseMentionIds(body);
    if (!ids.length) return [];
    const { rows } = await db.query<{ user_id: string }>(
      'SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND user_id = ANY($2::uuid[])',
      [workspaceId, ids],
    );
    const ok = new Set(rows.map((r) => r.user_id));
    if (ids.some((id) => !ok.has(id))) {
      throw badRequest('INVALID_MENTION', 'You can only mention members of this workspace');
    }
    return ids;
  }

  async function loadComments(db: Queryable, workspaceId: string, threadIds: string[]) {
    if (!threadIds.length)
      return { comments: [] as CommentRow[], mentions: new Map<string, Array<{ userId: string; displayName: string }>>() };
    const { rows } = await db.query<CommentRow>(
      `SELECT c.id, c.thread_id, c.author_id, u.display_name AS author_name, c.body, c.created_at, c.edited_at, c.deleted_at
         FROM comments c LEFT JOIN users u ON u.id = c.author_id
        WHERE c.workspace_id = $1 AND c.thread_id = ANY($2::uuid[])
        ORDER BY c.created_at, c.id LIMIT 5000`,
      [workspaceId, threadIds],
    );
    const m = await db.query<{ comment_id: string; user_id: string; display_name: string }>(
      `SELECT cm.comment_id, cm.user_id, u.display_name FROM comment_mentions cm JOIN users u ON u.id = cm.user_id
        WHERE cm.comment_id = ANY($1::uuid[])`,
      [rows.map((r) => r.id)],
    );
    const mentions = new Map<string, Array<{ userId: string; displayName: string }>>();
    for (const r of m.rows) {
      const list = mentions.get(r.comment_id) ?? [];
      list.push({ userId: r.user_id, displayName: r.display_name });
      mentions.set(r.comment_id, list);
    }
    return { comments: rows, mentions };
  }

  const toComment = (r: CommentRow, mentions: Map<string, Array<{ userId: string; displayName: string }>>): CommentDto => ({
    id: r.id,
    threadId: r.thread_id,
    authorId: r.author_id,
    authorName: r.author_name ?? 'Former user',
    body: r.deleted_at ? '' : r.body,
    mentions: r.deleted_at ? [] : (mentions.get(r.id) ?? []),
    createdAt: r.created_at.toISOString(),
    editedAt: r.edited_at ? r.edited_at.toISOString() : null,
    deleted: !!r.deleted_at,
  });

  function canResolve(role: WorkspaceRole, userId: string, t: { created_by: string | null }) {
    return can(role, 'sheet.comment') && (t.created_by === userId || can(role, 'sheet.update'));
  }

  async function build(db: Queryable, actor: Actor, role: WorkspaceRole, sheet: SheetRow, threads: ThreadRow[]): Promise<ThreadDto[]> {
    const content = await currentContent(db, sheet);
    const { comments, mentions } = await loadComments(
      db,
      sheet.workspace_id,
      threads.map((t) => t.id),
    );
    return threads.map((t) => {
      const anchor = anchorFromStored(t.anchor_kind, t.anchor_id);
      const now = describeAnchor(sheet.type, content, anchor);
      return {
        id: t.id,
        sheetId: t.sheet_id,
        anchor,
        anchorLabel: now?.label ?? null,
        anchorQuote: t.anchor_quote,
        detached: now === null,
        createdBy: t.created_by,
        createdByName: t.created_by_name ?? 'Former user',
        createdAt: t.created_at.toISOString(),
        resolvedAt: t.resolved_at ? t.resolved_at.toISOString() : null,
        resolvedBy: t.resolved_by,
        resolvedByName: t.resolved_by_name,
        comments: comments.filter((c) => c.thread_id === t.id).map((c) => toComment(c, mentions)),
        canResolve: canResolve(role, actor.userId, t),
      };
    });
  }

  async function loadThread(db: Queryable, workspaceId: string, sheetId: string, threadId: string, lock = false): Promise<ThreadRow> {
    const { rows } = await db.query<ThreadRow>(
      `${THREAD_SELECT} WHERE t.workspace_id = $1 AND t.sheet_id = $2 AND t.id = $3 ${lock ? 'FOR UPDATE OF t' : ''}`,
      [workspaceId, sheetId, threadId],
    );
    if (!rows[0]) throw notFound('Comment thread');
    return rows[0];
  }

  async function getThreadDto(db: Queryable, actor: Actor, role: WorkspaceRole, sheet: SheetRow, threadId: string) {
    const t = await loadThread(db, sheet.workspace_id, sheet.id, threadId);
    return (await build(db, actor, role, sheet, [t]))[0]!;
  }

  /** Same client request id from the same author = the same comment (retry-safe create). */
  async function existingByRequest(db: Queryable, actor: Actor, workspaceId: string, clientRequestId: string) {
    const { rows } = await db.query<{ id: string; thread_id: string; workspace_id: string }>(
      'SELECT id, thread_id, workspace_id FROM comments WHERE author_id = $1 AND client_request_id = $2',
      [actor.userId, clientRequestId],
    );
    const r = rows[0];
    if (r && r.workspace_id !== workspaceId) throw conflict('DUPLICATE_REQUEST', 'This request id was already used');
    return r ?? null;
  }

  async function insertComment(
    client: pg.PoolClient,
    actor: Actor,
    workspaceId: string,
    threadId: string,
    body: string,
    clientRequestId: string,
    mentionIds: string[],
  ) {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO comments (workspace_id, thread_id, author_id, body, client_request_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (author_id, client_request_id) DO NOTHING RETURNING id`,
      [workspaceId, threadId, actor.userId, body, clientRequestId],
    );
    if (!rows[0]) return null; // a concurrent retry won the race
    const id = rows[0].id;
    if (mentionIds.length) {
      await client.query('INSERT INTO comment_mentions (comment_id, user_id) SELECT $1, unnest($2::uuid[])', [id, mentionIds]);
    }
    return id;
  }

  return {
    setHooks(h: DiscussionHooks) {
      hooks = h;
    },

    async list(
      actor: Actor,
      workspaceId: string,
      sheetId: string,
      q: { status: 'open' | 'resolved' | 'all'; limit: number; cursor?: string },
    ) {
      const { role } = await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      const sheet = await loadSheetRow(pool, workspaceId, sheetId);
      const after = decodeCursor(q.cursor, isThreadCursor);
      const params: unknown[] = [workspaceId, sheetId, q.limit + 1];
      let where = 't.workspace_id = $1 AND t.sheet_id = $2';
      if (q.status === 'open') where += ' AND t.resolved_at IS NULL';
      if (q.status === 'resolved') where += ' AND t.resolved_at IS NOT NULL';
      if (after) {
        params.push(after.t, after.i);
        where += ` AND (t.created_at, t.id) < (($4::timestamp) AT TIME ZONE 'UTC', $5::uuid)`;
      }
      const { rows } = await pool.query<ThreadRow>(
        `${THREAD_SELECT} WHERE ${where} ORDER BY t.created_at DESC, t.id DESC LIMIT $3`,
        params,
      );
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: await build(pool, actor, role, sheet, page),
        nextCursor: rows.length > q.limit && last ? encodeCursor({ t: last.cursor_ts, i: last.id }) : null,
      };
    },

    async get(actor: Actor, workspaceId: string, sheetId: string, threadId: string) {
      const { role } = await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      const sheet = await loadSheetRow(pool, workspaceId, sheetId);
      return getThreadDto(pool, actor, role, sheet, threadId);
    },

    async createThread(
      actor: Actor,
      workspaceId: string,
      sheetId: string,
      input: { anchor: Anchor; body: string; clientRequestId: string },
    ) {
      const result = await withTransaction(pool, async (client) => {
        const { role } = await authorize(client, actor.userId, workspaceId, 'sheet.comment');
        const sheet = await loadSheetRow(client, workspaceId, sheetId);
        const prior = await existingByRequest(client, actor, workspaceId, input.clientRequestId);
        if (prior) return { created: false, thread: await getThreadDto(client, actor, role, sheet, prior.thread_id) };
        if (sheet.status === 'ARCHIVED') throw conflict('SHEET_ARCHIVED', 'Restore the sheet before commenting on it');
        if (!ANCHOR_KINDS_BY_TYPE[sheet.type].includes(input.anchor.kind)) {
          throw badRequest('INVALID_ANCHOR', `A ${sheet.type} sheet cannot have ${input.anchor.kind} comments`);
        }
        // The quote is captured by the server from the sheet, never taken from the client.
        const where = describeAnchor(sheet.type, await currentContent(client, sheet), input.anchor);
        if (!where) throw badRequest('ANCHOR_NOT_FOUND', 'That part of the sheet does not exist (any more). Reload and try again.');
        const mentionIds = await validateMentions(client, workspaceId, input.body);
        const t = await client.query<{ id: string }>(
          `INSERT INTO comment_threads (workspace_id, sheet_id, anchor_kind, anchor_id, anchor_quote, created_by)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [workspaceId, sheetId, input.anchor.kind, anchorKey(input.anchor), where.quote, actor.userId],
        );
        const threadId = t.rows[0]!.id;
        const commentId = await insertComment(client, actor, workspaceId, threadId, input.body, input.clientRequestId, mentionIds);
        if (!commentId) throw conflict('RETRY', 'A concurrent retry of this request is in progress; try again');
        await enqueue(client, `comment.created:${commentId}`, {
          type: 'comment.created',
          workspaceId,
          payload: { commentId, threadId, sheetId, authorId: actor.userId, isReply: false },
        });
        return { created: true, thread: await getThreadDto(client, actor, role, sheet, threadId) };
      });
      if (result.created) {
        hooks?.signalComments(sheetId, result.thread.id);
        kicker.kick();
      }
      return result;
    },

    async reply(actor: Actor, workspaceId: string, sheetId: string, threadId: string, input: { body: string; clientRequestId: string }) {
      const result = await withTransaction(pool, async (client) => {
        const { role } = await authorize(client, actor.userId, workspaceId, 'sheet.comment');
        const sheet = await loadSheetRow(client, workspaceId, sheetId);
        const thread = await loadThread(client, workspaceId, sheetId, threadId, true);
        const prior = await existingByRequest(client, actor, workspaceId, input.clientRequestId);
        if (prior) {
          if (prior.thread_id !== threadId) throw conflict('DUPLICATE_REQUEST', 'This request id was already used');
          return { created: false, thread: await getThreadDto(client, actor, role, sheet, threadId) };
        }
        if (sheet.status === 'ARCHIVED') throw conflict('SHEET_ARCHIVED', 'Restore the sheet before commenting on it');
        if (thread.resolved_at) throw conflict('THREAD_RESOLVED', 'Reopen the thread before replying');
        const mentionIds = await validateMentions(client, workspaceId, input.body);
        const commentId = await insertComment(client, actor, workspaceId, threadId, input.body, input.clientRequestId, mentionIds);
        if (!commentId) throw conflict('RETRY', 'A concurrent retry of this request is in progress; try again');
        await client.query('UPDATE comment_threads SET updated_at = now() WHERE id = $1', [threadId]);
        await enqueue(client, `comment.created:${commentId}`, {
          type: 'comment.created',
          workspaceId,
          payload: { commentId, threadId, sheetId, authorId: actor.userId, isReply: true },
        });
        return { created: true, thread: await getThreadDto(client, actor, role, sheet, threadId) };
      });
      if (result.created) {
        hooks?.signalComments(sheetId, threadId);
        kicker.kick();
      }
      return result;
    },

    async edit(actor: Actor, workspaceId: string, sheetId: string, threadId: string, commentId: string, body: string) {
      const thread = await withTransaction(pool, async (client) => {
        const { role } = await authorize(client, actor.userId, workspaceId, 'sheet.comment');
        const sheet = await loadSheetRow(client, workspaceId, sheetId);
        await loadThread(client, workspaceId, sheetId, threadId);
        const { rows } = await client.query<{ author_id: string | null; body: string; deleted_at: Date | null }>(
          'SELECT author_id, body, deleted_at FROM comments WHERE workspace_id = $1 AND thread_id = $2 AND id = $3 FOR UPDATE',
          [workspaceId, threadId, commentId],
        );
        const c = rows[0];
        if (!c || c.deleted_at) throw notFound('Comment');
        if (c.author_id !== actor.userId) throw forbidden('You can only edit your own comments');
        if (sheet.status === 'ARCHIVED') throw conflict('SHEET_ARCHIVED', 'Restore the sheet before editing comments');
        if (c.body !== body) {
          const before = new Set(parseMentionIds(c.body));
          const mentionIds = await validateMentions(client, workspaceId, body);
          const edited = await client.query<{ edited_ms: string }>(
            `UPDATE comments SET body = $2, edited_at = clock_timestamp() WHERE id = $1
             RETURNING (extract(epoch FROM edited_at) * 1000000)::bigint::text AS edited_ms`,
            [commentId, body],
          );
          await client.query('DELETE FROM comment_mentions WHERE comment_id = $1', [commentId]);
          if (mentionIds.length)
            await client.query('INSERT INTO comment_mentions (comment_id, user_id) SELECT $1, unnest($2::uuid[])', [commentId, mentionIds]);
          const added = mentionIds.filter((id) => !before.has(id));
          if (added.length) {
            await enqueue(client, `comment.edited:${commentId}:${edited.rows[0]!.edited_ms}`, {
              type: 'comment.edited',
              workspaceId,
              payload: { commentId, threadId, sheetId, authorId: actor.userId, addedMentionIds: added },
            });
          }
        }
        return getThreadDto(client, actor, role, sheet, threadId);
      });
      hooks?.signalComments(sheetId, threadId);
      kicker.kick();
      return thread;
    },

    async remove(actor: Actor, workspaceId: string, sheetId: string, threadId: string, commentId: string) {
      await withTransaction(pool, async (client) => {
        const { role } = await authorize(client, actor.userId, workspaceId, 'sheet.read');
        await loadSheetRow(client, workspaceId, sheetId);
        await loadThread(client, workspaceId, sheetId, threadId);
        const { rows } = await client.query<{ author_id: string | null; deleted_at: Date | null }>(
          'SELECT author_id, deleted_at FROM comments WHERE workspace_id = $1 AND thread_id = $2 AND id = $3 FOR UPDATE',
          [workspaceId, threadId, commentId],
        );
        const c = rows[0];
        if (!c) throw notFound('Comment');
        const own = c.author_id === actor.userId && can(role, 'sheet.comment');
        if (!own && !can(role, 'members.manage')) throw forbidden('You can only delete your own comments');
        if (c.deleted_at) return;
        // Soft delete: the thread keeps its shape ("comment deleted"), the text is gone.
        await client.query(`UPDATE comments SET deleted_at = now(), body = '(deleted)' WHERE id = $1`, [commentId]);
        await client.query('DELETE FROM comment_mentions WHERE comment_id = $1', [commentId]);
        if (!own) {
          await recordAudit(client, {
            action: 'comment.deleted_by_moderator',
            workspaceId,
            actorUserId: actor.userId,
            targetType: 'comment',
            targetId: commentId,
            metadata: { sheetId, threadId, authorId: c.author_id },
            requestId: actor.requestId,
            ip: actor.ip,
          });
        }
      });
      hooks?.signalComments(sheetId, threadId);
    },

    async setResolved(actor: Actor, workspaceId: string, sheetId: string, threadId: string, resolved: boolean) {
      const thread = await withTransaction(pool, async (client) => {
        const { role } = await authorize(client, actor.userId, workspaceId, 'sheet.comment');
        const sheet = await loadSheetRow(client, workspaceId, sheetId);
        const t = await loadThread(client, workspaceId, sheetId, threadId, true);
        if (!canResolve(role, actor.userId, t)) throw forbidden('Only the person who started this thread or an editor can resolve it');
        // Idempotent: resolving a resolved thread (a retry) changes nothing.
        if (resolved && !t.resolved_at) {
          await client.query('UPDATE comment_threads SET resolved_at = now(), resolved_by = $2, updated_at = now() WHERE id = $1', [
            threadId,
            actor.userId,
          ]);
        } else if (!resolved && t.resolved_at) {
          await client.query('UPDATE comment_threads SET resolved_at = NULL, resolved_by = NULL, updated_at = now() WHERE id = $1', [
            threadId,
          ]);
        }
        return getThreadDto(client, actor, role, sheet, threadId);
      });
      hooks?.signalComments(sheetId, threadId);
      return thread;
    },

    async assignmentHistory(
      actor: Actor,
      workspaceId: string,
      sheetId: string,
      taskId: string | undefined,
      limit: number,
    ): Promise<AssignmentEventDto[]> {
      await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      await loadSheetRow(pool, workspaceId, sheetId);
      const { rows } = await pool.query<{
        id: string;
        task_id: string;
        user_id: string;
        user_name: string;
        action: 'assigned' | 'unassigned';
        actor_id: string | null;
        actor_name: string | null;
        source: 'live' | 'rest' | 'restore';
        created_at: Date;
      }>(
        `SELECT e.id::text, e.task_id, e.user_id, u.display_name AS user_name, e.action, e.actor_id, a.display_name AS actor_name, e.source, e.created_at
           FROM task_assignment_events e JOIN users u ON u.id = e.user_id LEFT JOIN users a ON a.id = e.actor_id
          WHERE e.workspace_id = $1 AND e.sheet_id = $2 ${taskId ? 'AND e.task_id = $4' : ''}
          ORDER BY e.id DESC LIMIT $3`,
        taskId ? [workspaceId, sheetId, limit, taskId] : [workspaceId, sheetId, limit],
      );
      return rows.map((r) => ({
        id: r.id,
        taskId: r.task_id,
        userId: r.user_id,
        userName: r.user_name,
        action: r.action,
        actorId: r.actor_id,
        actorName: r.actor_name,
        source: r.source,
        createdAt: r.created_at.toISOString(),
      }));
    },
  };
}
export type DiscussionService = ReturnType<typeof createDiscussionService>;
