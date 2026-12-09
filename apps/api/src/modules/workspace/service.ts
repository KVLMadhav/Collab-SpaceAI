import type pg from 'pg';
import { ROLE_RANK, type MemberDto, type WorkspaceDto, type WorkspaceRole } from '@collab/shared';
import { withTransaction } from '../../db/pool.ts';
import { conflict, forbidden, notFound } from '../../lib/errors.ts';
import { decodeCursor, encodeCursor } from '../../lib/pagination.ts';
import { recordAudit } from '../audit/service.ts';
import { authorize } from './policy.ts';

export interface Actor {
  userId: string;
  requestId: string;
  ip: string | null;
}

interface WorkspaceRow {
  id: string;
  name: string;
  role: WorkspaceRole;
  member_count: number;
  created_at: Date;
  updated_at: Date;
  cursor_ts: string;
}

const toWorkspace = (r: WorkspaceRow): WorkspaceDto => ({
  id: r.id,
  name: r.name,
  role: r.role,
  memberCount: Number(r.member_count),
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

type WsCursor = { t: string; i: string };
const isWsCursor = (v: unknown): v is WsCursor =>
  !!v && typeof v === 'object' && typeof (v as WsCursor).t === 'string' && typeof (v as WsCursor).i === 'string' &&
  /^[0-9a-f-]{36}$/.test((v as WsCursor).i) && !Number.isNaN(Date.parse((v as WsCursor).t));

const WORKSPACE_SELECT = `
  SELECT w.id, w.name, m.role, w.created_at, w.updated_at,
         (SELECT count(*) FROM workspace_members mc WHERE mc.workspace_id = w.id)::int AS member_count,
         to_char(w.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS cursor_ts
    FROM workspaces w
    JOIN workspace_members m ON m.workspace_id = w.id AND m.user_id = $1`;

export function createWorkspaceService(pool: pg.Pool) {
  async function getForMember(db: pg.Pool | pg.PoolClient, userId: string, workspaceId: string) {
    const { rows } = await db.query<WorkspaceRow>(`${WORKSPACE_SELECT} WHERE w.id = $2`, [userId, workspaceId]);
    if (!rows[0]) throw notFound('Workspace');
    return toWorkspace(rows[0]);
  }

  /** Lock the workspace's member rows so "last owner" checks cannot race. */
  async function lockMembers(client: pg.PoolClient, workspaceId: string) {
    await client.query('SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
  }

  async function ownerCount(client: pg.PoolClient, workspaceId: string) {
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM workspace_members WHERE workspace_id = $1 AND role = 'OWNER'`,
      [workspaceId],
    );
    return rows[0]!.n;
  }

  /** ADMINs cannot grant OWNER and cannot change or remove an OWNER. */
  function assertCanManage(actorRole: WorkspaceRole, targetCurrent: WorkspaceRole | null, targetNew: WorkspaceRole | null) {
    if (actorRole === 'OWNER') return;
    if (targetCurrent && ROLE_RANK[targetCurrent] > ROLE_RANK[actorRole]) throw forbidden('Only an owner can change an owner');
    if (targetNew && ROLE_RANK[targetNew] > ROLE_RANK[actorRole]) throw forbidden('Only an owner can grant the owner role');
  }

  return {
    async create(actor: Actor, name: string): Promise<WorkspaceDto> {
      return withTransaction(pool, async (client) => {
        const { rows } = await client.query<{ id: string }>(
          'INSERT INTO workspaces (name, created_by) VALUES ($1, $2) RETURNING id',
          [name, actor.userId],
        );
        const id = rows[0]!.id;
        await client.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'OWNER')`, [
          id,
          actor.userId,
        ]);
        await recordAudit(client, {
          action: 'workspace.created',
          workspaceId: id,
          actorUserId: actor.userId,
          targetType: 'workspace',
          targetId: id,
          metadata: { name },
          requestId: actor.requestId,
          ip: actor.ip,
        });
        return getForMember(client, actor.userId, id);
      });
    },

    async listForUser(userId: string, limit: number, cursor?: string) {
      const after = decodeCursor(cursor, isWsCursor);
      const params: unknown[] = [userId, limit + 1];
      let where = '';
      if (after) {
        where = `WHERE (w.created_at, w.id) > (($3::timestamp) AT TIME ZONE 'UTC', $4::uuid)`;
        params.push(after.t, after.i);
      }
      const { rows } = await pool.query<WorkspaceRow>(
        `${WORKSPACE_SELECT} ${where} ORDER BY w.created_at, w.id LIMIT $2`,
        params,
      );
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map(toWorkspace),
        nextCursor: rows.length > limit && last ? encodeCursor({ t: last.cursor_ts, i: last.id }) : null,
      };
    },

    async get(actor: Actor, workspaceId: string) {
      await authorize(pool, actor.userId, workspaceId, 'workspace.read');
      return getForMember(pool, actor.userId, workspaceId);
    },

    async rename(actor: Actor, workspaceId: string, name: string) {
      return withTransaction(pool, async (client) => {
        await authorize(client, actor.userId, workspaceId, 'workspace.update');
        await client.query('UPDATE workspaces SET name = $2, updated_at = now() WHERE id = $1', [workspaceId, name]);
        await recordAudit(client, {
          action: 'workspace.updated',
          workspaceId,
          actorUserId: actor.userId,
          targetType: 'workspace',
          targetId: workspaceId,
          metadata: { name },
          requestId: actor.requestId,
          ip: actor.ip,
        });
        return getForMember(client, actor.userId, workspaceId);
      });
    },

    async listMembers(actor: Actor, workspaceId: string): Promise<MemberDto[]> {
      await authorize(pool, actor.userId, workspaceId, 'members.read');
      // Membership lists are bounded by workspace size; Day 7 adds pagination if workspaces grow large.
      const { rows } = await pool.query<{
        user_id: string;
        email: string;
        display_name: string;
        role: WorkspaceRole;
        created_at: Date;
      }>(
        `SELECT m.user_id, u.email, u.display_name, m.role, m.created_at
           FROM workspace_members m JOIN users u ON u.id = m.user_id
          WHERE m.workspace_id = $1
          ORDER BY m.created_at, m.user_id
          LIMIT 1000`,
        [workspaceId],
      );
      return rows.map((r) => ({
        userId: r.user_id,
        email: r.email,
        displayName: r.display_name,
        role: r.role,
        joinedAt: r.created_at.toISOString(),
      }));
    },

    async addMember(actor: Actor, workspaceId: string, email: string, role: WorkspaceRole) {
      return withTransaction(pool, async (client) => {
        const { role: actorRole } = await authorize(client, actor.userId, workspaceId, 'members.manage');
        assertCanManage(actorRole, null, role);
        const user = await client.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
        const userId = user.rows[0]?.id;
        if (!userId) throw notFound('User');
        const inserted = await client.query(
          `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)
           ON CONFLICT DO NOTHING`,
          [workspaceId, userId, role],
        );
        if (inserted.rowCount === 0) throw conflict('ALREADY_MEMBER', 'This user is already a member');
        await recordAudit(client, {
          action: 'member.added',
          workspaceId,
          actorUserId: actor.userId,
          targetType: 'user',
          targetId: userId,
          metadata: { role },
          requestId: actor.requestId,
          ip: actor.ip,
        });
        return { userId, role };
      });
    },

    async changeRole(actor: Actor, workspaceId: string, targetUserId: string, role: WorkspaceRole) {
      return withTransaction(pool, async (client) => {
        const { role: actorRole } = await authorize(client, actor.userId, workspaceId, 'members.manage');
        await lockMembers(client, workspaceId);
        const current = await client.query<{ role: WorkspaceRole }>(
          'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
          [workspaceId, targetUserId],
        );
        const currentRole = current.rows[0]?.role;
        if (!currentRole) throw notFound('Member');
        assertCanManage(actorRole, currentRole, role);
        if (currentRole === 'OWNER' && role !== 'OWNER' && (await ownerCount(client, workspaceId)) <= 1) {
          throw conflict('LAST_OWNER', 'A workspace must keep at least one owner');
        }
        await client.query(
          'UPDATE workspace_members SET role = $3, updated_at = now() WHERE workspace_id = $1 AND user_id = $2',
          [workspaceId, targetUserId, role],
        );
        await recordAudit(client, {
          action: 'member.role_changed',
          workspaceId,
          actorUserId: actor.userId,
          targetType: 'user',
          targetId: targetUserId,
          metadata: { from: currentRole, to: role },
          requestId: actor.requestId,
          ip: actor.ip,
        });
        return { userId: targetUserId, role };
      });
    },

    async removeMember(actor: Actor, workspaceId: string, targetUserId: string) {
      await withTransaction(pool, async (client) => {
        const leavingSelf = targetUserId === actor.userId;
        const { role: actorRole } = await authorize(
          client,
          actor.userId,
          workspaceId,
          leavingSelf ? 'workspace.read' : 'members.manage',
        );
        await lockMembers(client, workspaceId);
        const current = await client.query<{ role: WorkspaceRole }>(
          'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
          [workspaceId, targetUserId],
        );
        const currentRole = current.rows[0]?.role;
        if (!currentRole) throw notFound('Member');
        if (!leavingSelf) assertCanManage(actorRole, currentRole, null);
        if (currentRole === 'OWNER' && (await ownerCount(client, workspaceId)) <= 1) {
          throw conflict('LAST_OWNER', 'A workspace must keep at least one owner');
        }
        await client.query('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [
          workspaceId,
          targetUserId,
        ]);
        await recordAudit(client, {
          action: leavingSelf ? 'member.left' : 'member.removed',
          workspaceId,
          actorUserId: actor.userId,
          targetType: 'user',
          targetId: targetUserId,
          metadata: { role: currentRole },
          requestId: actor.requestId,
          ip: actor.ip,
        });
      });
    },

    async listAudit(actor: Actor, workspaceId: string, limit: number, cursor?: string) {
      await authorize(pool, actor.userId, workspaceId, 'audit.read');
      const before = decodeCursor(cursor, (v): v is string => typeof v === 'string' && /^\d{1,19}$/.test(v));
      const { rows } = await pool.query<{
        id: string;
        action: string;
        actor_user_id: string | null;
        target_type: string | null;
        target_id: string | null;
        metadata: Record<string, unknown>;
        request_id: string | null;
        created_at: Date;
      }>(
        `SELECT id::text, action, actor_user_id, target_type, target_id, metadata, request_id, created_at
           FROM audit_events WHERE workspace_id = $1 ${before ? 'AND id < $3::bigint' : ''}
          ORDER BY id DESC LIMIT $2`,
        before ? [workspaceId, limit + 1, before] : [workspaceId, limit + 1],
      );
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          id: r.id,
          action: r.action,
          actorUserId: r.actor_user_id,
          targetType: r.target_type,
          targetId: r.target_id,
          metadata: r.metadata,
          requestId: r.request_id,
          createdAt: r.created_at.toISOString(),
        })),
        nextCursor: rows.length > limit && last ? encodeCursor(last.id) : null,
      };
    },
  };
}
export type WorkspaceService = ReturnType<typeof createWorkspaceService>;
