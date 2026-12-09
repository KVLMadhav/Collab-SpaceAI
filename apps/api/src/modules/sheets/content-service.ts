import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  CONTENT_SCHEMA_VERSION,
  MAX_CONTENT_BYTES,
  SHEET_CONTENT_REGISTRY,
  collectAssigneeIds,
  collectSheetRefs,
  contentByteSize,
  diffContent,
  upgradeSheetContent,
  normalizeSpans,
  type LinkedSheetDto,
  type NoteContent,
  type RichTextContent,
  type TaskBoardContent,
  type RevisionComparisonDto,
  type RevisionDetailDto,
  type RevisionDto,
  type RevisionReason,
  type SaveSheetContentResponse,
  type SheetContent,
  type SheetContentDto,
  type SheetType,
} from '@collab/shared';
import { withTransaction, type Queryable } from '../../db/pool.ts';
import { badRequest, conflict, notFound, payloadTooLarge } from '../../lib/errors.ts';
import { decodeCursor, encodeCursor } from '../../lib/pagination.ts';
import { recordAudit } from '../audit/service.ts';
import { authorize } from '../workspace/policy.ts';
import type { Actor } from '../workspace/service.ts';
import { loadSheetRow, type SheetRow } from './rows.ts';
import { resetEpoch } from '../collaboration/store.ts';
import { enqueue, noKick, type OutboxKicker } from '../notification/outbox.ts';

/**
 * Day 4: task assignment history and notifications, hooked into the ONE shared write path (REST
 * saves, live-editing snapshots, restores). Assignees live in the task board content; here we diff
 * old and new assignees per task, append history rows and, in the same transaction, outbox events
 * for new assignments. A retried save with the same content has no diff, so it adds nothing.
 *
 * Live edits reach this point with the head snapshot (up to COLLAB_SNAPSHOT_MAX_WAIT_MS later),
 * credited to the last person who edited in that window.
 */
export async function recordAssignments(
  db: Queryable,
  actor: Actor,
  workspaceId: string,
  sheetId: string,
  type: SheetType,
  before: SheetContent,
  after: SheetContent,
  contentVersion: number,
  source: 'live' | 'rest' | 'restore',
): Promise<number> {
  if (type !== 'TASK_BOARD') return 0;
  const prev = new Map((before as TaskBoardContent).tasks.map((t) => [t.id, new Set(t.assigneeIds)]));
  const next = new Map((after as TaskBoardContent).tasks.map((t) => [t.id, t]));
  let events = 0;
  const add = async (taskId: string, userId: string, action: 'assigned' | 'unassigned', title: string) => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO task_assignment_events (workspace_id, sheet_id, task_id, user_id, action, actor_id, source, content_version)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8 WHERE EXISTS (SELECT 1 FROM users WHERE id = $4) RETURNING id::text`,
      [workspaceId, sheetId, taskId, userId, action, actor.userId, source, contentVersion],
    );
    if (!rows[0]) return;
    events++;
    if (action === 'assigned' && source !== 'restore' && userId !== actor.userId) {
      await enqueue(db, `task.assigned:${rows[0].id}`, {
        type: 'task.assigned',
        workspaceId,
        payload: { sheetId, taskId, taskTitle: title, userId, actorId: actor.userId, assignmentEventId: rows[0].id },
      });
    }
  };
  for (const [taskId, task] of next) {
    const old = prev.get(taskId) ?? new Set<string>();
    for (const u of task.assigneeIds) if (!old.has(u)) await add(taskId, u, 'assigned', task.title);
    for (const u of old) if (!task.assigneeIds.includes(u)) await add(taskId, u, 'unassigned', task.title);
  }
  // A deleted task unassigns everyone on it.
  for (const [taskId, old] of prev) {
    if (next.has(taskId)) continue;
    for (const u of old) await add(taskId, u, 'unassigned', '');
  }
  return events;
}

/**
 * Hooks into the real-time layer, set once the collaboration hub exists. They run AFTER the
 * transaction committed, so live rooms never see a change that was rolled back.
 */
export interface CollabHooks {
  /** A REST save changed the head: merge it into the live document. */
  afterRestSave(workspaceId: string, sheetId: string, type: SheetType, content: SheetContent, actor: Actor): Promise<void>;
  /** A restore started a new epoch: replace live documents and reset connected clients. */
  afterEpochReset(workspaceId: string, sheetId: string, epoch: number): Promise<void>;
  /** Persist anything this instance still holds in memory for the sheet (before a restore seals the head). */
  flush(workspaceId: string, sheetId: string): Promise<void>;
}

interface HeadRow {
  sheet_id: string;
  version: number;
  schema_version: number;
  content: unknown;
  checksum: string;
  byte_size: number;
  updated_by: string;
  updated_at: Date;
}

interface RevisionRow {
  id: string;
  version: number;
  reason: RevisionReason;
  label: string | null;
  created_by: string;
  created_by_name: string;
  created_at: Date;
  schema_version: number;
  checksum: string;
  byte_size: number;
  content_version: number;
  restored_from_id: string | null;
  age_ms: number;
  content?: unknown;
}

const REVISION_COLUMNS = `v.id, v.version, v.reason, v.label, v.created_by, u.display_name AS created_by_name, v.created_at,
  v.schema_version, v.checksum, v.byte_size, v.content_version, v.restored_from_id,
  (extract(epoch FROM (now() - v.created_at)) * 1000)::float8 AS age_ms`;

const toRevision = (r: RevisionRow): RevisionDto => ({
  id: r.id,
  number: r.version,
  reason: r.reason,
  label: r.label,
  createdBy: r.created_by,
  createdByName: r.created_by_name,
  createdAt: r.created_at.toISOString(),
  schemaVersion: r.schema_version,
  checksum: r.checksum,
  byteSize: r.byte_size,
  contentVersion: r.content_version,
  restoredFromRevisionId: r.restored_from_id,
});

async function loadHead(db: Queryable, workspaceId: string, sheetId: string, lock = false): Promise<HeadRow> {
  const { rows } = await db.query<HeadRow>(
    `SELECT sheet_id, version, schema_version, content, checksum, byte_size, updated_by, updated_at
       FROM sheet_contents WHERE workspace_id = $1 AND sheet_id = $2 ${lock ? 'FOR UPDATE' : ''}`,
    [workspaceId, sheetId],
  );
  if (!rows[0]) throw notFound('Sheet');
  return rows[0];
}

async function latestRevision(db: Queryable, sheetId: string): Promise<RevisionRow | null> {
  const { rows } = await db.query<RevisionRow>(
    `SELECT ${REVISION_COLUMNS} FROM sheet_versions v JOIN users u ON u.id = v.created_by
      WHERE v.sheet_id = $1 ORDER BY v.version DESC LIMIT 1`,
    [sheetId],
  );
  return rows[0] ?? null;
}

/** Load one revision; the sheet has already been checked to belong to the workspace. */
async function loadRevision(db: Queryable, sheetId: string, revisionId: string): Promise<RevisionRow & { content: unknown }> {
  const { rows } = await db.query<RevisionRow & { content: unknown }>(
    `SELECT ${REVISION_COLUMNS}, v.content FROM sheet_versions v JOIN users u ON u.id = v.created_by
      WHERE v.sheet_id = $1 AND v.id = $2`,
    [sheetId, revisionId],
  );
  if (!rows[0]) throw notFound('Revision');
  return rows[0];
}

export interface NewRevision {
  sheetId: string;
  content: unknown;
  schemaVersion: number;
  createdBy: string;
  reason: RevisionReason;
  contentVersion: number;
  label?: string | null;
  restoredFromId?: string | null;
}

/**
 * Append an immutable revision and point the sheet at it. Callers hold the sheet row lock, so
 * the next revision number cannot be taken twice (the UNIQUE (sheet_id, version) is the backstop).
 */
export async function insertRevision(db: Queryable, r: NewRevision): Promise<RevisionDto> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO sheet_versions (id, sheet_id, version, schema_version, content, created_by, reason, label, content_version, restored_from_id)
     VALUES ($1, $2, (SELECT coalesce(max(version), 0) + 1 FROM sheet_versions WHERE sheet_id = $2), $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      r.sheetId,
      r.schemaVersion,
      JSON.stringify(r.content),
      r.createdBy,
      r.reason,
      r.label ?? null,
      r.contentVersion,
      r.restoredFromId ?? null,
    ],
  );
  await db.query('UPDATE sheets SET current_version_id = $2 WHERE id = $1', [r.sheetId, id]);
  const { rows } = await db.query<RevisionRow>(
    `SELECT ${REVISION_COLUMNS} FROM sheet_versions v JOIN users u ON u.id = v.created_by WHERE v.id = $1`,
    [id],
  );
  return toRevision(rows[0]!);
}

/**
 * Replace the sheet's outgoing links with the sheet references found in its content.
 * Only targets in the SAME workspace are inserted (and the composite foreign keys enforce it again).
 */
export async function syncLinks(db: Queryable, actor: Actor, workspaceId: string, sheetId: string, refs: string[]) {
  await db.query('DELETE FROM sheet_links WHERE workspace_id = $1 AND source_sheet_id = $2', [workspaceId, sheetId]);
  if (refs.length === 0) return;
  await db.query(
    `INSERT INTO sheet_links (workspace_id, source_sheet_id, target_sheet_id, created_by)
     SELECT $1, $2, s.id, $3 FROM sheets s WHERE s.workspace_id = $1 AND s.id = ANY($4::uuid[]) AND s.id <> $2`,
    [workspaceId, sheetId, actor.userId, refs],
  );
}

export function createSheetContentService(pool: pg.Pool, opts: { autosaveIntervalMs: number }) {
  let kicker: OutboxKicker = noKick;
  let assigned = false;
  /** After a write committed: let the outbox worker deliver new assignment events soon. */
  const afterWrite = () => {
    if (!assigned) return;
    assigned = false;
    kicker.kick();
  };
  function audit(db: Queryable, actor: Actor, workspaceId: string, action: string, sheetId: string, metadata = {}) {
    return recordAudit(db, {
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

  function toContent(sheet: SheetRow, head: HeadRow, latest: RevisionRow | null): SheetContentDto {
    return {
      sheetId: sheet.id,
      type: sheet.type,
      version: head.version,
      schemaVersion: CONTENT_SCHEMA_VERSION,
      storedSchemaVersion: head.schema_version,
      content: upgradeSheetContent(sheet.type, head.content) as unknown as Record<string, unknown>,
      checksum: head.checksum,
      byteSize: head.byte_size,
      updatedBy: head.updated_by,
      updatedAt: head.updated_at.toISOString(),
      latestRevision: latest ? toRevision(latest) : null,
      headInHistory: !!latest && latest.content_version === head.version && latest.checksum === head.checksum,
    };
  }

  /** Validate shape, size and references. Returns the parsed content. */
  async function validate(
    db: Queryable,
    workspaceId: string,
    sheet: SheetRow,
    previous: SheetContent,
    raw: unknown,
  ): Promise<SheetContent> {
    const bytes = contentByteSize(raw);
    if (bytes > MAX_CONTENT_BYTES) {
      throw payloadTooLarge('CONTENT_TOO_LARGE', `Sheet content is ${bytes} bytes; the limit is ${MAX_CONTENT_BYTES} bytes`, {
        limitBytes: MAX_CONTENT_BYTES,
        actualBytes: bytes,
      });
    }
    const parsed = SHEET_CONTENT_REGISTRY[sheet.type].schema.safeParse(raw);
    if (!parsed.success) {
      throw badRequest(
        'INVALID_CONTENT',
        `Content is not valid for a ${sheet.type} sheet (schema version ${CONTENT_SCHEMA_VERSION})`,
        parsed.error.issues.slice(0, 20).map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }
    const content = parsed.data as SheetContent;

    // References that were already present are tolerated even if their target was deleted since.
    // New references must point at a sheet in this workspace. Unknown and other-workspace IDs get
    // the same answer, so the response does not reveal that a sheet exists elsewhere.
    const refs = collectSheetRefs(sheet.type, content);
    if (refs.includes(sheet.id)) throw badRequest('INVALID_SHEET_REFERENCE', 'A sheet cannot link to itself');
    const before = new Set(collectSheetRefs(sheet.type, previous));
    const added = refs.filter((r) => !before.has(r));
    if (added.length) {
      const { rows } = await db.query<{ id: string }>('SELECT id FROM sheets WHERE workspace_id = $1 AND id = ANY($2::uuid[])', [
        workspaceId,
        added,
      ]);
      const found = new Set(rows.map((r) => r.id));
      const missing = added.filter((r) => !found.has(r));
      if (missing.length) {
        throw badRequest('INVALID_SHEET_REFERENCE', 'Links must point to sheets in this workspace', { sheetIds: missing });
      }
    }

    const assignees = collectAssigneeIds(sheet.type, content);
    const prevAssignees = new Set(collectAssigneeIds(sheet.type, previous));
    const newAssignees = assignees.filter((a) => !prevAssignees.has(a));
    if (newAssignees.length) {
      const { rows } = await db.query<{ user_id: string }>(
        'SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND user_id = ANY($2::uuid[])',
        [workspaceId, newAssignees],
      );
      const found = new Set(rows.map((r) => r.user_id));
      const missing = newAssignees.filter((a) => !found.has(a));
      if (missing.length) {
        throw badRequest('INVALID_ASSIGNEE', 'Tasks can only be assigned to members of this workspace', { userIds: missing });
      }
    }
    return content;
  }

  /**
   * Snapshot rule: before head content that is not in history yet gets overwritten, seal it into an
   * "autosave" revision when someone else wrote it or the latest revision is old enough.
   */
  async function maybeSealHead(db: Queryable, actor: Actor, head: HeadRow, latest: RevisionRow | null, force: boolean) {
    const inHistory = !!latest && latest.content_version === head.version;
    if (inHistory) return null;
    const stale = !latest || latest.age_ms >= opts.autosaveIntervalMs;
    if (!force && head.updated_by === actor.userId && !stale) return null;
    return insertRevision(db, {
      sheetId: head.sheet_id,
      content: head.content,
      schemaVersion: head.schema_version,
      createdBy: head.updated_by,
      reason: 'autosave',
      contentVersion: head.version,
    });
  }

  async function writeHead(db: Queryable, actor: Actor, workspaceId: string, sheetId: string, content: SheetContent) {
    const { rows } = await db.query<HeadRow>(
      `UPDATE sheet_contents SET version = version + 1, schema_version = $3, content = $4, updated_by = $5, updated_at = now()
        WHERE workspace_id = $1 AND sheet_id = $2
        RETURNING sheet_id, version, schema_version, content, checksum, byte_size, updated_by, updated_at`,
      [workspaceId, sheetId, CONTENT_SCHEMA_VERSION, JSON.stringify(content), actor.userId],
    );
    await db.query('UPDATE sheets SET last_edited_by = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2', [
      workspaceId,
      sheetId,
      actor.userId,
    ]);
    return rows[0]!;
  }

  function staleCheck(head: HeadRow, baseVersion: number) {
    if (head.version !== baseVersion) {
      throw conflict('STALE_VERSION', 'This sheet changed since you loaded it. Reload to see the latest version.', {
        currentVersion: head.version,
        baseVersion,
      });
    }
  }

  async function lockActiveSheet(client: pg.PoolClient, workspaceId: string, sheetId: string, verb: string) {
    const sheet = await loadSheetRow(client, workspaceId, sheetId, true);
    if (sheet.status === 'ARCHIVED') throw conflict('SHEET_ARCHIVED', `Restore the sheet before ${verb} it`);
    return sheet;
  }

  let hooks: CollabHooks | null = null;

  /** Remove references the server would reject, so CRDT content can always be persisted. */
  async function dropInvalidRefs(db: Queryable, workspaceId: string, sheet: SheetRow, previous: SheetContent, content: SheetContent) {
    const before = new Set(collectSheetRefs(sheet.type, previous));
    const added = collectSheetRefs(sheet.type, content).filter((r) => !before.has(r));
    let okRefs = new Set<string>();
    if (added.length) {
      const { rows } = await db.query<{ id: string }>(
        'SELECT id FROM sheets WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND id <> $3',
        [workspaceId, added, sheet.id],
      );
      okRefs = new Set(rows.map((r) => r.id));
    }
    const refOk = (id: string) => (before.has(id) && id !== sheet.id) || okRefs.has(id);
    const prevAssignees = new Set(collectAssigneeIds(sheet.type, previous));
    const newAssignees = collectAssigneeIds(sheet.type, content).filter((a) => !prevAssignees.has(a));
    let okAssignees = new Set<string>();
    if (newAssignees.length) {
      const { rows } = await db.query<{ user_id: string }>(
        'SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND user_id = ANY($2::uuid[])',
        [workspaceId, newAssignees],
      );
      okAssignees = new Set(rows.map((r) => r.user_id));
    }
    const assigneeOk = (id: string) => prevAssignees.has(id) || okAssignees.has(id);
    if (sheet.type === 'RICH_TEXT') {
      const c = content as RichTextContent;
      return {
        ...c,
        blocks: c.blocks.map((b) =>
          'spans' in b
            ? {
                ...b,
                spans: normalizeSpans(
                  b.spans.map((sp) =>
                    sp.link?.kind === 'sheet' && !refOk(sp.link.sheetId) ? { text: sp.text, ...(sp.marks ? { marks: sp.marks } : {}) } : sp,
                  ),
                ),
              }
            : b,
        ),
      } as SheetContent;
    }
    if (sheet.type === 'NOTE') {
      const c = content as NoteContent;
      return { ...c, links: c.links.filter(refOk) };
    }
    if (sheet.type === 'TASK_BOARD') {
      const c = content as TaskBoardContent;
      return { ...c, tasks: c.tasks.map((t) => ({ ...t, assigneeIds: t.assigneeIds.filter(assigneeOk) })) };
    }
    return content;
  }

  /** Shared write path for REST saves and CRDT snapshots. Caller holds the sheet row lock. */
  async function writeContent(
    client: pg.PoolClient,
    actor: Actor,
    workspaceId: string,
    sheet: SheetRow,
    head: HeadRow,
    content: SheetContent,
    opts: { checkpoint?: boolean; label?: string | null; source: 'live' | 'rest' },
  ) {
    const sheetId = sheet.id;
    const before = upgradeSheetContent(sheet.type, head.content);
    const { rows } = await client.query<{ checksum: string }>('SELECT content_checksum($1::jsonb) AS checksum', [JSON.stringify(content)]);
    const unchanged = rows[0]!.checksum === head.checksum && head.schema_version === CONTENT_SCHEMA_VERSION;
    let latest = await latestRevision(client, sheetId);
    const created: RevisionDto[] = [];
    if (!unchanged) {
      const sealed = await maybeSealHead(client, actor, head, latest, false);
      if (sealed) created.push(sealed);
      head = await writeHead(client, actor, workspaceId, sheetId, content);
      await syncLinks(client, actor, workspaceId, sheetId, collectSheetRefs(sheet.type, content));
      if (await recordAssignments(client, actor, workspaceId, sheetId, sheet.type, before, content, head.version, opts.source))
        assigned = true;
    }
    if (opts.checkpoint) {
      created.push(
        await insertRevision(client, {
          sheetId,
          content,
          schemaVersion: CONTENT_SCHEMA_VERSION,
          createdBy: actor.userId,
          reason: 'checkpoint',
          contentVersion: head.version,
          label: opts.label ?? null,
        }),
      );
      await audit(client, actor, workspaceId, 'sheet.checkpoint_created', sheetId, {
        contentVersion: head.version,
        label: opts.label ?? null,
      });
    }
    if (created.length) latest = await latestRevision(client, sheetId);
    return { ...toContent(sheet, head, latest), unchanged: unchanged && !opts.checkpoint, revisionsCreated: created };
  }

  return {
    setCollabHooks(h: CollabHooks) {
      hooks = h;
    },

    setOutboxKicker(k: OutboxKicker) {
      kicker = k;
    },

    /**
     * Write content materialized from the shared CRDT document to the head (and optionally a named
     * checkpoint revision). Same snapshot rules, validation and links as a REST save, without a
     * baseVersion: the CRDT already merged every concurrent edit. References the server would refuse
     * are dropped (their text stays). Returns null for archived sheets (they are read-only).
     */
    async writeFromCollaboration(
      actor: Actor,
      workspaceId: string,
      sheetId: string,
      raw: SheetContent,
      opts: { checkpoint?: boolean; label?: string | null } = {},
    ): Promise<SaveSheetContentResponse | null> {
      return withTransaction(pool, async (client) => {
        const sheet = await loadSheetRow(client, workspaceId, sheetId, true);
        if (sheet.status === 'ARCHIVED') {
          if (opts.checkpoint) throw conflict('SHEET_ARCHIVED', 'Restore the sheet before saving a version of it');
          return null;
        }
        const head = await loadHead(client, workspaceId, sheetId);
        const previous = upgradeSheetContent(sheet.type, head.content);
        const cleaned = await dropInvalidRefs(client, workspaceId, sheet, previous, raw);
        const content = await validate(client, workspaceId, sheet, previous, cleaned);
        return writeContent(client, actor, workspaceId, sheet, head, content, { ...opts, source: 'live' });
      }).finally(() => afterWrite());
    },

    async get(actor: Actor, workspaceId: string, sheetId: string): Promise<SheetContentDto> {
      await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      const sheet = await loadSheetRow(pool, workspaceId, sheetId);
      const head = await loadHead(pool, workspaceId, sheetId);
      return toContent(sheet, head, await latestRevision(pool, sheetId));
    },

    async save(
      actor: Actor,
      workspaceId: string,
      sheetId: string,
      body: { baseVersion: number; content: unknown; checkpoint?: boolean; label?: string },
    ): Promise<SaveSheetContentResponse> {
      return withTransaction(pool, async (client) => {
        await authorize(client, actor.userId, workspaceId, 'sheet.update');
        // The sheet row lock serialises saves, restores, archive and delete for this sheet.
        const sheet = await lockActiveSheet(client, workspaceId, sheetId, 'editing');
        const head = await loadHead(client, workspaceId, sheetId);
        staleCheck(head, body.baseVersion);
        const previous = upgradeSheetContent(sheet.type, head.content);
        const content = await validate(client, workspaceId, sheet, previous, body.content);
        const res = await writeContent(client, actor, workspaceId, sheet, head, content, {
          checkpoint: body.checkpoint,
          label: body.label ?? null,
          source: 'rest',
        });
        return { res, type: sheet.type, content };
      }).then(async ({ res, type, content }) => {
        afterWrite();
        if (!res.unchanged) await hooks?.afterRestSave(workspaceId, sheetId, type, content, actor).catch(() => {});
        return res;
      });
    },

    async listRevisions(actor: Actor, workspaceId: string, sheetId: string, limit: number, cursor?: string) {
      await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      await loadSheetRow(pool, workspaceId, sheetId);
      const before = decodeCursor(cursor, (v): v is number => Number.isInteger(v) && (v as number) > 0);
      const { rows } = await pool.query<RevisionRow>(
        `SELECT ${REVISION_COLUMNS} FROM sheet_versions v JOIN users u ON u.id = v.created_by
          WHERE v.sheet_id = $1 ${before !== undefined ? 'AND v.version < $3' : ''}
          ORDER BY v.version DESC LIMIT $2`,
        before !== undefined ? [sheetId, limit + 1, before] : [sheetId, limit + 1],
      );
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return { items: page.map(toRevision), nextCursor: rows.length > limit && last ? encodeCursor(last.version) : null };
    },

    async getRevision(actor: Actor, workspaceId: string, sheetId: string, revisionId: string): Promise<RevisionDetailDto> {
      await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      const sheet = await loadSheetRow(pool, workspaceId, sheetId);
      const rev = await loadRevision(pool, sheetId, revisionId);
      return { ...toRevision(rev), content: upgradeSheetContent(sheet.type, rev.content) as unknown as Record<string, unknown> };
    },

    async compare(actor: Actor, workspaceId: string, sheetId: string, revisionId: string, to: string): Promise<RevisionComparisonDto> {
      await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      const sheet = await loadSheetRow(pool, workspaceId, sheetId);
      const from = await loadRevision(pool, sheetId, revisionId);
      let target: { revisionId: string | null; number: number | null; label: string; checksum: string; byteSize: number; content: unknown };
      if (to === 'current') {
        const head = await loadHead(pool, workspaceId, sheetId);
        target = {
          revisionId: null,
          number: null,
          label: `Current (edit ${head.version})`,
          checksum: head.checksum,
          byteSize: head.byte_size,
          content: head.content,
        };
      } else {
        const r = await loadRevision(pool, sheetId, to);
        target = {
          revisionId: r.id,
          number: r.version,
          label: `Revision ${r.version}`,
          checksum: r.checksum,
          byteSize: r.byte_size,
          content: r.content,
        };
      }
      const type: SheetType = sheet.type;
      const diff = diffContent(type, upgradeSheetContent(type, from.content), upgradeSheetContent(type, target.content));
      return {
        from: { revisionId: from.id, number: from.version, checksum: from.checksum, byteSize: from.byte_size },
        to: {
          revisionId: target.revisionId,
          number: target.number,
          label: target.label,
          checksum: target.checksum,
          byteSize: target.byteSize,
        },
        identical: diff.identical,
        checksumEqual: from.checksum === target.checksum,
        byteSizeDelta: target.byteSize - from.byte_size,
        collections: diff.collections,
        fieldsChanged: diff.fieldsChanged,
      };
    },

    /** Restore = write the old content as a NEW head version and a NEW revision. History is never rewritten. */
    async restore(
      actor: Actor,
      workspaceId: string,
      sheetId: string,
      revisionId: string,
      baseVersion: number,
    ): Promise<SaveSheetContentResponse> {
      await authorize(pool, actor.userId, workspaceId, 'sheet.update');
      // Persist live edits held in memory first, so sealing the head below includes them.
      await hooks?.flush(workspaceId, sheetId).catch(() => {});
      let newEpoch: number | null = null;
      const result = await withTransaction(pool, async (client) => {
        await authorize(client, actor.userId, workspaceId, 'sheet.update');
        const sheet = await lockActiveSheet(client, workspaceId, sheetId, 'restoring a revision of');
        const rev = await loadRevision(client, sheetId, revisionId);
        let head = await loadHead(client, workspaceId, sheetId);
        staleCheck(head, baseVersion);
        const content = upgradeSheetContent(sheet.type, rev.content);
        const before = upgradeSheetContent(sheet.type, head.content);
        const created: RevisionDto[] = [];
        // Never lose head content that is not in history: always seal it first.
        const sealed = await maybeSealHead(client, actor, head, await latestRevision(client, sheetId), true);
        if (sealed) created.push(sealed);
        head = await writeHead(client, actor, workspaceId, sheetId, content);
        await syncLinks(client, actor, workspaceId, sheetId, collectSheetRefs(sheet.type, content));
        const restored = await insertRevision(client, {
          sheetId,
          content,
          schemaVersion: CONTENT_SCHEMA_VERSION,
          createdBy: actor.userId,
          reason: 'restore',
          contentVersion: head.version,
          restoredFromId: rev.id,
        });
        created.push(restored);
        await recordAssignments(client, actor, workspaceId, sheetId, sheet.type, before, content, head.version, 'restore');
        await enqueue(client, `sheet.restored:${restored.id}`, {
          type: 'sheet.restored',
          workspaceId,
          payload: {
            sheetId,
            actorId: actor.userId,
            revisionId: restored.id,
            restoredRevisionNumber: rev.version,
            newRevisionNumber: restored.number,
          },
        });
        await audit(client, actor, workspaceId, 'sheet.revision_restored', sheetId, {
          restoredRevisionId: rev.id,
          restoredRevisionNumber: rev.version,
          newRevisionNumber: restored.number,
          contentVersion: head.version,
        });
        // New collaboration epoch: the live document becomes exactly the restored content, and
        // updates from the old epoch (for example an offline client) can no longer be applied.
        newEpoch = await resetEpoch(client, workspaceId, sheetId, sheet.type, content);
        return { ...toContent(sheet, head, await latestRevision(client, sheetId)), unchanged: false, revisionsCreated: created };
      });
      kicker.kick();
      if (newEpoch !== null) await hooks?.afterEpochReset(workspaceId, sheetId, newEpoch).catch(() => {});
      return result;
    },

    async links(actor: Actor, workspaceId: string, sheetId: string): Promise<{ outgoing: LinkedSheetDto[]; backlinks: LinkedSheetDto[] }> {
      await authorize(pool, actor.userId, workspaceId, 'sheet.read');
      await loadSheetRow(pool, workspaceId, sheetId);
      // Every member with sheet.read may see every sheet in the workspace (no per-sheet ACLs yet),
      // so filtering by workspace_id is the visibility check for each linked sheet.
      const q = (join: 'target_sheet_id' | 'source_sheet_id', where: 'source_sheet_id' | 'target_sheet_id') =>
        pool.query<LinkedSheetDto>(
          `SELECT s.id, s.title, s.type, s.status FROM sheet_links l
             JOIN sheets s ON s.workspace_id = l.workspace_id AND s.id = l.${join}
            WHERE l.workspace_id = $1 AND l.${where} = $2
            ORDER BY s.status, s.position, s.id LIMIT 500`,
          [workspaceId, sheetId],
        );
      const [out, back] = await Promise.all([q('target_sheet_id', 'source_sheet_id'), q('source_sheet_id', 'target_sheet_id')]);
      return { outgoing: out.rows, backlinks: back.rows };
    },
  };
}
export type SheetContentService = ReturnType<typeof createSheetContentService>;
