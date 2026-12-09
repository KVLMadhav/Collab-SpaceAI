import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { WorkspaceRole } from '@collab/shared';
import { Client, createTestApp, signup, type TestCtx } from './helpers.ts';

let ctx: TestCtx;
let wsA: string; // workspace under test
let wsB: string; // someone else's workspace
let sheetA: string;
let sheetB: string;
const users = {} as Record<WorkspaceRole | 'OUTSIDER', { client: Client; id: string; email: string }>;

beforeAll(async () => {
  ctx = await createTestApp();
  for (const role of ['OWNER', 'ADMIN', 'EDITOR', 'COMMENTER', 'VIEWER', 'OUTSIDER'] as const) {
    const s = await signup(ctx.app, role.toLowerCase());
    users[role] = { client: s.client, id: s.user.id, email: s.email };
  }
  const owner = users.OWNER.client;
  wsA = (await owner.req('POST', '/api/v1/workspaces', { name: 'Team A' })).json().id;
  for (const role of ['ADMIN', 'EDITOR', 'COMMENTER', 'VIEWER'] as const) {
    const res = await owner.req('POST', `/api/v1/workspaces/${wsA}/members`, { email: users[role].email, role });
    expect(res.statusCode).toBe(201);
  }
  sheetA = (await owner.req('POST', `/api/v1/workspaces/${wsA}/sheets`, { type: 'NOTE', title: 'A note' })).json().id;
  const outsider = users.OUTSIDER.client;
  wsB = (await outsider.req('POST', '/api/v1/workspaces', { name: 'Team B' })).json().id;
  sheetB = (await outsider.req('POST', `/api/v1/workspaces/${wsB}/sheets`, { type: 'TABLE', title: 'B secret' })).json().id;
});
afterAll(async () => ctx.close());

/** Each row: request builder and the expected status per role. 2xx means allowed. */
type Row = [name: string, run: (c: Client) => Promise<number>, expected: Record<WorkspaceRole, number>];
const ALL_OK = { OWNER: 200, ADMIN: 200, EDITOR: 200, COMMENTER: 200, VIEWER: 200 };

const matrix: Row[] = [
  ['read workspace', async (c) => (await c.req('GET', `/api/v1/workspaces/${wsA}`)).statusCode, ALL_OK],
  ['list members', async (c) => (await c.req('GET', `/api/v1/workspaces/${wsA}/members`)).statusCode, ALL_OK],
  ['list sheets', async (c) => (await c.req('GET', `/api/v1/workspaces/${wsA}/sheets`)).statusCode, ALL_OK],
  ['read sheet', async (c) => (await c.req('GET', `/api/v1/workspaces/${wsA}/sheets/${sheetA}`)).statusCode, ALL_OK],
  [
    'create sheet',
    async (c) => (await c.req('POST', `/api/v1/workspaces/${wsA}/sheets`, { type: 'NOTE', title: 'x' })).statusCode,
    { OWNER: 201, ADMIN: 201, EDITOR: 201, COMMENTER: 403, VIEWER: 403 },
  ],
  [
    'rename sheet',
    async (c) => (await c.req('PATCH', `/api/v1/workspaces/${wsA}/sheets/${sheetA}`, { title: 'renamed' })).statusCode,
    { OWNER: 200, ADMIN: 200, EDITOR: 200, COMMENTER: 403, VIEWER: 403 },
  ],
  [
    'move sheet',
    async (c) => (await c.req('POST', `/api/v1/workspaces/${wsA}/sheets/${sheetA}/move`, { index: 0 })).statusCode,
    { OWNER: 200, ADMIN: 200, EDITOR: 200, COMMENTER: 403, VIEWER: 403 },
  ],
  [
    'archive + restore sheet',
    async (c) => {
      const a = await c.req('POST', `/api/v1/workspaces/${wsA}/sheets/${sheetA}/archive`);
      if (a.statusCode !== 200) return a.statusCode;
      return (await c.req('POST', `/api/v1/workspaces/${wsA}/sheets/${sheetA}/restore`)).statusCode;
    },
    { OWNER: 200, ADMIN: 200, EDITOR: 200, COMMENTER: 403, VIEWER: 403 },
  ],
  [
    'read sheet content, revisions and links',
    async (c) => {
      for (const path of ['content', 'revisions', 'links']) {
        const res = await c.req('GET', `/api/v1/workspaces/${wsA}/sheets/${sheetA}/${path}`);
        if (res.statusCode !== 200) return res.statusCode;
      }
      return 200;
    },
    ALL_OK,
  ],
  [
    'save sheet content',
    async (c) => {
      const url = `/api/v1/workspaces/${wsA}/sheets/${sheetA}/content`;
      const { version } = (await c.req('GET', url)).json();
      return (await c.req('PUT', url, { baseVersion: version, content: { schemaVersion: 2, text: `edit ${randomUUID()}`, links: [] } }))
        .statusCode;
    },
    { OWNER: 200, ADMIN: 200, EDITOR: 200, COMMENTER: 403, VIEWER: 403 },
  ],
  [
    'restore a revision',
    async (c) => {
      const url = `/api/v1/workspaces/${wsA}/sheets/${sheetA}`;
      const { version } = (await c.req('GET', `${url}/content`)).json();
      const first = (await c.req('GET', `${url}/revisions?limit=100`)).json().items.at(-1);
      return (await c.req('POST', `${url}/revisions/${first.id}/restore`, { baseVersion: version })).statusCode;
    },
    { OWNER: 200, ADMIN: 200, EDITOR: 200, COMMENTER: 403, VIEWER: 403 },
  ],
  [
    'duplicate sheet',
    async (c) => (await c.req('POST', `/api/v1/workspaces/${wsA}/sheets/${sheetA}/duplicate`, {})).statusCode,
    { OWNER: 201, ADMIN: 201, EDITOR: 201, COMMENTER: 403, VIEWER: 403 },
  ],
  [
    'permanently delete an archived sheet',
    async (c) => {
      const owner = users.OWNER.client;
      const id = (await owner.req('POST', `/api/v1/workspaces/${wsA}/sheets`, { type: 'NOTE', title: 'doomed' })).json().id;
      await owner.req('POST', `/api/v1/workspaces/${wsA}/sheets/${id}/archive`);
      return (await c.req('DELETE', `/api/v1/workspaces/${wsA}/sheets/${id}`)).statusCode;
    },
    { OWNER: 204, ADMIN: 204, EDITOR: 403, COMMENTER: 403, VIEWER: 403 },
  ],
  [
    'rename workspace',
    async (c) => (await c.req('PATCH', `/api/v1/workspaces/${wsA}`, { name: 'Team A' })).statusCode,
    { OWNER: 200, ADMIN: 200, EDITOR: 403, COMMENTER: 403, VIEWER: 403 },
  ],
  [
    'add member',
    async (c) => {
      const extra = await signup(ctx.app, 'extra');
      return (await c.req('POST', `/api/v1/workspaces/${wsA}/members`, { email: extra.email, role: 'VIEWER' })).statusCode;
    },
    { OWNER: 201, ADMIN: 201, EDITOR: 403, COMMENTER: 403, VIEWER: 403 },
  ],
  [
    'read audit log',
    async (c) => (await c.req('GET', `/api/v1/workspaces/${wsA}/audit-events`)).statusCode,
    { OWNER: 200, ADMIN: 200, EDITOR: 403, COMMENTER: 403, VIEWER: 403 },
  ],
];

describe('role matrix (backend enforced)', () => {
  for (const [name, run, expected] of matrix) {
    for (const role of Object.keys(expected) as WorkspaceRole[]) {
      it(`${role} ${expected[role] < 300 ? 'can' : 'cannot'} ${name}`, async () => {
        expect(await run(users[role].client)).toBe(expected[role]);
      });
    }
  }
});

describe('workspace boundary: guessed IDs reveal nothing', () => {
  it('an outsider gets an identical 404 for a real workspace and a random one', async () => {
    const outsider = users.OUTSIDER.client;
    const real = await outsider.req('GET', `/api/v1/workspaces/${wsA}`);
    const fake = await outsider.req('GET', `/api/v1/workspaces/${randomUUID()}`);
    expect(real.statusCode).toBe(404);
    expect(fake.statusCode).toBe(404);
    const strip = (b: { error: { requestId: string } }) => ({ ...b.error, requestId: undefined });
    expect(strip(real.json())).toEqual(strip(fake.json()));
  });

  it('an outsider cannot list, read, create, rename or archive sheets in another workspace', async () => {
    const o = users.OUTSIDER.client;
    expect((await o.req('GET', `/api/v1/workspaces/${wsA}/sheets`)).statusCode).toBe(404);
    expect((await o.req('GET', `/api/v1/workspaces/${wsA}/sheets/${sheetA}`)).statusCode).toBe(404);
    expect((await o.req('POST', `/api/v1/workspaces/${wsA}/sheets`, { type: 'NOTE', title: 'x' })).statusCode).toBe(404);
    expect((await o.req('PATCH', `/api/v1/workspaces/${wsA}/sheets/${sheetA}`, { title: 'pwn' })).statusCode).toBe(404);
    expect((await o.req('POST', `/api/v1/workspaces/${wsA}/sheets/${sheetA}/archive`)).statusCode).toBe(404);
    expect((await o.req('GET', `/api/v1/workspaces/${wsA}/members`)).statusCode).toBe(404);
    for (const path of ['content', 'revisions', 'links']) {
      expect((await o.req('GET', `/api/v1/workspaces/${wsA}/sheets/${sheetA}/${path}`)).statusCode).toBe(404);
    }
    expect(
      (
        await o.req('PUT', `/api/v1/workspaces/${wsA}/sheets/${sheetA}/content`, {
          baseVersion: 1,
          content: { schemaVersion: 2, text: 'x', links: [] },
        })
      ).statusCode,
    ).toBe(404);
    expect((await o.req('POST', `/api/v1/workspaces/${wsA}/sheets/${sheetA}/duplicate`, {})).statusCode).toBe(404);
    expect((await o.req('DELETE', `/api/v1/workspaces/${wsA}/sheets/${sheetA}`)).statusCode).toBe(404);
  });

  it("a member of A cannot reach B's sheet by putting its ID under A's path", async () => {
    const owner = users.OWNER.client;
    const viaA = await owner.req('GET', `/api/v1/workspaces/${wsA}/sheets/${sheetB}`);
    const random = await owner.req('GET', `/api/v1/workspaces/${wsA}/sheets/${randomUUID()}`);
    expect(viaA.statusCode).toBe(404);
    expect(random.statusCode).toBe(404);
    expect(viaA.json().error.message).toBe(random.json().error.message);
    expect((await owner.req('PATCH', `/api/v1/workspaces/${wsA}/sheets/${sheetB}`, { title: 'pwn' })).statusCode).toBe(404);
    expect((await owner.req('GET', `/api/v1/workspaces/${wsB}/sheets/${sheetB}`)).statusCode).toBe(404);
  });

  it("the workspace list only contains the caller's workspaces", async () => {
    const ids = (await users.VIEWER.client.req('GET', '/api/v1/workspaces')).json().items.map((w: { id: string }) => w.id);
    expect(ids).toContain(wsA);
    expect(ids).not.toContain(wsB);
  });
});

describe('identity comes from credentials, not the request', () => {
  it('ignores a userId/createdBy smuggled into the body', async () => {
    const res = await users.EDITOR.client.req('POST', `/api/v1/workspaces/${wsA}/sheets`, {
      type: 'NOTE',
      title: 'smuggle',
      createdBy: users.OWNER.id,
      userId: users.OWNER.id,
      role: 'OWNER',
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().createdBy).toBe(users.EDITOR.id);
  });
});

describe('membership rules', () => {
  it('an ADMIN cannot grant OWNER or change an OWNER', async () => {
    const admin = users.ADMIN.client;
    const extra = await signup(ctx.app, 'promote');
    expect((await admin.req('POST', `/api/v1/workspaces/${wsA}/members`, { email: extra.email, role: 'OWNER' })).statusCode).toBe(403);
    expect((await admin.req('PATCH', `/api/v1/workspaces/${wsA}/members/${users.OWNER.id}`, { role: 'VIEWER' })).statusCode).toBe(403);
    expect((await admin.req('DELETE', `/api/v1/workspaces/${wsA}/members/${users.OWNER.id}`)).statusCode).toBe(403);
  });

  it('the last OWNER cannot be demoted or leave', async () => {
    const owner = users.OWNER.client;
    const demote = await owner.req('PATCH', `/api/v1/workspaces/${wsA}/members/${users.OWNER.id}`, { role: 'ADMIN' });
    expect(demote.statusCode).toBe(409);
    expect(demote.json().error.code).toBe('LAST_OWNER');
    expect((await owner.req('DELETE', `/api/v1/workspaces/${wsA}/members/${users.OWNER.id}`)).statusCode).toBe(409);
  });

  it('a role change applies to the very next request, and removal locks the user out', async () => {
    const victim = await signup(ctx.app, 'demoted');
    const owner = users.OWNER.client;
    await owner.req('POST', `/api/v1/workspaces/${wsA}/members`, { email: victim.email, role: 'EDITOR' });
    expect((await victim.client.req('PATCH', `/api/v1/workspaces/${wsA}/sheets/${sheetA}`, { title: 'by editor' })).statusCode).toBe(200);

    await owner.req('PATCH', `/api/v1/workspaces/${wsA}/members/${victim.user.id}`, { role: 'VIEWER' });
    expect((await victim.client.req('PATCH', `/api/v1/workspaces/${wsA}/sheets/${sheetA}`, { title: 'by viewer' })).statusCode).toBe(403);

    expect((await owner.req('DELETE', `/api/v1/workspaces/${wsA}/members/${victim.user.id}`)).statusCode).toBe(204);
    expect((await victim.client.req('GET', `/api/v1/workspaces/${wsA}/sheets`)).statusCode).toBe(404);
  });

  it('a revoked session cannot use its still-unexpired access token on workspace routes', async () => {
    const s = await signup(ctx.app, 'revoked');
    const ws = (await s.client.req('POST', '/api/v1/workspaces', { name: 'mine' })).json().id;
    const access = s.client.cookies.get('csa_access')!;
    await s.client.req('POST', '/api/v1/auth/logout');
    const replay = new Client(ctx.app);
    replay.cookies.set('csa_access', access);
    expect((await replay.req('GET', `/api/v1/workspaces/${ws}/sheets`)).statusCode).toBe(401);
  });
});
