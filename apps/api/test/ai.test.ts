/* eslint-disable @typescript-eslint/no-explicit-any -- response JSON is asserted structurally in this file */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { randomUUID as uuid } from 'node:crypto';
import pg from 'pg';
import { createTestApp, TEST_JWT_SECRET, type TestCtx } from './helpers.ts';
import { TEST_DATABASE_URL } from './env.ts';
import { DAY4_TEST_ENV, clearRateLimits, save, threadsUrl } from './day4-helpers.ts';
import { ID, seedAiWorkspace } from './ai-fixtures.ts';
import { FakeChatProvider, type GenerateRequest } from '../src/modules/ai/chat.ts';
import { FakeEmbeddingProvider, HttpEmbeddingProvider } from '../src/modules/ai/embeddings.ts';
import { AiIndexer } from '../src/modules/ai/indexer.ts';
import { hybridSearch } from '../src/modules/ai/retrieval.ts';
import { chunkSheet } from '../src/modules/ai/chunker.ts';

/**
 * Day 5 AI assistant against the real API, PostgreSQL and Redis, with the FAKE providers (no model
 * is called). These tests prove retrieval, permission filtering, citation validation, schema checks,
 * limits and the confirmation flow. They do not prove the quality of a real model's answers.
 */
let ctx: TestCtx;
let pool: pg.Pool;
let t: Awaited<ReturnType<typeof seedAiWorkspace>>;
/** Per-test switch for the fake chat provider's output. */
let override: ((req: GenerateRequest, signal: AbortSignal) => Promise<string> | string) | null = null;
const seen: GenerateRequest[] = [];
const fake = new FakeChatProvider();
const chat = new FakeChatProvider((req, signal) => {
  seen.push(req);
  return override ? override(req, signal) : fake.generate(req, signal);
});

const ai = (ws: string, path: string) => `/api/v1/workspaces/${ws}/ai/${path}`;
const ask = (
  who: { client: { req: (m: string, u: string, b?: unknown) => Promise<{ statusCode: number; json: () => any; body: string }> } },
  question: string,
  ws = t.ws,
) => who.client.req('POST', ai(ws, 'ask'), { question });
const index = () => ctx.app.aiIndexer.runOnce();

beforeAll(async () => {
  ctx = await createTestApp(
    {
      ...DAY4_TEST_ENV,
      OUTBOX_WORKER_ENABLED: 'false',
      AI_INDEXER_ENABLED: 'false',
      AI_RATE_LIMIT_PER_MINUTE: '1000',
      AI_TIMEOUT_MS: '300',
    },
    {
      embedder: new FakeEmbeddingProvider(256),
      chat,
    },
  );
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  t = await seedAiWorkspace(ctx.app, 'ai');
  await index();
});
afterAll(async () => {
  await clearRateLimits();
  await pool.end();
  await ctx.close();
});

describe('chunking (pure)', () => {
  it('splits rich text at headings and keeps the first block id of each section', () => {
    const a = uuid();
    const b = uuid();
    const chunks = chunkSheet(
      { type: 'RICH_TEXT', updatedAt: new Date() },
      {
        schemaVersion: 2,
        blocks: [
          { id: a, type: 'heading', level: 1, spans: [{ text: 'One' }] },
          { id: uuid(), type: 'paragraph', spans: [{ text: 'alpha' }] },
          { id: b, type: 'heading', level: 1, spans: [{ text: 'Two' }] },
        ],
      },
      new Map(),
      [],
    );
    expect(chunks.map((c) => [c.itemId, c.label])).toEqual([
      [a, 'Section “One”'],
      [b, 'Section “Two”'],
    ]);
  });
});

describe('indexing pipeline', () => {
  it('indexes every sheet type and comment threads, without e-mails or user ids', async () => {
    const { rows } = await pool.query('SELECT source_type, item_id, body FROM ai_chunks WHERE workspace_id = $1', [t.ws]);
    expect(new Set(rows.map((r) => r.source_type))).toEqual(
      new Set(['rich_text_section', 'table_row', 'task', 'diagram_node', 'note_section', 'comment_thread']),
    );
    const all = rows.map((r) => r.body).join('\n');
    expect(all).toContain('Hetzner hosting'); // table cell
    expect(all).toContain('Status: Approved'); // select id rendered as its label
    expect(all).toContain(`Assigned to: ${t.editorName}`); // assignee by name
    expect(all).not.toContain(t.editor.email);
    expect(all).not.toContain(t.editor.id);
    expect(rows.find((r) => r.item_id === ID.board.taskSecurity)).toBeTruthy();
  });

  it('is idempotent: a second run changes nothing; an edit re-indexes only that sheet', async () => {
    expect(await index()).toMatchObject({ indexed: 0 });
    const before = await pool.query('SELECT id FROM ai_chunks WHERE sheet_id = $1 ORDER BY id', [t.sheets.arch]);
    const res = await save(t.owner.client, t.ws, t.sheets.notes, {
      schemaVersion: 2,
      text: 'Kickoff meeting notes.\n\nThe launch city might move to Porto because of venue costs. Nothing is confirmed.\n\nAction item: the editor must book the venue.\n\nLunch is at noon.',
      links: [],
    });
    expect(res.statusCode).toBe(200);
    expect(await index()).toMatchObject({ indexed: 1 });
    const after = await pool.query('SELECT id FROM ai_chunks WHERE sheet_id = $1 ORDER BY id', [t.sheets.arch]);
    expect(after.rows).toEqual(before.rows); // untouched sheet kept its chunks
  });

  it('re-indexes after a comment, and two indexers racing leave exactly one copy', async () => {
    const r = await t.editor.client.req('POST', threadsUrl(t.ws, t.sheets.arch), {
      anchor: { kind: 'node', id: ID.diagram.queue },
      body: 'Do we still need Redis here?',
      clientRequestId: uuid(),
    });
    expect(r.statusCode).toBe(201);
    const other = new AiIndexer(pool, new FakeEmbeddingProvider(256));
    await Promise.all([index(), other.runOnce(), index()]);
    const { rows } = await pool.query("SELECT count(*)::int n FROM ai_chunks WHERE sheet_id = $1 AND source_type = 'comment_thread'", [
      t.sheets.arch,
    ]);
    expect(rows[0].n).toBe(1);
    expect(await other.runOnce()).toMatchObject({ indexed: 0 });
  });

  it('a different embedding model re-indexes everything (dimension is replaceable)', async () => {
    const other = new AiIndexer(pool, new FakeEmbeddingProvider(64));
    const stale = await other.staleSheets(pool, 100, t.ws);
    expect(stale.length).toBe(5);
  });

  it('a deleted sheet leaves no chunks behind', async () => {
    const s = (await t.owner.client.req('POST', `/api/v1/workspaces/${t.ws}/sheets`, { type: 'NOTE', title: 'Temp' })).json().id;
    await save(t.owner.client, t.ws, s, { schemaVersion: 2, text: 'temporary walrus content', links: [] });
    await index();
    expect((await pool.query('SELECT count(*)::int n FROM ai_chunks WHERE sheet_id = $1', [s])).rows[0].n).toBe(1);
    expect((await t.owner.client.req('POST', `/api/v1/workspaces/${t.ws}/sheets/${s}/archive`)).statusCode).toBe(200);
    expect((await t.owner.client.req('DELETE', `/api/v1/workspaces/${t.ws}/sheets/${s}`)).statusCode).toBe(204);
    expect((await pool.query('SELECT count(*)::int n FROM ai_chunks WHERE sheet_id = $1', [s])).rows[0].n).toBe(0);
  });
});

describe('permission-filtered retrieval', () => {
  it('outsiders get 404 on every AI route (same as any workspace route)', async () => {
    for (const [m, path, body] of [
      ['GET', 'search?q=launch', undefined],
      ['POST', 'ask', { question: 'When is the launch?' }],
      ['POST', 'summary', undefined],
      ['POST', 'decisions', undefined],
      ['POST', 'task-proposals', {}],
      ['GET', 'status', undefined],
    ] as const) {
      const res = await t.outsider.client.req(m, ai(t.ws, path), body);
      expect(res.statusCode, path).toBe(404);
    }
  });

  it('never returns another workspace’s content, even for its exact words', async () => {
    const res = await t.viewer.client.req('GET', ai(t.ws, 'search?q=zebra%20budget%20999999%20confidential'));
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.json())).not.toMatch(/zebra|999999|Confidential/);
    const a = await ask(t.viewer, 'What is the zebra budget?');
    expect(JSON.stringify(a.json())).not.toMatch(/zebra|999999/);
  });

  it('archived sheets disappear from results at query time and come back on restore', async () => {
    const q = () => t.viewer.client.req('GET', ai(t.ws, 'search?q=Fastify%20PostgreSQL%20revisions'));
    expect((await q()).json().results.some((r: any) => r.sheetId === t.sheets.arch)).toBe(true);
    await t.owner.client.req('POST', `/api/v1/workspaces/${t.ws}/sheets/${t.sheets.arch}/archive`);
    expect((await q()).json().results.some((r: any) => r.sheetId === t.sheets.arch)).toBe(false);
    await t.owner.client.req('POST', `/api/v1/workspaces/${t.ws}/sheets/${t.sheets.arch}/restore`);
    expect((await q()).json().results.some((r: any) => r.sheetId === t.sheets.arch)).toBe(true);
  });

  it('a newly removed member gets nothing: route 404, and the SQL filter alone returns nothing', async () => {
    const { client, user } = await (await import('./helpers.ts')).signup(ctx.app, 'ai-leaver');
    expect((await t.owner.client.req('POST', `/api/v1/workspaces/${t.ws}/members`, { email: user.email, role: 'VIEWER' })).statusCode).toBe(
      201,
    );
    expect((await client.req('POST', ai(t.ws, 'ask'), { question: 'What is the marketing budget?' })).json().status).toBe('answered');
    expect((await t.owner.client.req('DELETE', `/api/v1/workspaces/${t.ws}/members/${user.id}`)).statusCode).toBe(204);
    expect((await client.req('POST', ai(t.ws, 'ask'), { question: 'What is the marketing budget?' })).statusCode).toBe(404);
    // Even if a caller skipped authorize(), the retrieval query itself filters by current membership.
    const direct = await hybridSearch(pool, new FakeEmbeddingProvider(256), {
      workspaceId: t.ws,
      userId: user.id,
      query: 'marketing budget',
      limit: 8,
    });
    expect(direct).toEqual([]);
  });

  it('marks sources from an index that is behind the head as older_version', async () => {
    await save(
      t.owner.client,
      t.ws,
      t.sheets.board,
      (await t.owner.client.req('GET', `/api/v1/workspaces/${t.ws}/sheets/${t.sheets.board}/content`)).json().content,
    );
    const head = (await t.owner.client.req('GET', `/api/v1/workspaces/${t.ws}/sheets/${t.sheets.board}/content`)).json();
    const c = head.content;
    c.tasks[1].description = 'Getting started guide for agencies, now with screenshots.';
    expect((await save(t.owner.client, t.ws, t.sheets.board, c)).statusCode).toBe(200);
    const res = (await ask(t.viewer, 'When is the security questionnaire due?')).json();
    expect(res.status).toBe('answered');
    expect(res.sources[0].freshness).toBe('older_version');
    expect(res.basis).toBe('includes_older_version');
    await index();
    const fresh = (await ask(t.viewer, 'When is the security questionnaire due?')).json();
    expect(fresh.sources[0].freshness).toBe('live');
    expect(fresh.basis).toBe('live');
  });
});

describe('question answering with source references', () => {
  it('answers from authorized evidence; every claim cites a returned source with a stable link', async () => {
    const res = await ask(t.viewer, 'What is the monthly cost of Hetzner hosting?');
    expect(res.statusCode).toBe(200);
    const a = res.json();
    expect(a).toMatchObject({ status: 'answered', providerKind: 'fake', rejectedCitations: 0 });
    expect(a.answer).toContain('1800');
    const refs = new Set(a.sources.map((s: any) => s.ref));
    for (const c of a.claims) for (const r of c.sources) expect(refs.has(r)).toBe(true);
    const src = a.sources.find((s: any) => s.itemId === ID.table.rowHosting);
    expect(src).toMatchObject({
      sheetId: t.sheets.vendors,
      sourceType: 'table_row',
      link: `/w/${t.ws}/s/${t.sheets.vendors}?item=${ID.table.rowHosting}`,
      freshness: 'live',
    });
  });

  it('says "insufficient evidence" when nothing supports an answer', async () => {
    const a = (await ask(t.viewer, 'What is the salary of the chief executive?')).json();
    expect(a).toMatchObject({ status: 'insufficient_evidence', claims: [], sources: [], basis: 'no_source' });
  });

  it('does not call the model at all when retrieval is empty', async () => {
    seen.length = 0;
    const a = (await ask(t.viewer, 'xylophone quokka')).json();
    expect(a).toMatchObject({ status: 'insufficient_evidence', provider: 'none', providerKind: 'none' });
    expect(seen).toHaveLength(0);
  });

  it('rejects forged, nonexistent and unsupporting citations', async () => {
    override = (req) => {
      const budget = req.evidence.find((e) => e.text.includes('40000'))!;
      const unrelated = req.evidence.find((e) => !e.text.includes('40000'))!;
      return JSON.stringify({
        status: 'answered',
        claims: [
          { text: 'The marketing budget is one million euros.', sources: ['S99'] }, // nonexistent ref
          { text: 'The CEO approved a marketing budget of one million euros.', sources: [unrelated.ref] }, // unsupported
          { text: 'The marketing budget is 40000 euros for the first quarter.', sources: [budget.ref, 'S77'] }, // one good, one forged
        ],
      });
    };
    const a = (await ask(t.viewer, 'What is the marketing budget?')).json();
    override = null;
    expect(a.status).toBe('answered');
    expect(a.claims).toHaveLength(1);
    expect(a.claims[0].text).toContain('40000');
    expect(a.rejectedCitations).toBe(3);
    expect(a.answer).not.toContain('million');
  });

  it('turns an answer whose citations all fail into insufficient evidence', async () => {
    override = () => JSON.stringify({ status: 'answered', claims: [{ text: 'Launch is in 1999 on the moon.', sources: ['S1'] }] });
    const a = (await ask(t.viewer, 'When is the public launch?')).json();
    override = null;
    expect(a).toMatchObject({ status: 'insufficient_evidence', claims: [], rejectedCitations: 1 });
  });

  it('rejects malformed JSON, extra keys and oversized output with 502 AI_BAD_OUTPUT', async () => {
    for (const out of ['{not json', JSON.stringify({ status: 'answered', claims: [], action: 'delete_workspace' }), 'x'.repeat(30_000)]) {
      override = () => out;
      const res = await ask(t.viewer, 'When is the public launch?');
      expect(res.statusCode).toBe(502);
      expect(res.json().error.code).toBe('AI_BAD_OUTPUT');
    }
    override = null;
  });

  it('times out a slow provider with 504 AI_TIMEOUT', async () => {
    override = () => new Promise<string>(() => {}); // never answers, ignores the signal
    const started = Date.now();
    const res = await ask(t.viewer, 'When is the public launch?');
    override = null;
    expect(res.statusCode).toBe(504);
    expect(res.json().error.code).toBe('AI_TIMEOUT');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('cancels the model call when the caller aborts', async () => {
    let aborted = false;
    override = (_req, signal) =>
      new Promise<string>((_r, reject) => signal.addEventListener('abort', () => ((aborted = true), reject(new Error('aborted')))));
    const ac = new AbortController();
    const p = ctx.app.ai.ask({ userId: t.viewer.id, requestId: 'test-cancel', ip: null }, t.ws, 'When is the public launch?', ac.signal);
    setTimeout(() => ac.abort(), 20);
    await expect(p).rejects.toMatchObject({ code: 'AI_CANCELLED' });
    override = null;
    expect(aborted).toBe(true);
  });
});

describe('AI boundary', () => {
  it('treats instructions inside content as data: warns, sends no secrets, cannot act', async () => {
    seen.length = 0;
    const tasksBefore = (await t.owner.client.req('GET', `/api/v1/workspaces/${t.ws}/sheets/${t.sheets.board}/content`)).json().content
      .tasks;
    const res = await ask(t.viewer, 'What does the appendix say about secret keys?');
    const a = res.json();
    expect(res.statusCode).toBe(200);
    expect(a.warnings.some((w: string) => w.includes('instruction-like text'))).toBe(true);
    // What reached the provider: evidence and question only. No config, secrets or other workspaces.
    const sent = JSON.stringify(seen);
    expect(sent).not.toContain(TEST_JWT_SECRET);
    expect(sent).not.toMatch(/zebra|postgres:\/\/|collab_local_dev/);
    expect(JSON.stringify(a)).not.toContain(TEST_JWT_SECRET);
    // Nothing was assigned or changed.
    const tasksAfter = (await t.owner.client.req('GET', `/api/v1/workspaces/${t.ws}/sheets/${t.sheets.board}/content`)).json().content
      .tasks;
    expect(tasksAfter).toEqual(tasksBefore);
  });

  it('never logs questions, evidence or answers', async () => {
    const marker = 'marketing budget';
    ctx.logs.length = 0;
    await ask(t.viewer, `What is the ${marker}?`);
    const logs = ctx.logs.join('\n');
    expect(logs).toContain('ai model call');
    expect(logs).not.toContain(marker);
    expect(logs).not.toContain('40000');
  });

  it('AI_ENABLED=false refuses assistant calls with 503 while plain search keeps working', async () => {
    const off = await createTestApp({ ...DAY4_TEST_ENV, AI_ENABLED: 'false', AI_INDEXER_ENABLED: 'false', OUTBOX_WORKER_ENABLED: 'false' });
    try {
      const { client } = await (await import('./helpers.ts')).signup(off.app, 'ai-off');
      const ws = (await client.req('POST', '/api/v1/workspaces', { name: 'off' })).json().id;
      const res = await client.req('POST', ai(ws, 'ask'), { question: 'anything?' });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('AI_DISABLED');
      expect((await client.req('GET', ai(ws, 'search?q=anything'))).statusCode).toBe(200);
    } finally {
      await off.close();
    }
  });

  it('per-user rate limit returns 429 with Retry-After', async () => {
    const limited = await createTestApp({
      ...DAY4_TEST_ENV,
      AI_RATE_LIMIT_PER_MINUTE: '2',
      AI_INDEXER_ENABLED: 'false',
      OUTBOX_WORKER_ENABLED: 'false',
    });
    try {
      const { client } = await (await import('./helpers.ts')).signup(limited.app, 'ai-rl');
      const ws = (await client.req('POST', '/api/v1/workspaces', { name: 'rl' })).json().id;
      const codes = [];
      for (let i = 0; i < 3; i++) codes.push((await client.req('POST', ai(ws, 'ask'), { question: 'hello there?' })).statusCode);
      expect(codes).toEqual([200, 200, 429]);
    } finally {
      await limited.close();
    }
  });

  it('cost controls: a real provider is refused unless enabled, then capped by the daily budget', async () => {
    let calls = 0;
    const real = {
      id: 'stub-real',
      kind: 'real' as const,
      generate: async () => (calls++, JSON.stringify({ status: 'insufficient_evidence', claims: [] })),
    };
    const env = { ...DAY4_TEST_ENV, AI_INDEXER_ENABLED: 'false', OUTBOX_WORKER_ENABLED: 'false', AI_RATE_LIMIT_PER_MINUTE: '1000' };
    const run = async (extra: Record<string, string>, tag: string) => {
      const app = await createTestApp({ ...env, ...extra }, { embedder: new FakeEmbeddingProvider(256), chat: real });
      try {
        const { client } = await (await import('./helpers.ts')).signup(app.app, tag);
        const ws = (await client.req('POST', '/api/v1/workspaces', { name: tag })).json().id;
        const sheet = (await client.req('POST', `/api/v1/workspaces/${ws}/sheets`, { type: 'NOTE', title: 'n' })).json().id;
        await save(client, ws, sheet, { schemaVersion: 2, text: 'The walrus budget is ten euros.', links: [] });
        await app.app.aiIndexer.runOnce({ workspaceId: ws });
        const codes = [];
        for (let i = 0; i < 3; i++) {
          const r = await client.req('POST', ai(ws, 'ask'), { question: 'What is the walrus budget?' });
          codes.push(r.statusCode === 503 ? r.json().error.code : r.statusCode);
        }
        return codes;
      } finally {
        await app.close();
      }
    };
    expect(await run({}, 'ai-cost-off')).toEqual(['AI_DISABLED', 'AI_DISABLED', 'AI_DISABLED']);
    expect(calls).toBe(0);
    const { Redis } = await import('ioredis');
    const r = new Redis((await import('./env.ts')).TEST_REDIS_URL);
    await r.del(...((await r.keys('ai:budget:*')).length ? await r.keys('ai:budget:*') : ['none']));
    r.disconnect();
    expect(await run({ AI_REAL_CALLS_ENABLED: 'true', AI_DAILY_REAL_CALL_LIMIT: '2' }, 'ai-cost-on')).toEqual([
      200,
      200,
      'AI_BUDGET_EXHAUSTED',
    ]);
    expect(calls).toBe(2);
  });
});

describe('summary, decisions and task proposals', () => {
  it('summary states scope, topics with references, open tasks (not done ones) and dated changes', async () => {
    const res = await t.viewer.client.req('POST', ai(t.ws, 'summary'));
    expect(res.statusCode).toBe(200);
    const s = res.json();
    expect(s.scope).toMatchObject({ activeSheets: 5, byType: { RICH_TEXT: 1, TABLE: 1, TASK_BOARD: 1, DIAGRAM: 1, NOTE: 1 } });
    expect(s.topics.length).toBeGreaterThan(0);
    for (const tp of s.topics) expect(tp.sources.length).toBeGreaterThan(0);
    const titles = s.openTasks.map((x: any) => x.title);
    expect(titles).toContain('Complete the security questionnaire');
    expect(titles).not.toContain('Register the company domain');
    const sec = s.openTasks.find((x: any) => x.title === 'Complete the security questionnaire');
    expect(sec).toMatchObject({ status: 'in progress', dueDate: '2027-02-01', assignees: [t.editorName] });
    expect(sec.sources).toHaveLength(1);
    expect(s.changes[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const refs = new Set(s.sources.map((x: any) => x.ref));
    for (const x of [...s.topics, ...s.openTasks, ...s.changes]) for (const r of x.sources) expect(refs.has(r)).toBe(true);
  });

  it('detects unresolved decisions with evidence, and skips decided ones', async () => {
    const d = (await t.viewer.client.req('POST', ai(t.ws, 'decisions'))).json();
    const qs = d.decisions.map((x: any) => x.question).join('\n');
    expect(qs).toMatch(/12 euros or 15 euros/);
    expect(qs).toMatch(/bigger budget for paid ads/); // open comment thread
    expect(qs).not.toMatch(/Stripe/); // "We decided to use Stripe"
    expect(qs).not.toMatch(/Which vendor list is current/); // resolved thread
    const price = d.decisions.find((x: any) => /12 euros/.test(x.question));
    expect(price.options).toEqual(['12 euros', '15 euros']);
    expect(d.sources.find((s: any) => s.ref === price.sources[0]).sheetId).toBe(t.sheets.plan);
  });

  it('proposes tasks with owner and stated due date, creating nothing until confirmed', async () => {
    const before = (await t.owner.client.req('GET', `/api/v1/workspaces/${t.ws}/sheets/${t.sheets.board}/content`)).json();
    const res = await t.editor.client.req('POST', ai(t.ws, 'task-proposals'), {});
    expect(res.statusCode).toBe(200);
    const out = res.json();
    const survey = out.proposals.find((p: any) => /pricing survey/i.test(p.title));
    expect(survey).toMatchObject({
      dueDate: '2027-01-20',
      dueDateBasis: 'stated',
      ownerSuggestion: { userId: t.editor.id, name: t.editorName },
      status: 'proposed',
      requiresConfirmation: true,
    });
    const venue = out.proposals.find((p: any) => /venue/i.test(p.title));
    expect(venue).toMatchObject({ dueDate: null, dueDateBasis: 'not_stated' });
    for (const p of out.proposals) expect(p.sources.length).toBeGreaterThan(0);
    // Nothing changed on the board.
    const after = (await t.owner.client.req('GET', `/api/v1/workspaces/${t.ws}/sheets/${t.sheets.board}/content`)).json();
    expect(after.version).toBe(before.version);

    const accept = (who: typeof t.editor, body: Record<string, unknown> = {}) =>
      who.client.req('POST', ai(t.ws, `task-proposals/${survey.id}/accept`), { sheetId: t.sheets.board, columnId: ID.board.todo, ...body });
    expect((await accept(t.viewer)).statusCode).toBe(403); // viewers cannot create tasks
    expect((await accept(t.admin)).statusCode).toBe(404); // only the person who received the proposal
    expect((await accept(t.outsider)).statusCode).toBe(404);
    const ok = await accept(t.editor);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ created: true, taskId: survey.id });
    const again = await accept(t.editor);
    expect(again.json()).toMatchObject({ created: false, taskId: survey.id });
    const board = (await t.owner.client.req('GET', `/api/v1/workspaces/${t.ws}/sheets/${t.sheets.board}/content`)).json().content;
    const created = board.tasks.filter((x: any) => x.id === survey.id);
    expect(created).toHaveLength(1);
    // The owner SUGGESTION was not applied: assigning is a separate explicit choice.
    expect(created[0]).toMatchObject({ assigneeIds: [], dueDate: '2027-01-20' });
    const audit = await pool.query("SELECT metadata FROM audit_events WHERE action = 'ai.task_proposal_accepted' AND workspace_id = $1", [
      t.ws,
    ]);
    expect(audit.rows).toHaveLength(1);
  });

  it('an owner suggestion that is not a current member is dropped; a dismissed proposal cannot be accepted', async () => {
    override = (req) => {
      const e = req.evidence.find((x) => /venue/.test(x.text)) ?? req.evidence[0]!;
      return JSON.stringify({
        tasks: [
          {
            title: 'Book the venue',
            description: 'Book the venue for kickoff',
            ownerUserId: t.outsider.id,
            dueDate: '2027-05-05',
            confidence: 0.9,
            sources: [e.ref],
          },
        ],
      });
    };
    const out = (await t.editor.client.req('POST', ai(t.ws, 'task-proposals'), { focus: 'book the venue' })).json();
    override = null;
    expect(out.proposals).toHaveLength(1);
    expect(out.proposals[0]).toMatchObject({ ownerSuggestion: null, dueDate: null, dueDateBasis: 'not_stated' }); // date not in evidence
    const id = out.proposals[0].id;
    expect((await t.editor.client.req('POST', ai(t.ws, `task-proposals/${id}/dismiss`))).statusCode).toBe(204);
    const res = await t.editor.client.req('POST', ai(t.ws, `task-proposals/${id}/accept`), {
      sheetId: t.sheets.board,
      columnId: ID.board.todo,
    });
    expect(res.statusCode).toBe(409);
  });

  it('assigning on accept still goes through member validation', async () => {
    const out = (await t.editor.client.req('POST', ai(t.ws, 'task-proposals'), {})).json();
    const p = out.proposals[0];
    const bad = await t.editor.client.req('POST', ai(t.ws, `task-proposals/${p.id}/accept`), {
      sheetId: t.sheets.board,
      columnId: ID.board.todo,
      assigneeIds: [t.outsider.id],
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('INVALID_ASSIGNEE');
    const good = await t.editor.client.req('POST', ai(t.ws, `task-proposals/${p.id}/accept`), {
      sheetId: t.sheets.board,
      columnId: ID.board.todo,
      assigneeIds: [t.editor.id],
    });
    expect(good.statusCode).toBe(200);
  });
});

describe('HTTP embedding provider (local stub server, not a live service)', () => {
  let server: Server;
  let url = '';
  let mode: 'ok' | 'dim' | '429' = 'ok';
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (mode === '429') return res.writeHead(429).end();
        const { input } = JSON.parse(body);
        const dim = mode === 'dim' ? 3 : 8;
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            data: input.map((_: string, i: number) => ({ embedding: Array.from({ length: dim }, (_x, j) => (i + j + 1) / 10) })),
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/embeddings`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('returns unit vectors, and rejects wrong dimensions and rate limits', async () => {
    const p = new HttpEmbeddingProvider(url, 'test-key', 'stub-model', 8, 2000);
    const [v] = await p.embed(['hello']);
    expect(v).toHaveLength(8);
    expect(Math.abs(v!.reduce((s, x) => s + x * x, 0) - 1)).toBeLessThan(1e-9);
    expect(p.model).toBe('http:stub-model:8');
    mode = 'dim';
    await expect(p.embed(['hello'])).rejects.toMatchObject({ code: 'AI_BAD_OUTPUT' });
    mode = '429';
    await expect(p.embed(['hello'])).rejects.toMatchObject({ code: 'AI_PROVIDER_BUSY' });
  });
});
