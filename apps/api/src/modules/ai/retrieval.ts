import { contentTokens, type AiSourceDto, type AiSourceType } from '@collab/shared';
import type { Queryable } from '../../db/pool.ts';
import type { EmbeddingProvider } from './embeddings.ts';

/**
 * Permission-filtered hybrid retrieval.
 *
 * Every candidate query has the authorization in its WHERE clause, evaluated at query time:
 *   - the chunk's workspace is the requested workspace,
 *   - the requesting user (from the verified session, never from input) is CURRENTLY a member,
 *   - the sheet still exists and is ACTIVE (archived and deleted sheets never match).
 * The caller also runs authorize() first (404 for outsiders). The double check means a removal that
 * commits between the two still filters everything out, and nothing unauthorized is ever loaded
 * into memory, let alone sent to a model.
 *
 * Ranking (documented in docs/day-5-report.md):
 *   1. keyword candidates: PostgreSQL full text (english), OR of the query's content words,
 *      ranked by ts_rank_cd; top KEYWORD_K.
 *   2. vector candidates: dot product of unit vectors (= cosine) for chunks of the SAME embedding
 *      model, similarity >= MIN_VECTOR_SIM; top VECTOR_K.
 *   3. Reciprocal Rank Fusion: score = Σ 1 / (RRF_K + rank) over the lists a chunk appears in.
 *   4. at most `limit` results (≤ 12), at most PER_SHEET_MAX from one sheet.
 */
export const KEYWORD_K = 30;
export const VECTOR_K = 30;
export const RRF_K = 60;
export const MIN_VECTOR_SIM = 0.2;
export const PER_SHEET_MAX = 4;
export const RANKING_DESCRIPTION = `RRF(k=${RRF_K}) over full-text top ${KEYWORD_K} and vector top ${VECTOR_K} (cosine >= ${MIN_VECTOR_SIM}); max ${PER_SHEET_MAX} per sheet`;

export interface Candidate extends Omit<AiSourceDto, 'ref'> {
  body: string;
}

interface ChunkRow {
  id: string;
  sheet_id: string;
  sheet_title: string;
  source_type: AiSourceType;
  item_id: string | null;
  label: string;
  body: string;
  content_version: number;
  revision_id: string | null;
  item_updated_at: Date;
  current_version: number;
}

const AUTH_FILTER = `c.workspace_id = $1
  AND s.status = 'ACTIVE'
  AND EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = $1 AND m.user_id = $2)`;

const CHUNK_COLUMNS = `c.id, c.sheet_id, s.title AS sheet_title, c.source_type, c.item_id, c.label, c.body, c.content_version,
  c.revision_id, c.item_updated_at, sc.version AS current_version`;
const FROM = `ai_chunks c
  JOIN sheets s ON s.workspace_id = c.workspace_id AND s.id = c.sheet_id
  JOIN sheet_contents sc ON sc.workspace_id = c.workspace_id AND sc.sheet_id = c.sheet_id`;

export function sourceLink(workspaceId: string, row: { sheet_id: string; source_type: AiSourceType; item_id: string | null }) {
  const base = `/w/${workspaceId}/s/${row.sheet_id}`;
  if (!row.item_id) return base;
  return row.source_type === 'comment_thread' ? `${base}?thread=${row.item_id}` : `${base}?item=${row.item_id}`;
}

function toCandidate(workspaceId: string, r: ChunkRow, score?: number): Candidate {
  return {
    chunkId: r.id,
    sheetId: r.sheet_id,
    sheetTitle: r.sheet_title,
    sourceType: r.source_type,
    itemId: r.item_id,
    label: r.label,
    excerpt: r.body.length > 280 ? `${r.body.slice(0, 279)}…` : r.body,
    body: r.body,
    link: sourceLink(workspaceId, r),
    contentVersion: r.content_version,
    revisionId: r.revision_id,
    freshness: r.content_version === r.current_version ? 'live' : 'older_version',
    itemUpdatedAt: r.item_updated_at.toISOString(),
    ...(score !== undefined ? { score: Math.round(score * 10_000) / 10_000 } : {}),
  };
}

export async function hybridSearch(
  db: Queryable,
  embedder: EmbeddingProvider,
  p: { workspaceId: string; userId: string; query: string; limit: number; sourceTypes?: AiSourceType[] },
  signal?: AbortSignal,
): Promise<Candidate[]> {
  const typeFilter = 'AND ($4::text[] IS NULL OR c.source_type = ANY($4::text[]))';
  const types = p.sourceTypes?.length ? p.sourceTypes : null;
  const tokens = [...new Set(contentTokens(p.query))].slice(0, 30).filter((t) => /^[\p{L}\p{N}]+$/u.test(t));
  const ranks = new Map<string, number>();
  const add = (ids: string[]) => ids.forEach((id, i) => ranks.set(id, (ranks.get(id) ?? 0) + 1 / (RRF_K + i + 1)));

  if (tokens.length) {
    // Tokens are letters/digits only, so the tsquery text cannot carry operators.
    const { rows } = await db.query<{ id: string }>(
      `SELECT c.id FROM ${FROM}, to_tsquery('english', $3) q
        WHERE ${AUTH_FILTER} AND c.tsv @@ q ${typeFilter}
        ORDER BY ts_rank_cd(c.tsv, q) DESC, c.id LIMIT ${KEYWORD_K}`,
      [p.workspaceId, p.userId, tokens.join(' | '), types],
    );
    add(rows.map((r) => r.id));
  }
  const [vec] = await embedder.embed([p.query], signal);
  if (vec) {
    const { rows } = await db.query<{ id: string; sim: number }>(
      `SELECT * FROM (
         SELECT c.id, (SELECT coalesce(sum(a * b), 0) FROM unnest(c.embedding, $3::real[]) AS t(a, b))::float8 AS sim
           FROM ${FROM}
          WHERE ${AUTH_FILTER} AND c.embedding_model = $5 ${typeFilter}) x
        WHERE sim >= ${MIN_VECTOR_SIM} ORDER BY sim DESC, id LIMIT ${VECTOR_K}`,
      [p.workspaceId, p.userId, vec, types, embedder.model],
    );
    add(rows.map((r) => r.id));
  }
  if (!ranks.size) return [];
  const ordered = [...ranks.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const rows = await loadChunks(
    db,
    p.workspaceId,
    p.userId,
    ordered.map(([id]) => id),
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const perSheet = new Map<string, number>();
  const out: Candidate[] = [];
  for (const [id, score] of ordered) {
    const r = byId.get(id);
    if (!r) continue;
    const n = perSheet.get(r.sheet_id) ?? 0;
    if (n >= PER_SHEET_MAX) continue;
    perSheet.set(r.sheet_id, n + 1);
    out.push(toCandidate(p.workspaceId, r, score));
    if (out.length >= p.limit) break;
  }
  return out;
}

/** Load chunks by id with the same authorization filter (used again just before building a response). */
export async function loadChunks(db: Queryable, workspaceId: string, userId: string, ids: string[]): Promise<ChunkRow[]> {
  if (!ids.length) return [];
  const { rows } = await db.query<ChunkRow>(`SELECT ${CHUNK_COLUMNS} FROM ${FROM} WHERE ${AUTH_FILTER} AND c.id = ANY($3::uuid[])`, [
    workspaceId,
    userId,
    ids,
  ]);
  return rows;
}

/** Authorized chunks by filter, newest first (summaries and decision scans that are not query-driven). */
export async function listChunks(
  db: Queryable,
  p: { workspaceId: string; userId: string; sourceTypes?: AiSourceType[]; bodyPattern?: string; perSheet: number; limit: number },
): Promise<Candidate[]> {
  const { rows } = await db.query<ChunkRow>(
    `SELECT * FROM (
       SELECT ${CHUNK_COLUMNS}, c.ordinal, row_number() OVER (PARTITION BY c.sheet_id ORDER BY c.item_updated_at DESC, c.ordinal) AS rn
         FROM ${FROM}
        WHERE ${AUTH_FILTER}
          AND ($3::text[] IS NULL OR c.source_type = ANY($3::text[]))
          AND ($4::text IS NULL OR c.body ~* $4)) x
      WHERE rn <= $5 ORDER BY item_updated_at DESC, id LIMIT $6`,
    [p.workspaceId, p.userId, p.sourceTypes ?? null, p.bodyPattern ?? null, p.perSheet, p.limit],
  );
  return rows.map((r) => toCandidate(p.workspaceId, r));
}
