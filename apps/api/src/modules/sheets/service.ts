import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { SHEET_CONTENT_REGISTRY, parseSheetContent, type SheetDto, type SheetType } from '@collab/shared';
import { withTransaction } from '../../db/pool.ts';
import { conflict, notFound } from '../../lib/errors.ts';
import { decodeCursor, encodeCursor } from '../../lib/pagination.ts';
import { recordAudit } from '../audit/service.ts';
import { authorize } from '../workspace/policy.ts';
import type { Actor } from '../workspace/service.ts';

interface SheetRow {
  id: string;
  workspace_id: string;
  type: SheetType;
  title: string;
  position: number;
  status: 'ACTIVE' | 'ARCHIVED';
  created_by: string;
  last_edited_by: string;
  current_version_id: string | null;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

const COLUMNS = `id, workspace_id, type, title, position, status, created_by, last_edited_by,
                 current_version_id, created_at, updated_at, archived_at`;

const toSheet = (r: SheetRow): SheetDto => ({
  id: r.id,
  workspaceId: r.workspace_id,
  type: r.type,
  title: r.title,
  position: r.position,
  status: r.status,
  createdBy: r.created_by,
  lastEditedBy: r.last_edited_by,
  currentVersionId: r.current_version_id,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
  archivedAt: r.archived_at ? r.archived_at.toISOString() : null,
});

/**
 * Ordering strategy: every sheet in a workspace (active or archived) owns a unique integer
 * position, enforced by a database constraint. New sheets go to max+1. A move re-assigns the
 * set of positions already held by active sheets, so archived sheets keep their slot and a
 * restored sheet returns to where it was. The workspace row is locked during writes so two
 * concurrent creates or moves cannot pick the same position.
 */
export function createSheetService(pool: pg.Pool) {
  /** Always scoped by workspace: a sheet ID from another workspace is "not found". */
  async function load(db: pg.Pool | pg.PoolClient, workspaceId: string, sheetId: string, lock = false) {
    const { rows } = await db.query<SheetRow>(
      `SELECT ${COLUMNS} FROM sheets WHERE workspace_id = $1 AND id = $2 ${lock ? 'FOR UPDATE' : ''}`,
      [workspaceId, sheetId],
    );
    if (!rows[0]) throw notFound('Sheet');
    return rows[0];
  }

  async function lockWorkspace(client: pg.PoolClient, workspaceId: string) {
    await client.query('SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
  }

  function audit(client: pg.PoolClient, actor: Actor, workspaceId: string, action: string, sheetId: string, metadata = {}) {
    return recordAudit(client, {
      action,
      workspaceId,
      actorUserId: actor.userId,
      targetType: 'sheet',
      targetId: sheetId,
      metadata,
      requestId: actor.requestId,
      ip: actor.ip,
    });
  }

  return {
    async list(actor: Actor, workspaceId: string, status: 'ACTIVE' | 'ARCHIVED', limit: number, cursor?: string) {
      await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      const after = decodeCursor(cursor, (v): v is number => Number.isInteger(v) && (v as number) >= 0);
      const { rows } = await pool.query<SheetRow>(
        `SELECT ${COLUMNS} FROM sheets
          WHERE workspace_id = $1 AND status = $2 ${after !== undefined ? 'AND position > $4' : ''}
          ORDER BY position, id LIMIT $3`,
        after !== undefined ? [workspaceId, status, limit + 1, after] : [workspaceId, status, limit + 1],
      );
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return { items: page.map(toSheet), nextCursor: rows.length > limit && last ? encodeCursor(last.position) : null };
    },

    async get(actor: Actor, workspaceId: string, sheetId: string) {
      await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      return toSheet(await load(pool, workspaceId, sheetId));
    },

    async create(actor: Actor, workspaceId: string, type: SheetType, title: string) {
      return withTransaction(pool, async (client) => {
        await authorize(client, actor.userId, workspaceId, 'sheet.create');
        await lockWorkspace(client, workspaceId);
        const sheetId = randomUUID();
        const versionId = randomUUID();
        const content = parseSheetContent(type, SHEET_CONTENT_REGISTRY[type].empty()) as { schemaVersion: number };
        const { rows } = await client.query<SheetRow>(
          `INSERT INTO sheets (id, workspace_id, type, title, position, created_by, last_edited_by, current_version_id)
           VALUES ($1, $2, $3, $4,
                   (SELECT coalesce(max(position), -1) + 1 FROM sheets WHERE workspace_id = $2),
                   $5, $5, $6)
           RETURNING ${COLUMNS}`,
          [sheetId, workspaceId, type, title, actor.userId, versionId],
        );
        await client.query(
          `INSERT INTO sheet_versions (id, sheet_id, version, schema_version, content, created_by)
           VALUES ($1, $2, 1, $3, $4, $5)`,
          [versionId, sheetId, content.schemaVersion, JSON.stringify(content), actor.userId],
        );
        await audit(client, actor, workspaceId, 'sheet.created', sheetId, { type, title });
        return toSheet(rows[0]!);
      });
    },

    async rename(actor: Actor, workspaceId: string, sheetId: string, title: string) {
      return withTransaction(pool, async (client) => {
        await authorize(client, actor.userId, workspaceId, 'sheet.update');
        const sheet = await load(client, workspaceId, sheetId, true);
        if (sheet.status === 'ARCHIVED') throw conflict('SHEET_ARCHIVED', 'Restore the sheet before renaming it');
        const { rows } = await client.query<SheetRow>(
          `UPDATE sheets SET title = $3, last_edited_by = $4, updated_at = now()
            WHERE workspace_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
          [workspaceId, sheetId, title, actor.userId],
        );
        await audit(client, actor, workspaceId, 'sheet.renamed', sheetId, { from: sheet.title, to: title });
        return toSheet(rows[0]!);
      });
    },

    /** Move a sheet to `index` among ACTIVE sheets (clamped to the end). */
    async move(actor: Actor, workspaceId: string, sheetId: string, index: number) {
      return withTransaction(pool, async (client) => {
        await authorize(client, actor.userId, workspaceId, 'sheet.update');
        await lockWorkspace(client, workspaceId);
        const sheet = await load(client, workspaceId, sheetId);
        if (sheet.status === 'ARCHIVED') throw conflict('SHEET_ARCHIVED', 'Restore the sheet before moving it');
        const { rows: active } = await client.query<{ id: string; position: number }>(
          `SELECT id, position FROM sheets WHERE workspace_id = $1 AND status = 'ACTIVE' ORDER BY position, id`,
          [workspaceId],
        );
        const slots = active.map((s) => s.position);
        const order = active.map((s) => s.id).filter((id) => id !== sheetId);
        const target = Math.min(index, order.length);
        order.splice(target, 0, sheetId);
        await client.query('SET CONSTRAINTS sheets_workspace_position_key DEFERRED');
        for (let i = 0; i < order.length; i++) {
          if (active.find((s) => s.id === order[i])!.position !== slots[i]) {
            await client.query('UPDATE sheets SET position = $3 WHERE workspace_id = $1 AND id = $2', [
              workspaceId,
              order[i],
              slots[i],
            ]);
          }
        }
        const { rows } = await client.query<SheetRow>(
          `UPDATE sheets SET last_edited_by = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
          [workspaceId, sheetId, actor.userId],
        );
        await audit(client, actor, workspaceId, 'sheet.moved', sheetId, { index: target });
        return toSheet(rows[0]!);
      });
    },

    async setArchived(actor: Actor, workspaceId: string, sheetId: string, archived: boolean) {
      return withTransaction(pool, async (client) => {
        await authorize(client, actor.userId, workspaceId, 'sheet.archive');
        const sheet = await load(client, workspaceId, sheetId, true);
        if ((sheet.status === 'ARCHIVED') === archived) {
          throw conflict(archived ? 'ALREADY_ARCHIVED' : 'NOT_ARCHIVED', archived ? 'Sheet is already archived' : 'Sheet is not archived');
        }
        const { rows } = await client.query<SheetRow>(
          `UPDATE sheets
              SET status = $3::sheet_status,
                  archived_at = CASE WHEN $3::sheet_status = 'ARCHIVED' THEN now() ELSE NULL END,
                  last_edited_by = $4, updated_at = now()
            WHERE workspace_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
          [workspaceId, sheetId, archived ? 'ARCHIVED' : 'ACTIVE', actor.userId],
        );
        await audit(client, actor, workspaceId, archived ? 'sheet.archived' : 'sheet.restored', sheetId);
        return toSheet(rows[0]!);
      });
    },
  };
}
export type SheetService = ReturnType<typeof createSheetService>;
