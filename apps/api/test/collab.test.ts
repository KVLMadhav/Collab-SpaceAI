import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID as uuid } from 'node:crypto';
import pg from 'pg';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import {
  CLOSE,
  MSG_AWARENESS,
  canonicalJson,
  materialize,
  type NoteContent,
  type RichTextContent,
  type SheetContent,
  type TableContent,
  type TaskBoardContent,
} from '@collab/shared';
import { createTestApp, signup, type Client, type TestCtx } from './helpers.ts';
import { TEST_DATABASE_URL } from './env.ts';
import { TestPeer } from './collab-client.ts';
import * as store from '../src/modules/collaboration/store.ts';

/**
 * Integration tests for real-time collaboration: real HTTP server, real WebSockets, real
 * PostgreSQL and Redis, real Yjs documents on both sides.
 */
const FAST = {
  COLLAB_SNAPSHOT_DEBOUNCE_MS: '50',
  COLLAB_SNAPSHOT_MAX_WAIT_MS: '200',
  COLLAB_PERSIST_DELAY_MS: '10',
  COLLAB_ROOM_IDLE_MS: '100',
  COLLAB_HEARTBEAT_MS: '200',
  COLLAB_AUTH_RECHECK_MS: '60000',
  COLLAB_COMPACT_AFTER_UPDATES: '10',
};

let ctx: TestCtx;
let base: string;
let pool: pg.Pool;
let owner: Client;
let ownerId: string;
let editor: Client;
let editorId: string;
let viewer: Client;
let outsider: Client;
let ws: string;
let otherWs: string;
let otherSheet: string;
const peers: TestPeer[] = [];

const sheetsUrl = (w = ws) => `/api/v1/workspaces/${w}/sheets`;
async function newSheet(type: string, by = owner, w = ws): Promise<string> {
  const res = await by.req('POST', sheetsUrl(w), { type, title: type });
  expect(res.statusCode).toBe(201);
  return res.json().id;
}
async function head(sheetId: string) {
  const res = await owner.req('GET', `${sheetsUrl()}/${sheetId}/content`);
  expect(res.statusCode).toBe(200);
  return res.json() as { version: number; content: SheetContent; latestRevision: { number: number } };
}
function peer(
  sheetId: string,
  type: SheetContent extends never ? never : string,
  client: Client,
  opts: ConstructorParameters<typeof TestPeer>[5] = {},
  w = ws,
) {
  const p = new TestPeer(base, w, sheetId, type as never, client, opts);
  peers.push(p);
  return p;
}
const para = (text: string, id = uuid()) => ({ id, type: 'paragraph' as const, spans: text ? [{ text }] : [] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function eventually(f: () => Promise<boolean> | boolean, label: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await f())) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await sleep(25);
  }
}
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

beforeAll(async () => {
  ctx = await createTestApp(FAST);
  base = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  const o = await signup(ctx.app, 'owner');
  owner = o.client;
  ownerId = o.user.id;
  const e = await signup(ctx.app, 'editor');
  editor = e.client;
  editorId = e.user.id;
  const v = await signup(ctx.app, 'viewer');
  viewer = v.client;
  const out = await signup(ctx.app, 'outsider');
  outsider = out.client;
  ws = (await owner.req('POST', '/api/v1/workspaces', { name: 'Live' })).json().id;
  expect((await owner.req('POST', `/api/v1/workspaces/${ws}/members`, { email: e.email, role: 'EDITOR' })).statusCode).toBe(201);
  expect((await owner.req('POST', `/api/v1/workspaces/${ws}/members`, { email: v.email, role: 'VIEWER' })).statusCode).toBe(201);
  otherWs = (await outsider.req('POST', '/api/v1/workspaces', { name: 'Elsewhere' })).json().id;
  otherSheet = await newSheet('RICH_TEXT', outsider, otherWs);
});

afterAll(async () => {
  for (const p of peers) p.close();
  await pool.end();
  await ctx.close();
});

describe('room authorization', () => {
  it('an upgrade without a session gets HTTP 401 and no socket', async () => {
    const sheet = await newSheet('NOTE');
    const anon = { cookies: new Map() } as unknown as Client;
    await expect(peer(sheet, 'NOTE', anon).connect()).rejects.toThrow('HTTP 401');
  });

  it('a foreign browser Origin is refused before the upgrade (cross-site WebSocket hijacking)', async () => {
    const sheet = await newSheet('NOTE');
    await expect(peer(sheet, 'NOTE', owner, { origin: 'https://evil.example' }).connect()).rejects.toThrow('HTTP 403');
  });

  it('outsiders, guessed IDs and sheets of another workspace all get the same NOT_FOUND close', async () => {
    const sheet = await newSheet('NOTE');
    for (const [w, s, who] of [
      [ws, sheet, outsider],
      [ws, uuid(), owner],
      [ws, otherSheet, owner], // a real sheet ID, but from another workspace: the room comes from the DB row, not the URL
      [otherWs, otherSheet, owner],
    ] as const) {
      const p = peer(s, 'NOTE', who, {}, w);
      await expect(p.connect()).rejects.toThrow();
      expect(p.closeCode).toBe(CLOSE.NOT_FOUND);
      expect(p.controls).toEqual([{ t: 'error', code: 'NOT_FOUND', message: 'Sheet not found' }]);
    }
  });

  it('a client speaking another protocol version is told to reload', async () => {
    const sheet = await newSheet('NOTE');
    const p = peer(sheet, 'NOTE', owner, { protocol: 99 });
    await expect(p.connect()).rejects.toThrow();
    expect(p.closeCode).toBe(CLOSE.PROTOCOL_MISMATCH);
  });
});

describe('convergence through the server', () => {
  it('two editors typing in the same block converge; the stored snapshot equals both clients', async () => {
    const sheet = await newSheet('RICH_TEXT');
    const a = await peer(sheet, 'RICH_TEXT', owner).connect();
    const b = await peer(sheet, 'RICH_TEXT', editor).connect();
    const block = para('Hello world');
    a.edit(() => ({ schemaVersion: 2, blocks: [block] }));
    await b.until(() => JSON.stringify(b.view()).includes('Hello world'), 'b sees block');
    // Concurrent edits: neither has seen the other's change when making it.
    a.edit(() => ({ schemaVersion: 2, blocks: [para('Hello brave world', block.id)] }));
    b.edit(() => ({ schemaVersion: 2, blocks: [para('Hello world!!!', block.id), para('second')] }));
    await a.synced();
    await b.synced();
    await a.until(() => same(a.view(), b.view()), 'convergence');
    const text = (a.view() as RichTextContent).blocks[0]!;
    expect('spans' in text && text.spans[0]!.text).toBe('Hello brave world!!!');
    await eventually(
      async () => same((await head(sheet)).content, materialize(a.doc, 'RICH_TEXT', { mode: 'storage' })),
      'snapshot matches',
    );
  });

  it('a client that missed updates while disconnected catches up and its offline edits arrive', async () => {
    const sheet = await newSheet('TASK_BOARD');
    const a = await peer(sheet, 'TASK_BOARD', owner).connect();
    const b = await peer(sheet, 'TASK_BOARD', editor).connect();
    const col1 = uuid();
    const col2 = uuid();
    const task = uuid();
    a.edit(() => ({
      schemaVersion: 2,
      columns: [
        { id: col1, name: 'Todo', category: 'todo' },
        { id: col2, name: 'Done', category: 'done' },
      ],
      labels: [],
      tasks: [{ id: task, columnId: col1, title: 'Write report', description: '', assigneeIds: [], dueDate: null, labelIds: [] }],
    }));
    await b.until(() => (b.view() as TaskBoardContent).tasks.length === 1, 'b has task');
    b.close();
    await b.closed();
    // While b is away: a adds tasks; b moves the task and renames it offline.
    for (let i = 0; i < 5; i++) {
      a.edit((c) => {
        const t = c as TaskBoardContent;
        return {
          ...t,
          tasks: [
            ...t.tasks,
            { id: uuid(), columnId: col1, title: `Online ${i}`, description: '', assigneeIds: [], dueDate: null, labelIds: [] },
          ],
        };
      });
    }
    b.edit((c) => {
      const t = c as TaskBoardContent;
      const mine = t.tasks.find((x) => x.id === task)!;
      return { ...t, tasks: [...t.tasks.filter((x) => x.id !== task), { ...mine, columnId: col2, title: 'Write report (offline)' }] };
    });
    await a.synced();
    await b.connect(); // hello carries b's epoch, then a state-vector exchange
    await b.until(() => (b.view() as TaskBoardContent).tasks.length === 6, 'b caught up');
    await a.until(() => JSON.stringify(a.view()).includes('(offline)'), 'a got offline edit');
    expect(same(a.view(), b.view())).toBe(true);
    const moved = (a.view() as TaskBoardContent).tasks.find((x) => x.id === task)!;
    expect(moved.columnId).toBe(col2);
    await b.synced();
    await eventually(async () => same((await head(sheet)).content, materialize(a.doc, 'TASK_BOARD', { mode: 'storage' })), 'snapshot');
  });

  it('a duplicated update is harmless: no new row, same document, still acknowledged', async () => {
    const sheet = await newSheet('NOTE');
    const a = await peer(sheet, 'NOTE', owner).connect();
    let captured: Uint8Array | null = null;
    a.doc.once('update', (u: Uint8Array) => (captured = u));
    a.edit(() => ({ schemaVersion: 2, text: 'once', links: [] }));
    await a.synced();
    await sleep(50);
    const rows = async () =>
      Number((await pool.query('SELECT count(*) FROM sheet_crdt_updates WHERE sheet_id = $1', [sheet])).rows[0].count);
    const before = await rows();
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, 0);
    encoding.writeVarUint(e, 2);
    encoding.writeVarUint8Array(e, captured!);
    for (let i = 0; i < 3; i++) {
      a.sent++;
      a.sendRaw(encoding.toUint8Array(e));
    }
    await a.synced();
    await sleep(100);
    expect(await rows()).toBe(before);
    expect((a.view() as NoteContent).text).toBe('once');
  });

  it('a REST save reaches live clients as a merge', async () => {
    const sheet = await newSheet('NOTE');
    const a = await peer(sheet, 'NOTE', editor).connect();
    const h = await head(sheet);
    const res = await owner.req('PUT', `${sheetsUrl()}/${sheet}/content`, {
      baseVersion: h.version,
      content: { schemaVersion: 2, text: 'from REST', links: [] },
    });
    expect(res.statusCode).toBe(200);
    await a.until(() => (a.view() as NoteContent).text === 'from REST', 'rest save live');
  });
});

describe('permissions on live connections', () => {
  it('a viewer receives updates but cannot change the document', async () => {
    const sheet = await newSheet('NOTE');
    const a = await peer(sheet, 'NOTE', owner).connect();
    const v = await peer(sheet, 'NOTE', viewer).connect();
    expect(v.controls.find((c) => c.t === 'welcome')).toMatchObject({ canEdit: false, role: 'VIEWER' });
    a.edit(() => ({ schemaVersion: 2, text: 'owner text', links: [] }));
    await v.until(() => (v.view() as NoteContent).text === 'owner text', 'viewer sees');
    v.edit(() => ({ schemaVersion: 2, text: 'viewer vandalism', links: [] }));
    await v.until(() => v.controls.some((c) => c.t === 'error' && c.code === 'READ_ONLY'), 'read only error');
    await sleep(100);
    expect((a.view() as NoteContent).text).toBe('owner text');
    await eventually(async () => ((await head(sheet)).content as NoteContent).text === 'owner text', 'head');
  });

  it('a role downgrade blocks the very next update, without reconnecting', async () => {
    const sheet = await newSheet('NOTE');
    const a = await peer(sheet, 'NOTE', owner).connect();
    const e = await peer(sheet, 'NOTE', editor).connect();
    e.edit(() => ({ schemaVersion: 2, text: 'allowed', links: [] }));
    await a.until(() => (a.view() as NoteContent).text === 'allowed', 'editor edit lands');
    const res = await owner.req('PATCH', `/api/v1/workspaces/${ws}/members/${editorId}`, { role: 'COMMENTER' });
    expect(res.statusCode).toBe(200);
    // Sent immediately after the role change response.
    e.edit(() => ({ schemaVersion: 2, text: 'allowed + not allowed', links: [] }));
    await e.until(() => e.controls.some((c) => c.t === 'error' && c.code === 'READ_ONLY'), 'blocked');
    expect(e.controls).toContainEqual({ t: 'permission', canEdit: false, role: 'COMMENTER', sheetStatus: 'ACTIVE' });
    await sleep(100);
    expect((a.view() as NoteContent).text).toBe('allowed');
    await owner.req('PATCH', `/api/v1/workspaces/${ws}/members/${editorId}`, { role: 'EDITOR' });
  });

  it('removing a member closes their socket with ACCESS_REVOKED', async () => {
    const extra = await signup(ctx.app, 'temp');
    await owner.req('POST', `/api/v1/workspaces/${ws}/members`, { email: extra.email, role: 'EDITOR' });
    const sheet = await newSheet('NOTE');
    const p = await peer(sheet, 'NOTE', extra.client).connect();
    expect((await owner.req('DELETE', `/api/v1/workspaces/${ws}/members/${extra.user.id}`)).statusCode).toBe(204);
    expect(await p.closed()).toBe(CLOSE.ACCESS_REVOKED);
  });

  it('logging out closes sockets opened with that session', async () => {
    const u = await signup(ctx.app, 'leaver');
    await owner.req('POST', `/api/v1/workspaces/${ws}/members`, { email: u.email, role: 'EDITOR' });
    const sheet = await newSheet('NOTE');
    const p = await peer(sheet, 'NOTE', u.client).connect();
    expect((await u.client.req('POST', '/api/v1/auth/logout')).statusCode).toBeLessThan(300);
    expect(await p.closed()).toBe(CLOSE.UNAUTHENTICATED);
  });

  it('archiving a sheet makes live editors read-only', async () => {
    const sheet = await newSheet('NOTE');
    const p = await peer(sheet, 'NOTE', editor).connect();
    expect((await owner.req('POST', `${sheetsUrl()}/${sheet}/archive`)).statusCode).toBe(200);
    await p.until(() => p.controls.some((c) => c.t === 'permission' && !c.canEdit && c.sheetStatus === 'ARCHIVED'), 'downgraded');
  });
});

describe('presence and cursors', () => {
  it('awareness carries server-set names (no email), is per connection, and never reaches PostgreSQL', async () => {
    const sheet = await newSheet('NOTE');
    const audit = async () => Number((await pool.query('SELECT count(*) FROM audit_events')).rows[0].count);
    const auditBefore = await audit();
    const a = await peer(sheet, 'NOTE', owner).connect();
    const b = await peer(sheet, 'NOTE', editor).connect();
    // a lies about its name and tries to inject an email field.
    for (let i = 0; i < 30; i++) {
      a.awareness.setLocalState({
        user: { id: editorId, name: 'Not me', color: '#000000' },
        email: 'leak@example.test',
        cursor: { field: 'text', anchor: { i }, head: { i } },
      });
      await sleep(5);
    }
    await b.until(
      () => [...b.awareness.getStates().values()].some((s) => (s as { cursor?: { anchor?: { i?: number } } }).cursor?.anchor?.i === 29),
      'b sees a cursor',
    );
    const stateOfA = b.awareness.getStates().get(a.doc.clientID) as Record<string, unknown>;
    expect(stateOfA.user).toEqual({ id: ownerId, name: 'owner', color: expect.stringMatching(/^#/) });
    expect(JSON.stringify(stateOfA)).not.toContain('leak@example.test');
    expect(b.rawFrames.some((f) => f.toString('latin1').includes('@example.test'))).toBe(false);

    // Workspace presence (Redis): both users, display names only.
    const pres = (await owner.req('GET', `/api/v1/workspaces/${ws}/presence`)).json().items as Array<{
      userId: string;
      displayName: string;
      sheetIds: string[];
    }>;
    expect(
      pres
        .filter((x) => x.sheetIds.includes(sheet))
        .map((x) => x.userId)
        .sort(),
    ).toEqual([ownerId, editorId].sort());
    expect(JSON.stringify(pres)).not.toContain('@');
    expect((await outsider.req('GET', `/api/v1/workspaces/${ws}/presence`)).statusCode).toBe(404);

    // Cursor traffic created no rows anywhere durable.
    expect(await audit()).toBe(auditBefore);
    const crdtRows = await pool.query('SELECT count(*) FROM sheet_crdt_updates WHERE sheet_id = $1', [sheet]);
    expect(Number(crdtRows.rows[0].count)).toBe(0);
    const dbText = await pool.query(
      `SELECT count(*) FROM sheet_crdt_documents d WHERE position('anchor' in encode(d.snapshot, 'escape')) > 0`,
    );
    expect(Number(dbText.rows[0].count)).toBe(0);

    // a disconnects: its awareness state is removed for b, and presence drops it.
    a.close();
    await b.until(() => !b.awareness.getStates().has(a.doc.clientID), 'awareness removed');
    await eventually(async () => {
      const items = (await owner.req('GET', `/api/v1/workspaces/${ws}/presence`)).json().items as Array<{
        userId: string;
        sheetIds: string[];
      }>;
      return !items.some((x) => x.userId === ownerId && x.sheetIds.includes(sheet));
    }, 'presence removed');
  });

  it('presence entries expire without a heartbeat', async () => {
    await ctx.app.deps.redis.zadd(`presence:${ws}`, Date.now() - 1, `${editorId}|${uuid()}|stale`);
    const items = (await owner.req('GET', `/api/v1/workspaces/${ws}/presence`)).json().items as Array<{ sheetIds: string[] }>;
    expect(JSON.stringify(items)).not.toContain('stale');
    expect(await ctx.app.deps.redis.zscore(`presence:${ws}`, `${editorId}|x|stale`)).toBeNull();
  });

  it('a connection cannot speak for another connection’s awareness client ID', async () => {
    const sheet = await newSheet('NOTE');
    const a = await peer(sheet, 'NOTE', owner).connect();
    const b = await peer(sheet, 'NOTE', editor).connect();
    a.awareness.setLocalState({ cursor: null, focus: null });
    await b.until(() => b.awareness.getStates().has(a.doc.clientID), 'b sees a');
    // b forges an awareness update for a's client ID.
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MSG_AWARENESS);
    const inner = encoding.createEncoder();
    encoding.writeVarUint(inner, 1);
    encoding.writeVarUint(inner, a.doc.clientID);
    encoding.writeVarUint(inner, 999);
    encoding.writeVarString(inner, JSON.stringify({ focus: { itemId: 'forged' } }));
    encoding.writeVarUint8Array(e, encoding.toUint8Array(inner));
    b.sendRaw(encoding.toUint8Array(e));
    await sleep(150);
    expect(JSON.stringify(a.awareness.getStates().get(a.doc.clientID))).not.toContain('forged');
  });
});

describe('versions, restore and recovery', () => {
  it('"Save version" stores a revision built from the shared document', async () => {
    const sheet = await newSheet('NOTE');
    const a = await peer(sheet, 'NOTE', owner).connect();
    const b = await peer(sheet, 'NOTE', editor).connect();
    a.edit(() => ({ schemaVersion: 2, text: 'A', links: [] }));
    b.edit((c) => ({ ...(c as NoteContent), text: `${(c as NoteContent).text}B` }));
    await a.synced();
    await b.synced();
    await a.until(() => same(a.view(), b.view()), 'converged');
    const res = await editor.req('POST', `${sheetsUrl()}/${sheet}/checkpoint`, { label: 'Both edits' });
    expect(res.statusCode).toBe(200);
    const rev = res.json().revisionsCreated.find((r: { reason: string }) => r.reason === 'checkpoint');
    expect(rev.label).toBe('Both edits');
    const detail = (await owner.req('GET', `${sheetsUrl()}/${sheet}/revisions/${rev.id}`)).json();
    expect(detail.content).toEqual(materialize(a.doc, 'NOTE', { mode: 'storage' }));
    expect((await viewer.req('POST', `${sheetsUrl()}/${sheet}/checkpoint`, {})).statusCode).toBe(403);
    expect((await outsider.req('POST', `${sheetsUrl()}/${sheet}/checkpoint`, {})).statusCode).toBe(404);
  });

  it('restore starts a new epoch: clients reset, and an old offline client cannot overwrite the restored document', async () => {
    const sheet = await newSheet('NOTE');
    const a = await peer(sheet, 'NOTE', owner).connect();
    a.edit(() => ({ schemaVersion: 2, text: 'version one', links: [] }));
    await a.synced();
    const cp = await owner.req('POST', `${sheetsUrl()}/${sheet}/checkpoint`, { label: 'v1' });
    const v1 = cp.json().revisionsCreated.at(-1).id as string;
    a.edit(() => ({ schemaVersion: 2, text: 'version two', links: [] }));
    await a.synced();
    // b holds the old epoch and goes offline with an edit.
    const b = await peer(sheet, 'NOTE', editor).connect();
    await b.until(() => (b.view() as NoteContent).text === 'version two', 'b synced');
    const oldEpoch = b.epoch!;
    b.close();
    await b.closed();
    b.edit(() => ({ schemaVersion: 2, text: 'stale offline edit', links: [] }));

    // Live snapshots move the head version, so (like the web client) retry on a stale base version.
    let restore = await owner.req('POST', `${sheetsUrl()}/${sheet}/revisions/${v1}/restore`, { baseVersion: (await head(sheet)).version });
    for (let i = 0; i < 5 && restore.statusCode === 409; i++) {
      await sleep(100);
      restore = await owner.req('POST', `${sheetsUrl()}/${sheet}/revisions/${v1}/restore`, { baseVersion: (await head(sheet)).version });
    }
    expect(restore.statusCode).toBe(200);
    expect(await a.closed()).toBe(CLOSE.EPOCH_CHANGED);
    expect(a.controls).toContainEqual({ t: 'reset', epoch: oldEpoch + 1, reason: 'restored' });

    // b reconnects with its old epoch: told to reset, its stale edit is not applied.
    await b.connect();
    expect(b.controls[0]).toEqual({ t: 'reset', epoch: oldEpoch + 1, reason: 'epoch_mismatch' });
    await b.until(() => (b.view() as NoteContent).text === 'version one', 'b sees restored');
    await sleep(150);
    expect((await head(sheet)).content).toEqual({ schemaVersion: 2, text: 'version one', links: [] });
    // Direct store check: an update for the old epoch is refused.
    const doc = new Y.Doc();
    doc.getText('t:text').insert(0, 'zombie');
    expect(await store.appendUpdate(pool, ws, sheet, oldEpoch, Y.encodeStateAsUpdate(doc), ownerId)).toBe(false);
  });

  it('compaction folds the update log into the snapshot without losing anything, and a fresh server reloads it', async () => {
    const sheet = await newSheet('TABLE');
    const a = await peer(sheet, 'TABLE', owner).connect();
    const col = uuid();
    a.edit(() => ({ schemaVersion: 2, columns: [{ id: col, name: 'N', type: 'number' }], rows: [], sort: null }));
    for (let i = 0; i < 25; i++) {
      a.edit((c) => ({ ...(c as TableContent), rows: [...(c as TableContent).rows, { id: uuid(), cells: { [col]: i } }] }));
      await a.synced();
    }
    const rows = Number((await pool.query('SELECT count(*) FROM sheet_crdt_updates WHERE sheet_id = $1', [sheet])).rows[0].count);
    expect(rows).toBeLessThan(10); // compacted every 10 rows
    const expected = materialize(a.doc, 'TABLE', { mode: 'storage' });
    a.close();
    await a.closed();
    await sleep(300); // room idles out: final flush + compaction
    const loaded = await store.loadDoc(pool, ws, sheet);
    expect(materialize(loaded!.doc, 'TABLE', { mode: 'storage' })).toEqual(expected);
    // A second, independent server instance loads the same state from PostgreSQL.
    const other = await createTestApp(FAST);
    const otherBase = await other.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const p = new TestPeer(otherBase, ws, sheet, 'TABLE', owner);
      await p.connect();
      await p.until(() => (p.view() as TableContent).rows.length === 25, 'reloaded');
      expect(materialize(p.doc, 'TABLE', { mode: 'storage' })).toEqual(expected);
      p.close();
    } finally {
      await other.close();
    }
  });
});

describe('two API instances (Redis relay)', () => {
  it('clients on different instances converge, and a role change on one instance downgrades a socket on the other', async () => {
    const other = await createTestApp(FAST);
    const otherBase = await other.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const sheet = await newSheet('DIAGRAM');
      const a = await peer(sheet, 'DIAGRAM', owner).connect();
      const b = new TestPeer(otherBase, ws, sheet, 'DIAGRAM', editor);
      peers.push(b);
      await b.connect();
      const n1 = uuid();
      a.edit(() => ({
        schemaVersion: 2,
        nodes: [{ id: n1, type: 'rectangle', label: 'A', x: 0, y: 0, width: 100, height: 50 }],
        edges: [],
      }));
      await b.until(() => JSON.stringify(b.view()).includes(n1), 'relay a->b');
      b.edit(
        (c) =>
          ({
            ...(c as never as { nodes: unknown[] }),
            nodes: [{ id: n1, type: 'rectangle', label: 'A', x: 300, y: 200, width: 100, height: 50 }],
          }) as never,
      );
      await a.until(() => JSON.stringify(a.view()).includes('"x":300'), 'relay b->a');
      expect(same(a.view(), b.view())).toBe(true);
      await owner.req('PATCH', `/api/v1/workspaces/${ws}/members/${editorId}`, { role: 'VIEWER' });
      await b.until(() => b.controls.some((c) => c.t === 'permission' && !c.canEdit), 'downgrade across instances');
      await owner.req('PATCH', `/api/v1/workspaces/${ws}/members/${editorId}`, { role: 'EDITOR' });
      b.close();
    } finally {
      await other.close();
    }
  });
});

describe('limits and heartbeat', () => {
  it('a client that does not answer pings is disconnected', async () => {
    const sheet = await newSheet('NOTE');
    const p = await peer(sheet, 'NOTE', owner, { autoPong: false }).connect();
    expect(await p.closed(3000)).toBe(1006); // terminated
  });

  it('flooding messages closes the socket with RATE_LIMITED', async () => {
    const sheet = await newSheet('NOTE');
    const p = await peer(sheet, 'NOTE', owner).connect();
    for (let i = 0; i < 400; i++) p.control({ t: 'ping', at: i });
    expect(await p.closed()).toBe(CLOSE.RATE_LIMITED);
  });

  it('a frame over the size limit closes the socket (1009)', async () => {
    const sheet = await newSheet('NOTE');
    const p = await peer(sheet, 'NOTE', owner).connect();
    p.sendRaw(new Uint8Array(1024 * 1024 + 10));
    expect(await p.closed()).toBe(1009);
  });

  it('per-user connection limit gives a stable error', async () => {
    const limited = await createTestApp({ ...FAST, COLLAB_MAX_CONNECTIONS_PER_USER: '2' });
    const lb = await limited.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const sheet = await newSheet('NOTE');
      const ps = [0, 1, 2].map(() => new TestPeer(lb, ws, sheet, 'NOTE', owner));
      await ps[0]!.connect();
      await ps[1]!.connect();
      await expect(ps[2]!.connect()).rejects.toThrow();
      expect(ps[2]!.closeCode).toBe(CLOSE.TOO_MANY_CONNECTIONS);
      expect(ps[2]!.controls[0]).toMatchObject({ t: 'error', code: 'TOO_MANY_CONNECTIONS' });
      for (const p of ps) p.close();
    } finally {
      await limited.close();
    }
  });

  it('server logs contain no cookies or tokens from WebSocket upgrades', () => {
    const joined = ctx.logs.join('\n');
    expect(joined).not.toMatch(/csa_access=|csa_refresh=/);
  });
});

// Keep the ws import used (type-only usage elsewhere would be erased).
void WebSocket;
