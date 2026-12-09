import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { SHEET_TYPES } from '@collab/shared';
import { createTestApp, PASSWORD, signup, type Client, type TestCtx } from './helpers.ts';
import { TEST_DATABASE_URL } from './env.ts';

let ctx: TestCtx;
let pool: pg.Pool;
let owner: Client;
let ws: string;
const base = () => `/api/v1/workspaces/${ws}/sheets`;
const titles = async (status = 'ACTIVE') =>
  (await owner.req('GET', `${base()}?status=${status}`)).json().items.map((s: { title: string }) => s.title);

beforeAll(async () => {
  ctx = await createTestApp();
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  owner = (await signup(ctx.app, 'sheets')).client;
  ws = (await owner.req('POST', '/api/v1/workspaces', { name: 'Catalog' })).json().id;
});
afterAll(async () => {
  await pool.end();
  await ctx.close();
});

describe('sheet catalog', () => {
  it('creates every sheet type with a validated current-schema content snapshot (revision 1)', async () => {
    for (const type of SHEET_TYPES) {
      const res = await owner.req('POST', base(), { type, title: type });
      expect(res.statusCode).toBe(201);
      const sheet = res.json();
      expect(sheet).toMatchObject({ type, title: type, status: 'ACTIVE', archivedAt: null });
      const v = await pool.query('SELECT version, schema_version, content FROM sheet_versions WHERE id = $1', [sheet.currentVersionId]);
      expect(v.rows[0]).toMatchObject({ version: 1, schema_version: 2 });
      expect(v.rows[0].content.schemaVersion).toBe(2);
    }
    expect(await titles()).toEqual([...SHEET_TYPES]);
  });

  it('rejects unknown sheet types and empty titles', async () => {
    expect((await owner.req('POST', base(), { type: 'SPREADSHEET', title: 'x' })).statusCode).toBe(400);
    expect((await owner.req('POST', base(), { type: 'NOTE', title: '   ' })).statusCode).toBe(400);
  });

  it('paginates with a bounded limit and a deterministic cursor', async () => {
    expect((await owner.req('GET', `${base()}?limit=101`)).statusCode).toBe(400);
    expect((await owner.req('GET', `${base()}?limit=0`)).statusCode).toBe(400);
    expect((await owner.req('GET', `${base()}?cursor=garbage`)).statusCode).toBe(400);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { items: { title: string }[]; nextCursor: string | null } = (
        await owner.req('GET', `${base()}?limit=2${cursor ? `&cursor=${cursor}` : ''}`)
      ).json();
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((s: { title: string }) => s.title));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(await titles());
  });

  it('moves a sheet and keeps positions unique', async () => {
    const list = (await owner.req('GET', base())).json().items as { id: string; title: string }[];
    const note = list.find((s) => s.title === 'NOTE')!;
    expect((await owner.req('POST', `${base()}/${note.id}/move`, { index: 0 })).statusCode).toBe(200);
    expect(await titles()).toEqual(['NOTE', 'RICH_TEXT', 'TABLE', 'TASK_BOARD', 'DIAGRAM']);
    const table = list.find((s) => s.title === 'TABLE')!;
    expect((await owner.req('POST', `${base()}/${table.id}/move`, { index: 999 })).statusCode).toBe(200); // clamped to end
    expect(await titles()).toEqual(['NOTE', 'RICH_TEXT', 'TASK_BOARD', 'DIAGRAM', 'TABLE']);
    const dupes = await pool.query('SELECT position, count(*) FROM sheets WHERE workspace_id = $1 GROUP BY position HAVING count(*) > 1', [
      ws,
    ]);
    expect(dupes.rowCount).toBe(0);
  });

  it('keeps positions unique under concurrent creates and moves', async () => {
    const created = await Promise.all(Array.from({ length: 8 }, (_, i) => owner.req('POST', base(), { type: 'NOTE', title: `c${i}` })));
    expect(created.every((r) => r.statusCode === 201)).toBe(true);
    const ids = created.map((r) => r.json().id as string);
    const moves = await Promise.all(ids.map((id, i) => owner.req('POST', `${base()}/${id}/move`, { index: i % 3 })));
    expect(moves.every((r) => r.statusCode === 200)).toBe(true);
    const dupes = await pool.query('SELECT position FROM sheets WHERE workspace_id = $1 GROUP BY position HAVING count(*) > 1', [ws]);
    expect(dupes.rowCount).toBe(0);
    for (const id of ids) await owner.req('POST', `${base()}/${id}/archive`);
  });

  it('archives and restores, returning the sheet to its old slot', async () => {
    const list = (await owner.req('GET', base())).json().items as { id: string; title: string }[];
    const rich = list.find((s) => s.title === 'RICH_TEXT')!;
    const archived = await owner.req('POST', `${base()}/${rich.id}/archive`);
    expect(archived.json()).toMatchObject({ status: 'ARCHIVED', archivedAt: expect.any(String) });
    expect(await titles()).toEqual(['NOTE', 'TASK_BOARD', 'DIAGRAM', 'TABLE']);
    expect(await titles('ARCHIVED')).toContain('RICH_TEXT');
    expect((await owner.req('POST', `${base()}/${rich.id}/archive`)).statusCode).toBe(409);
    expect((await owner.req('PATCH', `${base()}/${rich.id}`, { title: 'nope' })).json().error.code).toBe('SHEET_ARCHIVED');
    expect((await owner.req('POST', `${base()}/${rich.id}/move`, { index: 0 })).statusCode).toBe(409);
    expect((await owner.req('POST', `${base()}/${rich.id}/restore`)).json()).toMatchObject({ status: 'ACTIVE', archivedAt: null });
    expect(await titles()).toEqual(['NOTE', 'RICH_TEXT', 'TASK_BOARD', 'DIAGRAM', 'TABLE']);
  });

  it('renames and records last editor', async () => {
    const editor = await signup(ctx.app, 'editor');
    await owner.req('POST', `/api/v1/workspaces/${ws}/members`, { email: editor.email, role: 'EDITOR' });
    const note = (await owner.req('GET', base())).json().items[0];
    const res = await editor.client.req('PATCH', `${base()}/${note.id}`, { title: 'Meeting notes' });
    expect(res.json()).toMatchObject({ title: 'Meeting notes', lastEditedBy: editor.user.id, createdBy: note.createdBy });
  });
});

describe('audit history', () => {
  it('records content-management and security actions without secrets', async () => {
    const res = await owner.req('GET', `/api/v1/workspaces/${ws}/audit-events?limit=100`);
    const actions = res.json().items.map((e: { action: string }) => e.action);
    for (const a of [
      'workspace.created',
      'sheet.created',
      'sheet.moved',
      'sheet.archived',
      'sheet.restored',
      'sheet.renamed',
      'member.added',
    ]) {
      expect(actions).toContain(a);
    }
    const all = await pool.query('SELECT action, metadata::text AS m FROM audit_events');
    const text = all.rows.map((r) => r.m).join('\n');
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toMatch(/csa_access|csa_refresh|password|token/i);
    expect(all.rows.map((r) => r.action)).toEqual(expect.arrayContaining(['auth.signup']));
  });
});
