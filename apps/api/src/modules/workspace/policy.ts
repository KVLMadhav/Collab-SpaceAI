import { can, type Action, type WorkspaceRole } from '@collab/shared';
import type { Queryable } from '../../db/pool.ts';
import { forbidden, notFound } from '../../lib/errors.ts';

/**
 * The single authorization entry point for anything inside a workspace.
 *
 * - Not a member (or the workspace does not exist): 404 with the same message, so a guessed
 *   workspace ID reveals nothing.
 * - Member without the permission: 403 (they already know the workspace exists).
 *
 * The role is read from the database on every call, so a role change or removal
 * applies to the very next request.
 */
export async function authorize(
  db: Queryable,
  userId: string,
  workspaceId: string,
  action: Action,
): Promise<{ role: WorkspaceRole }> {
  const { rows } = await db.query<{ role: WorkspaceRole }>(
    'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
    [workspaceId, userId],
  );
  const role = rows[0]?.role;
  if (!role) throw notFound('Workspace');
  if (!can(role, action)) throw forbidden();
  return { role };
}
