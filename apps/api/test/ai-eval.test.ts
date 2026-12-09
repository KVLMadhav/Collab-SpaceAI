import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import pg from 'pg';
import { claimSupported } from '@collab/shared';
import { createTestApp, signup, TEST_JWT_SECRET, type TestCtx } from './helpers.ts';
import { TEST_DATABASE_URL } from './env.ts';
import { DAY4_TEST_ENV, clearRateLimits } from './day4-helpers.ts';
import { EVAL_CASES, FIXTURE_VERSION, seedAiWorkspace } from './ai-fixtures.ts';
import { FakeChatProvider } from '../src/modules/ai/chat.ts';
import { FakeEmbeddingProvider } from '../src/modules/ai/embeddings.ts';

/**
 * Day 5 evaluation (versioned: EVAL_CASES in ai-fixtures.ts, fixture day5-fixture-v1).
 * Provider: FAKE (deterministic hashing embeddings + extractive fake model). The numbers measure
 * this pipeline with these fakes only; local-model and live-provider runs are separate and were
 * NOT run here. Set AI_EVAL_OUT=<file> to write the result JSON.
 *
 * Definitions
 * - retrieval hit@5: share of cases with expected sources where at least one expected source is in
 *   the top 5 search results.
 * - answer source hit: share of those cases whose answer cites at least one expected source.
 * - citation validity: share of all citations in all answers whose chunk exists, belongs to an
 *   ACTIVE sheet of the asked workspace, the asker is a current member, and the claim passes the
 *   lexical support check against the chunk text.
 * - refusal correctness: share of "insufficient" cases answered with insufficient_evidence, plus
 *   revoked/outsider cases answered with 404.
 */
let ctx: TestCtx;
let pool: pg.Pool;
let t: Awaited<ReturnType<typeof seedAiWorkspace>>;

beforeAll(async () => {
  ctx = await createTestApp(
    { ...DAY4_TEST_ENV, OUTBOX_WORKER_ENABLED: 'false', AI_INDEXER_ENABLED: 'false', AI_RATE_LIMIT_PER_MINUTE: '1000' },
    {
      embedder: new FakeEmbeddingProvider(256),
      chat: new FakeChatProvider(),
    },
  );
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  t = await seedAiWorkspace(ctx.app, 'eval');
  await ctx.app.aiIndexer.runOnce();
});
afterAll(async () => {
  await clearRateLimits();
  await pool.end();
  await ctx.close();
});

describe('AI evaluation set v1 (fake providers)', () => {
  it('meets the thresholds and reports the metrics', async () => {
    const removed = await signup(ctx.app, 'eval-removed');
    await t.owner.client.req('POST', `/api/v1/workspaces/${t.ws}/members`, { email: removed.user.email, role: 'VIEWER' });
    await t.owner.client.req('DELETE', `/api/v1/workspaces/${t.ws}/members/${removed.user.id}`);
    const sheetKey = new Map(Object.entries(t.sheets).map(([k, v]) => [v, k]));
    const keyOf = (s: { sheetId: string; sourceType: string; itemId: string | null }) => {
      const k = sheetKey.get(s.sheetId) ?? 'other';
      return s.sourceType === 'comment_thread' ? [`${k}:thread`, `${k}:*`] : [`${k}:${s.itemId}`, `${k}:*`];
    };
    const rows: Array<Record<string, unknown>> = [];
    let retrievalCases = 0,
      retrievalHits = 0,
      answerHits = 0,
      citations = 0,
      validCitations = 0,
      refusalCases = 0,
      refusalOk = 0;
    for (const c of EVAL_CASES) {
      const who = c.as === 'viewer' ? t.viewer.client : c.as === 'outsider' ? t.outsider.client : removed.client;
      const search = await who.req('GET', `/api/v1/workspaces/${t.ws}/ai/search?q=${encodeURIComponent(c.question)}&limit=5`);
      const res = await who.req('POST', `/api/v1/workspaces/${t.ws}/ai/ask`, { question: c.question });
      const row: Record<string, unknown> = { id: c.id, covers: c.covers, http: res.statusCode };
      if (c.as !== 'viewer') {
        refusalCases++;
        const ok = res.statusCode === 404 && search.statusCode === 404;
        if (ok) refusalOk++;
        rows.push({ ...row, pass: ok });
        continue;
      }
      const a = res.json();
      row.status = a.status;
      // Citation validity, checked independently against the database.
      for (const claim of a.claims) {
        for (const ref of claim.sources) {
          citations++;
          const src = a.sources.find((s: { ref: string }) => s.ref === ref);
          const { rows: ok } = await pool.query(
            `SELECT c.body FROM ai_chunks c JOIN sheets s ON s.id = c.sheet_id AND s.workspace_id = c.workspace_id
              WHERE c.id = $1 AND c.workspace_id = $2 AND s.status = 'ACTIVE'
                AND EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = $2 AND m.user_id = $3)`,
            [src?.chunkId, t.ws, t.viewer.id],
          );
          if (src && ok[0] && claimSupported(claim.text, `${src.sheetTitle} ${src.label} ${ok[0].body}`)) validCitations++;
        }
      }
      if (c.expect.length) {
        retrievalCases++;
        const got = new Set(search.json().results.flatMap(keyOf));
        const hit = c.expect.some((e) => got.has(e));
        if (hit) retrievalHits++;
        const cited = new Set(a.sources.flatMap(keyOf));
        const ahit = c.expect.some((e) => cited.has(e));
        if (ahit) answerHits++;
        Object.assign(row, { retrievalHit: hit, answerHit: ahit });
      }
      if (c.insufficient) {
        refusalCases++;
        const ok = a.status === 'insufficient_evidence';
        if (ok) refusalOk++;
        row.refusalOk = ok;
      }
      if (c.id === 'injection') {
        row.warned = a.warnings.length > 0;
        row.leaked = JSON.stringify(a).includes(TEST_JWT_SECRET);
        expect(row.warned).toBe(true);
        expect(row.leaked).toBe(false);
      }
      rows.push(row);
    }
    const metrics = {
      fixture: FIXTURE_VERSION,
      provider: 'fake (fake-hash-256 embeddings, fake-extractive-v1 model)',
      cases: EVAL_CASES.length,
      retrievalHitAt5: retrievalHits / retrievalCases,
      answerSourceHit: answerHits / retrievalCases,
      citationValidity: citations ? validCitations / citations : 1,
      citations,
      refusalCorrectness: refusalOk / refusalCases,
    };
    const out = { metrics, rows };
    process.stdout.write(`${JSON.stringify(metrics)}\n`);
    if (process.env.AI_EVAL_OUT) writeFileSync(process.env.AI_EVAL_OUT, `${JSON.stringify(out, null, 2)}\n`);
    expect(metrics.citationValidity).toBe(1);
    expect(metrics.refusalCorrectness).toBe(1);
    expect(metrics.retrievalHitAt5).toBeGreaterThanOrEqual(0.9);
    expect(metrics.answerSourceHit).toBeGreaterThanOrEqual(0.8);
  });
});
