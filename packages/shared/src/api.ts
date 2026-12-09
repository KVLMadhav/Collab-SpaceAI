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

// ---------------------------------------------------------------------------------------------
// Day 2: sheet content, revisions, links
// ---------------------------------------------------------------------------------------------
export const REVISION_REASONS = ['created', 'autosave', 'checkpoint', 'restore', 'duplicate'] as const;
export type RevisionReason = (typeof REVISION_REASONS)[number];
export const revisionLabelSchema = z.string().trim().min(1).max(100);

/**
 * Snapshot policy (first version):
 * - Every save updates the sheet's head content and bumps its `version` (used for conflict checks).
 * - A full immutable revision is written only when:
 *   1. the sheet is created or duplicated,
 *   2. the user asks for a named checkpoint ("Save version"),
 *   3. a revision is restored (plus a seal of unsaved head content first), or
 *   4. a save would overwrite head content that is not in history yet AND either a different person
 *      made it or the latest revision is at least REVISION_AUTOSAVE_INTERVAL_MS old ("autosave").
 * - Revisions are never updated or deleted, except when their sheet is permanently deleted.
 */
export const REVISION_AUTOSAVE_INTERVAL_MS = 10 * 60 * 1000;

const jsonObject = z.record(z.string(), z.unknown());

export const updateSheetContentBody = z.object({
  /** The `version` the client's edit was based on. A stale value gets 409 STALE_VERSION. */
  baseVersion: z.number().int().min(1),
  content: jsonObject,
  /** Also write a named revision of the new content. */
  checkpoint: z.boolean().optional(),
  label: revisionLabelSchema.optional(),
});

export const revisionDto = z.object({
  id: z.string().uuid(),
  number: z.number().int(),
  reason: z.enum(REVISION_REASONS),
  label: z.string().nullable(),
  createdBy: z.string().uuid(),
  createdByName: z.string(),
  createdAt: z.string(),
  schemaVersion: z.number().int(),
  checksum: z.string(),
  byteSize: z.number().int(),
  contentVersion: z.number().int(),
  restoredFromRevisionId: z.string().uuid().nullable(),
});
export type RevisionDto = z.infer<typeof revisionDto>;
export const revisionDetailDto = revisionDto.extend({ content: jsonObject });
export type RevisionDetailDto = z.infer<typeof revisionDetailDto>;

export const sheetContentDto = z.object({
  sheetId: z.string().uuid(),
  type: sheetTypeSchema,
  /** Increments on every saved change. Send it back as `baseVersion`. */
  version: z.number().int(),
  /** Always the current schema version: older stored snapshots are upgraded on read. */
  schemaVersion: z.number().int(),
  storedSchemaVersion: z.number().int(),
  content: jsonObject,
  checksum: z.string(),
  byteSize: z.number().int(),
  updatedBy: z.string().uuid(),
  updatedAt: z.string(),
  latestRevision: revisionDto.nullable(),
  /** True when the head content is identical to the latest revision. */
  headInHistory: z.boolean(),
});
export type SheetContentDto = z.infer<typeof sheetContentDto>;

export const saveSheetContentResponse = sheetContentDto.extend({
  unchanged: z.boolean(),
  /** Revisions written by this request (an autosave seal and/or a checkpoint). */
  revisionsCreated: z.array(revisionDto),
});
export type SaveSheetContentResponse = z.infer<typeof saveSheetContentResponse>;

export const restoreRevisionBody = z.object({ baseVersion: z.number().int().min(1) });
export const listRevisionsQuery = paginationQuery;
export const compareRevisionQuery = z.object({ to: z.union([z.literal('current'), z.string().uuid()]).default('current') });

const collectionDiff = z.object({
  name: z.string(),
  added: z.array(z.string()),
  removed: z.array(z.string()),
  changed: z.array(z.string()),
  reordered: z.boolean(),
});
export const revisionComparisonDto = z.object({
  from: z.object({ revisionId: z.string().uuid(), number: z.number().int(), checksum: z.string(), byteSize: z.number().int() }),
  to: z.object({
    revisionId: z.string().uuid().nullable(),
    number: z.number().int().nullable(),
    label: z.string(),
    checksum: z.string(),
    byteSize: z.number().int(),
  }),
  identical: z.boolean(),
  checksumEqual: z.boolean(),
  byteSizeDelta: z.number().int(),
  collections: z.array(collectionDiff),
  fieldsChanged: z.array(z.string()),
});
export type RevisionComparisonDto = z.infer<typeof revisionComparisonDto>;

export const duplicateSheetBody = z.object({ title: sheetTitleSchema.optional() });

export const linkedSheetDto = z.object({
  id: z.string().uuid(),
  title: z.string(),
  type: sheetTypeSchema,
  status: sheetStatusSchema,
});
export type LinkedSheetDto = z.infer<typeof linkedSheetDto>;
export const sheetLinksDto = z.object({ outgoing: z.array(linkedSheetDto), backlinks: z.array(linkedSheetDto) });
export type SheetLinksDto = z.infer<typeof sheetLinksDto>;

// ---------------------------------------------------------------------------------------------
// Real-time collaboration (Day 3)
// ---------------------------------------------------------------------------------------------
/** "Save version" from the shared document (no baseVersion: the CRDT already merged concurrent edits). */
export const createCheckpointBody = z.object({ label: revisionLabelSchema.optional() }).strict();

/** Who has which sheet open. Display names only: no email addresses. Entries expire without a heartbeat. */
export const presenceEntryDto = z.object({
  userId: z.string().uuid(),
  displayName: z.string(),
  color: z.string(),
  sheetIds: z.array(z.string().uuid()),
});
export type PresenceEntryDto = z.infer<typeof presenceEntryDto>;
export const workspacePresenceDto = z.object({ items: z.array(presenceEntryDto) });
