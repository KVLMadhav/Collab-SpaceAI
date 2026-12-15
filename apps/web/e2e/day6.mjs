// Day 6 main two-user browser workflow against the REAL stack: API (started by this script with the
// fake AI providers), Vite dev server (or the built web app behind nginx), PostgreSQL and Redis.
//
// Usage (repo root, web app reachable at WEB_URL, JWT_SECRET set, Java backend built (backend-java/target/*.jar), port 4000 free):
//   CHROME_PATH=/usr/bin/google-chrome node apps/web/e2e/day6.mjs
// Against an already running stack (e.g. docker compose): E2E_EXTERNAL_API=1 WEB_URL=http://localhost:8080 ...
//
// Deterministic: fixed titles and content, fresh isolated accounts per run (emails carry the run id),
// no clock or random values in assertions. Evidence (trace, screenshot, console and failed requests)
// is written to E2E_ARTIFACTS (default /tmp/day6-artifacts) ONLY when a step fails.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { WEB, startApi, launch, newUser, call, axe, formatViolations, sleep } from './lib.mjs';

const OUT = process.env.E2E_ARTIFACTS ?? '/tmp/day6-artifacts';
const RUN = process.env.E2E_RUN_ID ?? String(Date.now());
const step = (m) => console.log(`PASS ${m}`);
const a11yReport = [];

const stopApi = await startApi();
const browser = await launch();
const users = [];
let exitCode = 0;
let current = 'setup';

async function user(name, opts) {
  const u = await newUser(browser, name, { run: RUN, ...opts });
  await u.context.tracing.start({ screenshots: true, snapshots: true });
  users.push(u);
  return u;
}

/** Runs axe and fails on any violation. Every scanned view is listed in the report. */
async function scan(page, where) {
  const v = await axe(page);
  a11yReport.push({ where, violations: v.length, ids: v.map((x) => x.id) });
  if (v.length) throw new Error(`accessibility violations on ${where}:\n${formatViolations(where, v)}`);
}

const saved = (page) => page.getByRole('status').filter({ hasText: 'Live: all changes saved' }).waitFor({ timeout: 15_000 });
const unread = async (page) => Number(await page.locator('.bell > button').getAttribute('data-unread'));
const content = async (page, ws, sheet) => (await call(page, 'GET', `/workspaces/${ws}/sheets/${sheet}/content`)).body.content;
async function until(fn, what, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* retry */
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

try {
  // ---------------------------------------------------------------- accounts and workspace
  current = 'sign in and create workspace';
  const ann = await user('Ann');
  const ben = await user('Ben');
  const vic = await user('Vic');
  const A = ann.page;
  const B = ben.page;
  const V = vic.page;
  await scan(A, 'workspaces (empty)');
  await A.getByLabel('New workspace name').fill('Day 6 Team');
  await A.getByRole('button', { name: /create workspace/i }).click();
  await A.getByRole('heading', { level: 1, name: 'Day 6 Team: overview' }).waitFor();
  const ws = new URL(A.url()).pathname.split('/')[2];
  await scan(A, 'workspace overview (no sheets)');
  // Sign out and back in through the form (the sign-in workflow).
  await A.getByRole('button', { name: 'Sign out' }).click();
  await A.goto(`${WEB}/login`);
  await scan(A, 'sign in page');
  await A.getByLabel('Email').fill(ann.email);
  await A.getByLabel('Password').fill('correct horse battery staple');
  await A.getByRole('button', { name: /sign in/i }).click();
  await A.getByRole('heading', { level: 1, name: 'Your workspaces' }).waitFor();
  await A.getByLabel('Switch workspace').selectOption({ label: 'Day 6 Team' });
  await A.waitForURL(`**/w/${ws}`);
  step('Ann created "Day 6 Team", signed out, signed in again and reached it with the workspace switcher');

  // ---------------------------------------------------------------- invite (safe local flow) and roles
  current = 'invite and add members';
  await A.getByRole('link', { name: /1 member/ }).click();
  await A.getByLabel('Email').fill(ben.email);
  await A.getByLabel('Invite as').selectOption('EDITOR');
  await A.getByRole('button', { name: 'Create invitation link' }).click();
  const link = await A.getByLabel('Invitation link').inputValue();
  await scan(A, 'members page with invitation');
  await B.goto(link);
  await B.getByRole('button', { name: 'Accept invitation' }).click();
  await B.waitForURL(`**/w/${ws}`);
  assert.equal((await call(A, 'POST', `/workspaces/${ws}/members`, { email: vic.email, role: 'VIEWER' })).status, 201);
  step('Ben joined through an invitation link (token in the URL fragment) as EDITOR; Vic was added as VIEWER');

  // ---------------------------------------------------------------- create every sheet type from the sidebar
  current = 'create each sheet type';
  const sheets = {};
  for (const [type, title] of [
    ['Rich text', 'Launch plan'],
    ['Table', 'Vendor costs'],
    ['Task board', 'Sprint board'],
    ['Diagram', 'Architecture'],
    ['Note', 'Meeting notes'],
  ]) {
    await A.goto(`${WEB}/w/${ws}`);
    await A.getByLabel('Type').selectOption({ label: type });
    await A.getByLabel('Title', { exact: true }).fill(title);
    await A.getByLabel('Title', { exact: true }).press('Enter');
    await A.getByRole('heading', { level: 1, name: new RegExp(`^${title}`) }).waitFor();
    sheets[title] = new URL(A.url()).pathname.split('/')[4];
    await saved(A);
  }
  // After an in-app navigation, focus is on the new page's heading (screen readers announce it).
  await until(async () => (await A.evaluate(() => document.activeElement?.tagName)) === 'H1', 'focus to move to the new heading', 3000);
  assert.match(await A.title(), /^Meeting notes/);
  step(
    'Ann created all five sheet types from the sidebar form (keyboard Enter); each opened at /w/<ws>/s/<sheet> with focus on its heading',
  );

  // ---------------------------------------------------------------- rich text: formatting, focus view, two-session editing
  current = 'rich text';
  const plan = `${WEB}/w/${ws}/s/${sheets['Launch plan']}`;
  await A.goto(plan);
  await A.getByRole('button', { name: 'Add paragraph' }).click();
  const aBlock = A.getByLabel('Block 1 text');
  await aBlock.fill('The public launch is on 2027-03-15 in Lisbon.');
  // Select "public" and press Ctrl+B.
  await aBlock.evaluate((el) => el.setSelectionRange(4, 10));
  await aBlock.press('Control+b');
  assert.equal(await aBlock.inputValue(), 'The **public** launch is on 2027-03-15 in Lisbon.');
  await saved(A);
  await A.getByRole('button', { name: 'Add paragraph' }).click();
  await A.getByLabel('Block 2 text').fill('Budget stays at 10k');
  await saved(A);
  await B.goto(plan);
  await B.getByLabel('Block 1 text').waitFor();
  await until(async () => (await B.getByLabel('Block 1 text').inputValue()).includes('**public**'), 'Ben to see the bold text');
  // Concurrent edits in the same block: Ann appends, Ben prepends.
  await Promise.all([
    (async () => {
      await A.getByLabel('Block 2 text').click();
      await A.keyboard.press('End');
      await A.keyboard.type(' for Q1', { delay: 15 });
    })(),
    (async () => {
      await B.getByLabel('Block 2 text').click();
      await B.keyboard.press('Home');
      await B.keyboard.type('Note: ', { delay: 15 });
    })(),
  ]);
  await saved(A);
  await saved(B);
  const expectText = 'Note: Budget stays at 10k for Q1';
  await until(
    async () =>
      (await A.getByLabel('Block 2 text').inputValue()) === expectText && (await B.getByLabel('Block 2 text').inputValue()) === expectText,
    'both editors to converge',
  ).catch(async (e) => {
    throw new Error(
      `${e.message}: Ann sees "${await A.getByLabel('Block 2 text').inputValue()}", Ben sees "${await B.getByLabel('Block 2 text').inputValue()}"`,
    );
  });
  await until(async () => {
    const c = await content(A, ws, sheets['Launch plan']);
    return c.blocks[1].spans.map((s) => s.text).join('') === expectText;
  }, 'the server copy to hold both edits');
  step(
    `Ctrl+B bolded a selection; Ann and Ben typed into the same block at once and both views and the database converged on "${expectText}"`,
  );

  // Focus view on a common laptop screen (1366x768): sidebar hidden, way back and save status stay visible.
  await A.getByRole('button', { name: 'Focus view' }).click();
  await A.waitForURL(/focus=1/);
  await A.getByRole('navigation', { name: 'Workspace and sheets' }).waitFor({ state: 'detached' });
  await A.mouse.wheel(0, 3000);
  await sleep(200);
  for (const loc of [
    A.getByRole('link', { name: /Workspace overview/ }),
    A.getByRole('status').filter({ hasText: /^Live/ }),
    A.getByRole('button', { name: 'Exit focus view' }),
  ]) {
    const box = await loc.boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= 768, 'stays in the viewport after scrolling');
  }
  await scan(A, 'rich text editor, focus view');
  await A.reload();
  await A.getByRole('button', { name: 'Exit focus view' }).click();
  step(
    'focus view at 1366x768 hides the sidebar, keeps the back link, save status and exit button on screen while scrolling, and survives a reload',
  );

  // ---------------------------------------------------------------- table: typed cells, keyboard navigation, sort
  current = 'table';
  await A.goto(`${WEB}/w/${ws}/s/${sheets['Vendor costs']}`);
  await A.getByRole('button', { name: 'Add column' }).click();
  await A.getByRole('button', { name: 'Add column' }).click();
  await A.getByLabel('Column 1 name').fill('Vendor');
  await A.getByLabel('Column 2 name').fill('Monthly cost');
  await A.getByLabel('Column 2 type').selectOption('number');
  await A.getByRole('button', { name: 'Add row' }).click();
  await A.getByRole('button', { name: 'Add row' }).click();
  await A.getByLabel('Row 1 Vendor').fill('Hetzner');
  await A.getByLabel('Row 1 Vendor').press('Alt+ArrowRight');
  assert.equal(await A.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Row 1 Monthly cost');
  await A.keyboard.type('1800');
  await A.keyboard.press('Alt+ArrowDown');
  await A.keyboard.type('900');
  await A.keyboard.press('Alt+Home');
  await A.keyboard.type('Scaleway');
  await A.getByLabel('Sort by').selectOption({ label: 'Monthly cost' });
  await saved(A);
  await A.getByRole('columnheader', { name: /Monthly cost/ })
    .and(A.locator('[aria-sort="ascending"]'))
    .waitFor();
  assert.equal(await A.getByLabel('Row 1 Vendor').inputValue(), 'Scaleway');
  await scan(A, 'table editor');
  // The server snapshot of live edits lands within a few seconds.
  await until(async () => {
    const t = await content(A, ws, sheets['Vendor costs']);
    return (
      JSON.stringify(t.rows.map((r) => Object.values(r.cells).map(String).sort())) ===
      JSON.stringify([
        ['1800', 'Hetzner'],
        ['900', 'Scaleway'],
      ])
    );
  }, 'the table rows in the database');
  step('table: typed number column, Alt+Arrow/Alt+Home moved between cells, sorting is announced with aria-sort and saved');

  // ---------------------------------------------------------------- task board: move without dragging, assignment, due date
  current = 'task board';
  const boardUrl = `${WEB}/w/${ws}/s/${sheets['Sprint board']}`;
  await A.goto(boardUrl);
  await A.getByRole('button', { name: 'Add column' }).click();
  await A.getByRole('button', { name: 'Add column' }).click();
  await A.getByLabel('Column 2 name').fill('Doing');
  await A.getByLabel('Column 2 status').selectOption('in_progress');
  await A.getByRole('button', { name: /^Add task to To do/ }).click();
  await A.getByLabel(/^Task title/)
    .first()
    .fill('Book the venue');
  const bensBefore = await unread(B);
  await A.getByRole('article', { name: 'Task Book the venue' }).getByLabel('Ben').check();
  await A.getByRole('article', { name: 'Task Book the venue' }).getByLabel('Due date of Book the venue').fill('2027-02-01');
  await A.getByLabel('Status of Book the venue').selectOption({ label: 'Doing (In progress)' });
  await saved(A);
  await A.getByRole('region', { name: 'Column Doing' }).getByRole('article', { name: 'Task Book the venue' }).waitFor();
  await scan(A, 'task board editor');
  await until(async () => {
    const b = await content(A, ws, sheets['Sprint board']);
    return b.tasks[0]?.columnId === b.columns[1].id && b.tasks[0].dueDate === '2027-02-01';
  }, 'the moved task in the database');
  await until(async () => (await unread(B)) > bensBefore, 'Ben to get the assignment notification');
  step(
    'task board: a task was assigned to Ben, given a due date and moved to "Doing" with the Status menu (no dragging); Ben was notified',
  );

  // ---------------------------------------------------------------- diagram: label, connect, move without a pointer, inspect
  current = 'diagram';
  await A.goto(`${WEB}/w/${ws}/s/${sheets['Architecture']}`);
  await A.getByRole('button', { name: 'Add shape' }).click();
  await A.getByRole('button', { name: 'Add shape' }).click();
  await A.getByLabel('Shape 1 label').fill('Web');
  await A.getByLabel('Shape 2 label').fill('API');
  await A.getByLabel('From').selectOption({ label: 'Web' });
  await A.getByLabel('To').selectOption({ label: 'API' });
  await A.getByRole('button', { name: 'Connect' }).click();
  await A.getByRole('button', { name: 'Move API right' }).focus();
  await A.keyboard.press('Enter');
  await A.keyboard.press('Enter');
  await saved(A);
  await A.getByText('Connected to Web').waitFor();
  await until(async () => {
    const d = await content(A, ws, sheets['Architecture']);
    return d.nodes[1]?.x === 200 + 40 && d.edges.length === 1;
  }, 'the moved shape in the database');
  await scan(A, 'diagram editor');
  step('diagram: two labelled shapes connected from menus, moved 40 px with the keyboard, connection listed as text');

  // ---------------------------------------------------------------- note: text and links (action item for the assistant)
  current = 'note';
  await A.goto(`${WEB}/w/${ws}/s/${sheets['Meeting notes']}`);
  await A.getByLabel('Note', { exact: true }).fill('Kickoff.\n\nAnn needs to send the pricing survey to the pilot agencies by 2027-01-20.');
  await A.getByLabel('Link a sheet').selectOption({ label: 'Launch plan' });
  await A.getByRole('button', { name: 'Add link' }).click();
  await saved(A);
  await scan(A, 'note editor');
  step('note: text and a link to the plan saved live');

  // ---------------------------------------------------------------- comment and mention -> notification
  current = 'comment and mention';
  await B.goto(`${plan}?comments=1`);
  const opt = await B.getByLabel('Comment on')
    .locator('option')
    .filter({ hasText: /^Block 2/ })
    .first()
    .getAttribute('value');
  await B.getByLabel('Comment on').selectOption(opt);
  await B.getByLabel('New comment').fill('Can we raise this? @An');
  await B.getByRole('option', { name: /Ann/ }).click();
  await B.getByRole('button', { name: 'Comment', exact: true }).click();
  await B.locator('li.thread').first().getByText('@Ann').waitFor();
  await until(async () => (await unread(A)) >= 1, 'Ann to get the mention notification');
  await A.locator('.bell > button').click();
  await scan(A, 'notifications panel open');
  await A.locator('[data-notification-type="mention"]').first().getByRole('button').click();
  await A.waitForURL(/comments=1&thread=/);
  await A.locator('li.thread.highlighted').getByText('Can we raise this?').waitFor();
  await scan(A, 'sheet with comments panel');
  step('Ben commented on block 2 and mentioned @Ann; Ann got a notification and it opened the highlighted thread');

  // ---------------------------------------------------------------- history: save, edit, inspect, restore
  current = 'history and restore';
  await A.goto(plan);
  await A.getByLabel('Version name').fill('Before budget change');
  await A.getByRole('button', { name: 'Save version' }).click();
  await A.getByText(/Saved version/).waitFor();
  await A.getByLabel('Block 2 text').fill('Budget is now 20k');
  await saved(A);
  await A.getByRole('button', { name: 'History' }).click();
  await A.getByRole('button', { name: /“Before budget change”/ }).click();
  await A.getByRole('region', { name: /Preview of revision/ })
    .getByText(/for Q1/)
    .waitFor();
  await scan(A, 'sheet with history panel');
  await A.getByRole('button', { name: 'Restore this version' }).click();
  const restoreDialog = A.getByRole('dialog');
  await scan(A, 'restore confirmation dialog');
  // Focus is trapped in the dialog.
  for (let i = 0; i < 4; i++) await A.keyboard.press('Tab');
  assert.ok(await restoreDialog.evaluate((d) => d.contains(document.activeElement)), 'focus stays in the dialog');
  await restoreDialog.getByRole('button', { name: 'Restore', exact: true }).click();
  await until(async () => (await A.getByLabel('Block 2 text').inputValue()) === expectText, 'Ann to see the restored text');
  await B.goto(plan);
  await until(async () => (await B.getByLabel('Block 2 text').inputValue()) === expectText, 'Ben to see the restored text');
  step('Ann saved a named version, changed the text, previewed the version in History and restored it; Ben sees the restored text');

  // ---------------------------------------------------------------- assistant: sourced answer and confirmed task
  current = 'assistant';
  await until(
    async () => (await call(A, 'GET', `/workspaces/${ws}/ai/status`)).body.index.staleSheets === 0,
    'the AI index to catch up',
    20_000,
  );
  await A.goto(`${WEB}/w/${ws}/assistant`);
  await A.getByLabel('Question').fill('When is the public launch?');
  await A.getByRole('button', { name: 'Ask' }).click();
  await A.locator('.ai-answer li').filter({ hasText: '2027-03-15' }).first().waitFor({ timeout: 10_000 });
  await A.getByRole('link', { name: /Source S1: Launch plan/ }).waitFor();
  await scan(A, 'assistant answer');
  await A.getByRole('tab', { name: 'Task suggestions' }).click();
  await A.getByRole('button', { name: 'Suggest tasks' }).click();
  const prop = A.locator('.ai-proposals li')
    .filter({ hasText: /pricing survey/i })
    .first();
  await prop.waitFor({ timeout: 10_000 });
  const tasksBefore = (await content(A, ws, sheets['Sprint board'])).tasks.length;
  await prop.getByRole('button', { name: 'Create task…' }).click();
  await A.getByRole('dialog').getByLabel('Board').selectOption({ label: 'Sprint board' });
  await scan(A, 'assistant task confirmation dialog');
  assert.equal((await content(A, ws, sheets['Sprint board'])).tasks.length, tasksBefore, 'nothing created before confirming');
  await A.getByRole('dialog').getByRole('button', { name: 'Create task' }).click();
  await prop.getByText('Task created.').waitFor({ timeout: 10_000 });
  assert.equal((await content(A, ws, sheets['Sprint board'])).tasks.length, tasksBefore + 1);
  step('assistant (fake provider) answered with a [S1] source link; a suggested task was created only after Ann confirmed it');

  // ---------------------------------------------------------------- search
  current = 'search';
  await A.goto(`${WEB}/w/${ws}`);
  await A.getByRole('search', { name: 'Search this workspace' }).getByRole('searchbox').fill('pricing survey');
  await A.getByRole('search', { name: 'Search this workspace' }).getByRole('searchbox').press('Enter');
  await A.waitForURL(/\/search\?q=pricing/);
  await A.getByRole('link', { name: /Meeting notes/ })
    .first()
    .waitFor({ timeout: 10_000 });
  await scan(A, 'search results');
  step('workspace search found the note; the query lives in the URL');

  // ---------------------------------------------------------------- role restrictions
  current = 'role restrictions';
  await V.goto(plan);
  await V.getByRole('status').filter({ hasText: 'Live: read only' }).waitFor({ timeout: 15_000 });
  assert.equal(await V.getByRole('button', { name: 'Add paragraph' }).count(), 0);
  assert.equal(await V.getByRole('button', { name: 'Add sheet' }).count(), 0);
  const head = await call(V, 'GET', `/workspaces/${ws}/sheets/${sheets['Launch plan']}/content`);
  const forged = await call(V, 'PUT', `/workspaces/${ws}/sheets/${sheets['Launch plan']}/content`, {
    baseVersion: head.body.version,
    content: head.body.content,
  });
  assert.equal(forged.status, 403);
  await scan(V, 'read-only sheet (viewer)');
  await B.goto(`${WEB}/w/${ws}`);
  await B.getByRole('button', { name: 'Archived' }).click();
  assert.equal(await B.getByRole('button', { name: /permanently/ }).count(), 0);
  const outsider = await call(V, 'GET', `/workspaces/${randomUUID()}`);
  assert.equal(outsider.status, 404);
  step(
    'Vic (viewer) sees a read-only sheet with no edit controls and a forged save gets 403; Ben (editor) has no permanent delete; unknown workspace is 404',
  );

  // ---------------------------------------------------------------- product states: offline, not found, keyboard entry
  current = 'product states';
  await A.goto(`${WEB}/w/${ws}/s/${sheets['Meeting notes']}`);
  await saved(A);
  await ann.context.setOffline(true);
  await A.getByText('You are offline.').waitFor();
  await A.getByLabel('Note', { exact: true }).press('Control+End');
  await A.keyboard.type(' Offline line.');
  await A.getByRole('status')
    .filter({ hasText: /Offline|Reconnecting/ })
    .waitFor({ timeout: 20_000 });
  await ann.context.setOffline(false);
  await saved(A);
  await until(
    async () => (await content(B, ws, sheets['Meeting notes'])).text.endsWith('Offline line.'),
    'the offline edit to reach the server',
    20_000,
  );
  await A.goto(`${WEB}/w/${ws}/s/${randomUUID()}`);
  await A.getByText('Not found, or you do not have access.').waitFor();
  await A.goto(`${WEB}/no/such/page`);
  await A.getByRole('heading', { level: 1, name: 'Page not found' }).waitFor();
  await A.goto(`${WEB}/w/${ws}`);
  await A.getByRole('heading', { level: 1 }).waitFor();
  await A.keyboard.press('Tab');
  assert.equal(await A.evaluate(() => document.activeElement?.textContent), 'Skip to main content');
  await A.keyboard.press('Enter');
  assert.equal(await A.evaluate(() => document.activeElement?.id), 'main');
  step(
    'offline: banner shown, an edit typed offline was kept and saved after reconnecting; unknown sheet and unknown page have clear states; skip link works',
  );

  // ---------------------------------------------------------------- 200% zoom / narrow window reflow
  current = 'zoom';
  const zoom = await browser.newContext({ viewport: { width: 683, height: 384 }, storageState: await ann.context.storageState() });
  const Z = await zoom.newPage();
  for (const path of [`/w/${ws}`, `/w/${ws}/s/${sheets['Launch plan']}`, `/w/${ws}/assistant`]) {
    await Z.goto(`${WEB}${path}`);
    await Z.getByRole('heading', { level: 1 }).waitFor();
    await sleep(300);
    const overflow = await Z.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, `no horizontal scrolling at 683 px (200% of 1366) on ${path}: ${overflow}px`);
  }
  await zoom.close();
  step('at 683 px wide (1366 px at 200% zoom) overview, rich text sheet and assistant need no horizontal scrolling');

  for (const u of users) {
    const bad = u.evidence.filter((e) => e.startsWith('page error') || e.startsWith('HTTP 5') || e.startsWith('csp violation'));
    assert.equal(bad.length, 0, `${u.name}: ${bad.join('; ')}`);
  }
  step(`no page errors or 5xx responses in any session; ${a11yReport.length} views scanned with axe-core, 0 violations`);
} catch (e) {
  exitCode = 1;
  console.error(`FAIL during "${current}": ${e.stack ?? e}`);
  mkdirSync(OUT, { recursive: true });
  for (const u of users) {
    await u.page.screenshot({ path: `${OUT}/${u.name}.png`, fullPage: true }).catch(() => {});
    await u.context.tracing.stop({ path: `${OUT}/${u.name}-trace.zip` }).catch(() => {});
    writeFileSync(`${OUT}/${u.name}-evidence.txt`, `${u.page.url()}\n${u.evidence.join('\n')}\n`);
  }
  console.error(`evidence written to ${OUT}`);
} finally {
  if (process.env.A11Y_REPORT) {
    mkdirSync(dirname(process.env.A11Y_REPORT), { recursive: true });
    writeFileSync(process.env.A11Y_REPORT, JSON.stringify(a11yReport, null, 2));
  }
  await browser.close();
  await stopApi();
}
process.exit(exitCode);
