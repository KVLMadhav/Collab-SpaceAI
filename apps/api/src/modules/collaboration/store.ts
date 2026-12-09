import type pg from 'pg';
import * as Y from 'yjs';
import { CONTENT_SCHEMA_VERSION, docFromContent, upgradeSheetContent, type SheetContent, type SheetType } from '@collab/shared';
import { withTransaction, type Queryable } from '../../db/pool.ts';

/**
 * Durable CRDT state (migration 0003). Functions take a pool or a transaction client and always
 * filter by sheet_id + workspace_id. Authorization happens before any of these are called.
 */

export interface StoredDocument {
  epoch: number;
  schemaVersion: number;
  snapshot: Buffer;
  updates: Array<{ id: string; data: Buffer }>;
  /** True when this call created the document from the head content. */
  created: boolean;
}

/** Build the bytes of a fresh document from validated content. */
export function encodeContent(type: SheetType, content: SheetContent): { snapshot: Uint8Array; stateVector: Uint8Array } {
  const doc = docFromContent(type, content);
  const out = { snapshot: Y.encodeStateAsUpdate(doc), stateVector: Y.encodeStateVector(doc) };
  doc.destroy();
  return out;
}

async function readHead(db: Queryable, workspaceId: string, sheetId: string, type: SheetType): Promise<SheetContent> {
  const { rows } = await db.query<{ content: unknown }>('SELECT content FROM sheet_contents WHERE workspace_id = $1 AND sheet_id = $2', [
    workspaceId,
    sheetId,
  ]);
  if (!rows[0]) throw new Error('sheet has no head content');
  return upgradeSheetContent(type, rows[0].content);
}

/**
 * Load the collaborative document, creating it from the validated head on first use.
 * A document stored with an older content schema version is rebuilt from the (upgraded) head in a
 * new epoch, so clients holding the old layout are told to reset.
 */
export async function loadOrCreate(pool: pg.Pool, workspaceId: string, sheetId: string, type: SheetType): Promise<StoredDocument> {
  return withTransaction(pool, async (client) => {
    let { rows } = await client.query<{ epoch: number; schema_version: number; snapshot: Buffer }>(
      'SELECT epoch, schema_version, snapshot FROM sheet_crdt_documents WHERE workspace_id = $1 AND sheet_id = $2',
      [workspaceId, sheetId],
    );
    let created = false;
    if (!rows[0] || rows[0].schema_version !== CONTENT_SCHEMA_VERSION) {
      const enc = encodeContent(type, await readHead(client, workspaceId, sheetId, type));
      const res = await client.query<{ epoch: number; schema_version: number; snapshot: Buffer }>(
        `INSERT INTO sheet_crdt_documents (sheet_id, workspace_id, epoch, schema_version, snapshot, state_vector)
         VALUES ($1, $2, 1, $3, $4, $5)
         ON CONFLICT (sheet_id) DO UPDATE SET epoch = sheet_crdt_documents.epoch + 1, schema_version = EXCLUDED.schema_version,
              snapshot = EXCLUDED.snapshot, state_vector = EXCLUDED.state_vector, compacted_at = now()
           WHERE sheet_crdt_documents.schema_version <> EXCLUDED.schema_version
         RETURNING epoch, schema_version, snapshot`,
        [sheetId, workspaceId, CONTENT_SCHEMA_VERSION, Buffer.from(enc.snapshot), Buffer.from(enc.stateVector)],
      );
      if (res.rows[0]) {
        created = true;
        rows = res.rows;
        await client.query('DELETE FROM sheet_crdt_updates WHERE sheet_id = $1 AND epoch < $2', [sheetId, res.rows[0].epoch]);
      } else {
        // Another server instance created it first: use theirs.
        rows = (
          await client.query<{ epoch: number; schema_version: number; snapshot: Buffer }>(
            'SELECT epoch, schema_version, snapshot FROM sheet_crdt_documents WHERE workspace_id = $1 AND sheet_id = $2',
            [workspaceId, sheetId],
          )
        ).rows;
      }
    }
    const doc = rows[0]!;
    const updates = await client.query<{ id: string; data: Buffer }>(
      'SELECT id, data FROM sheet_crdt_updates WHERE workspace_id = $1 AND sheet_id = $2 AND epoch = $3 ORDER BY id',
      [workspaceId, sheetId, doc.epoch],
    );
    return { epoch: doc.epoch, schemaVersion: doc.schema_version, snapshot: doc.snapshot, updates: updates.rows, created };
  });
}

/**
 * Append one (merged) update. The row is only written if the document is still in `epoch`; the
 * FOR SHARE lock orders this insert against an epoch reset or a compaction of the same sheet.
 * Returns false when the epoch moved on (the update belongs to a replaced document and is dropped).
 */
export async function appendUpdate(
  db: Queryable,
  workspaceId: string,
  sheetId: string,
  epoch: number,
  data: Uint8Array,
  userId: string | null,
) {
  const { rowCount } = await db.query(
    `INSERT INTO sheet_crdt_updates (sheet_id, workspace_id, epoch, data, created_by)
     SELECT d.sheet_id, d.workspace_id, d.epoch, $4, $5 FROM sheet_crdt_documents d
      WHERE d.workspace_id = $1 AND d.sheet_id = $2 AND d.epoch = $3
      FOR SHARE`,
    [workspaceId, sheetId, epoch, Buffer.from(data), userId],
  );
  return rowCount === 1;
}

/**
 * Compaction: fold the snapshot, every stored update of the epoch, and (optionally) the caller's
 * in-memory state into one garbage-collected snapshot, then delete exactly the rows that were
 * folded in. Rows inserted concurrently are not touched, so nothing is lost.
 */
export async function compact(pool: pg.Pool, workspaceId: string, sheetId: string, epoch: number, extra?: Uint8Array) {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ snapshot: Buffer }>(
      'SELECT snapshot FROM sheet_crdt_documents WHERE workspace_id = $1 AND sheet_id = $2 AND epoch = $3 FOR UPDATE',
      [workspaceId, sheetId, epoch],
    );
    if (!rows[0]) return null;
    const updates = await client.query<{ id: string; data: Buffer }>(
      'SELECT id, data FROM sheet_crdt_updates WHERE sheet_id = $1 AND epoch = $2 ORDER BY id',
      [sheetId, epoch],
    );
    const doc = new Y.Doc();
    Y.applyUpdate(doc, rows[0].snapshot);
    for (const u of updates.rows) Y.applyUpdate(doc, u.data);
    if (extra) Y.applyUpdate(doc, extra);
    const snapshot = Y.encodeStateAsUpdate(doc);
    const sv = Y.encodeStateVector(doc);
    doc.destroy();
    await client.query(
      'UPDATE sheet_crdt_documents SET snapshot = $3, state_vector = $4, compacted_at = now() WHERE workspace_id = $1 AND sheet_id = $2',
      [workspaceId, sheetId, Buffer.from(snapshot), Buffer.from(sv)],
    );
    const ids = updates.rows.map((u) => u.id);
    if (ids.length) await client.query('DELETE FROM sheet_crdt_updates WHERE sheet_id = $1 AND id = ANY($2::bigint[])', [sheetId, ids]);
    return { foldedRows: ids.length, snapshotBytes: snapshot.length };
  });
}

/**
 * Start a new epoch whose document is exactly `content` (used by revision restore, inside the
 * restore transaction). Returns the new epoch, or null if the sheet never had a collaborative
 * document (it will be built from the restored head on first open).
 */
export async function resetEpoch(
  db: Queryable,
  workspaceId: string,
  sheetId: string,
  type: SheetType,
  content: SheetContent,
): Promise<number | null> {
  const enc = encodeContent(type, content);
  const { rows } = await db.query<{ epoch: number }>(
    `UPDATE sheet_crdt_documents SET epoch = epoch + 1, schema_version = $3, snapshot = $4, state_vector = $5, compacted_at = now()
      WHERE workspace_id = $1 AND sheet_id = $2 RETURNING epoch`,
    [workspaceId, sheetId, CONTENT_SCHEMA_VERSION, Buffer.from(enc.snapshot), Buffer.from(enc.stateVector)],
  );
  if (!rows[0]) return null;
  await db.query('DELETE FROM sheet_crdt_updates WHERE sheet_id = $1 AND epoch < $2', [sheetId, rows[0].epoch]);
  return rows[0].epoch;
}

/** Load the persisted document (no creation). Null if the sheet has none yet. */
export async function loadDoc(db: Queryable, workspaceId: string, sheetId: string): Promise<{ doc: Y.Doc; epoch: number } | null> {
  const { rows } = await db.query<{ epoch: number; snapshot: Buffer }>(
    'SELECT epoch, snapshot FROM sheet_crdt_documents WHERE workspace_id = $1 AND sheet_id = $2',
    [workspaceId, sheetId],
  );
  if (!rows[0]) return null;
  const doc = new Y.Doc();
  Y.applyUpdate(doc, rows[0].snapshot);
  const updates = await db.query<{ data: Buffer }>('SELECT data FROM sheet_crdt_updates WHERE sheet_id = $1 AND epoch = $2 ORDER BY id', [
    sheetId,
    rows[0].epoch,
  ]);
  for (const u of updates.rows) Y.applyUpdate(doc, u.data);
  return { doc, epoch: rows[0].epoch };
}
