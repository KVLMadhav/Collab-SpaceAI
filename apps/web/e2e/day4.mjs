// Day 4 browser check against the REAL stack: API (started by this script, with its in-process
// outbox worker), Vite dev server, PostgreSQL and Redis. Two users in two isolated browser contexts.
//
// Usage (repo root, Vite dev server running, apps/api/.env loaded, nothing else on port 4000):
//   CHROME_PATH=/usr/bin/google-chrome node apps/web/e2e/day4.mjs
//
// Each step asserts what the OTHER browser shows (live, without a reload unless stated) and, where it
// matters, what the server stored. Screenshots are for humans only.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const WEB = process.env.WEB_URL ?? 'http://localhost:5173';
const API = process.env.API_URL ?? 'http://127.0.0.1:4000';
const SHOTS = process.env.SHOT_DIR ?? '/tmp/day4-shots';
mkdirSync(SHOTS, { recursive: true });
const step = (m) => console.log(`PASS ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let api = null;
async function startApi() {
  api = spawn('node', ['--import', 'tsx', 'src/server.ts'], {
    cwd: 'apps/api',
    // Both browsers share 127.0.0.1, so the per-IP limit is raised for the harness only.
    env: { ...process.env, LOG_LEVEL: 'warn', RATE_LIMIT_MAX: '5000', OUTBOX_POLL_MS: '250' },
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
const pages = [];
let exitCode = 0;

async function newUser(name) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log(`[${name}] page error: ${e.message}`));
  page.on('dialog', (d) => {
    console.log(`[${name}] unexpected dialog: ${d.message()}`);
    void d.dismiss();
  });
  const email = `${name.toLowerCase()}-${Date.now()}@example.test`;
  await page.goto(`${WEB}/signup`);
  await page.getByLabel('Display name').fill(name);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('correct horse battery staple');
  await page.getByRole('button', { name: /create account/i }).click();
  await page.getByLabel('New workspace name').waitFor();
  pages.push(page);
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
const unread = async (page) => Number(await page.locator('.bell > button').getAttribute('data-unread'));
async function waitUnread(page, pred, label) {
  for (let i = 0; i < 100; i++) {
    if (pred(await unread(page))) return unread(page);
    await sleep(100);
  }
  throw new Error(`unread count never matched: ${label} (now ${await unread(page)})`);
}

try {
  const ann = await newUser('Ann');
  const ben = await newUser('Ben');
  const A = ann.page;
  const B = ben.page;

  await A.getByLabel('New workspace name').fill('Day 4 Team');
  await A.getByRole('button', { name: /create workspace/i }).click();
  await A.getByRole('heading', { name: 'Day 4 Team', exact: true }).waitFor();
  const ws = new URL(A.url()).pathname.split('/')[2];
  const benId = (await call(B, 'GET', '/auth/me')).body.user.id;

  // 1. Invitation through the members page, accepted by Ben in his own browser.
  await A.getByRole('link', { name: /1 member/ }).click();
  await A.getByLabel('Email').fill(ben.email);
  await A.getByLabel('Invite as').selectOption('COMMENTER');
  await A.getByRole('button', { name: 'Create invitation link' }).click();
  const link = await A.getByLabel('Invitation link').inputValue();
  assert.match(link, /\/invite#token=[A-Za-z0-9_-]{43}$/);
  const annUnreadBefore = await unread(A);
  await B.goto(link);
  await B.getByRole('button', { name: 'Accept invitation' }).click();
  await B.waitForURL(`**/w/${ws}`);
  await A.reload();
  await A.getByLabel('Role of Ben').waitFor();
  assert.equal(await A.getByLabel('Role of Ben').inputValue(), 'COMMENTER');
  await waitUnread(A, (n) => n > annUnreadBefore, 'Ann is told Ben accepted');
  step('Ann invited Ben as commenter with a one-time link; Ben accepted in his browser; Ann got a live "accepted" notification');

  // 2. A sheet with two blocks (saved through the API so the block ids are known).
  const sheet = (await call(A, 'POST', `/workspaces/${ws}/sheets`, { type: 'RICH_TEXT', title: 'Launch plan' })).body.id;
  const blockA = randomUUID();
  const blockB = randomUUID();
  const head = (await call(A, 'GET', `/workspaces/${ws}/sheets/${sheet}/content`)).body;
  const content = {
    schemaVersion: 2,
    blocks: [
      { id: blockA, type: 'paragraph', spans: [{ text: 'We launch on Monday' }] },
      { id: blockB, type: 'paragraph', spans: [{ text: 'Budget stays at 10k' }] },
    ],
  };
  assert.equal((await call(A, 'PUT', `/workspaces/${ws}/sheets/${sheet}/content`, { baseVersion: head.version, content })).status, 200);

  // 3. Ann comments on block 2 and mentions Ben with the @ picker. Ben's badge goes up live.
  await A.goto(`${WEB}/w/${ws}/s/${sheet}?comments=1`);
  await A.getByRole('status').filter({ hasText: 'Live: all changes saved' }).waitFor({ timeout: 15_000 });
  await B.goto(`${WEB}/w/${ws}`);
  await B.locator('.bell > button').waitFor();
  const benBefore = await unread(B);
  await A.getByLabel('Comment on').selectOption({ label: 'Block 2 (paragraph): Budget stays at 10k' });
  const box = A.getByLabel('New comment');
  await box.click();
  await box.pressSequentially('Can we raise this? @Be');
  await A.getByRole('option', { name: /Ben/ }).click();
  await box.pressSequentially('please check');
  await A.getByRole('button', { name: 'Comment', exact: true }).click();
  const thread = A.locator('li.thread').first();
  await thread.getByText('@Ben').waitFor();
  assert.equal((await thread.locator('.comment-body').first().innerText()).trim(), 'Can we raise this? @Ben please check');
  const stored = (await call(A, 'GET', `/workspaces/${ws}/sheets/${sheet}/threads`)).body.items[0].comments[0].body;
  assert.equal(stored, `Can we raise this? <@${benId}> please check`);
  await waitUnread(B, (n) => n === benBefore + 1, 'Ben is notified of the mention');
  step('Ann mentioned Ben through the @ picker; Ben’s unread badge went up live over the notification stream (no reload)');

  // 4. Ben opens the notification and lands on the highlighted thread.
  await B.locator('.bell > button').click();
  await B.locator('[data-notification-type="mention"]').first().getByRole('button').click();
  await B.waitForURL(/comments=1&thread=/);
  const bThread = B.locator('li.thread.highlighted');
  await bThread.getByText('“Budget stays at 10k”').waitFor();
  await bThread.getByText('@Ben').waitFor();
  assert.equal(await unread(B), benBefore);
  step('Ben clicked the notification: it was marked read and opened the sheet with the anchored thread highlighted');

  // 5. Ben replies; Ann sees the reply without reloading and gets a reply notification.
  const annBeforeReply = await unread(A);
  await bThread.getByLabel('Reply').fill('Yes, 12k is fine');
  await bThread.getByRole('button', { name: 'Reply' }).click();
  await A.locator('li.thread').first().getByText('Yes, 12k is fine').waitFor({ timeout: 10_000 });
  await waitUnread(A, (n) => n === annBeforeReply + 1, 'Ann is notified of the reply');
  step('Ben replied; the reply appeared in Ann’s open comments panel live and Ann got a reply notification');

  // 6. Resolve rules: Ben (commenter, not the starter) has no Resolve button; Ann resolves; Ben sees it move.
  assert.equal(await bThread.getByRole('button', { name: 'Resolve' }).count(), 0);
  const threadId = await A.locator('li.thread').first().getAttribute('data-thread-id');
  const forced = await call(B, 'POST', `/workspaces/${ws}/sheets/${sheet}/threads/${threadId}/resolve`);
  assert.equal(forced.status, 403);
  await A.locator('li.thread').first().getByRole('button', { name: 'Resolve' }).click();
  await B.getByRole('button', { name: /Resolved \(1\)/ }).waitFor({ timeout: 10_000 });
  step('Ben could not resolve Ann’s thread (no button, and a forged request got 403); Ann resolved it and Ben’s panel updated live');

  // 7. XSS attempt is shown as text.
  await A.getByLabel('New comment').fill('<img src=x onerror="window.__xss=1"><b>bold?</b>');
  await A.getByRole('button', { name: 'Comment', exact: true }).click();
  await B.getByRole('button', { name: /^Open \(/ }).click();
  await B.getByText('<img src=x onerror="window.__xss=1"><b>bold?</b>').waitFor({ timeout: 10_000 });
  assert.equal(await B.locator('.comments img').count(), 0);
  assert.equal(await B.evaluate(() => window.__xss), undefined);
  step('a comment containing HTML is shown as literal text in the other browser; no element was created and no script ran');

  // 8. Deleting the anchored block: the thread stays readable as detached with its original quote.
  const head2 = (await call(A, 'GET', `/workspaces/${ws}/sheets/${sheet}/content`)).body;
  const kept = { schemaVersion: 2, blocks: head2.content.blocks.filter((b) => b.id !== blockB) };
  assert.equal(
    (await call(A, 'PUT', `/workspaces/${ws}/sheets/${sheet}/content`, { baseVersion: head2.version, content: kept })).status,
    200,
  );
  await B.reload();
  await B.getByRole('button', { name: /Resolved \(1\)/ }).click();
  const detached = B.locator('li.thread.detached').first();
  await detached.getByText('Detached').waitFor({ timeout: 10_000 });
  await detached.getByText('“Budget stays at 10k”').waitFor();
  await detached.getByText('Yes, 12k is fine').waitFor();
  step('after the commented block was deleted, Ben still sees the thread marked "Detached" with the original quoted text and replies');

  // 9. Assignment through the task board UI: Ben is notified live.
  const board = (await call(A, 'POST', `/workspaces/${ws}/sheets`, { type: 'TASK_BOARD', title: 'Sprint' })).body.id;
  const col = randomUUID();
  const task = randomUUID();
  const bh = (await call(A, 'GET', `/workspaces/${ws}/sheets/${board}/content`)).body;
  await call(A, 'PUT', `/workspaces/${ws}/sheets/${board}/content`, {
    baseVersion: bh.version,
    content: {
      schemaVersion: 2,
      columns: [{ id: col, name: 'To do', category: 'todo' }],
      labels: [],
      tasks: [{ id: task, columnId: col, title: 'Write launch notes', description: '', assigneeIds: [], dueDate: null, labelIds: [] }],
    },
  });
  await A.goto(`${WEB}/w/${ws}/s/${board}`);
  await A.getByRole('status').filter({ hasText: 'Live: all changes saved' }).waitFor({ timeout: 15_000 });
  const benBeforeAssign = await unread(B);
  await A.locator(`[data-item-id="${task}"]`).getByLabel('Ben').check();
  await waitUnread(B, (n) => n === benBeforeAssign + 1, 'Ben is notified of the assignment');
  const hist = await call(A, 'GET', `/workspaces/${ws}/sheets/${board}/assignment-history?taskId=${task}`);
  assert.deepEqual(
    hist.body.items.map((h) => [h.action, h.userId, h.source]),
    [['assigned', benId, 'live']],
  );
  const forged = await call(A, 'PUT', `/workspaces/${ws}/sheets/${board}/content`, {
    baseVersion: (await call(A, 'GET', `/workspaces/${ws}/sheets/${board}/content`)).body.version,
    content: {
      schemaVersion: 2,
      columns: [{ id: col, name: 'To do', category: 'todo' }],
      labels: [],
      tasks: [{ id: task, columnId: col, title: 'x', description: '', assigneeIds: [randomUUID()], dueDate: null, labelIds: [] }],
    },
  });
  assert.equal(forged.body.error?.code, 'INVALID_ASSIGNEE');
  step(
    'Ann ticked Ben as assignee in the live board; the assignment was recorded (source "live") and Ben was notified; a forged assignee id was refused',
  );

  // 10. Role change: Ben becomes a viewer; his open comments panel loses the comment box at once.
  await B.goto(`${WEB}/w/${ws}/s/${sheet}?comments=1`);
  await B.getByLabel('New comment').waitFor();
  const benBeforeRole = await unread(B);
  await A.goto(`${WEB}/w/${ws}/members`);
  await A.getByLabel('Role of Ben').selectOption('VIEWER');
  await B.getByText('Your role can read comments but not add them.').waitFor({ timeout: 10_000 });
  await waitUnread(B, (n) => n === benBeforeRole + 1, 'Ben is told about the role change');
  const denied = await call(B, 'POST', `/workspaces/${ws}/sheets/${sheet}/threads`, {
    anchor: { kind: 'sheet' },
    body: 'still here?',
    clientRequestId: randomUUID(),
  });
  assert.equal(denied.status, 403);
  step(
    'Ann made Ben a viewer: his comment box disappeared live, he got a "role changed" notification, and a direct comment request got 403',
  );

  // 11. Removal: Ben is told, and loses access.
  await A.getByRole('button', { name: 'Remove Ben' }).click();
  await A.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await A.locator(`tr[data-member-id="${benId}"]`).waitFor({ state: 'detached' });
  await B.locator('.bell > button').click();
  await B.locator('[data-notification-type="permission_change"]')
    .getByText(/removed you from Day 4 Team/)
    .waitFor({ timeout: 10_000 });
  const gone = await call(B, 'GET', `/workspaces/${ws}/sheets/${sheet}/threads`);
  assert.equal(gone.status, 404);
  const list = (await call(B, 'GET', '/notifications?limit=50')).body.items;
  assert.ok(
    list.every((n) => n.type === 'permission_change'),
    'only permission changes from a workspace Ben left stay visible',
  );
  step(
    'Ann removed Ben: he got the removal notice live, his mention/assignment notifications from that workspace are hidden, and comments return 404',
  );

  // 12. Mark all read.
  await B.getByRole('button', { name: 'Mark all read' }).click();
  await waitUnread(B, (n) => n === 0, 'all read');
  step('"Mark all read" cleared Ben’s unread count');

  // 13. Audit trail for the permission changes.
  const audit = (await call(A, 'GET', `/workspaces/${ws}/audit-events?limit=50`)).body.items.map((e) => e.action);
  for (const a of ['invitation.created', 'invitation.accepted', 'member.role_changed', 'member.removed'])
    assert.ok(audit.includes(a), `audit has ${a}`);
  step('audit log contains invitation.created, invitation.accepted, member.role_changed and member.removed');
  await A.screenshot({ path: `${SHOTS}/members.png`, fullPage: true });
} catch (e) {
  exitCode = 1;
  console.error('FAIL', e);
  for (const [i, p] of pages.entries()) await p.screenshot({ path: `${SHOTS}/failure-${i}.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
  await stopApi();
  process.exit(exitCode);
}
