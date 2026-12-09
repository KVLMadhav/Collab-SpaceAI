/**
 * Workspace roles and the single permission table used by the backend policy layer.
 * The frontend imports the same table only to decide which controls to show;
 * the backend never trusts that decision.
 */
export const WORKSPACE_ROLES = ['OWNER', 'ADMIN', 'EDITOR', 'COMMENTER', 'VIEWER'] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export const ACTIONS = [
  'workspace.read',
  'workspace.update',
  'members.read',
  'members.manage',
  'audit.read',
  'sheet.read',
  'sheet.create',
  'sheet.update',
  'sheet.archive',
  'sheet.comment',
  'sheet.delete',
] as const;
export type Action = (typeof ACTIONS)[number];

const READ: Action[] = ['workspace.read', 'members.read', 'sheet.read'];
const COMMENT: Action[] = [...READ, 'sheet.comment'];
const EDIT: Action[] = [...COMMENT, 'sheet.create', 'sheet.update', 'sheet.archive'];
// Permanently deleting a sheet (and its history) is limited to workspace managers.
const MANAGE: Action[] = [...EDIT, 'workspace.update', 'members.manage', 'audit.read', 'sheet.delete'];

export const ROLE_PERMISSIONS: Record<WorkspaceRole, ReadonlySet<Action>> = {
  OWNER: new Set(MANAGE),
  ADMIN: new Set(MANAGE),
  EDITOR: new Set(EDIT),
  COMMENTER: new Set(COMMENT),
  VIEWER: new Set(READ),
};

export function can(role: WorkspaceRole, action: Action): boolean {
  return ROLE_PERMISSIONS[role].has(action);
}

/** Higher number = more privilege. Used for "may this actor change that member" rules. */
export const ROLE_RANK: Record<WorkspaceRole, number> = {
  OWNER: 5,
  ADMIN: 4,
  EDITOR: 3,
  COMMENTER: 2,
  VIEWER: 1,
};
