// Day 3 two-browser check against the REAL stack: API (started and restarted by this script),
// Vite dev server, PostgreSQL and Redis. Two different users in two isolated browser contexts.
//
// Usage (from the repo root, with the Vite dev server running and apps/api/.env loaded):
//   CHROME_PATH=/usr/bin/google-chrome node apps/web/e2e/day3.mjs
//
// Every step asserts convergence from BOTH clients (the content each one materialized from its own
// Yjs document) AND from the server's stored snapshot (GET .../content, read from PostgreSQL).
// Screenshots are written for humans only; they are not the proof.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const WEB = process.env.WEB_URL ?? 'http://localhost:5173';
const API = process.env.API_URL ?? 'http://127.0.0.1:4000';
const SHOTS = process.env.SHOT_DIR ?? '/tmp/day3-shots';
mkdirSync(SHOTS, { recursive: true });
const step = (m) => console.log(`PASS ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const canon = (v) => JSON.stringify(sortKeys(v));
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sortKeys(v[k])]),
    );
  return v;
}

// ------------------------------------------------------------------------------------- API process
let api = null;
async function startApi() {
  api = spawn('node', ['--import', 'tsx', 'src/server.ts'], {
    cwd: 'apps/api',
    env: {
      ...process.env,
      LOG_LEVEL: 'warn',
      // Both browsers and the test's own polling share 127.0.0.1, so the per-IP limit (600/min)
      // would be hit by the test harness itself; real users come from different addresses.
      RATE_LIMIT_MAX: '5000',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${API}/health/ready`)).ok) return;
    } catch {
      /* not yet */
    }
    await sleep(100);
  }
  throw new Error('API did not start');
}
async function stopApi() {
  if (!api) return;
  const p = new Promise((r) => api.once('exit', r));
  api.kill('SIGKILL'); // abrupt: no graceful flush, like a crash
  await p;
  api = null;
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });
await startApi();

async function newUser(name) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log(`[${name}] page error: ${e.message}`));
  const email = `${name.toLowerCase()}-${Date.now()}@example.test`;
  await page.goto(`${WEB}/signup`);
  await page.getByLabel('Display name').fill(name);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('correct horse battery staple');
  await page.getByRole('button', { name: /create account/i }).click();
  await page.getByLabel('New workspace name').waitFor();
  return { context, page, email, name };
}
/** Call the API from inside the page (same cookies, same origin). */
const call = (page, method, path, body) =>
  page.evaluate(
    async ([m, p, b]) => {
      const r = await fetch(`/api/v1${p}`, {
        method: m,
        headers: b ? { 'content-type': 'application/json' } : {},
        body: b ? JSON.stringify(b) : undefined,
      });
      return { status: r.status, body: r.status === 204 ? null : await r.json() };
    },
    [method, path, body],
  );
const shown = (page) => page.evaluate(() => window.__collab?.content());
const allSaved = async (page) => {
  try {
    await page.getByRole('status').filter({ hasText: 'Live: all changes saved' }).waitFor({ timeout: 15_000 });
  } catch (e) {
    console.log('status was:', await page.locator('.save-state').allInnerTexts(), 'url:', page.url());
    console.log('page text:', (await page.locator('body').innerText()).slice(0, 600));
    throw e;
  }
};

/** Wait until both pages show identical content AND the server's stored head equals it. */
async function converged(a, b, sheetUrlPath, label, predicate = () => true) {
  const deadline = Date.now() + 15_000;
  let last;
  while (Date.now() < deadline) {
    const [ca, cb] = await Promise.all([shown(a), shown(b)]);
    last = { ca, cb };
    // Only ask the server once both clients agree (the API has a per-IP rate limit of 600 requests/min).
    if (ca && canon(ca) === canon(cb) && predicate(ca)) {
      const head = await call(a, 'GET', `${sheetUrlPath}/content`);
      last.head = head.body.content;
      if (canon(ca) === canon(head.body.content)) return ca;
    }
    await sleep(200);
  }
  console.log(JSON.stringify(last, null, 1).slice(0, 3000));
  throw new Error(`no convergence: ${label}`);
}

let exitCode = 0;
const pages = [];
try {
  const alice = await newUser('Alice');
  const bob = await newUser('Bob');
  const A = alice.page;
  const B = bob.page;
  pages.push(A, B);

  await A.getByLabel('New workspace name').fill('Day 3 Team');
  await A.getByRole('button', { name: /create workspace/i }).click();
  await A.getByRole('heading', { name: 'Day 3 Team', exact: true }).waitFor();
  const ws = new URL(A.url()).pathname.split('/')[2];
  assert.equal((await call(A, 'POST', `/workspaces/${ws}/members`, { email: bob.email, role: 'EDITOR' })).status, 201);
  const bobId = (await call(B, 'GET', '/auth/me')).body.user.id;

  async function createSheet(type, title) {
    const r = await call(A, 'POST', `/workspaces/${ws}/sheets`, { type, title });
    assert.equal(r.status, 201);
    return r.body.id;
  }
  async function openBoth(sheetId) {
    await Promise.all([A.goto(`${WEB}/w/${ws}/s/${sheetId}`), B.goto(`${WEB}/w/${ws}/s/${sheetId}`)]);
    await Promise.all([allSaved(A), allSaved(B)]);
  }
  const path = (sheetId) => `/workspaces/${ws}/sheets/${sheetId}`;

  // 1. Simultaneous typing in the same rich text block + cursor visibility.
  const doc = await createSheet('RICH_TEXT', 'Plan');
  await openBoth(doc);
  await A.getByRole('button', { name: 'Add paragraph' }).click();
  await B.getByLabel('Block 1 text').waitFor();
  await A.getByLabel('Block 1 text').fill('middle');
  await B.getByLabel('Block 1 text').waitFor();
  await B.waitForFunction(() => document.querySelector('[aria-label="Block 1 text"]')?.value === 'middle');
  const ta = A.getByLabel('Block 1 text');
  const tb = B.getByLabel('Block 1 text');
  await ta.click();
  await ta.press('End');
  await tb.click();
  await tb.press('Home');
  // Both type at the same time, one keystroke every 30 ms.
  await Promise.all([ta.pressSequentially(' and Alice', { delay: 30 }), tb.pressSequentially('Bob says ', { delay: 30 })]);
  const rt = await converged(
    A,
    B,
    path(doc),
    'rich text',
    (c) => c.blocks[0]?.spans?.map((s) => s.text).join('') === 'Bob says middle and Alice',
  );
  assert.equal(await ta.inputValue(), 'Bob says middle and Alice');
  assert.equal(await tb.inputValue(), 'Bob says middle and Alice');
  step(`simultaneous typing in one block converged in both browsers and the stored snapshot: "${rt.blocks[0].spans[0].text}"`);

  // Cursor: Bob's caret is drawn in Alice's view, at Bob's position, with his name and colour.
  await tb.click();
  await tb.press('Home');
  await A.locator('.remote-caret[data-peer="Bob"]').waitFor({ timeout: 5000 });
  await A.getByRole('list', { name: 'People in this sheet' }).getByText('Bob').waitFor();
  await A.screenshot({ path: `${SHOTS}/1-rich-text-cursor-alice-view.png` });
  // Formatting through shorthand arrives as structured spans on both sides.
  await tb.press('End');
  await tb.pressSequentially(' **now**', { delay: 10 });
  await converged(A, B, path(doc), 'formatting', (c) => c.blocks[0].spans.some((s) => s.text === 'now' && s.marks?.includes('bold')));
  step("Bob's caret and name are visible in Alice's browser; bold shorthand converges as a bold span");

  // 2. Table: two people edit different cells of the same table at once.
  const table = await createSheet('TABLE', 'Budget');
  await openBoth(table);
  await A.getByRole('button', { name: 'Add column' }).click();
  await A.getByLabel('Column 1 type').selectOption('number');
  await A.getByRole('button', { name: 'Add row' }).click();
  await A.getByRole('button', { name: 'Add row' }).click();
  await B.getByLabel('Row 2 Column 1').waitFor();
  await Promise.all([A.getByLabel('Row 1 Column 1').fill('41'), B.getByLabel('Row 2 Column 1').fill('7')]);
  const t = await converged(
    A,
    B,
    path(table),
    'table',
    (c) => c.rows.length === 2 && Object.values(c.rows[0].cells)[0] === 41 && Object.values(c.rows[1].cells)[0] === 7,
  );
  assert.equal(t.columns[0].type, 'number');
  // Same cell at the same time: last writer wins per cell, and every client agrees on the result.
  // (Typing races inside one plain input can interleave, e.g. "100200": see the report's limits.)
  await Promise.all([A.getByLabel('Row 1 Column 1').fill('100'), B.getByLabel('Row 1 Column 1').fill('200')]);
  const t2 = await converged(
    A,
    B,
    path(table),
    'same cell',
    (c) => typeof Object.values(c.rows[0].cells)[0] === 'number' && Object.values(c.rows[1].cells)[0] === 7,
  );
  step(
    `table: different cells merged (41, 7); the same cell converged to one value (${Object.values(t2.rows[0].cells)[0]}) in both browsers and the snapshot`,
  );

  // 3. Task board: Bob moves a task while Alice renames it.
  const board = await createSheet('TASK_BOARD', 'Sprint');
  await A.goto(`${WEB}/w/${ws}/s/${board}`);
  await allSaved(A);
  await A.getByRole('button', { name: 'Add column' }).click();
  await A.getByRole('button', { name: 'Add column' }).click();
  await B.goto(`${WEB}/w/${ws}/s/${board}`);
  await allSaved(B);
  await A.getByRole('button', { name: /^Add task to / })
    .first()
    .click();
  await converged(A, B, path(board), 'task created', (c) => c.tasks.length === 1);
  const taskTitle = (p) => p.getByLabel(/^Task title/).first();
  await Promise.all([
    (async () => {
      await taskTitle(A).fill('Ship the report');
    })(),
    (async () => {
      await B.getByRole('button', { name: /to next column$/ })
        .first()
        .click();
    })(),
  ]);
  const tb3 = await converged(
    A,
    B,
    path(board),
    'task move',
    (c) => c.tasks.length === 1 && c.tasks[0].title === 'Ship the report' && c.tasks[0].columnId === c.columns[1].id,
  );
  step(`task board: Bob's move and Alice's rename both survived (task "${tb3.tasks[0].title}" in column 2), exactly one task`);

  // 4. Diagram: concurrent moves of different shapes.
  const diagram = await createSheet('DIAGRAM', 'Flow');
  await openBoth(diagram);
  await A.getByRole('button', { name: 'Add shape' }).click();
  await A.getByRole('button', { name: 'Add shape' }).click();
  await B.getByLabel('Shape 2 x').waitFor();
  await Promise.all([A.getByLabel('Shape 1 x').fill('555'), B.getByLabel('Shape 2 y').fill('333')]);
  const d = await converged(A, B, path(diagram), 'diagram', (c) => c.nodes[0]?.x === 555 && c.nodes[1]?.y === 333);
  step(`diagram: Alice moved shape 1 (x=${d.nodes[0].x}) while Bob moved shape 2 (y=${d.nodes[1].y}); both kept`);

  // 5. Server crash and restart: both keep editing while disconnected, then converge.
  const note = await createSheet('NOTE', 'Notes');
  await openBoth(note);
  await A.getByRole('textbox', { name: 'Note', exact: true }).fill('base');
  await converged(A, B, path(note), 'note base', (c) => c.text === 'base');
  await stopApi();
  await Promise.all([
    A.getByRole('status')
      .filter({ hasText: /Reconnecting|Offline/ })
      .waitFor({ timeout: 10_000 }),
    B.getByRole('status')
      .filter({ hasText: /Reconnecting|Offline/ })
      .waitFor({ timeout: 10_000 }),
  ]);
  const na = A.getByRole('textbox', { name: 'Note', exact: true });
  const nb = B.getByRole('textbox', { name: 'Note', exact: true });
  await na.click();
  await na.press('End');
  await na.pressSequentially(' +alice-offline', { delay: 5 });
  await nb.click();
  await nb.press('Home');
  await nb.pressSequentially('bob-offline+ ', { delay: 5 });
  await B.getByRole('status').filter({ hasText: 'your changes are kept in this tab' }).waitFor();
  await B.screenshot({ path: `${SHOTS}/2-server-down-bob-view.png` });
  await startApi();
  await converged(A, B, path(note), 'after restart', (c) => c.text === 'bob-offline+ base +alice-offline');
  await Promise.all([allSaved(A), allSaved(B)]);
  step('API killed (SIGKILL) and restarted: edits made by both people while disconnected synced after reconnect; snapshot equal');

  // 6. Browser offline (network emulation) for one person, then back online.
  await bob.context.setOffline(true);
  // Chrome's offline emulation does not always cut an open WebSocket at once; the heartbeat (ping every
  // 15 s, dead after 25 s of silence) detects it. Record what was observed instead of assuming.
  const t0 = Date.now();
  const sawOffline = await B.getByRole('status')
    .filter({ hasText: /Reconnecting|Offline/ })
    .waitFor({ timeout: 40_000 })
    .then(
      () => true,
      () => false,
    );
  const detectMs = Date.now() - t0;
  await nb.press('End');
  await nb.pressSequentially(' [bob offline 2]', { delay: 5 });
  await na.press('End');
  await na.pressSequentially(' [alice online]', { delay: 5 });
  await sleep(500);
  await bob.context.setOffline(false);
  const n6 = await converged(
    A,
    B,
    path(note),
    'browser offline',
    (c) => c.text.includes('[bob offline 2]') && c.text.includes('[alice online]'),
  );
  assert.ok(sawOffline, "Bob's browser must show the disconnected state while offline");
  step(`browser network offline (disconnect shown after ${detectMs} ms) then online: missed and offline edits exchanged ("${n6.text}")`);

  // 7. Role downgrade applies live: Bob becomes a viewer without reloading.
  assert.equal((await call(A, 'PATCH', `/workspaces/${ws}/members/${bobId}`, { role: 'VIEWER' })).status, 200);
  await B.getByRole('status').filter({ hasText: 'Live: read only' }).waitFor({ timeout: 5000 });
  assert.equal(await B.getByRole('textbox', { name: 'Note', exact: true }).count(), 0, 'editor controls are gone for the viewer');
  await na.press('End');
  await na.pressSequentially(' [after downgrade]', { delay: 5 });
  await B.getByText(/\[after downgrade\]/).waitFor();
  // Even a hand-crafted update from Bob's tab is refused by the server.
  await B.evaluate(() => {
    const p = window.__collab.provider;
    p.doc.getText('t:text').insert(0, 'FORGED ');
  });
  await sleep(500);
  const n7 = await call(A, 'GET', `${path(note)}/content`);
  assert.ok(!n7.body.content.text.includes('FORGED'), 'forged viewer edit must not be stored');
  assert.ok(!(await shown(A)).text.includes('FORGED'), 'forged viewer edit must not reach other clients');
  await B.screenshot({ path: `${SHOTS}/3-bob-read-only.png` });
  step('role downgrade: Bob switched to read-only live, still receives edits, and a forged update from his tab was refused');
  await call(A, 'PATCH', `/workspaces/${ws}/members/${bobId}`, { role: 'EDITOR' });

  // 8. Restore while both are connected: a new epoch, both reload the restored content.
  await B.reload();
  await allSaved(B);
  const beforeCleanup = (await shown(A)).text;
  const cp = await call(A, 'POST', `${path(note)}/checkpoint`, { label: 'before cleanup' });
  assert.equal(cp.status, 200);
  await A.getByRole('textbox', { name: 'Note', exact: true }).fill('cleaned up');
  await converged(A, B, path(note), 'cleanup', (c) => c.text === 'cleaned up');
  await A.getByRole('button', { name: 'History' }).click();
  await A.getByRole('button', { name: /before cleanup/ }).click();
  await A.getByRole('button', { name: 'Restore this version' }).click();
  await A.getByRole('dialog').getByRole('button', { name: 'Restore' }).click();
  const restored = await converged(A, B, path(note), 'restore', (c) => c.text === beforeCleanup);
  await B.getByText('This sheet was restored to an earlier version.').waitFor();
  step(`restore started a new epoch: both browsers and the snapshot show the restored text ("${restored.text.slice(0, 30)}…")`);

  // 9. Presence in the sidebar, then expiry after Bob leaves.
  await A.goto(`${WEB}/w/${ws}`);
  await A.getByRole('region', { name: 'Online now' }).getByText('Bob').waitFor({ timeout: 15_000 });
  await bob.context.close();
  // Entries written by the API process killed in step 5 cannot be removed by it; they expire by TTL (30 s).
  const tClose = Date.now();
  let gone = false;
  for (let i = 0; i < 100 && !gone; i++) {
    const r = await call(A, 'GET', `/workspaces/${ws}/presence`);
    gone = !r.body.items.some((x) => x.userId === bobId);
    if (!gone) await sleep(500);
  }
  assert.ok(gone, 'Bob disappears from presence after closing his browser');
  step(`workspace presence showed Bob with the sheet he had open, and dropped him ${Date.now() - tClose} ms after he closed his browser`);
} catch (e) {
  exitCode = 1;
  console.error('FAIL', e);
  for (const [i, p] of pages.entries()) {
    await p.screenshot({ path: `${SHOTS}/failure-${i}.png`, fullPage: true }).catch(() => {});
    console.log(
      `page ${i} status:`,
      await p
        .locator('.save-state')
        .allInnerTexts()
        .catch(() => []),
    );
  }
} finally {
  await browser.close();
  await stopApi();
  process.exit(exitCode);
}
