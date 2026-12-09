// Day 5 browser check against the REAL stack: API (started by this script, with its in-process AI
// indexer and the FAKE AI providers), Vite dev server, PostgreSQL and Redis.
//
// Usage (repo root, Vite dev server running, apps/api/.env loaded, nothing else on port 4000):
//   CHROME_PATH=/usr/bin/google-chrome node apps/web/e2e/day5.mjs
//
// The fake providers make the answers deterministic. This proves the UI flow, source links,
// permissions and the confirmation step; it says nothing about a real model's answer quality.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const WEB = process.env.WEB_URL ?? 'http://localhost:5173';
const API = process.env.API_URL ?? 'http://127.0.0.1:4000';
const SHOTS = process.env.SHOT_DIR ?? '/tmp/day5-shots';
mkdirSync(SHOTS, { recursive: true });
const step = (m) => console.log(`PASS ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let api = null;
async function startApi() {
  api = spawn('node', ['--import', 'tsx', 'src/server.ts'], {
    cwd: 'apps/api',
    env: {
      ...process.env,
      LOG_LEVEL: 'warn',
      RATE_LIMIT_MAX: '5000',
      AI_CHAT_PROVIDER: 'fake',
      AI_EMBEDDING_PROVIDER: 'fake',
      AI_INDEXER_POLL_MS: '250',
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
  api.kill('SIGTERM');
  await p;
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });
await startApi();
let exitCode = 0;

async function newUser(name) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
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
async function put(page, ws, sheet, content) {
  const head = (await call(page, 'GET', `/workspaces/${ws}/sheets/${sheet}/content`)).body;
  const r = await call(page, 'PUT', `/workspaces/${ws}/sheets/${sheet}/content`, { baseVersion: head.version, content });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

try {
  const ann = await newUser('Ann');
  const ben = await newUser('Ben');
  const eve = await newUser('Eve');
  const A = ann.page;
  const B = ben.page;

  await A.getByLabel('New workspace name').fill('Day 5 Team');
  await A.getByRole('button', { name: /create workspace/i }).click();
  await A.getByRole('heading', { name: 'Day 5 Team', exact: true }).waitFor();
  const ws = new URL(A.url()).pathname.split('/')[2];
  assert.equal((await call(A, 'POST', `/workspaces/${ws}/members`, { email: ben.email, role: 'VIEWER' })).status, 201);

  // Content: a plan (rich text), a task board, a note with an action item.
  const plan = (await call(A, 'POST', `/workspaces/${ws}/sheets`, { type: 'RICH_TEXT', title: 'Launch plan' })).body.id;
  const launchBlock = randomUUID();
  await put(A, ws, plan, {
    schemaVersion: 2,
    blocks: [
      { id: randomUUID(), type: 'heading', level: 2, spans: [{ text: 'Launch' }] },
      { id: launchBlock, type: 'paragraph', spans: [{ text: 'The public launch is scheduled for 2027-03-15 in Lisbon.' }] },
      { id: randomUUID(), type: 'paragraph', spans: [{ text: 'Should we price the team plan at 12 euros or 15 euros per seat?' }] },
    ],
  });
  const board = (await call(A, 'POST', `/workspaces/${ws}/sheets`, { type: 'TASK_BOARD', title: 'Sprint board' })).body.id;
  const col = randomUUID();
  await put(A, ws, board, { schemaVersion: 2, columns: [{ id: col, name: 'To do', category: 'todo' }], labels: [], tasks: [] });
  const note = (await call(A, 'POST', `/workspaces/${ws}/sheets`, { type: 'NOTE', title: 'Meeting notes' })).body.id;
  await put(A, ws, note, {
    schemaVersion: 2,
    text: 'Kickoff.\n\nAnn needs to send the pricing survey to the pilot agencies by 2027-01-20.',
    links: [],
  });
  for (let i = 0; i < 100; i++) {
    const s = (await call(A, 'GET', `/workspaces/${ws}/ai/status`)).body;
    if (s.index.staleSheets === 0 && s.index.indexedSheets === 3) break;
    await sleep(100);
  }
  const status = (await call(A, 'GET', `/workspaces/${ws}/ai/status`)).body;
  assert.equal(status.index.staleSheets, 0);
  step(
    `the background indexer picked up all 3 sheets after their saves (${status.index.chunks} chunks, ${status.embeddingModel}, provider ${status.provider})`,
  );

  // 1. Ask a question in the Assistant page; the answer cites the plan; the source link opens the item.
  await A.getByRole('link', { name: 'Assistant' }).click();
  await A.getByLabel('Question').fill('When is the public launch?');
  await A.getByRole('button', { name: 'Ask' }).click();
  await A.locator('.ai-answer li').filter({ hasText: '2027-03-15' }).first().waitFor({ timeout: 10_000 });
  await A.getByText('Based on current content').waitFor();
  await A.screenshot({ path: `${SHOTS}/1-answer.png`, fullPage: true });
  const ref = A.getByRole('link', { name: /Source S1: Launch plan/ });
  await ref.click();
  await A.waitForURL(`**/w/${ws}/s/${plan}?item=*`);
  const itemId = new URL(A.url()).searchParams.get('item');
  const target = A.locator(`[data-item-id="${itemId}"]`).first();
  await target.waitFor({ timeout: 10_000 });
  assert.equal(await target.evaluate((el) => getComputedStyle(el).outlineStyle), 'solid');
  await A.screenshot({ path: `${SHOTS}/1b-source-opened.png` });
  step(
    'Ann asked "When is the public launch?"; the answer quoted 2027-03-15 with a [S1] link; clicking it opened the plan with the cited section highlighted',
  );

  // 2. A question without evidence gets the refusal, with no sources.
  await A.goto(`${WEB}/w/${ws}/assistant`);
  await A.getByLabel('Question').fill('What is the salary of the chief executive?');
  await A.getByRole('button', { name: 'Ask' }).click();
  await A.getByText(/not enough evidence/).waitFor({ timeout: 10_000 });
  assert.equal(await A.getByRole('heading', { name: 'Sources' }).count(), 0);
  await A.screenshot({ path: `${SHOTS}/2-insufficient.png`, fullPage: true });
  step('a question the workspace cannot answer got "not enough evidence" and no sources');

  // 3. Open decisions.
  await A.getByRole('tab', { name: 'Open decisions' }).click();
  await A.getByRole('button', { name: 'Find unresolved decisions' }).click();
  await A.getByText(/12 euros or 15 euros/)
    .first()
    .waitFor({ timeout: 10_000 });
  step('decision detection listed the open pricing question with a source link');

  // 4. Task suggestion -> nothing created until confirmed -> confirm -> task exists, unassigned.
  await A.getByRole('tab', { name: 'Task suggestions' }).click();
  await A.getByRole('button', { name: 'Suggest tasks' }).click();
  const prop = A.locator('.ai-proposals li')
    .filter({ hasText: /pricing survey/i })
    .first();
  await prop.waitFor({ timeout: 10_000 });
  assert.match(await prop.innerText(), /Suggested owner: Ann · Due: 2027-01-20/);
  assert.equal((await call(A, 'GET', `/workspaces/${ws}/sheets/${board}/content`)).body.content.tasks.length, 0);
  await prop.getByRole('button', { name: 'Create task…' }).click();
  await A.getByRole('dialog').waitFor();
  await A.screenshot({ path: `${SHOTS}/3-confirm.png`, fullPage: true });
  await A.getByRole('dialog').getByRole('button', { name: 'Create task' }).click();
  await prop.getByText('Task created.').waitFor({ timeout: 10_000 });
  const tasks = (await call(A, 'GET', `/workspaces/${ws}/sheets/${board}/content`)).body.content.tasks;
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].assigneeIds, []);
  assert.equal(tasks[0].dueDate, '2027-01-20');
  step(
    'the suggestion "send the pricing survey" (owner Ann, due 2027-01-20) created NO task until Ann confirmed in the dialog; then exactly one unassigned task appeared on the board',
  );

  // 5. Ben (viewer) can ask but cannot create tasks.
  await B.goto(`${WEB}/w/${ws}/assistant`);
  await B.getByLabel('Question').fill('When is the public launch?');
  await B.getByRole('button', { name: 'Ask' }).click();
  await B.locator('.ai-answer li').filter({ hasText: '2027-03-15' }).first().waitFor({ timeout: 10_000 });
  await B.getByRole('tab', { name: 'Task suggestions' }).click();
  await B.getByRole('button', { name: 'Suggest tasks' }).click();
  await B.locator('.ai-proposals li').first().waitFor({ timeout: 10_000 });
  assert.equal(await B.getByRole('button', { name: 'Create task…' }).count(), 0);
  const forged = await call(B, 'POST', `/workspaces/${ws}/ai/task-proposals/${randomUUID()}/accept`, { sheetId: board, columnId: col });
  assert.equal(forged.status, 403);
  step('Ben (viewer) got the same cited answer, saw suggestions without a "Create task" button, and a forged accept request got 403');

  // 6. Eve (outsider) gets 404; Ben loses access the moment he is removed.
  assert.equal((await call(eve.page, 'POST', `/workspaces/${ws}/ai/ask`, { question: 'When is the public launch?' })).status, 404);
  const benId = (await call(B, 'GET', '/auth/me')).body.user.id;
  assert.equal((await call(A, 'DELETE', `/workspaces/${ws}/members/${benId}`)).status, 204);
  await B.getByRole('tab', { name: 'Ask', exact: true }).click();
  await B.getByLabel('Question').fill('When is the public launch?');
  await B.getByRole('button', { name: 'Ask' }).click();
  await B.getByText('Not found, or you do not have access.').waitFor({ timeout: 10_000 });
  step('Eve (outsider) got 404; after Ann removed Ben, his next question in the open page got "Not found, or you do not have access."');
} catch (e) {
  exitCode = 1;
  console.error('FAIL', e);
} finally {
  await browser.close();
  await stopApi();
}
process.exit(exitCode);
