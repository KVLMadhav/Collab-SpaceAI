import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID as uuid } from 'node:crypto';
import pg from 'pg';
import { MAX_CONTENT_BYTES, SHEET_TYPES, type SheetType } from '@collab/shared';
import { createTestApp, signup, type Client, type TestCtx } from './helpers.ts';
import { TEST_DATABASE_URL } from './env.ts';

let ctx: TestCtx;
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

const sheetsUrl = () => `/api/v1/workspaces/${ws}/sheets`;
const url = (sheetId: string, rest = '') => `${sheetsUrl()}/${sheetId}${rest}`;

async function newSheet(type: SheetType, title: string = type, by = owner): Promise<string> {
  const res = await by.req('POST', sheetsUrl(), { type, title });
  expect(res.statusCode).toBe(201);
  return res.json().id;
}
async function content(sheetId: string, by = owner) {
  const res = await by.req('GET', url(sheetId, '/content'));
  expect(res.statusCode).toBe(200);
  return res.json();
}
async function save(sheetId: string, body: Record<string, unknown>, by = owner) {
  return by.req('PUT', url(sheetId, '/content'), body);
}
async function revisions(sheetId: string) {
  return (await owner.req('GET', url(sheetId, '/revisions?limit=100'))).json().items as Array<
    Record<string, unknown> & { id: string; number: number }
  >;
}

/** One valid document per sheet type, with stable item IDs. */
function sampleContent(type: SheetType, memberId: string) {
  switch (type) {
    case 'RICH_TEXT':
      return {
        schemaVersion: 2,
        blocks: [
          { id: uuid(), type: 'heading', level: 1, spans: [{ text: 'Launch plan' }] },
          { id: uuid(), type: 'paragraph', spans: [{ text: 'Ship ' }, { text: 'Friday', marks: ['bold'] }] },
          {
            id: uuid(),
            type: 'bulleted_list_item',
            indent: 0,
            spans: [{ text: 'docs', link: { kind: 'url', href: 'https://example.com/docs' } }],
          },
        ],
      };
    case 'TABLE': {
      const name = uuid();
      const qty = uuid();
      return {
        schemaVersion: 2,
        columns: [
          { id: name, name: 'Item', type: 'text' },
          { id: qty, name: 'Qty', type: 'number' },
        ],
        rows: [
          { id: uuid(), cells: { [name]: 'Laptops', [qty]: 4 } },
          { id: uuid(), cells: { [name]: 'Desks', [qty]: 2 } },
        ],
        sort: { columnId: qty, direction: 'asc' },
      };
    }
    case 'TASK_BOARD': {
      const todo = uuid();
      const label = uuid();
      return {
        schemaVersion: 2,
        columns: [
          { id: todo, name: 'To do', category: 'todo' },
          { id: uuid(), name: 'Done', category: 'done' },
        ],
        labels: [{ id: label, name: 'urgent', color: '#cc0000' }],
        tasks: [
          {
            id: uuid(),
            columnId: todo,
            title: 'Write tests',
            description: '',
            assigneeIds: [memberId],
            dueDate: '2027-01-10',
            labelIds: [label],
          },
        ],
      };
    }
    case 'DIAGRAM': {
      const a = uuid();
      const b = uuid();
      return {
        schemaVersion: 2,
        nodes: [
          { id: a, type: 'rectangle', label: 'Client', x: 0, y: 0, width: 120, height: 60 },
          { id: b, type: 'ellipse', label: 'API', x: 240, y: 0, width: 120, height: 60 },
        ],
        edges: [{ id: uuid(), type: 'arrow', from: a, to: b, label: 'HTTPS' }],
      };
    }
    case 'NOTE':
      return { schemaVersion: 2, text: 'Remember the retro', links: [] };
  }
}

beforeAll(async () => {
  ctx = await createTestApp();
  pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  const o = await signup(ctx.app, 'content-owner');
  owner = o.client;
  ownerId = o.user.id;
  ws = (await owner.req('POST', '/api/v1/workspaces', { name: 'Content' })).json().id;
  const e = await signup(ctx.app, 'content-editor');
  editor = e.client;
  editorId = e.user.id;
  await owner.req('POST', `/api/v1/workspaces/${ws}/members`, { email: e.email, role: 'EDITOR' });
  const v = await signup(ctx.app, 'content-viewer');
  viewer = v.client;
  await owner.req('POST', `/api/v1/workspaces/${ws}/members`, { email: v.email, role: 'VIEWER' });
  const out = await signup(ctx.app, 'content-outsider');
  outsider = out.client;
  otherWs = (await outsider.req('POST', '/api/v1/workspaces', { name: 'Elsewhere' })).json().id;
  otherSheet = (await outsider.req('POST', `/api/v1/workspaces/${otherWs}/sheets`, { type: 'NOTE', title: 'secret' })).json().id;
});
afterAll(async () => {
  await pool.end();
  await ctx.close();
});

describe('content for every sheet type', () => {
  it.each(SHEET_TYPES)('%s: a new sheet starts with empty current-schema content at version 1', async (type) => {
    const id = await newSheet(type);
    const c = await content(id);
    expect(c).toMatchObject({ sheetId: id, type, version: 1, schemaVersion: 2, storedSchemaVersion: 2, headInHistory: true });
    expect(c.latestRevision).toMatchObject({ number: 1, reason: 'created' });
    expect(c.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(SHEET_TYPES)('%s: validated content persists with its stable item IDs', async (type) => {
    const id = await newSheet(type);
    const doc = sampleContent(type, editorId);
    const res = await save(id, { baseVersion: 1, content: doc });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ version: 2, unchanged: false });
    expect(res.headers.etag).toBe('"2"');
    const back = await content(id);
    expect(back.content).toEqual(doc);
    const { rows } = await pool.query('SELECT content, version FROM sheet_contents WHERE sheet_id = $1', [id]);
    expect(rows[0].version).toBe(2);
    expect(rows[0].content).toEqual(doc);
  });

  it('rejects invalid content with field-level details and stores nothing', async () => {
    const id = await newSheet('DIAGRAM');
    const bad = { schemaVersion: 2, nodes: [], edges: [{ id: uuid(), type: 'arrow', from: uuid(), to: uuid(), label: '' }] };
    const res = await save(id, { baseVersion: 1, content: bad });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_CONTENT');
    expect(res.json().error.details[0].path).toBe('edges.0.from');
    expect((await content(id)).version).toBe(1);
    // Wrong type's content, unknown node types and attachment nodes are rejected too.
    expect((await save(id, { baseVersion: 1, content: { schemaVersion: 2, text: 'x', links: [] } })).statusCode).toBe(400);
    const rt = await newSheet('RICH_TEXT');
    const attach = { schemaVersion: 2, blocks: [{ id: uuid(), type: 'attachment', fileId: uuid() }] };
    expect((await save(rt, { baseVersion: 1, content: attach })).json().error.code).toBe('INVALID_CONTENT');
  });

  it('rejects content over the size limit with a clear error', async () => {
    const id = await newSheet('RICH_TEXT');
    const blocks = Array.from({ length: 30 }, () => ({ id: uuid(), type: 'paragraph', spans: [{ text: 'x'.repeat(19_000) }] }));
    const res = await save(id, { baseVersion: 1, content: { schemaVersion: 2, blocks } });
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toMatchObject({ code: 'CONTENT_TOO_LARGE', details: { limitBytes: MAX_CONTENT_BYTES } });
    expect(res.json().error.message).toMatch(/limit is 524288 bytes/);
  });

  it('upgrades a Day 1 (schema version 1) snapshot when it is read', async () => {
    const id = await newSheet('RICH_TEXT');
    const blockId = uuid();
    await pool.query(`UPDATE sheet_contents SET schema_version = 1, content = $2 WHERE sheet_id = $1`, [
      id,
      JSON.stringify({ schemaVersion: 1, blocks: [{ id: blockId, kind: 'heading', text: 'Old' }] }),
    ]);
    const c = await content(id);
    expect(c).toMatchObject({ schemaVersion: 2, storedSchemaVersion: 1 });
    expect(c.content.blocks[0]).toEqual({ id: blockId, type: 'heading', level: 1, spans: [{ text: 'Old' }] });
  });
});

describe('optimistic concurrency', () => {
  it('a stale baseVersion gets 409 STALE_VERSION and does not overwrite newer content', async () => {
    const id = await newSheet('NOTE');
    expect((await save(id, { baseVersion: 1, content: { schemaVersion: 2, text: 'alice', links: [] } })).statusCode).toBe(200);
    const stale = await save(id, { baseVersion: 1, content: { schemaVersion: 2, text: 'bob', links: [] } }, editor);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({ code: 'STALE_VERSION', details: { currentVersion: 2, baseVersion: 1 } });
    expect((await content(id)).content.text).toBe('alice');
  });

  it('of two simultaneous saves on the same version, exactly one wins', async () => {
    const id = await newSheet('NOTE');
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => save(id, { baseVersion: 1, content: { schemaVersion: 2, text: `writer ${i}`, links: [] } })),
    );
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409, 409, 409, 409, 409]);
    const winner = results.find((r) => r.statusCode === 200)!.json().content.text;
    expect((await content(id)).content.text).toBe(winner);
    expect((await content(id)).version).toBe(2);
  });

  it('saving identical content is a no-op that keeps the version', async () => {
    const id = await newSheet('NOTE');
    const res = await save(id, { baseVersion: 1, content: { schemaVersion: 2, text: '', links: [] } });
    expect(res.json()).toMatchObject({ unchanged: true, version: 1, revisionsCreated: [] });
  });

  it('archived sheets cannot be edited', async () => {
    const id = await newSheet('NOTE');
    await owner.req('POST', url(id, '/archive'));
    const res = await save(id, { baseVersion: 1, content: { schemaVersion: 2, text: 'x', links: [] } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('SHEET_ARCHIVED');
    expect((await content(id)).version).toBe(1); // still readable
  });
});

describe('revision history', () => {
  it('does not write a revision for every save; seals history when another person edits', async () => {
    const id = await newSheet('NOTE');
    let v = 1;
    for (const text of ['a', 'ab', 'abc', 'abcd']) {
      const res = await save(id, { baseVersion: v, content: { schemaVersion: 2, text, links: [] } });
      expect(res.json().revisionsCreated).toEqual([]);
      v = res.json().version;
    }
    expect((await revisions(id)).map((r) => r.reason)).toEqual(['created']);
    expect((await content(id)).headInHistory).toBe(false);

    // A different person overwrites the head: the owner's last state is sealed first, credited to the owner.
    const res = await save(id, { baseVersion: v, content: { schemaVersion: 2, text: 'editor was here', links: [] } }, editor);
    expect(res.json().revisionsCreated).toHaveLength(1);
    const revs = await revisions(id);
    expect(revs.map((r) => [r.number, r.reason, r.createdBy])).toEqual([
      [2, 'autosave', ownerId],
      [1, 'created', ownerId],
    ]);
    const sealed = (await owner.req('GET', url(id, `/revisions/${revs[0]!.id}`))).json();
    expect(sealed.content.text).toBe('abcd');
    expect(sealed.contentVersion).toBe(v);
  });

  it('a named checkpoint writes a revision of the new content', async () => {
    const id = await newSheet('NOTE');
    const res = await save(id, {
      baseVersion: 1,
      content: { schemaVersion: 2, text: 'v1 final', links: [] },
      checkpoint: true,
      label: 'Ready for review',
    });
    expect(res.json().revisionsCreated).toMatchObject([{ number: 2, reason: 'checkpoint', label: 'Ready for review', contentVersion: 2 }]);
    expect(res.json().headInHistory).toBe(true);
  });

  it('with a zero autosave interval, each later save seals the previous state', async () => {
    const fast = await createTestApp({ REVISION_AUTOSAVE_INTERVAL_SECONDS: '0' });
    try {
      const me = await signup(fast.app, 'fast');
      const w = (await me.client.req('POST', '/api/v1/workspaces', { name: 'fast' })).json().id;
      const s = (await me.client.req('POST', `/api/v1/workspaces/${w}/sheets`, { type: 'NOTE', title: 'n' })).json().id;
      const put = (baseVersion: number, text: string) =>
        me.client.req('PUT', `/api/v1/workspaces/${w}/sheets/${s}/content`, {
          baseVersion,
          content: { schemaVersion: 2, text, links: [] },
        });
      expect((await put(1, 'one')).json().revisionsCreated).toEqual([]); // head v1 is already revision 1
      expect((await put(2, 'two')).json().revisionsCreated).toMatchObject([{ reason: 'autosave', contentVersion: 2 }]);
    } finally {
      await fast.close();
    }
  });

  it('lists newest first with cursor paging, previews content and compares by stable IDs', async () => {
    const id = await newSheet('TABLE');
    const doc = sampleContent('TABLE', editorId) as { columns: { id: string }[]; rows: { id: string; cells: Record<string, unknown> }[] };
    let r = await save(id, { baseVersion: 1, content: doc, checkpoint: true });
    const changed = structuredClone(doc);
    changed.rows[0]!.cells[doc.columns[1]!.id] = 99;
    const added = { id: uuid(), cells: {} };
    changed.rows.push(added);
    r = await save(id, { baseVersion: r.json().version, content: changed, checkpoint: true });
    expect(r.statusCode).toBe(200);

    const p1 = (await owner.req('GET', url(id, '/revisions?limit=2'))).json();
    expect(p1.items.map((x: { number: number }) => x.number)).toEqual([3, 2]);
    const p2 = (await owner.req('GET', url(id, `/revisions?limit=2&cursor=${p1.nextCursor}`))).json();
    expect(p2.items.map((x: { number: number }) => x.number)).toEqual([1]);
    expect(p2.nextCursor).toBeNull();

    const rev2 = p1.items[1];
    expect(rev2).toMatchObject({
      reason: 'checkpoint',
      schemaVersion: 2,
      byteSize: expect.any(Number),
      checksum: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect((await owner.req('GET', url(id, `/revisions/${rev2.id}`))).json().content).toEqual(doc);

    const cmp = (await owner.req('GET', url(id, `/revisions/${rev2.id}/compare?to=current`))).json();
    expect(cmp).toMatchObject({ identical: false, checksumEqual: false, to: { revisionId: null } });
    const rows = cmp.collections.find((c: { name: string }) => c.name === 'rows');
    expect(rows).toEqual({ name: 'rows', added: [added.id], removed: [], changed: [doc.rows[0]!.id], reordered: false });
    const same = (await owner.req('GET', url(id, `/revisions/${p1.items[0].id}/compare?to=current`))).json();
    expect(same).toMatchObject({ identical: true, checksumEqual: true, byteSizeDelta: 0 });
  });

  it('restore creates a new revision, keeps all earlier history byte-for-byte, and is audited', async () => {
    const id = await newSheet('NOTE');
    let r = await save(id, { baseVersion: 1, content: { schemaVersion: 2, text: 'good', links: [] }, checkpoint: true, label: 'good' });
    r = await save(id, { baseVersion: r.json().version, content: { schemaVersion: 2, text: 'bad', links: [] } });
    const before = await pool.query('SELECT id, version, checksum, created_at FROM sheet_versions WHERE sheet_id = $1 ORDER BY version', [
      id,
    ]);
    const good = (await revisions(id)).find((x) => x.label === 'good')!;

    // stale base version is refused
    const stale = await editor.req('POST', url(id, `/revisions/${good.id}/restore`), { baseVersion: 1 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('STALE_VERSION');

    const res = await editor.req('POST', url(id, `/revisions/${good.id}/restore`), { baseVersion: r.json().version });
    expect(res.statusCode).toBe(200);
    expect(res.json().content.text).toBe('good');
    // the unsaved "bad" head was sealed first, then the restore revision was added
    expect(res.json().revisionsCreated.map((x: { reason: string }) => x.reason)).toEqual(['autosave', 'restore']);
    expect(res.json().revisionsCreated[1]).toMatchObject({ restoredFromRevisionId: good.id, createdBy: editorId });

    const after = await pool.query('SELECT id, version, checksum, created_at FROM sheet_versions WHERE sheet_id = $1 ORDER BY version', [
      id,
    ]);
    expect(after.rows.slice(0, before.rows.length)).toEqual(before.rows);
    expect(after.rows).toHaveLength(before.rows.length + 2);

    const audit = await pool.query(`SELECT metadata FROM audit_events WHERE action = 'sheet.revision_restored' AND target_id = $1`, [id]);
    expect(audit.rows[0].metadata).toMatchObject({ restoredRevisionId: good.id, restoredRevisionNumber: good.number });
  });

  it('viewers can read history but cannot restore; a revision of another sheet is not found', async () => {
    const id = await newSheet('NOTE');
    const other = await newSheet('NOTE');
    const rev = (await revisions(id))[0]!;
    expect((await viewer.req('GET', url(id, '/revisions'))).statusCode).toBe(200);
    expect((await viewer.req('POST', url(id, `/revisions/${rev.id}/restore`), { baseVersion: 1 })).statusCode).toBe(403);
    expect((await owner.req('GET', url(other, `/revisions/${rev.id}`))).statusCode).toBe(404);
    expect((await owner.req('POST', url(other, `/revisions/${rev.id}/restore`), { baseVersion: 1 })).statusCode).toBe(404);
    expect((await outsider.req('GET', url(id, `/revisions/${rev.id}`))).statusCode).toBe(404);
  });

  it('the database refuses to update or delete a revision directly', async () => {
    const id = await newSheet('NOTE');
    await expect(pool.query(`UPDATE sheet_versions SET label = 'tampered' WHERE sheet_id = $1`, [id])).rejects.toThrow(/immutable/);
    await expect(pool.query(`DELETE FROM sheet_versions WHERE sheet_id = $1`, [id])).rejects.toThrow(/immutable/);
  });
});

describe('cross-sheet links and backlinks', () => {
  it('derives links from content and shows backlinks on the target', async () => {
    const target = await newSheet('TABLE', 'Budget');
    const doc = await newSheet('RICH_TEXT', 'Plan');
    const body = {
      schemaVersion: 2,
      blocks: [{ id: uuid(), type: 'paragraph', spans: [{ text: 'see budget', link: { kind: 'sheet', sheetId: target } }] }],
    };
    expect((await save(doc, { baseVersion: 1, content: body })).statusCode).toBe(200);
    const note = await newSheet('NOTE', 'Notes');
    expect((await save(note, { baseVersion: 1, content: { schemaVersion: 2, text: '', links: [target, doc] } })).statusCode).toBe(200);

    expect((await owner.req('GET', url(doc, '/links'))).json().outgoing).toMatchObject([{ id: target, title: 'Budget', type: 'TABLE' }]);
    const back = (await viewer.req('GET', url(target, '/links')))
      .json()
      .backlinks.map((s: { title: string }) => s.title)
      .sort();
    expect(back).toEqual(['Notes', 'Plan']);

    // removing the link from content removes it from the link table
    await save(note, { baseVersion: 2, content: { schemaVersion: 2, text: '', links: [doc] } });
    expect((await owner.req('GET', url(target, '/links'))).json().backlinks.map((s: { title: string }) => s.title)).toEqual(['Plan']);
  });

  it('a link to a sheet in another workspace is rejected exactly like a random ID', async () => {
    const note = await newSheet('NOTE');
    const foreign = await save(note, { baseVersion: 1, content: { schemaVersion: 2, text: '', links: [otherSheet] } });
    const random = await save(note, { baseVersion: 1, content: { schemaVersion: 2, text: '', links: [uuid()] } });
    expect(foreign.statusCode).toBe(400);
    expect(random.statusCode).toBe(400);
    expect(foreign.json().error.code).toBe('INVALID_SHEET_REFERENCE');
    expect(foreign.json().error.message).toBe(random.json().error.message);
    const { rowCount } = await pool.query('SELECT 1 FROM sheet_links WHERE target_sheet_id = $1', [otherSheet]);
    expect(rowCount).toBe(0);
    expect((await save(note, { baseVersion: 1, content: { schemaVersion: 2, text: '', links: [note] } })).statusCode).toBe(400);
  });

  it('an outsider cannot read links or backlinks, and a foreign sheet ID under this workspace is not found', async () => {
    const note = await newSheet('NOTE');
    expect((await outsider.req('GET', url(note, '/links'))).statusCode).toBe(404);
    expect((await owner.req('GET', url(otherSheet, '/links'))).statusCode).toBe(404);
    expect((await owner.req('GET', url(otherSheet, '/content'))).statusCode).toBe(404);
    expect(
      (await owner.req('PUT', url(otherSheet, '/content'), { baseVersion: 1, content: { schemaVersion: 2, text: 'x', links: [] } }))
        .statusCode,
    ).toBe(404);
  });

  it('a deleted link target is dropped from the link table and tolerated in later saves', async () => {
    const target = await newSheet('NOTE', 'temp');
    const note = await newSheet('NOTE');
    await save(note, { baseVersion: 1, content: { schemaVersion: 2, text: '', links: [target] } });
    await owner.req('POST', url(target, '/archive'));
    expect((await owner.req('DELETE', url(target))).statusCode).toBe(204);
    expect((await owner.req('GET', url(note, '/links'))).json().outgoing).toEqual([]);
    const res = await save(note, { baseVersion: 2, content: { schemaVersion: 2, text: 'still here', links: [target] } });
    expect(res.statusCode).toBe(200);
  });
});

describe('task assignees', () => {
  it('only workspace members can be assigned', async () => {
    const board = await newSheet('TASK_BOARD');
    const ok = sampleContent('TASK_BOARD', editorId);
    expect((await save(board, { baseVersion: 1, content: ok })).statusCode).toBe(200);
    const bad = structuredClone(ok) as { tasks: { assigneeIds: string[] }[] };
    bad.tasks[0]!.assigneeIds = [uuid()];
    const res = await save(board, { baseVersion: 2, content: bad });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_ASSIGNEE');
  });
});

describe('duplicate and delete', () => {
  it('duplicate copies current content, links and item IDs into a new sheet placed right after the source', async () => {
    const w = (await owner.req('POST', '/api/v1/workspaces', { name: 'dup' })).json().id;
    const mk = async (title: string) => (await owner.req('POST', `/api/v1/workspaces/${w}/sheets`, { type: 'NOTE', title })).json().id;
    const a = await mk('A');
    await mk('B');
    await owner.req('PUT', `/api/v1/workspaces/${w}/sheets/${a}/content`, {
      baseVersion: 1,
      content: { schemaVersion: 2, text: 'hello', links: [] },
    });
    const res = await owner.req('POST', `/api/v1/workspaces/${w}/sheets/${a}/duplicate`, {});
    expect(res.statusCode).toBe(201);
    expect(res.json().title).toBe('Copy of A');
    const titles = (await owner.req('GET', `/api/v1/workspaces/${w}/sheets`)).json().items.map((s: { title: string }) => s.title);
    expect(titles).toEqual(['A', 'Copy of A', 'B']);
    const copy = (await owner.req('GET', `/api/v1/workspaces/${w}/sheets/${res.json().id}/content`)).json();
    expect(copy).toMatchObject({ version: 1, content: { text: 'hello' }, latestRevision: { reason: 'duplicate', number: 1 } });
  });

  it('concurrent duplicates keep positions unique and deterministic', async () => {
    const src = await newSheet('NOTE', 'dup-src');
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => owner.req('POST', url(src, '/duplicate'), { title: `d${i}` })));
    expect(results.every((r) => r.statusCode === 201)).toBe(true);
    const dupes = await pool.query('SELECT position FROM sheets WHERE workspace_id = $1 GROUP BY position HAVING count(*) > 1', [ws]);
    expect(dupes.rowCount).toBe(0);
  });

  it('delete requires an archived sheet, removes content, history and links, and leaves an audit record', async () => {
    const id = await newSheet('NOTE', 'to delete');
    const notArchived = await owner.req('DELETE', url(id));
    expect(notArchived.statusCode).toBe(409);
    expect(notArchived.json().error.code).toBe('SHEET_NOT_ARCHIVED');
    await owner.req('POST', url(id, '/archive'));
    expect((await editor.req('DELETE', url(id))).statusCode).toBe(403);
    expect((await owner.req('DELETE', url(id))).statusCode).toBe(204);
    expect((await owner.req('GET', url(id))).statusCode).toBe(404);
    for (const table of ['sheet_contents', 'sheet_versions']) {
      expect((await pool.query(`SELECT 1 FROM ${table} WHERE sheet_id = $1`, [id])).rowCount).toBe(0);
    }
    const audit = await pool.query(`SELECT metadata FROM audit_events WHERE action = 'sheet.deleted' AND target_id = $1`, [id]);
    expect(audit.rows[0].metadata).toMatchObject({ title: 'to delete', type: 'NOTE', revisionCount: 1 });
    expect((await pool.query(`SELECT 1 FROM audit_events WHERE action = 'sheet.archived' AND target_id = $1`, [id])).rowCount).toBe(1);
  });
});
