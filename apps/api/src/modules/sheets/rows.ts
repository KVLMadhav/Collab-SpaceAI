import type { SheetDto, SheetType } from '@collab/shared';
import type { Queryable } from '../../db/pool.ts';
import { notFound } from '../../lib/errors.ts';

export interface SheetRow {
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

export const COLUMNS = `id, workspace_id, type, title, position, status, created_by, last_edited_by,
                 current_version_id, created_at, updated_at, archived_at`;

export const toSheet = (r: SheetRow): SheetDto => ({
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

/** Always scoped by workspace: a sheet ID from another workspace is "not found". */
export async function loadSheetRow(db: Queryable, workspaceId: string, sheetId: string, lock = false): Promise<SheetRow> {
  const { rows } = await db.query<SheetRow>(
    `SELECT ${COLUMNS} FROM sheets WHERE workspace_id = $1 AND id = $2 ${lock ? 'FOR UPDATE' : ''}`,
    [workspaceId, sheetId],
  );
  if (!rows[0]) throw notFound('Sheet');
  return rows[0];
}
