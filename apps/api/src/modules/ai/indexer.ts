import type { Metrics } from '../../lib/metrics.ts';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { anchorFromStored, describeAnchor, upgradeSheetContent, type AnchorKind, type SheetType } from '@collab/shared';
import type { Queryable } from '../../db/pool.ts';
import { chunkSheet, renderMentions, type ThreadInput } from './chunker.ts';
import type { EmbeddingProvider } from './embeddings.ts';

/**
 * Background indexer. Idempotent by design: a sheet is (re)indexed when the FINGERPRINT of what
 * retrieval should see (head checksum, title, discussion state, embedding model) differs from the
 * stored one. Running it twice, on two instances, or after a crash converges to the same index:
 *
 * - candidates are found by comparing fingerprints, so a committed change is picked up on the next
 *   poll (no hook can be missed, including live-editing snapshots and restores);
 * - each sheet is rebuilt inside ONE transaction (delete its chunks, insert the new ones, store the
 *   fingerprint), guarded by a per-sheet advisory lock so two workers never interleave;
 * - deleted sheets disappear through ON DELETE CASCADE; archived sheets stay indexed but are filtered
 *   out at query time (so un-archiving needs no re-index).
 *
 * Only counts, ids and durations are logged, never content.
 */
export const FINGERPRINT_SQL = `md5(concat_ws('|', sc.checksum, s.title, $1::text,
  (SELECT count(*)::text || ':' || count(t.resolved_at)::text || ':' ||
          coalesce(max(greatest(t.updated_at, t.resolved_at, c.created_at, c.edited_at, c.deleted_at))::text, '-')
     FROM comment_threads t LEFT JOIN comments c ON c.thread_id = t.id
    WHERE t.workspace_id = s.workspace_id AND t.sheet_id = s.id),
  (SELECT count(*)::text FROM comments c2 JOIN comment_threads t2 ON t2.id = c2.thread_id
    WHERE t2.workspace_id = s.workspace_id AND t2.sheet_id = s.id AND c2.deleted_at IS NULL)))`;

export interface IndexerLog {
  info?: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
}

export interface IndexRunResult {
  indexed: number;
  skipped: number;
  failed: number;
  chunks: number;
}

export class AiIndexer {
  readonly id = `indexer-${randomUUID().slice(0, 8)}`;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = false;
  private kicked = false;
  /** sheetId -> earliest time to retry after a failure (in-memory backoff). */
  private backoff = new Map<string, { until: number; failures: number }>();
  /** Day 7: index results (Prometheus); set by the app. */
  metrics: Pick<Metrics, 'indexRuns'> | null = null;

  constructor(
    private pool: pg.Pool,
    private embedder: EmbeddingProvider,
    private log: IndexerLog = { warn: () => {} },
    private batchSize = 20,
  ) {}

  start(pollMs: number) {
    this.stopped = false;
    const loop = async () => {
      if (this.stopped) return;
      await this.runOnce().catch((err) => this.log.warn({ err: (err as Error).name }, 'ai indexer run failed'));
      if (!this.stopped) this.timer = setTimeout(loop, this.kicked ? 0 : pollMs);
      this.kicked = false;
    };
    this.timer = setTimeout(loop, 0);
  }

  /** Ask for an earlier run (after a write). */
  kick() {
    this.kicked = true;
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => {});
  }

  /** Sheets whose stored fingerprint differs from their current one. Optional workspace filter for tests and status. */
  async staleSheets(db: Queryable, limit: number, workspaceId?: string): Promise<Array<{ id: string; workspace_id: string; fp: string }>> {
    const { rows } = await db.query<{ id: string; workspace_id: string; fp: string }>(
      `SELECT * FROM (
         SELECT s.id, s.workspace_id, ${FINGERPRINT_SQL} AS fp, st.fingerprint AS old
           FROM sheets s JOIN sheet_contents sc ON sc.workspace_id = s.workspace_id AND sc.sheet_id = s.id
           LEFT JOIN ai_index_state st ON st.sheet_id = s.id
          WHERE ($3::uuid IS NULL OR s.workspace_id = $3)) x
        WHERE old IS DISTINCT FROM fp
        ORDER BY id LIMIT $2`,
      [this.embedder.model, limit, workspaceId ?? null],
    );
    return rows;
  }

  /** Day 7: sheets whose index is behind their content (index lag), counted up to `cap`. */
  async staleCount(cap = 1000): Promise<number> {
    return (await this.staleSheets(this.pool, cap)).length;
  }

  async runOnce(opts: { workspaceId?: string } = {}): Promise<IndexRunResult> {
    const run = this.doRun(opts);
    this.running = run;
    try {
      return await run;
    } finally {
      if (this.running === run) this.running = null;
    }
  }

  private async doRun(opts: { workspaceId?: string }): Promise<IndexRunResult> {
    const result: IndexRunResult = { indexed: 0, skipped: 0, failed: 0, chunks: 0 };
    const started = Date.now();
    const stale = await this.staleSheets(this.pool, this.batchSize, opts.workspaceId);
    for (const s of stale) {
      if (this.stopped) break;
      const b = this.backoff.get(s.id);
      if (b && b.until > Date.now()) {
        result.skipped++;
        continue;
      }
      try {
        const n = await this.indexSheet(s.workspace_id, s.id);
        if (n === null) result.skipped++;
        else {
          this.metrics?.indexRuns.inc({ result: 'indexed' });
          result.indexed++;
          result.chunks += n;
          this.backoff.delete(s.id);
        }
      } catch (err) {
        result.failed++;
        this.metrics?.indexRuns.inc({ result: 'failed' });
        const failures = (b?.failures ?? 0) + 1;
        this.backoff.set(s.id, { failures, until: Date.now() + Math.min(300_000, 1000 * 2 ** failures) });
        // Error class/code only: messages from providers or SQL could quote content.
        this.log.warn({ sheetId: s.id, err: (err as { code?: string }).code ?? (err as Error).name, failures }, 'ai index sheet failed');
      }
    }
    if (result.indexed || result.failed)
      this.log.info?.({ ...result, ms: Date.now() - started, model: this.embedder.model }, 'ai index run');
    return result;
  }

  /** Rebuild one sheet's chunks. Returns the chunk count, or null when another worker holds the sheet. */
  async indexSheet(workspaceId: string, sheetId: string): Promise<number | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const { rows: lock } = await client.query<{ ok: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('ai-index:' || $1, 0)) AS ok",
        [sheetId],
      );
      if (!lock[0]?.ok) {
        await client.query('ROLLBACK');
        return null;
      }
      const { rows } = await client.query<{
        type: SheetType;
        title: string;
        updated_at: Date;
        content: unknown;
        version: number;
        fp: string;
      }>(
        `SELECT s.type, s.title, s.updated_at, sc.content, sc.version, ${FINGERPRINT_SQL} AS fp
           FROM sheets s JOIN sheet_contents sc ON sc.workspace_id = s.workspace_id AND sc.sheet_id = s.id
          WHERE s.workspace_id = $2 AND s.id = $3`,
        [this.embedder.model, workspaceId, sheetId],
      );
      const sheet = rows[0];
      if (!sheet) {
        await client.query('ROLLBACK');
        return 0; // deleted meanwhile: cascade already removed its chunks
      }
      const content = upgradeSheetContent(sheet.type, sheet.content);
      const { rows: memberRows } = await client.query<{ id: string; display_name: string }>(
        `SELECT u.id, u.display_name FROM users u WHERE u.id IN (
           SELECT user_id FROM workspace_members WHERE workspace_id = $1
           UNION SELECT author_id FROM comments WHERE workspace_id = $1 AND author_id IS NOT NULL)`,
        [workspaceId],
      );
      const names = new Map(memberRows.map((r) => [r.id, r.display_name]));
      const threads = await this.loadThreads(client, workspaceId, sheetId, sheet.type, content, names);
      const chunks = chunkSheet({ type: sheet.type, updatedAt: sheet.updated_at }, content, names, threads);
      const vectors = await this.embedder.embed(chunks.map((c) => `${sheet.title}\n${c.label}\n${c.body}`));
      const { rows: rev } = await client.query<{ id: string }>(
        'SELECT id FROM sheet_versions WHERE sheet_id = $1 AND content_version = $2 ORDER BY version DESC LIMIT 1',
        [sheetId, sheet.version],
      );
      await client.query('DELETE FROM ai_chunks WHERE workspace_id = $1 AND sheet_id = $2', [workspaceId, sheetId]);
      if (chunks.length) {
        await client.query(
          `INSERT INTO ai_chunks (workspace_id, sheet_id, source_type, item_id, ordinal, sheet_title, label, body, content_version, revision_id, item_updated_at, embedding_model, embedding)
           SELECT $1, $2, x.source_type, x.item_id, x.ordinal, $3, x.label, x.body, $4, $5, x.item_updated_at, $6, x.embedding
             FROM jsonb_to_recordset($7::jsonb) AS x(source_type text, item_id text, ordinal int, label text, body text, item_updated_at timestamptz, embedding real[])`,
          [
            workspaceId,
            sheetId,
            sheet.title,
            sheet.version,
            rev[0]?.id ?? null,
            this.embedder.model,
            JSON.stringify(
              chunks.map((c, i) => ({
                source_type: c.sourceType,
                item_id: c.itemId,
                ordinal: c.ordinal,
                label: c.label,
                body: c.body,
                item_updated_at: c.itemUpdatedAt.toISOString(),
                embedding: vectors[i],
              })),
            ),
          ],
        );
      }
      await client.query(
        `INSERT INTO ai_index_state (sheet_id, workspace_id, fingerprint, content_version, chunk_count, embedding_model, indexed_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (sheet_id) DO UPDATE SET fingerprint = EXCLUDED.fingerprint, content_version = EXCLUDED.content_version,
           chunk_count = EXCLUDED.chunk_count, embedding_model = EXCLUDED.embedding_model, indexed_at = now()`,
        [sheetId, workspaceId, sheet.fp, sheet.version, chunks.length, this.embedder.model],
      );
      await client.query('COMMIT');
      return chunks.length;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async loadThreads(
    db: Queryable,
    workspaceId: string,
    sheetId: string,
    type: SheetType,
    content: ReturnType<typeof upgradeSheetContent>,
    names: Map<string, string>,
  ): Promise<ThreadInput[]> {
    const { rows } = await db.query<{
      id: string;
      anchor_kind: AnchorKind;
      anchor_id: string | null;
      anchor_quote: string;
      resolved_at: Date | null;
      updated_at: Date;
      comments: Array<{ author_id: string | null; body: string; created_at: string }> | null;
    }>(
      `SELECT t.id, t.anchor_kind, t.anchor_id, t.anchor_quote, t.resolved_at, t.updated_at,
              (SELECT json_agg(json_build_object('author_id', c.author_id, 'body', c.body, 'created_at', c.created_at) ORDER BY c.created_at, c.id)
                 FROM comments c WHERE c.thread_id = t.id AND c.workspace_id = t.workspace_id AND c.deleted_at IS NULL) AS comments
         FROM comment_threads t WHERE t.workspace_id = $1 AND t.sheet_id = $2 ORDER BY t.created_at, t.id LIMIT 200`,
      [workspaceId, sheetId],
    );
    return rows.map((r) => {
      const anchor = anchorFromStored(r.anchor_kind, r.anchor_id);
      const now = describeAnchor(type, content, anchor);
      return {
        id: r.id,
        anchorLabel: now?.label ?? 'a deleted item',
        anchorQuote: now?.quote || r.anchor_quote,
        resolved: !!r.resolved_at,
        updatedAt: r.updated_at,
        comments: (r.comments ?? []).map((c) => ({
          authorName: (c.author_id && names.get(c.author_id)) || 'Former member',
          body: renderMentions(c.body, names),
          createdAt: new Date(c.created_at),
        })),
      };
    });
  }
}
