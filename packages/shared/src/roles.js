/**
 * Workspace roles and the single permission table used by the backend policy layer.
 * The frontend imports the same table only to decide which controls to show;
 * the backend never trusts that decision.
 */
export const WORKSPACE_ROLES = ['OWNER', 'ADMIN', 'EDITOR', 'COMMENTER', 'VIEWER'];

export const ACTIONS = [
  'workspace.read',
  'workspace.update',
  'workspace.export',
  'members.read',
  'members.manage',
  'audit.read',
  'sheet.read',
  'sheet.create',
  'sheet.update',
  'sheet.archive',
  'sheet.comment',
  'sheet.delete',
];

const READ = ['workspace.read', 'members.read', 'sheet.read'];
const COMMENT = [...READ, 'sheet.comment'];
const EDIT = [...COMMENT, 'sheet.create', 'sheet.update', 'sheet.archive'];
// An export holds every member's email and all content, and deleting a sheet removes its history: both are limited to workspace managers.
const MANAGE = [...EDIT, 'workspace.update', 'members.manage', 'audit.read', 'sheet.delete', 'workspace.export'];

export const ROLE_PERMISSIONS = {
  OWNER: new Set(MANAGE),
  ADMIN: new Set(MANAGE),
  EDITOR: new Set(EDIT),
  COMMENTER: new Set(COMMENT),
  VIEWER: new Set(READ),
};

export function can(role, action) {
  return ROLE_PERMISSIONS[role].has(action);
}

/** Higher number = more privilege. Used for "may this actor change that member" rules. */
export const ROLE_RANK = {
  OWNER: 5,
  ADMIN: 4,
  EDITOR: 3,
  COMMENTER: 2,
  VIEWER: 1,
};
