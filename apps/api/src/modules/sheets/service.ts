import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  CONTENT_SCHEMA_VERSION,
  SHEET_CONTENT_REGISTRY,
  collectSheetRefs,
  parseSheetContent,
  upgradeSheetContent,
  type SheetType,
} from '@collab/shared';
import { withTransaction } from '../../db/pool.ts';
import { conflict } from '../../lib/errors.ts';
import { decodeCursor, encodeCursor } from '../../lib/pagination.ts';
import { recordAudit } from '../audit/service.ts';
import { authorize } from '../workspace/policy.ts';
import type { Actor } from '../workspace/service.ts';
import { insertRevision, syncLinks } from './content-service.ts';
import { COLUMNS, loadSheetRow, toSheet, type SheetRow } from './rows.ts';

export type { SheetRow } from './rows.ts';

/**
 * Ordering strategy: every sheet in a workspace (active or archived) owns a unique integer
 * position, enforced by a database constraint. New sheets go to max+1. A move re-assigns the
 * set of positions already held by active sheets, so archived sheets keep their slot and a
 * restored sheet returns to where it was. The workspace row is locked during writes so two
 * concurrent creates, duplicates or moves cannot pick the same position.
 */
export function createSheetService(pool: pg.Pool) {
  const load = loadSheetRow;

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

  /** Put `sheetId` at `index` among ACTIVE sheets (clamped). Caller holds the workspace lock. */
  async function reposition(client: pg.PoolClient, workspaceId: string, sheetId: string, index: number) {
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
        await client.query('UPDATE sheets SET position = $3 WHERE workspace_id = $1 AND id = $2', [workspaceId, order[i], slots[i]]);
      }
    }
    return target;
  }

  /** Insert sheet metadata, head content (version 1) and revision 1 in the caller's transaction. */
  async function insertSheet(
    client: pg.PoolClient,
    actor: Actor,
    workspaceId: string,
    type: SheetType,
    title: string,
    content: unknown,
    reason: 'created' | 'duplicate',
  ) {
    const sheetId = randomUUID();
    await client.query(
      `INSERT INTO sheets (id, workspace_id, type, title, position, created_by, last_edited_by)
       VALUES ($1, $2, $3, $4, (SELECT coalesce(max(position), -1) + 1 FROM sheets WHERE workspace_id = $2), $5, $5)`,
      [sheetId, workspaceId, type, title, actor.userId],
    );
    await client.query(
      `INSERT INTO sheet_contents (sheet_id, workspace_id, version, schema_version, content, updated_by)
       VALUES ($1, $2, 1, $3, $4, $5)`,
      [sheetId, workspaceId, CONTENT_SCHEMA_VERSION, JSON.stringify(content), actor.userId],
    );
    await insertRevision(client, {
      sheetId,
      content,
      schemaVersion: CONTENT_SCHEMA_VERSION,
      createdBy: actor.userId,
      reason,
      contentVersion: 1,
    });
    return sheetId;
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
        const content = parseSheetContent(type, SHEET_CONTENT_REGISTRY[type].empty());
        const sheetId = await insertSheet(client, actor, workspaceId, type, title, content, 'created');
        await audit(client, actor, workspaceId, 'sheet.created', sheetId, { type, title });
        return toSheet(await load(client, workspaceId, sheetId));
      });
    },

    /**
     * Copy the source's current content into a new sheet placed directly after it. Item IDs are kept
     * (they only need to be unique inside one sheet), so the copy is deterministic. History is not copied.
     */
    async duplicate(actor: Actor, workspaceId: string, sheetId: string, title?: string) {
      return withTransaction(pool, async (client) => {
        await authorize(client, actor.userId, workspaceId, 'sheet.create');
        await lockWorkspace(client, workspaceId);
        const source = await load(client, workspaceId, sheetId);
        if (source.status === 'ARCHIVED') throw conflict('SHEET_ARCHIVED', 'Restore the sheet before duplicating it');
        const { rows: head } = await client.query<{ content: unknown }>(
          'SELECT content FROM sheet_contents WHERE workspace_id = $1 AND sheet_id = $2',
          [workspaceId, sheetId],
        );
        const content = upgradeSheetContent(source.type, head[0]!.content);
        const newTitle = title ?? `Copy of ${source.title}`.slice(0, 200);
        const copyId = await insertSheet(client, actor, workspaceId, source.type, newTitle, content, 'duplicate');
        await syncLinks(client, actor, workspaceId, copyId, collectSheetRefs(source.type, content));
        const { rows: idx } = await client.query<{ n: string }>(
          `SELECT count(*) AS n FROM sheets WHERE workspace_id = $1 AND status = 'ACTIVE' AND position <= $2`,
          [workspaceId, source.position],
        );
        await reposition(client, workspaceId, copyId, Number(idx[0]!.n));
        await audit(client, actor, workspaceId, 'sheet.duplicated', copyId, { sourceSheetId: sheetId, title: newTitle });
        return toSheet(await load(client, workspaceId, copyId));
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
        const target = await reposition(client, workspaceId, sheetId, index);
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

    /**
     * Permanent delete. Rules: OWNER/ADMIN only (`sheet.delete`), and only for an ARCHIVED sheet, so
     * deleting always takes two deliberate steps. Content, revisions and links go with it; the audit
     * event (which has no foreign key to the sheet) stays.
     */
    async remove(actor: Actor, workspaceId: string, sheetId: string) {
      await withTransaction(pool, async (client) => {
        await authorize(client, actor.userId, workspaceId, 'sheet.delete');
        await lockWorkspace(client, workspaceId);
        const sheet = await load(client, workspaceId, sheetId, true);
        if (sheet.status !== 'ARCHIVED') throw conflict('SHEET_NOT_ARCHIVED', 'Archive the sheet before deleting it permanently');
        const { rows } = await client.query<{ n: string }>('SELECT count(*) AS n FROM sheet_versions WHERE sheet_id = $1', [sheetId]);
        await client.query('DELETE FROM sheets WHERE workspace_id = $1 AND id = $2', [workspaceId, sheetId]);
        await audit(client, actor, workspaceId, 'sheet.deleted', sheetId, {
          title: sheet.title,
          type: sheet.type,
          revisionCount: Number(rows[0]!.n),
        });
      });
    },
  };
}
export type SheetService = ReturnType<typeof createSheetService>;
