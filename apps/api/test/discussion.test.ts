import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID as uuid } from 'node:crypto';
import pg from 'pg';
import { createTestApp, type TestCtx } from './helpers.ts';
import { TEST_DATABASE_URL } from './env.ts';
import { board, newSheet, richText, save, setupTeam, threadsUrl } from './day4-helpers.ts';
import { DAY4_TEST_ENV, clearRateLimits } from './day4-helpers.ts';
import { OutboxWorker } from '../src/modules/notification/worker.ts';

/**
 * Day 4 comments, mentions and assignments against the real API, PostgreSQL and Redis.
 * The in-process outbox worker is OFF here; tests drive a worker explicitly.
 */
let ctx: TestCtx;
let pool: pg.Pool;
let worker: OutboxWorker;
let t: Awaited<ReturnType<typeof setupTeam>>;
let doc: string;
let blockA: string;
let blockB: string;

const body = (text: string) => ({ anchor: { kind: 'sheet' }, body: text, clientRequestId: uuid() });
async function notificationsOf(userId: string) {
  const { rows } = await pool.query('SELECT type, idempotency_key, payload, thread_id FROM notifications WHERE user_id = $1 ORDER BY id', [
    userId,
  ]);
  return rows;
}

beforeAll(async () => {
  ctx = await createTestApp({ ...DAY4_TEST_ENV, OUTBOX_WORKER_ENABLED: 'false' });
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  worker = new OutboxWorker(pool, { random: () => 1 });
  t = await setupTeam(ctx.app, 'disc');
  doc = await newSheet(t.owner.client, t.ws, 'RICH_TEXT', 'Plan');
  blockA = uuid();
  blockB = uuid();
  expect(
    (
      await save(
        t.owner.client,
        t.ws,
        doc,
        richText([
          { id: blockA, text: 'Launch on Monday' },
          { id: blockB, text: 'Budget is 10k' },
        ]),
      )
    ).statusCode,
  ).toBe(200);
});
afterAll(async () => {
  await clearRateLimits();
  await worker.stop();
  await pool.end();
  await ctx.close();
});

describe('anchored threads', () => {
  it('opens a thread on a block, quoting the server-side text (client cannot supply the quote)', async () => {
    const res = await t.commenter.client.req('POST', threadsUrl(t.ws, doc), {
      anchor: { kind: 'block', id: blockA },
      body: 'Is Monday realistic?',
      clientRequestId: uuid(),
    });
    expect(res.statusCode).toBe(201);
    const th = res.json();
    expect(th).toMatchObject({
      anchor: { kind: 'block', id: blockA },
      anchorQuote: 'Launch on Monday',
      detached: false,
      anchorLabel: 'Block 1 (paragraph)',
    });
    expect(th.comments).toHaveLength(1);
    expect(th.comments[0]).toMatchObject({ body: 'Is Monday realistic?', authorId: t.commenter.id, deleted: false });
    const extra = await t.commenter.client.req('POST', threadsUrl(t.ws, doc), {
      anchor: { kind: 'block', id: blockA },
      body: 'x',
      clientRequestId: uuid(),
      anchorQuote: 'forged',
    });
    expect(extra.statusCode).toBe(400); // strict schema
  });

  it('rejects anchors that do not exist or do not fit the sheet type', async () => {
    const missing = await t.editor.client.req('POST', threadsUrl(t.ws, doc), {
      anchor: { kind: 'block', id: uuid() },
      body: 'hi',
      clientRequestId: uuid(),
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe('ANCHOR_NOT_FOUND');
    const wrong = await t.editor.client.req('POST', threadsUrl(t.ws, doc), {
      anchor: { kind: 'task', id: blockA },
      body: 'hi',
      clientRequestId: uuid(),
    });
    expect(wrong.json().error.code).toBe('INVALID_ANCHOR');
  });

  it('keeps a thread readable when its block is deleted (detached + original quote), and reattaches on undo', async () => {
    const th = (
      await t.editor.client.req('POST', threadsUrl(t.ws, doc), {
        anchor: { kind: 'block', id: blockB },
        body: 'Too low',
        clientRequestId: uuid(),
      })
    ).json();
    expect((await save(t.owner.client, t.ws, doc, richText([{ id: blockA, text: 'Launch on Monday' }]))).statusCode).toBe(200);
    const after = (await t.viewer.client.req('GET', `${threadsUrl(t.ws, doc)}/${th.id}`)).json();
    expect(after).toMatchObject({ detached: true, anchorLabel: null, anchorQuote: 'Budget is 10k' });
    expect(after.comments[0].body).toBe('Too low');
    // Moving the block (another position) keeps the anchor: ids are stable.
    await save(
      t.owner.client,
      t.ws,
      doc,
      richText([
        { id: blockB, text: 'Budget is 12k' },
        { id: blockA, text: 'Launch on Monday' },
      ]),
    );
    const back = (await t.viewer.client.req('GET', `${threadsUrl(t.ws, doc)}/${th.id}`)).json();
    expect(back).toMatchObject({ detached: false, anchorLabel: 'Block 1 (paragraph)', anchorQuote: 'Budget is 10k' });
  });

  it('anchors cells, tasks and diagram nodes by stable id', async () => {
    const tb = await newSheet(t.owner.client, t.ws, 'TASK_BOARD');
    const taskId = uuid();
    await save(t.owner.client, t.ws, tb, board([{ id: taskId, title: 'Ship it', assigneeIds: [] }]));
    const res = await t.commenter.client.req('POST', threadsUrl(t.ws, tb), {
      anchor: { kind: 'task', id: taskId },
      body: 'Who owns this?',
      clientRequestId: uuid(),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ anchorQuote: 'Ship it', anchorLabel: 'Task “Ship it”' });

    const table = await newSheet(t.owner.client, t.ws, 'TABLE');
    const col = uuid();
    const row = uuid();
    await save(t.owner.client, t.ws, table, {
      schemaVersion: 2,
      columns: [{ id: col, name: 'Item', type: 'text' }],
      rows: [{ id: row, cells: { [col]: 'Laptops' } }],
      sort: null,
    });
    const cell = await t.commenter.client.req('POST', threadsUrl(t.ws, table), {
      anchor: { kind: 'cell', rowId: row, columnId: col },
      body: 'Which model?',
      clientRequestId: uuid(),
    });
    expect(cell.statusCode).toBe(201);
    expect(cell.json()).toMatchObject({
      anchor: { kind: 'cell', rowId: row, columnId: col },
      anchorQuote: 'Laptops',
      anchorLabel: 'Row 1 · Item',
    });
  });

  it('stores bodies as plain text: HTML is kept as text, control characters are refused, length is bounded', async () => {
    const xss = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    const res = await t.commenter.client.req('POST', threadsUrl(t.ws, doc), body(xss));
    expect(res.statusCode).toBe(201);
    expect(res.json().comments[0].body).toBe(xss); // returned verbatim as JSON text; the client renders text nodes
    expect((await t.commenter.client.req('POST', threadsUrl(t.ws, doc), body('bad\u0000byte'))).statusCode).toBe(400);
    expect((await t.commenter.client.req('POST', threadsUrl(t.ws, doc), body('rtl‮trick'))).statusCode).toBe(400);
    expect((await t.commenter.client.req('POST', threadsUrl(t.ws, doc), body('   '))).statusCode).toBe(400);
    expect((await t.commenter.client.req('POST', threadsUrl(t.ws, doc), body('x'.repeat(5001)))).statusCode).toBe(400);
    expect((await t.commenter.client.req('POST', threadsUrl(t.ws, doc), body('x'.repeat(5000)))).statusCode).toBe(201);
  });

  it('a retried create (same clientRequestId) returns the same thread and stores one comment', async () => {
    const req = body('Retry me');
    const a = await t.editor.client.req('POST', threadsUrl(t.ws, doc), req);
    const b = await t.editor.client.req('POST', threadsUrl(t.ws, doc), req);
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(200);
    expect(b.json().id).toBe(a.json().id);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM comments WHERE client_request_id = $1', [req.clientRequestId]);
    expect(rows[0].n).toBe(1);
    const { rows: ev } = await pool.query(`SELECT count(*)::int AS n FROM outbox_events WHERE payload->>'threadId' = $1`, [a.json().id]);
    expect(ev[0].n).toBe(1);
    // Concurrent retries: still one.
    const req2 = body('Concurrent');
    const results = await Promise.all([1, 2, 3, 4].map(() => t.editor.client.req('POST', threadsUrl(t.ws, doc), req2)));
    expect(results.every((r) => [200, 201, 409].includes(r.statusCode))).toBe(true);
    const { rows: n2 } = await pool.query('SELECT count(*)::int AS n FROM comments WHERE client_request_id = $1', [req2.clientRequestId]);
    expect(n2[0].n).toBe(1);
  });
});

describe('permissions', () => {
  let thread: string;
  beforeAll(async () => {
    thread = (await t.commenter.client.req('POST', threadsUrl(t.ws, doc), body('Commenter thread'))).json().id;
  });

  it('viewers can read but not comment; commenters can', async () => {
    expect((await t.viewer.client.req('GET', threadsUrl(t.ws, doc))).statusCode).toBe(200);
    expect((await t.viewer.client.req('POST', threadsUrl(t.ws, doc), body('nope'))).statusCode).toBe(403);
    expect(
      (await t.viewer.client.req('POST', `${threadsUrl(t.ws, doc)}/${thread}/comments`, { body: 'nope', clientRequestId: uuid() }))
        .statusCode,
    ).toBe(403);
  });

  it('cross-workspace access is 404 everywhere (outsider, guessed ids, sheet from another workspace)', async () => {
    const o = t.outsider.client;
    expect((await o.req('GET', threadsUrl(t.ws, doc))).statusCode).toBe(404);
    expect((await o.req('GET', `${threadsUrl(t.ws, doc)}/${thread}`)).statusCode).toBe(404);
    expect((await o.req('POST', `${threadsUrl(t.ws, doc)}/${thread}/resolve`)).statusCode).toBe(404);
    expect((await o.req('POST', `${threadsUrl(t.ws, doc)}/${thread}/comments`, { body: 'hi', clientRequestId: uuid() })).statusCode).toBe(
      404,
    );
    // Owner of THIS workspace addressing the outsider's sheet through this workspace: not found.
    expect((await t.owner.client.req('GET', threadsUrl(t.ws, t.otherSheet))).statusCode).toBe(404);
    // Thread id from this workspace through the outsider's workspace path: not found.
    expect((await o.req('GET', `${threadsUrl(t.otherWs, t.otherSheet)}/${thread}`)).statusCode).toBe(404);
    // Thread from one sheet addressed through another sheet of the same workspace: not found.
    const other = await newSheet(t.owner.client, t.ws, 'NOTE');
    expect((await t.owner.client.req('GET', `${threadsUrl(t.ws, other)}/${thread}`)).statusCode).toBe(404);
  });

  it('only the thread starter or an editor+ can resolve; others get 403; resolve is idempotent', async () => {
    const own = (await t.editor.client.req('POST', threadsUrl(t.ws, doc), body('Editor thread'))).json().id;
    // A commenter who did not start it cannot resolve it.
    const deny = await t.commenter.client.req('POST', `${threadsUrl(t.ws, doc)}/${own}/resolve`);
    expect(deny.statusCode).toBe(403);
    expect((await t.viewer.client.req('POST', `${threadsUrl(t.ws, doc)}/${thread}/resolve`)).statusCode).toBe(403);
    // The starter can.
    const ok = await t.commenter.client.req('POST', `${threadsUrl(t.ws, doc)}/${thread}/resolve`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ resolvedBy: t.commenter.id });
    const again = await t.commenter.client.req('POST', `${threadsUrl(t.ws, doc)}/${thread}/resolve`);
    expect(again.json().resolvedAt).toBe(ok.json().resolvedAt);
    // Replying to a resolved thread is refused until reopened; an editor may reopen.
    expect(
      (await t.editor.client.req('POST', `${threadsUrl(t.ws, doc)}/${thread}/comments`, { body: 'more', clientRequestId: uuid() })).json()
        .error.code,
    ).toBe('THREAD_RESOLVED');
    expect((await t.editor.client.req('POST', `${threadsUrl(t.ws, doc)}/${thread}/reopen`)).json().resolvedAt).toBeNull();
    const list = (await t.viewer.client.req('GET', `${threadsUrl(t.ws, doc)}?status=open`)).json();
    expect(list.items.some((x: { id: string }) => x.id === thread)).toBe(true);
    expect(list.items.find((x: { id: string }) => x.id === thread).canResolve).toBe(false);
  });

  it('only the author can edit a comment; author or a manager can delete (moderation is audited)', async () => {
    const th = (await t.commenter.client.req('POST', threadsUrl(t.ws, doc), body('original'))).json();
    const c = th.comments[0].id;
    const url = `${threadsUrl(t.ws, doc)}/${th.id}/comments/${c}`;
    expect((await t.editor.client.req('PATCH', url, { body: 'hijack' })).statusCode).toBe(403);
    expect((await t.owner.client.req('PATCH', url, { body: 'hijack' })).statusCode).toBe(403);
    const edited = await t.commenter.client.req('PATCH', url, { body: 'fixed' });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().comments[0]).toMatchObject({ body: 'fixed' });
    expect(edited.json().comments[0].editedAt).not.toBeNull();
    expect((await t.editor.client.req('DELETE', url)).statusCode).toBe(403);
    expect((await t.admin.client.req('DELETE', url)).statusCode).toBe(204);
    const after = (await t.viewer.client.req('GET', `${threadsUrl(t.ws, doc)}/${th.id}`)).json();
    expect(after.comments[0]).toMatchObject({ deleted: true, body: '' });
    const audit = (await t.owner.client.req('GET', `/api/v1/workspaces/${t.ws}/audit-events?limit=5`)).json();
    expect(audit.items[0]).toMatchObject({ action: 'comment.deleted_by_moderator', targetId: c });
  });

  it('archived sheets keep comments readable but closed', async () => {
    const s = await newSheet(t.owner.client, t.ws, 'NOTE');
    const th = (await t.editor.client.req('POST', threadsUrl(t.ws, s), body('before archive'))).json();
    await t.owner.client.req('POST', `/api/v1/workspaces/${t.ws}/sheets/${s}/archive`);
    expect((await t.viewer.client.req('GET', threadsUrl(t.ws, s))).json().items).toHaveLength(1);
    expect((await t.editor.client.req('POST', threadsUrl(t.ws, s), body('after'))).json().error.code).toBe('SHEET_ARCHIVED');
    expect(
      (await t.editor.client.req('POST', `${threadsUrl(t.ws, s)}/${th.id}/comments`, { body: 'x', clientRequestId: uuid() })).json().error
        .code,
    ).toBe('SHEET_ARCHIVED');
  });

  it('paginates threads with a bounded cursor', async () => {
    const s = await newSheet(t.owner.client, t.ws, 'NOTE');
    for (let i = 0; i < 5; i++) await t.editor.client.req('POST', threadsUrl(t.ws, s), body(`n${i}`));
    const p1 = (await t.viewer.client.req('GET', `${threadsUrl(t.ws, s)}?limit=2`)).json();
    const p2 = (await t.viewer.client.req('GET', `${threadsUrl(t.ws, s)}?limit=2&cursor=${p1.nextCursor}`)).json();
    const p3 = (await t.viewer.client.req('GET', `${threadsUrl(t.ws, s)}?limit=2&cursor=${p2.nextCursor}`)).json();
    const bodies = [...p1.items, ...p2.items, ...p3.items].map((x: { comments: Array<{ body: string }> }) => x.comments[0]!.body);
    expect(bodies).toEqual(['n4', 'n3', 'n2', 'n1', 'n0']);
    expect(p3.nextCursor).toBeNull();
    expect((await t.viewer.client.req('GET', `${threadsUrl(t.ws, s)}?limit=101`)).statusCode).toBe(400);
    expect((await t.viewer.client.req('GET', `${threadsUrl(t.ws, s)}?cursor=garbage`)).statusCode).toBe(400);
  });
});

describe('mentions', () => {
  it('accepts only current members; outsiders and unknown ids get the same answer (no enumeration)', async () => {
    const outsiderMention = await t.editor.client.req('POST', threadsUrl(t.ws, doc), body(`hey <@${t.outsider.id}>`));
    const unknownMention = await t.editor.client.req('POST', threadsUrl(t.ws, doc), body(`hey <@${uuid()}>`));
    expect(outsiderMention.statusCode).toBe(400);
    expect(unknownMention.statusCode).toBe(400);
    expect(outsiderMention.json().error).toMatchObject({ code: 'INVALID_MENTION' });
    expect(outsiderMention.json().error.message).toBe(unknownMention.json().error.message);
    // Display text that merely looks like a mention is just text.
    const plain = await t.editor.client.req('POST', threadsUrl(t.ws, doc), body(`@${t.viewer.email} hello`));
    expect(plain.statusCode).toBe(201);
    expect(plain.json().comments[0].mentions).toEqual([]);
  });

  it('mentions become one notification per mentioned member; replies notify earlier participants', async () => {
    const th = await t.commenter.client.req(
      'POST',
      threadsUrl(t.ws, doc),
      body(`<@${t.viewer.id}> and <@${t.editor.id}> please check, <@${t.viewer.id}> again`),
    );
    expect(th.statusCode).toBe(201);
    expect(
      th
        .json()
        .comments[0].mentions.map((m: { userId: string }) => m.userId)
        .sort(),
    ).toEqual([t.viewer.id, t.editor.id].sort());
    await worker.drain();
    const v = (await notificationsOf(t.viewer.id)).filter((n) => n.thread_id === th.json().id);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ type: 'mention' });
    expect(v[0].payload.excerpt).toContain('@disc-viewer');

    // Editor replies: the thread starter (commenter) gets comment_reply; the viewer, mentioned in the reply, gets a mention instead.
    const reply = await t.editor.client.req('POST', `${threadsUrl(t.ws, doc)}/${th.json().id}/comments`, {
      body: `done <@${t.viewer.id}>`,
      clientRequestId: uuid(),
    });
    expect(reply.statusCode).toBe(201);
    await worker.drain();
    const c = (await notificationsOf(t.commenter.id)).filter((n) => n.thread_id === th.json().id);
    expect(c.map((n) => n.type)).toEqual(['comment_reply']);
    const v2 = (await notificationsOf(t.viewer.id)).filter((n) => n.thread_id === th.json().id);
    expect(v2.map((n) => n.type)).toEqual(['mention', 'mention']);
    // Nobody is notified about their own comment.
    expect((await notificationsOf(t.editor.id)).filter((n) => n.thread_id === th.json().id).map((n) => n.type)).toEqual(['mention']);
  });

  it('editing a comment notifies only newly added mentions, once', async () => {
    const th = (await t.editor.client.req('POST', threadsUrl(t.ws, doc), body(`ping <@${t.viewer.id}>`))).json();
    const url = `${threadsUrl(t.ws, doc)}/${th.id}/comments/${th.comments[0].id}`;
    await t.editor.client.req('PATCH', url, { body: `ping <@${t.viewer.id}> <@${t.admin.id}>` });
    await t.editor.client.req('PATCH', url, { body: `ping <@${t.admin.id}>` });
    await t.editor.client.req('PATCH', url, { body: `ping <@${t.admin.id}> <@${t.viewer.id}>` });
    await worker.drain();
    expect((await notificationsOf(t.admin.id)).filter((n) => n.thread_id === th.id)).toHaveLength(1);
    expect((await notificationsOf(t.viewer.id)).filter((n) => n.thread_id === th.id)).toHaveLength(1);
  });

  it('a member removed before delivery is not notified', async () => {
    const extra = await (await import('./helpers.ts')).signup(ctx.app, 'disc-leaver');
    await t.owner.client.req('POST', `/api/v1/workspaces/${t.ws}/members`, { email: extra.email, role: 'VIEWER' });
    const th = (await t.editor.client.req('POST', threadsUrl(t.ws, doc), body(`fyi <@${extra.user.id}>`))).json();
    await t.owner.client.req('DELETE', `/api/v1/workspaces/${t.ws}/members/${extra.user.id}`);
    await worker.drain();
    const rows = await notificationsOf(extra.user.id);
    expect(rows.filter((n) => n.thread_id === th.id)).toHaveLength(0);
    expect(rows.map((n) => n.type)).toEqual(['permission_change', 'permission_change']); // added, then removed
  });
});

describe('assignments', () => {
  let tb: string;
  const task = uuid();
  beforeAll(async () => {
    tb = await newSheet(t.owner.client, t.ws, 'TASK_BOARD', 'Sprint');
  });

  it('assigning a member records history and notifies them; forged assignee ids are refused', async () => {
    const res = await save(t.editor.client, t.ws, tb, board([{ id: task, title: 'Write docs', assigneeIds: [t.viewer.id] }]));
    expect(res.statusCode).toBe(200);
    const forged = await save(
      t.editor.client,
      t.ws,
      tb,
      board([{ id: task, title: 'Write docs', assigneeIds: [t.viewer.id, t.outsider.id] }]),
    );
    expect(forged.statusCode).toBe(400);
    expect(forged.json().error.code).toBe('INVALID_ASSIGNEE');
    const random = await save(t.editor.client, t.ws, tb, board([{ id: task, title: 'Write docs', assigneeIds: [uuid()] }]));
    expect(random.json().error.code).toBe('INVALID_ASSIGNEE');
    await worker.drain();
    const n = (await notificationsOf(t.viewer.id)).filter((x) => x.type === 'assignment');
    expect(n).toHaveLength(1);
    expect(n[0].payload).toMatchObject({ taskId: task, taskTitle: 'Write docs', sheetTitle: 'Sprint' });
    const hist = (await t.viewer.client.req('GET', `/api/v1/workspaces/${t.ws}/sheets/${tb}/assignment-history?taskId=${task}`)).json();
    expect(hist.items).toHaveLength(1);
    expect(hist.items[0]).toMatchObject({ userId: t.viewer.id, action: 'assigned', actorId: t.editor.id, source: 'rest' });
  });

  it('a retried save with the same assignees adds no history and no notification', async () => {
    const before = (await pool.query('SELECT count(*)::int AS n FROM task_assignment_events WHERE sheet_id = $1', [tb])).rows[0].n;
    await save(t.editor.client, t.ws, tb, board([{ id: task, title: 'Write docs', assigneeIds: [t.viewer.id] }]));
    await save(t.editor.client, t.ws, tb, board([{ id: task, title: 'Write docs', assigneeIds: [t.viewer.id] }]));
    await worker.drain();
    expect((await pool.query('SELECT count(*)::int AS n FROM task_assignment_events WHERE sheet_id = $1', [tb])).rows[0].n).toBe(before);
    expect((await notificationsOf(t.viewer.id)).filter((x) => x.type === 'assignment')).toHaveLength(1);
  });

  it('unassign and self-assign are recorded; self-assignment does not notify', async () => {
    await save(t.editor.client, t.ws, tb, board([{ id: task, title: 'Write docs', assigneeIds: [t.editor.id] }]));
    await worker.drain();
    const hist = (await t.owner.client.req('GET', `/api/v1/workspaces/${t.ws}/sheets/${tb}/assignment-history`)).json();
    expect(
      hist.items
        .slice(0, 2)
        .map((h: { action: string; userId: string }) => [h.action, h.userId])
        .sort(),
    ).toEqual(
      [
        ['assigned', t.editor.id],
        ['unassigned', t.viewer.id],
      ].sort(),
    );
    expect((await notificationsOf(t.editor.id)).filter((x) => x.type === 'assignment')).toHaveLength(0);
    expect((await t.outsider.client.req('GET', `/api/v1/workspaces/${t.ws}/sheets/${tb}/assignment-history`)).statusCode).toBe(404);
  });
});
