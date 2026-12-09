import type pg from 'pg';
import {
  MANDATORY_NOTIFICATION_TYPES,
  NOTIFICATION_TYPES,
  type NotificationDto,
  type NotificationPreferenceDto,
  type NotificationType,
} from '@collab/shared';
import { withTransaction, type Queryable } from '../../db/pool.ts';
import { badRequest } from '../../lib/errors.ts';
import { recordAudit } from '../audit/service.ts';
import type { Actor } from '../workspace/service.ts';

interface Row {
  id: string;
  type: NotificationType;
  workspace_id: string | null;
  sheet_id: string | null;
  thread_id: string | null;
  actor_id: string | null;
  actor_name: string | null;
  payload: Record<string, unknown>;
  created_at: Date;
  read_at: Date | null;
}

const toDto = (r: Row): NotificationDto => ({
  id: r.id,
  type: r.type,
  workspaceId: r.workspace_id,
  sheetId: r.sheet_id,
  threadId: r.thread_id,
  actorId: r.actor_id,
  actorName: r.actor_name,
  payload: r.payload,
  createdAt: r.created_at.toISOString(),
  readAt: r.read_at ? r.read_at.toISOString() : null,
});

/**
 * What a user may see: their own rows only (user_id = caller, never a parameter they choose), and
 * workspace notifications only while they are still a member. A permission change stays visible
 * after removal, because it is the message that says so.
 */
const VISIBLE = `n.user_id = $1 AND (n.workspace_id IS NULL OR n.type = 'permission_change'
  OR EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = n.workspace_id AND m.user_id = n.user_id))`;

const SELECT = `SELECT n.id::text, n.type, n.workspace_id, n.sheet_id, n.thread_id, n.actor_id, u.display_name AS actor_name,
  n.payload, n.created_at, n.read_at FROM notifications n LEFT JOIN users u ON u.id = n.actor_id`;

export function createNotificationService(pool: pg.Pool) {
  async function unreadCount(db: Queryable, userId: string): Promise<number> {
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM notifications n WHERE ${VISIBLE} AND n.read_at IS NULL`,
      [userId],
    );
    return rows[0]!.n;
  }

  return {
    unreadCount: (userId: string) => unreadCount(pool, userId),

    async list(userId: string, q: { limit: number; before?: string; unread?: 'true' | 'false' }) {
      const params: unknown[] = [userId, q.limit + 1];
      let where = VISIBLE;
      if (q.before) {
        params.push(q.before);
        where += ` AND n.id < $${params.length}::bigint`;
      }
      if (q.unread === 'true') where += ' AND n.read_at IS NULL';
      const { rows } = await pool.query<Row>(`${SELECT} WHERE ${where} ORDER BY n.id DESC LIMIT $2`, params);
      const page = rows.slice(0, q.limit);
      return {
        items: page.map(toDto),
        nextBefore: rows.length > q.limit && page.length ? page[page.length - 1]!.id : null,
        unreadCount: await unreadCount(pool, userId),
      };
    },

    /** One notification, if the user may see it (used by the live stream). */
    async getVisible(userId: string, id: string): Promise<NotificationDto | null> {
      const { rows } = await pool.query<Row>(`${SELECT} WHERE ${VISIBLE} AND n.id = $2::bigint`, [userId, id]);
      return rows[0] ? toDto(rows[0]) : null;
    },

    /** Replay after a reconnect: everything newer than `afterId`, oldest first, bounded. */
    async since(userId: string, afterId: string, limit = 200): Promise<NotificationDto[]> {
      const { rows } = await pool.query<Row>(`${SELECT} WHERE ${VISIBLE} AND n.id > $2::bigint ORDER BY n.id ASC LIMIT $3`, [
        userId,
        afterId,
        limit,
      ]);
      return rows.map(toDto);
    },

    async latestId(userId: string): Promise<string> {
      const { rows } = await pool.query<{ id: string | null }>('SELECT max(id)::text AS id FROM notifications WHERE user_id = $1', [
        userId,
      ]);
      return rows[0]?.id ?? '0';
    },

    async markRead(userId: string, ids: string[]) {
      await pool.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND id = ANY($2::bigint[]) AND read_at IS NULL', [
        userId,
        ids,
      ]);
      return { unreadCount: await unreadCount(pool, userId) };
    },

    async markAllRead(userId: string, upTo?: string) {
      await pool.query(
        `UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL ${upTo ? 'AND id <= $2::bigint' : ''}`,
        upTo ? [userId, upTo] : [userId],
      );
      return { unreadCount: await unreadCount(pool, userId) };
    },

    async preferences(userId: string): Promise<NotificationPreferenceDto[]> {
      const { rows } = await pool.query<{ type: NotificationType; in_app: boolean; email: boolean }>(
        'SELECT type, in_app, email FROM notification_preferences WHERE user_id = $1',
        [userId],
      );
      const byType = new Map(rows.map((r) => [r.type, r]));
      return NOTIFICATION_TYPES.map((type) => {
        const mandatory = MANDATORY_NOTIFICATION_TYPES.includes(type);
        const r = byType.get(type);
        return { type, inApp: mandatory ? true : (r?.in_app ?? true), email: r?.email ?? false, mandatory };
      });
    },

    async updatePreferences(actor: Actor, items: Array<{ type: NotificationType; inApp: boolean; email: boolean }>) {
      for (const i of items) {
        if (MANDATORY_NOTIFICATION_TYPES.includes(i.type) && !i.inApp) {
          throw badRequest('MANDATORY_NOTIFICATION', `${i.type} notifications cannot be turned off`);
        }
      }
      await withTransaction(pool, async (client) => {
        for (const i of items) {
          await client.query(
            `INSERT INTO notification_preferences (user_id, type, in_app, email) VALUES ($1, $2, $3, $4)
             ON CONFLICT (user_id, type) DO UPDATE SET in_app = EXCLUDED.in_app, email = EXCLUDED.email, updated_at = now()`,
            [actor.userId, i.type, i.inApp, i.email],
          );
        }
        await recordAudit(client, {
          action: 'notification.preferences_updated',
          actorUserId: actor.userId,
          targetType: 'user',
          targetId: actor.userId,
          metadata: { changes: items.map((i) => ({ type: i.type, inApp: i.inApp, email: i.email })) },
          requestId: actor.requestId,
          ip: actor.ip,
        });
      });
      return this.preferences(actor.userId);
    },
  };
}
export type NotificationService = ReturnType<typeof createNotificationService>;
