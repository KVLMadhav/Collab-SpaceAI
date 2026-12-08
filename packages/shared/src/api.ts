import { z } from 'zod';
import { WORKSPACE_ROLES } from './roles.ts';
import { SHEET_TYPES } from './sheet-content.ts';

/** Request/response contracts shared by the API and the web client. */

export const emailSchema = z.string().trim().toLowerCase().email().max(254);
// 12+ chars; length matters more than composition rules (NIST SP 800-63B).
export const passwordSchema = z.string().min(12, 'Password must be at least 12 characters').max(256);
export const displayNameSchema = z.string().trim().min(1).max(100);

export const signupBody = z.object({ email: emailSchema, password: passwordSchema, displayName: displayNameSchema });
export const loginBody = z.object({ email: emailSchema, password: z.string().min(1).max(256) });

export const userDto = z.object({ id: z.string().uuid(), email: z.string(), displayName: z.string() });
export type UserDto = z.infer<typeof userDto>;

export const workspaceRoleSchema = z.enum(WORKSPACE_ROLES);
export const sheetTypeSchema = z.enum(SHEET_TYPES);
export const sheetStatusSchema = z.enum(['ACTIVE', 'ARCHIVED']);

export const workspaceNameSchema = z.string().trim().min(1).max(120);
export const createWorkspaceBody = z.object({ name: workspaceNameSchema });
export const updateWorkspaceBody = z.object({ name: workspaceNameSchema });

export const workspaceDto = z.object({
  id: z.string().uuid(),
  name: z.string(),
  role: workspaceRoleSchema,
  memberCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkspaceDto = z.infer<typeof workspaceDto>;

export const memberDto = z.object({
  userId: z.string().uuid(),
  email: z.string(),
  displayName: z.string(),
  role: workspaceRoleSchema,
  joinedAt: z.string(),
});
export type MemberDto = z.infer<typeof memberDto>;

export const addMemberBody = z.object({ email: emailSchema, role: workspaceRoleSchema });
export const updateMemberBody = z.object({ role: workspaceRoleSchema });

export const sheetTitleSchema = z.string().trim().min(1).max(200);
export const createSheetBody = z.object({ type: sheetTypeSchema, title: sheetTitleSchema });
export const renameSheetBody = z.object({ title: sheetTitleSchema });
/** Move a sheet to a zero-based index among the workspace's ACTIVE sheets. */
export const moveSheetBody = z.object({ index: z.number().int().min(0).max(100_000) });

export const sheetDto = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  type: sheetTypeSchema,
  title: z.string(),
  position: z.number().int(),
  status: sheetStatusSchema,
  createdBy: z.string().uuid(),
  lastEditedBy: z.string().uuid(),
  currentVersionId: z.string().uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
});
export type SheetDto = z.infer<typeof sheetDto>;

export const PAGE_LIMIT_MAX = 100;
export const PAGE_LIMIT_DEFAULT = 50;
export const paginationQuery = z.object({
  limit: z.coerce.number().int().min(1).max(PAGE_LIMIT_MAX).default(PAGE_LIMIT_DEFAULT),
  cursor: z.string().max(200).optional(),
});

export const listSheetsQuery = paginationQuery.extend({ status: sheetStatusSchema.default('ACTIVE') });

export function pageOf<T extends z.ZodTypeAny>(item: T) {
  return z.object({ items: z.array(item), nextCursor: z.string().nullable() });
}

export const auditEventDto = z.object({
  id: z.string(),
  action: z.string(),
  actorUserId: z.string().uuid().nullable(),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  requestId: z.string().nullable(),
  createdAt: z.string(),
});

/** Every API error uses this JSON shape. */
export const errorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ErrorBody = z.infer<typeof errorBody>;
