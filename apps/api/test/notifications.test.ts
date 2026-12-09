import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID as uuid } from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { createTestApp, signup, type Client, type TestCtx } from './helpers.ts';
import { TEST_DATABASE_URL } from './env.ts';
import { newSheet, setupTeam, threadsUrl } from './day4-helpers.ts';
import { DAY4_TEST_ENV, clearRateLimits } from './day4-helpers.ts';
import { OutboxWorker, backoffMs } from '../src/modules/notification/worker.ts';
import { enqueue } from '../src/modules/notification/outbox.ts';
import { withTransaction } from '../src/db/pool.ts';

/**
 * Outbox worker (controlled clock, no real sleeps for retry timing), notifications API and the live
 * SSE stream, against the real API, PostgreSQL and Redis.
 */
let ctx: TestCtx;
let pool: pg.Pool;
let base: string;
let t: Awaited<ReturnType<typeof setupTeam>>;
let doc: string;
let now: Date;
const clock = () => now;
const advance = (ms: number) => (now = new Date(now.getTime() + ms));
const published: Array<{ userId: string; id: string }> = [];

function newWorker(extra: ConstructorParameters<typeof OutboxWorker>[1] = {}) {
  return new OutboxWorker(pool, {
    clock,
    random: () => 1, // no jitter: exact backoff
    backoffBaseMs: 1000,
    backoffMaxMs: 60_000,
    leaseMs: 30_000,
    publish: (userId, id) => {
      published.push({ userId, id });
      ctx.app.notificationStreams.publish(userId, id);
    },
    ...extra,
  });
}

async function mentionEvent(by: Client, who: string, text = 'hi') {
  const res = await by.req('POST', threadsUrl(t.ws, doc), {
    anchor: { kind: 'sheet' },
    body: `${text} <@${who}>`,
    clientRequestId: uuid(),
  });
  expect(res.statusCode).toBe(201);
  const { rows } = await pool.query<{ id: string }>(`SELECT id::text FROM outbox_events WHERE payload->>'threadId' = $1`, [res.json().id]);
  return { threadId: res.json().id as string, eventId: rows[0]!.id };
}
const countFor = async (userId: string, threadId?: string) =>
  (
    await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 ${threadId ? 'AND thread_id = $2' : ''}`,
      threadId ? [userId, threadId] : [userId],
    )
  ).rows[0]!.n;
const eventRow = async (id: string) => (await pool.query('SELECT * FROM outbox_events WHERE id = $1', [id])).rows[0];

// ------------------------------------------------------------------------------- SSE client
interface Sse {
  events: Array<{ id?: string; event: string; data: unknown }>;
  status: number;
  closed: boolean;
  close: () => void;
  waitFor: (
    pred: (e: { id?: string; event: string; data: unknown }) => boolean,
    ms?: number,
  ) => Promise<{ id?: string; event: string; data: unknown }>;
}
function openStream(c: Client, opts: { lastEventId?: string; query?: string } = {}): Promise<Sse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { accept: 'text/event-stream' };
    if (c.cookies.size) headers.cookie = [...c.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (opts.lastEventId) headers['last-event-id'] = opts.lastEventId;
    const req = http.get(`${base}/api/v1/notifications/stream${opts.query ?? ''}`, { headers }, (res) => {
      const s: Sse = {
        events: [],
        status: res.statusCode ?? 0,
        closed: false,
        close: () => req.destroy(),
        waitFor: (pred, ms = 5000) =>
          new Promise((ok, fail) => {
            const start = Date.now();
            const tick = () => {
              const hit = s.events.find(pred);
              if (hit) return ok(hit);
              if (Date.now() - start > ms)
                return fail(new Error(`timeout; got ${JSON.stringify(s.events.map((e) => e.event + ':' + (e.id ?? '')))}`));
              setTimeout(tick, 20);
            };
            tick();
          }),
      };
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev: { id?: string; event: string; data: unknown } = { event: 'message', data: null };
          let hasData = false;
          for (const line of block.split('\n')) {
            if (line.startsWith('id: ')) ev.id = line.slice(4);
            else if (line.startsWith('event: ')) ev.event = line.slice(7);
            else if (line.startsWith('data: ')) {
              ev.data = JSON.parse(line.slice(6));
              hasData = true;
            }
          }
          if (hasData) s.events.push(ev);
        }
      });
      res.on('end', () => (s.closed = true));
      res.on('close', () => (s.closed = true));
      resolve(s);
    });
    req.on('error', (e) => (String(e).includes('socket hang up') ? undefined : reject(e)));
  });
}
const notifs = (s: Sse) => s.events.filter((e) => e.event === 'notification');

beforeAll(async () => {
  ctx = await createTestApp({
    ...DAY4_TEST_ENV,
    OUTBOX_WORKER_ENABLED: 'false',
    NOTIFY_STREAM_RECHECK_MS: '200',
    NOTIFY_STREAM_HEARTBEAT_MS: '1000',
  });
  await ctx.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = ctx.app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  now = new Date(Date.now() + 1000);
  t = await setupTeam(ctx.app, 'notif');
  doc = await newSheet(t.owner.client, t.ws, 'NOTE', 'Notes');
  // Membership changes in setup created events; deliver them so each test starts clean.
  await newWorker().drain();
});
afterAll(async () => {
  await clearRateLimits();
  await pool.end();
  await ctx.close();
});

describe('transactional outbox', () => {
  it('commits the business change and its event in ONE transaction (same xmin)', async () => {
    const res = await t.owner.client.req('PATCH', `/api/v1/workspaces/${t.ws}/members/${t.viewer.id}`, { role: 'COMMENTER' });
    expect(res.statusCode).toBe(200);
    const { rows } = await pool.query(
      `SELECT (SELECT xmin::text FROM audit_events WHERE action = 'member.role_changed' AND target_id = $1::text ORDER BY id DESC LIMIT 1) AS audit_tx,
              (SELECT xmin::text FROM outbox_events WHERE payload->>'userId' = $1::text AND payload->>'change' = 'role_changed' ORDER BY id DESC LIMIT 1) AS outbox_tx,
              (SELECT xmin::text FROM workspace_members WHERE workspace_id = $2 AND user_id = $1::uuid) AS member_tx`,
      [t.viewer.id, t.ws],
    );
    expect(rows[0].outbox_tx).toBeTruthy();
    expect(rows[0].outbox_tx).toBe(rows[0].audit_tx);
    expect(rows[0].outbox_tx).toBe(rows[0].member_tx);
    await t.owner.client.req('PATCH', `/api/v1/workspaces/${t.ws}/members/${t.viewer.id}`, { role: 'VIEWER' });
  });

  it('a failed business change leaves no event (rollback takes the event with it)', async () => {
    const before = (await pool.query('SELECT count(*)::int AS n FROM outbox_events')).rows[0].n;
    // Last owner cannot demote themselves: 409, nothing committed.
    const res = await t.owner.client.req('PATCH', `/api/v1/workspaces/${t.ws}/members/${t.owner.id}`, { role: 'EDITOR' });
    expect(res.statusCode).toBe(409);
    // A change that enqueues and then fails.
    await expect(
      withTransaction(pool, async (client) => {
        await enqueue(client, `test:${uuid()}`, {
          type: 'sheet.restored',
          workspaceId: t.ws,
          payload: { sheetId: doc, actorId: t.owner.id, revisionId: uuid(), restoredRevisionNumber: 1, newRevisionNumber: 2 },
        });
        throw new Error('business rule failed after enqueue');
      }),
    ).rejects.toThrow();
    expect((await pool.query('SELECT count(*)::int AS n FROM outbox_events')).rows[0].n).toBe(before);
  });

  it('turns a mention into exactly one stored notification and marks the event done', async () => {
    const { threadId, eventId } = await mentionEvent(t.editor.client, t.viewer.id, 'trace');
    expect((await eventRow(eventId)).status).toBe('pending');
    await newWorker().drain();
    const ev = await eventRow(eventId);
    expect(ev).toMatchObject({ status: 'done', attempts: 1, last_error: null });
    const { rows } = await pool.query('SELECT type, idempotency_key, actor_id FROM notifications WHERE user_id = $1 AND thread_id = $2', [
      t.viewer.id,
      threadId,
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'mention', actor_id: t.editor.id });
    expect(rows[0].idempotency_key).toMatch(/^mention:/);
  });

  it('duplicate delivery is harmless: redelivered event and two racing workers create one notification', async () => {
    const { threadId, eventId } = await mentionEvent(t.editor.client, t.viewer.id, 'dup');
    // Two workers race for the same due event.
    await Promise.all([newWorker().runOnce(), newWorker().runOnce(), newWorker().runOnce()]);
    expect(await countFor(t.viewer.id, threadId)).toBe(1);
    // The broker/outbox redelivers the same event (e.g. it was reset by an operator).
    await pool.query(`UPDATE outbox_events SET status = 'pending', next_attempt_at = $2 WHERE id = $1`, [eventId, now]);
    await newWorker().drain();
    expect((await eventRow(eventId)).status).toBe('done');
    expect(await countFor(t.viewer.id, threadId)).toBe(1);
  });

  it('worker crash before commit: nothing is kept, the retry delivers exactly once', async () => {
    const { threadId, eventId } = await mentionEvent(t.editor.client, t.viewer.id, 'crash1');
    const crashing = newWorker({
      hooks: {
        beforeCommit: () => {
          throw new Error('simulated crash inside delivery');
        },
      },
    });
    await crashing.runOnce();
    expect(await countFor(t.viewer.id, threadId)).toBe(0);
    const ev = await eventRow(eventId);
    expect(ev).toMatchObject({ status: 'pending', attempts: 1, last_error: 'simulated crash inside delivery' });
    // Not due yet (backoff 1 s); a worker now finds nothing.
    expect(await newWorker().runOnce()).toBe(0);
    advance(1000);
    await newWorker().drain();
    expect(await countFor(t.viewer.id, threadId)).toBe(1);
  });

  it('worker dies after claiming (lease): another worker takes over after the lease expires', async () => {
    const { threadId, eventId } = await mentionEvent(t.editor.client, t.viewer.id, 'lease');
    const dead = newWorker();
    const claimed = await dead.claim(); // claimed, then the process "dies"
    expect(claimed.map((e) => e.id)).toContain(eventId);
    expect(await newWorker().runOnce()).toBe(0); // lease still held
    advance(30_000);
    await newWorker().drain();
    expect(await countFor(t.viewer.id, threadId)).toBe(1);
    // The "dead" worker wakes up and tries to finish: lease lost, nothing duplicated.
    await expect(dead.deliver(claimed.find((e) => e.id === eventId)!)).rejects.toThrow();
    expect(await countFor(t.viewer.id, threadId)).toBe(1);
  });

  it('worker crash after commit, before the live push: the notification is stored and reaches the client on reconnect, once', async () => {
    const s1 = await openStream(t.viewer.client);
    const ready = await s1.waitFor((e) => e.event === 'ready');
    const lastId = (ready.data as { lastId: string }).lastId;
    s1.close();
    const { threadId } = await mentionEvent(t.editor.client, t.viewer.id, 'after-commit');
    const w = newWorker({
      hooks: {
        afterCommit: () => {
          throw new Error('simulated crash after commit');
        },
      },
    });
    await w.runOnce();
    expect(await countFor(t.viewer.id, threadId)).toBe(1);
    // Reconnect with Last-Event-ID: replayed once.
    const s2 = await openStream(t.viewer.client, { lastEventId: lastId });
    await s2.waitFor((e) => e.event === 'ready');
    const got = notifs(s2).filter((e) => (e.data as { threadId: string }).threadId === threadId);
    expect(got).toHaveLength(1);
    s2.close();
  });

  it('retries with exponential backoff (controlled clock) and parks the event as failed after max attempts', async () => {
    expect([1, 2, 3, 4, 10].map((a) => backoffMs(a, 1000, 60_000, () => 1))).toEqual([1000, 2000, 4000, 8000, 60_000]);
    expect(backoffMs(3, 1000, 60_000, () => 0)).toBe(2000); // jitter keeps at least half
    const key = `test:poison:${uuid()}`;
    await pool.query(
      `INSERT INTO outbox_events (event_type, workspace_id, payload, idempotency_key, max_attempts, next_attempt_at) VALUES ('bogus.type', $1, '{}', $2, 4, $3)`,
      [t.ws, key, now],
    );
    const id = (await pool.query('SELECT id::text FROM outbox_events WHERE idempotency_key = $1', [key])).rows[0].id;
    const w = newWorker();
    const delays: number[] = [];
    for (let attempt = 1; attempt <= 4; attempt++) {
      expect(await w.runOnce()).toBe(1);
      const ev = await eventRow(id);
      expect(ev.attempts).toBe(attempt);
      if (attempt < 4) {
        expect(ev.status).toBe('pending');
        const delay = new Date(ev.next_attempt_at).getTime() - now.getTime();
        delays.push(delay);
        advance(delay - 1);
        expect(await w.runOnce()).toBe(0); // 1 ms early: not due
        advance(1);
      } else {
        expect(ev.status).toBe('failed');
        expect(ev.last_error).toContain('unknown outbox event type');
      }
    }
    expect(delays).toEqual([1000, 2000, 4000]);
    advance(3_600_000);
    expect(await w.runOnce()).toBe(0); // dead letters are not retried
  });
});

describe('notifications API', () => {
  let reader: Awaited<ReturnType<typeof signup>>;
  beforeAll(async () => {
    reader = await signup(ctx.app, 'notif-reader');
    await t.owner.client.req('POST', `/api/v1/workspaces/${t.ws}/members`, { email: reader.email, role: 'VIEWER' });
    for (let i = 0; i < 5; i++) await mentionEvent(t.editor.client, reader.user.id, `n${i}`);
    await newWorker().drain();
  });

  it('lists newest first with bounded pagination and an unread count', async () => {
    const p1 = (await reader.client.req('GET', '/api/v1/notifications?limit=2')).json();
    expect(p1.items).toHaveLength(2);
    expect(p1.unreadCount).toBe(6); // 5 mentions + "added to workspace"
    const p2 = (await reader.client.req('GET', `/api/v1/notifications?limit=2&before=${p1.nextBefore}`)).json();
    expect(Number(p2.items[0].id)).toBeLessThan(Number(p1.items[1].id));
    expect((await reader.client.req('GET', '/api/v1/notifications?limit=1000')).statusCode).toBe(400);
    expect((await reader.client.req('GET', '/api/v1/notifications?before=abc')).statusCode).toBe(400);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/v1/notifications' })).statusCode).toBe(401);
  });

  it('marks read (own only), and mark-all-read up to an id', async () => {
    const mine = (await reader.client.req('GET', '/api/v1/notifications?limit=10')).json().items;
    const others = (await t.viewer.client.req('GET', '/api/v1/notifications?limit=1')).json().items;
    const r1 = await reader.client.req('POST', '/api/v1/notifications/read', { ids: [mine[0].id, others[0].id] });
    expect(r1.json().unreadCount).toBe(5);
    // The viewer's notification was not touched by the reader.
    expect((await pool.query('SELECT read_at FROM notifications WHERE id = $1', [others[0].id])).rows[0].read_at).toBeNull();
    const r2 = await reader.client.req('POST', '/api/v1/notifications/read-all', { upTo: mine[2].id });
    expect(r2.json().unreadCount).toBe(1); // only mine[1] (newer than upTo) is still unread
    const r3 = await reader.client.req('POST', '/api/v1/notifications/read-all', {});
    expect(r3.json().unreadCount).toBe(0);
    expect((await reader.client.req('GET', '/api/v1/notifications/unread-count')).json().unreadCount).toBe(0);
  });

  it('preferences: mentions can be muted (audited); permission changes cannot', async () => {
    const bad = await reader.client.req('PUT', '/api/v1/notifications/preferences', {
      items: [{ type: 'permission_change', inApp: false }],
    });
    expect(bad.statusCode).toBe(400);
    const ok = await reader.client.req('PUT', '/api/v1/notifications/preferences', { items: [{ type: 'mention', inApp: false }] });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().items.find((p: { type: string }) => p.type === 'mention')).toMatchObject({ inApp: false, mandatory: false });
    const { threadId } = await mentionEvent(t.editor.client, reader.user.id, 'muted');
    await newWorker().drain();
    expect(await countFor(reader.user.id, threadId)).toBe(0);
    const audit = await pool.query(
      `SELECT metadata FROM audit_events WHERE action = 'notification.preferences_updated' AND actor_user_id = $1`,
      [reader.user.id],
    );
    expect(audit.rows).toHaveLength(1);
    await reader.client.req('PUT', '/api/v1/notifications/preferences', { items: [{ type: 'mention', inApp: true }] });
  });
});

describe('live stream', () => {
  it('requires a session', async () => {
    const s = await openStream({ cookies: new Map() } as Client);
    expect(s.status).toBe(401);
  });

  it('delivers only the caller’s notifications; a user id in the URL is ignored', async () => {
    const mine = await openStream(t.commenter.client, { query: `?userId=${t.viewer.id}` });
    const viewers = await openStream(t.viewer.client);
    await mine.waitFor((e) => e.event === 'ready');
    await viewers.waitFor((e) => e.event === 'ready');
    const { threadId } = await mentionEvent(t.editor.client, t.viewer.id, 'live');
    await newWorker().drain();
    await viewers.waitFor((e) => e.event === 'notification' && (e.data as { threadId: string }).threadId === threadId);
    await viewers.waitFor((e) => e.event === 'unread');
    await new Promise((r) => setTimeout(r, 200));
    expect(notifs(mine).filter((e) => (e.data as { threadId: string }).threadId === threadId)).toHaveLength(0);
    // Unknown query parameter is rejected by the schema? No: it is simply not used. The stream stays the caller's.
    mine.close();
    viewers.close();
  });

  it('reconnect reconciliation: missed notifications replay once, in order, then live events continue without duplicates', async () => {
    const s1 = await openStream(t.viewer.client);
    const ready = await s1.waitFor((e) => e.event === 'ready');
    const last = (ready.data as { lastId: string }).lastId;
    s1.close();
    const missed = [];
    for (let i = 0; i < 3; i++) missed.push((await mentionEvent(t.editor.client, t.viewer.id, `missed${i}`)).threadId);
    await newWorker().drain();
    const s2 = await openStream(t.viewer.client, { lastEventId: last });
    await s2.waitFor((e) => e.event === 'ready');
    const ids = notifs(s2).map((e) => Number(e.id));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(notifs(s2).map((e) => (e.data as { threadId: string }).threadId)).toEqual(missed);
    // Republishing an already-replayed id (duplicate pub/sub message) is ignored.
    ctx.app.notificationStreams.publish(t.viewer.id, String(ids[ids.length - 1]));
    const { threadId } = await mentionEvent(t.editor.client, t.viewer.id, 'after-replay');
    await newWorker().drain();
    await s2.waitFor((e) => e.event === 'notification' && (e.data as { threadId: string }).threadId === threadId);
    await new Promise((r) => setTimeout(r, 200));
    const all = notifs(s2).map((e) => e.id);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(4);
    s2.close();
  });

  it('role removal during an active session: the stream gets the permission change, then nothing more from that workspace', async () => {
    const leaver = await signup(ctx.app, 'notif-leaver');
    await t.owner.client.req('POST', `/api/v1/workspaces/${t.ws}/members`, { email: leaver.email, role: 'COMMENTER' });
    await newWorker().drain();
    const s = await openStream(leaver.client);
    await s.waitFor((e) => e.event === 'ready');
    // A mention is committed while they are a member, but delivered after removal.
    const { threadId } = await mentionEvent(t.editor.client, leaver.user.id, 'late');
    expect((await t.owner.client.req('DELETE', `/api/v1/workspaces/${t.ws}/members/${leaver.user.id}`)).statusCode).toBe(204);
    await newWorker().drain();
    const perm = await s.waitFor((e) => e.event === 'notification' && (e.data as { type: string }).type === 'permission_change');
    expect((perm.data as { payload: { change: string } }).payload.change).toBe('removed');
    await new Promise((r) => setTimeout(r, 200));
    expect(notifs(s).filter((e) => (e.data as { threadId: string | null }).threadId === threadId)).toHaveLength(0);
    expect(await countFor(leaver.user.id, threadId)).toBe(0);
    // Their old workspace notifications are hidden from the list; the removal notice stays.
    const list = (await leaver.client.req('GET', '/api/v1/notifications')).json();
    expect(list.items.map((n: { type: string; payload: { change: string } }) => `${n.type}:${n.payload.change}`)).toEqual([
      'permission_change:removed',
      'permission_change:added',
    ]);
    // And they can no longer read comments there.
    expect((await leaver.client.req('GET', threadsUrl(t.ws, doc))).statusCode).toBe(404);
    s.close();
  });

  it('logout closes the stream', async () => {
    const u = await signup(ctx.app, 'notif-logout');
    const s = await openStream(u.client);
    await s.waitFor((e) => e.event === 'ready');
    expect(ctx.app.notificationStreams.count(u.user.id)).toBe(1);
    await u.client.req('POST', '/api/v1/auth/logout');
    for (let i = 0; i < 50 && !s.closed; i++) await new Promise((r) => setTimeout(r, 20));
    expect(s.closed).toBe(true);
    expect(ctx.app.notificationStreams.count(u.user.id)).toBe(0);
  });

  it('limits open streams per user', async () => {
    const u = await signup(ctx.app, 'notif-many');
    const open: Sse[] = [];
    for (let i = 0; i < 10; i++) open.push(await openStream(u.client));
    const extra = await openStream(u.client);
    expect(extra.status).toBe(429);
    open.forEach((s) => s.close());
  });
});
