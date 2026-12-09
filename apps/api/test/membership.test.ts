import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import WebSocket from 'ws';
import { createTestApp, signup, type TestCtx } from './helpers.ts';
import { TEST_DATABASE_URL } from './env.ts';
import { newSheet, setupTeam } from './day4-helpers.ts';
import { DAY4_TEST_ENV, clearRateLimits } from './day4-helpers.ts';
import { OutboxWorker } from '../src/modules/notification/worker.ts';

/** Day 4 permission changes: invitations, ownership transfer, owner-only rules, audit, live revocation. */
let ctx: TestCtx;
let pool: pg.Pool;
let base: string;
let t: Awaited<ReturnType<typeof setupTeam>>;
const m = (path = '') => `/api/v1/workspaces/${t.ws}${path}`;
const audit = async (action: string) =>
  (
    await pool.query(
      'SELECT actor_user_id, target_id, metadata FROM audit_events WHERE workspace_id = $1 AND action = $2 ORDER BY id DESC',
      [t.ws, action],
    )
  ).rows;

beforeAll(async () => {
  ctx = await createTestApp({ ...DAY4_TEST_ENV, OUTBOX_WORKER_ENABLED: 'false', COLLAB_AUTH_RECHECK_MS: '60000' });
  await ctx.app.listen({ host: '127.0.0.1', port: 0 });
  base = `ws://127.0.0.1:${(ctx.app.server.address() as { port: number }).port}`;
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  t = await setupTeam(ctx.app, 'mem');
});
afterAll(async () => {
  await clearRateLimits();
  await pool.end();
  await ctx.close();
});

describe('invitations', () => {
  it('invite -> accept with the token, signed in as the invited email; token works once; audited', async () => {
    const invitee = await signup(ctx.app, 'mem-invitee');
    const created = await t.admin.client.req('POST', m('/invitations'), { email: invitee.email, role: 'EDITOR' });
    expect(created.statusCode).toBe(201);
    const { token, id } = created.json();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Only the hash is stored.
    const row = (await pool.query('SELECT token_hash FROM workspace_invitations WHERE id = $1', [id])).rows[0];
    expect(Buffer.from(row.token_hash).toString('base64url')).not.toBe(token);
    expect(JSON.stringify((await t.admin.client.req('GET', m('/invitations'))).json())).not.toContain(token);
    // Someone else with the link cannot use it (same answer as a wrong token).
    const thief = await t.outsider.client.req('POST', '/api/v1/invitations/accept', { token });
    const wrong = await invitee.client.req('POST', '/api/v1/invitations/accept', { token: 'x'.repeat(43) });
    expect(thief.statusCode).toBe(404);
    expect(wrong.statusCode).toBe(404);
    const ok = await invitee.client.req('POST', '/api/v1/invitations/accept', { token });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ workspaceId: t.ws, role: 'EDITOR' });
    expect((await invitee.client.req('GET', m())).json().role).toBe('EDITOR');
    expect((await invitee.client.req('POST', '/api/v1/invitations/accept', { token })).json().error.code).toBe('INVITATION_USED');
    expect((await audit('invitation.created'))[0]).toMatchObject({ actor_user_id: t.admin.id, target_id: id });
    expect((await audit('invitation.accepted'))[0]).toMatchObject({ actor_user_id: invitee.user.id, target_id: id });
    // Audit metadata never contains the token.
    const all = await pool.query(`SELECT metadata::text FROM audit_events WHERE metadata::text LIKE '%' || $1 || '%'`, [token]);
    expect(all.rowCount).toBe(0);
  });

  it('only managers invite, nobody can invite an OWNER, revoked and expired links stop working', async () => {
    expect((await t.editor.client.req('POST', m('/invitations'), { email: 'a@example.test', role: 'VIEWER' })).statusCode).toBe(403);
    expect((await t.outsider.client.req('POST', m('/invitations'), { email: 'a@example.test', role: 'VIEWER' })).statusCode).toBe(404);
    expect((await t.owner.client.req('POST', m('/invitations'), { email: 'a@example.test', role: 'OWNER' })).statusCode).toBe(400);
    expect((await t.owner.client.req('POST', m('/invitations'), { email: t.viewer.email, role: 'EDITOR' })).json().error.code).toBe(
      'ALREADY_MEMBER',
    );

    const later = await signup(ctx.app, 'mem-later');
    const inv = (await t.owner.client.req('POST', m('/invitations'), { email: later.email, role: 'VIEWER' })).json();
    expect((await t.owner.client.req('DELETE', m(`/invitations/${inv.id}`))).statusCode).toBe(204);
    expect((await later.client.req('POST', '/api/v1/invitations/accept', { token: inv.token })).statusCode).toBe(404);
    expect((await audit('invitation.revoked'))[0]).toMatchObject({ target_id: inv.id });

    const inv2 = (await t.owner.client.req('POST', m('/invitations'), { email: later.email, role: 'VIEWER' })).json();
    await pool.query(`UPDATE workspace_invitations SET expires_at = now() - interval '1 second' WHERE id = $1`, [inv2.id]);
    expect((await later.client.req('POST', '/api/v1/invitations/accept', { token: inv2.token })).statusCode).toBe(410);
    // A new invitation replaces the open one for the same email.
    const a = (await t.owner.client.req('POST', m('/invitations'), { email: later.email, role: 'VIEWER' })).json();
    const b = (await t.owner.client.req('POST', m('/invitations'), { email: later.email, role: 'COMMENTER' })).json();
    expect((await later.client.req('POST', '/api/v1/invitations/accept', { token: a.token })).statusCode).toBe(404);
    expect((await later.client.req('POST', '/api/v1/invitations/accept', { token: b.token })).json().role).toBe('COMMENTER');
  });
});

describe('owner-only changes', () => {
  it('an ADMIN cannot demote or remove another ADMIN; an OWNER can', async () => {
    const second = await signup(ctx.app, 'mem-admin2');
    await t.owner.client.req('POST', m('/members'), { email: second.email, role: 'ADMIN' });
    expect((await t.admin.client.req('PATCH', m(`/members/${second.user.id}`), { role: 'VIEWER' })).statusCode).toBe(403);
    expect((await t.admin.client.req('DELETE', m(`/members/${second.user.id}`))).statusCode).toBe(403);
    // Admins still manage editors and below.
    expect((await t.admin.client.req('PATCH', m(`/members/${t.commenter.id}`), { role: 'VIEWER' })).statusCode).toBe(200);
    expect((await t.admin.client.req('PATCH', m(`/members/${t.commenter.id}`), { role: 'COMMENTER' })).statusCode).toBe(200);
    expect((await t.owner.client.req('PATCH', m(`/members/${second.user.id}`), { role: 'EDITOR' })).statusCode).toBe(200);
    expect((await t.owner.client.req('DELETE', m(`/members/${second.user.id}`))).statusCode).toBe(204);
  });

  it('the final owner cannot be removed, demoted, or leave', async () => {
    expect((await t.owner.client.req('DELETE', m(`/members/${t.owner.id}`))).json().error.code).toBe('LAST_OWNER');
    expect((await t.owner.client.req('PATCH', m(`/members/${t.owner.id}`), { role: 'ADMIN' })).json().error.code).toBe('LAST_OWNER');
    expect((await t.admin.client.req('DELETE', m(`/members/${t.owner.id}`))).statusCode).toBe(403);
  });

  it('ownership transfer: owner only, target must be a member, previous owner becomes ADMIN, both notified, audited', async () => {
    expect((await t.admin.client.req('POST', m('/transfer-ownership'), { userId: t.editor.id })).statusCode).toBe(403);
    expect((await t.owner.client.req('POST', m('/transfer-ownership'), { userId: t.outsider.id })).statusCode).toBe(404);
    expect((await t.outsider.client.req('POST', m('/transfer-ownership'), { userId: t.outsider.id })).statusCode).toBe(404);
    const res = await t.owner.client.req('POST', m('/transfer-ownership'), { userId: t.editor.id });
    expect(res.statusCode).toBe(200);
    const members = (await t.owner.client.req('GET', m('/members'))).json().items as Array<{ userId: string; role: string }>;
    expect(members.find((x) => x.userId === t.editor.id)?.role).toBe('OWNER');
    expect(members.find((x) => x.userId === t.owner.id)?.role).toBe('ADMIN');
    expect((await audit('workspace.ownership_transferred'))[0]).toMatchObject({ actor_user_id: t.owner.id, target_id: t.editor.id });
    await new OutboxWorker(pool).drain();
    const n = await pool.query(
      `SELECT user_id, payload->>'change' AS change FROM notifications WHERE workspace_id = $1 AND payload->>'change' LIKE 'ownership%'`,
      [t.ws],
    );
    expect(n.rows.map((r) => `${r.user_id === t.editor.id ? 'new' : 'old'}:${r.change}`).sort()).toEqual([
      'new:ownership_received',
      'old:ownership_given',
    ]);
    // The previous owner is now an admin and cannot transfer again.
    expect((await t.owner.client.req('POST', m('/transfer-ownership'), { userId: t.owner.id })).statusCode).toBe(403);
    // Give it back so later tests keep their roles.
    expect((await t.editor.client.req('POST', m('/transfer-ownership'), { userId: t.owner.id })).statusCode).toBe(200);
    expect((await t.owner.client.req('PATCH', m(`/members/${t.editor.id}`), { role: 'EDITOR' })).statusCode).toBe(200);
  });

  it('audit log lists newest first even past nine events (regression: ids were sorted as text)', async () => {
    const items = (await t.owner.client.req('GET', m('/audit-events?limit=100'))).json().items as Array<{ id: string }>;
    expect(items.length).toBeGreaterThan(10);
    const ids = items.map((i) => Number(i.id));
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
  });
});

describe('real-time access follows permission changes', () => {
  it('removing a member closes their live sheet connection at once (4403)', async () => {
    const sheet = await newSheet(t.owner.client, t.ws, 'NOTE');
    const connect = (cookies: Map<string, string>) =>
      new Promise<{ ws: WebSocket; closed: Promise<number> }>((resolve, reject) => {
        const ws = new WebSocket(`${base}/api/v1/collab/workspaces/${t.ws}/sheets/${sheet}?protocol=1`, {
          headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '), origin: 'http://localhost:5173' },
        });
        const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
        ws.on('open', () => {
          ws.send(Buffer.concat([Buffer.from([2]), Buffer.from(JSON.stringify({ t: 'hello', epoch: null }))]));
          resolve({ ws, closed });
        });
        ws.on('error', reject);
      });
    const victim = await signup(ctx.app, 'mem-victim');
    await t.owner.client.req('POST', m('/members'), { email: victim.email, role: 'EDITOR' });
    const conn = await connect(victim.client.cookies);
    await new Promise((r) => setTimeout(r, 200));
    expect((await t.owner.client.req('DELETE', m(`/members/${victim.user.id}`))).statusCode).toBe(204);
    expect(await conn.closed).toBe(4403);
  });
});
