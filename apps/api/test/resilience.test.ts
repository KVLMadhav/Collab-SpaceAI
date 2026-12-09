import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID as uuid } from 'node:crypto';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import { MSG_SYNC, canonicalJson, materialize, reconcile, type NoteContent, type RichTextContent } from '@collab/shared';
import { createTestApp, signup, type Client, type TestCtx } from './helpers.ts';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './env.ts';
import { TestPeer } from './collab-client.ts';
import { FaultProxy } from './fault-proxy.ts';

/**
 * Day 7: collaboration failure and recovery with DELIBERATELY INJECTED faults. PostgreSQL and Redis are
 * reached through a TCP proxy that the test cuts and restores; the real local services are untouched.
 */
const FAST = {
  COLLAB_SNAPSHOT_DEBOUNCE_MS: '50',
  COLLAB_SNAPSHOT_MAX_WAIT_MS: '200',
  COLLAB_PERSIST_DELAY_MS: '10',
  COLLAB_ROOM_IDLE_MS: '200',
  COLLAB_HEARTBEAT_MS: '60000',
  COLLAB_AUTH_RECHECK_MS: '60000',
  OUTBOX_WORKER_ENABLED: 'false',
  AI_INDEXER_ENABLED: 'false',
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function eventually(f: () => Promise<boolean> | boolean, label: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  const ok = async () => {
    try {
      return await f();
    } catch {
      return false;
    }
  };
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await sleep(50);
  }
}
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const noteText = (c: unknown) => (c as NoteContent).text;

let pgProxy: FaultProxy;
let redisProxy: FaultProxy;
let ctx: TestCtx;
let base: string;
let owner: Client;
let editor: Client;
let ws: string;
const peers: TestPeer[] = [];

async function newSheet(type: string, by = owner): Promise<string> {
  const res = await by.req('POST', `/api/v1/workspaces/${ws}/sheets`, { type, title: type });
  expect(res.statusCode).toBe(201);
  return res.json().id;
}
function peer(sheet: string, type: 'NOTE' | 'RICH_TEXT', c: Client, at = base) {
  const p = new TestPeer(at, ws, sheet, type, c);
  peers.push(p);
  return p;
}
const setNote = (p: TestPeer, text: string) => p.edit((c) => ({ ...(c as NoteContent), text }));

beforeAll(async () => {
  const pgUrl = new URL(TEST_DATABASE_URL);
  const redisUrl = new URL(TEST_REDIS_URL);
  pgProxy = await new FaultProxy(pgUrl.hostname, Number(pgUrl.port || 5432)).start();
  redisProxy = await new FaultProxy(redisUrl.hostname, Number(redisUrl.port || 6379)).start();
  ctx = await createTestApp({ ...FAST, DATABASE_URL: pgProxy.url(TEST_DATABASE_URL), REDIS_URL: redisProxy.url(TEST_REDIS_URL) });
  base = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  const o = await signup(ctx.app, 'owner');
  owner = o.client;
  const e = await signup(ctx.app, 'editor');
  editor = e.client;
  ws = (await owner.req('POST', '/api/v1/workspaces', { name: 'Faults' })).json().id;
  expect((await owner.req('POST', `/api/v1/workspaces/${ws}/members`, { email: e.email, role: 'EDITOR' })).statusCode).toBe(201);
});

afterAll(async () => {
  pgProxy.restore();
  redisProxy.restore();
  for (const p of peers) p.close();
  await ctx.close();
  await pgProxy.close();
  await redisProxy.close();
});

describe('PostgreSQL unavailable (injected)', () => {
  it('readiness reports 503 while live editing continues in memory; edits are stored once the database returns', async () => {
    const sheet = await newSheet('NOTE');
    const a = await peer(sheet, 'NOTE', owner).connect();
    const b = await peer(sheet, 'NOTE', editor).connect();
    setNote(a, 'before outage');
    await a.synced();

    pgProxy.cut();
    expect((await ctx.app.inject({ method: 'GET', url: '/health/ready' })).statusCode).toBe(503);
    // Connected clients still see each other's edits (the room is in memory) ...
    setNote(a, 'typed during the outage');
    await b.until(() => noteText(b.view()) === 'typed during the outage', 'relay during outage');
    // ... but nothing is acknowledged as saved.
    await sleep(300);
    expect(a.savedN).toBeLessThan(a.sent);
    // REST reads fail cleanly with a JSON 500/503, not a hang or a crash.
    const res = await owner.req('GET', `/api/v1/workspaces/${ws}/sheets/${sheet}/content`);
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(res.json().error.code).toBeTruthy();

    pgProxy.restore();
    await a.synced(); // the hub retried and stored the edits
    await eventually(async () => (await ctx.app.inject({ method: 'GET', url: '/health/ready' })).statusCode === 200, 'ready again');
    await eventually(async () => {
      const r = await owner.req('GET', `/api/v1/workspaces/${ws}/sheets/${sheet}/content`);
      return r.statusCode === 200 && noteText(r.json().content) === 'typed during the outage';
    }, 'stored after recovery');
  });

  it('the process survives the database dropping idle connections (no unhandled pool error)', async () => {
    // Fill the pool with idle connections, then reset them all.
    await Promise.all(Array.from({ length: 5 }, () => owner.req('GET', `/api/v1/workspaces/${ws}`)));
    pgProxy.cut();
    await sleep(200);
    pgProxy.restore();
    await eventually(async () => (await owner.req('GET', `/api/v1/workspaces/${ws}`)).statusCode === 200, 'requests work again');
  });
});

describe('Redis unavailable (injected)', () => {
  it('readiness reports 503, requests fail closed with JSON errors, and everything recovers when Redis returns', async () => {
    const sheet = await newSheet('NOTE');
    const a = await peer(sheet, 'NOTE', owner).connect();
    const b = await peer(sheet, 'NOTE', editor).connect();
    redisProxy.cut();
    await sleep(100);
    const ready = await ctx.app.inject({ method: 'GET', url: '/health/ready' });
    expect(ready.statusCode).toBe(503);
    expect(ready.json().checks.redis).toBe('unavailable');
    // Live editing on one instance does not need Redis (Redis only relays between instances).
    setNote(a, 'typed while redis is down');
    await b.until(() => noteText(b.view()) === 'typed while redis is down', 'relay without redis');
    await a.synced();
    // The shared rate limiter cannot count, so requests are refused rather than let through unlimited.
    const res = await owner.req('GET', `/api/v1/workspaces/${ws}`);
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(res.json().error).toBeTruthy();

    redisProxy.restore();
    await eventually(async () => (await owner.req('GET', `/api/v1/workspaces/${ws}`)).statusCode === 200, 'requests work again', 15_000);
    expect((await ctx.app.inject({ method: 'GET', url: '/health/ready' })).statusCode).toBe(200);
  });
});

describe('server restart and stale clients', () => {
  it('a client that keeps editing while the server restarts converges with a client that joins the new server', async () => {
    const sheet = await newSheet('NOTE');
    const a = await peer(sheet, 'NOTE', owner).connect();
    setNote(a, 'one');
    await a.synced();
    const state = Y.encodeStateAsUpdate(a.doc);
    // Graceful restart: close the whole app (flushes rooms), start a new one on the same data.
    const other = await createTestApp({ ...FAST, DATABASE_URL: pgProxy.url(TEST_DATABASE_URL), REDIS_URL: redisProxy.url(TEST_REDIS_URL) });
    const otherBase = await other.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      await ctx.app.collab.close();
      await a.closed();
      // Offline edit on the old client's document while it is disconnected.
      setNote(a, 'one + offline two');
      // It reconnects to the new server with its local document (as the browser provider does).
      const a2 = peer(sheet, 'NOTE', owner, otherBase);
      Y.applyUpdate(a2.doc, Y.encodeStateAsUpdate(a.doc), 'remote');
      a2.epoch = a.epoch;
      await a2.connect();
      const b = await peer(sheet, 'NOTE', editor, otherBase).connect();
      await b.until(() => noteText(b.view()) === 'one + offline two', 'offline edit arrives');
      expect(same(a2.view(), b.view())).toBe(true);
      expect(state.length).toBeGreaterThan(0);
      a2.close();
      b.close();
    } finally {
      await other.close();
    }
  });
});

describe('duplicate and reordered updates', () => {
  it('updates delivered out of order are held until their dependencies arrive, then stored', async () => {
    // A fresh app: the restart test above closed the first app's hub.
    const app2 = await createTestApp(FAST);
    const base2 = await app2.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const sheet = await newSheet('RICH_TEXT');
      const a = new TestPeer(base2, ws, sheet, 'RICH_TEXT', owner);
      peers.push(a);
      await a.connect();
      await a.until(() => (a.view() as RichTextContent).blocks !== undefined, 'loaded');
      // Build two dependent updates on a separate document that starts from the server's state.
      const local = new Y.Doc();
      Y.applyUpdate(local, Y.encodeStateAsUpdate(a.doc));
      const updates: Uint8Array[] = [];
      local.on('update', (u: Uint8Array) => updates.push(u));
      const view = () => materialize(local, 'RICH_TEXT') as RichTextContent;
      const id = uuid();
      let base = view();
      let next: RichTextContent = { ...base, blocks: [...base.blocks, { id, type: 'paragraph', spans: [{ text: 'first' }] }] };
      local.transact(() => reconcile(local, 'RICH_TEXT', next, base));
      base = view();
      next = { ...base, blocks: base.blocks.map((b) => (b.id === id ? { ...b, spans: [{ text: 'first then second' }] } : b)) };
      local.transact(() => reconcile(local, 'RICH_TEXT', next, base));
      expect(updates.length).toBe(2);
      const frame = (u: Uint8Array) => {
        const e = encoding.createEncoder();
        encoding.writeVarUint(e, MSG_SYNC);
        syncProtocol.writeUpdate(e, u);
        return encoding.toUint8Array(e);
      };
      // Second before first, and the first twice.
      a.sendRaw(frame(updates[1]!));
      a.sendRaw(frame(updates[0]!));
      a.sendRaw(frame(updates[0]!));
      const expected = view();
      // The server never echoes a sender's own updates, so a second client observes the merge.
      const b = new TestPeer(base2, ws, sheet, 'RICH_TEXT', editor);
      peers.push(b);
      await b.connect();
      await b.until(() => same(b.view(), expected), 'server merged out-of-order updates');
      await eventually(async () => {
        const r = await owner.req('GET', `/api/v1/workspaces/${ws}/sheets/${sheet}/content`);
        return r.statusCode === 200 && JSON.stringify(r.json().content).includes('first then second');
      }, 'stored');
      a.close();
      b.close();
    } finally {
      await app2.close();
    }
  });
});
