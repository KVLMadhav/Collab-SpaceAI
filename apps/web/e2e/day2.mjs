// Day 2 browser check against the REAL running stack (API + Vite dev server + Postgres + Redis).
// Usage: CHROME_PATH=/usr/bin/google-chrome WEB_URL=http://localhost:5173 node apps/web/e2e/day2.mjs
// Day 3 update: sheets now save live through the real-time layer, so the Day 2 "stale save from a
// second tab" conflict no longer happens; that step now checks that two tabs converge instead.
// The REST 409 STALE_VERSION path is covered by backend-java/src/test/java/com/collabspace/SheetContentTest.java.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const WEB = process.env.WEB_URL ?? 'http://localhost:5173';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const step = (m) => console.log(`PASS ${m}`);
const saved = (page) => page.getByRole('status').filter({ hasText: 'Live: all changes saved' }).waitFor();
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${WEB}/signup`);
  await page.getByLabel('Display name').fill('Day Two');
  await page.getByLabel('Email').fill(`day2-${Date.now()}@example.test`);
  await page.getByLabel('Password').fill('correct horse battery staple');
  await page.getByRole('button', { name: /create account/i }).click();
  await page.getByLabel('New workspace name').fill('Day 2 Team');
  await page.getByRole('button', { name: /create workspace/i }).click();
  await page.getByRole('heading', { name: 'Day 2 Team', exact: true }).waitFor();

  for (const [type, title] of [
    ['Table', 'Budget'],
    ['Rich text', 'Plan'],
  ]) {
    await page.getByLabel('Type').selectOption({ label: type });
    await page.getByLabel('Title', { exact: true }).fill(title);
    await page.getByRole('button', { name: 'Add sheet' }).click();
    await page.getByRole('heading', { name: new RegExp(`^${title}`) }).waitFor();
  }
  const planUrl = page.url();
  step('created a table and a rich-text sheet; the new sheet opens in the main area');

  await page.getByRole('button', { name: 'Add heading' }).click();
  await page.getByLabel('Block 1 text').fill('Launch **Friday**');
  await page.locator('.rich-text h3 strong', { hasText: 'Friday' }).waitFor();
  await saved(page);
  await page.reload();
  await page.getByLabel('Block 1 text').waitFor();
  assert.equal(await page.getByLabel('Block 1 text').inputValue(), 'Launch **Friday**');
  step('a formatted heading autosaves and comes back from the database after reload');

  await page.getByLabel('Link to sheet').selectOption({ label: 'Budget' });
  await page.getByRole('button', { name: 'Insert link' }).click();
  await saved(page);
  await page.getByRole('region', { name: 'Links' }).getByRole('link', { name: 'Budget' }).click();
  await page.getByRole('heading', { name: /^Budget/ }).waitFor();
  await page.getByRole('region', { name: 'Links' }).getByRole('link', { name: 'Plan' }).waitFor();
  step('a link to another sheet is stored, and the target shows a backlink');

  await page.goto(planUrl);
  await page.getByLabel('Version name').fill('First draft');
  await page.getByRole('button', { name: 'Save version' }).click();
  await saved(page);
  await page.getByLabel('Block 1 text').fill('Launch moved to Monday');
  await saved(page);
  await page.getByRole('button', { name: 'History' }).click();
  await page.getByRole('button', { name: /“First draft”/ }).click();
  const preview = page.getByRole('region', { name: /Preview of revision/ });
  await preview.getByText('Friday').waitFor();
  await preview.getByRole('button', { name: 'Restore this version' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/nothing in the history is deleted/).waitFor();
  await dialog.getByRole('button', { name: 'Restore', exact: true }).click();
  await page.getByText(/as a new revision/).waitFor();
  assert.equal(await page.getByLabel('Block 1 text').inputValue(), 'Launch **Friday**');
  const items = await page.locator('.revision-list li').allTextContents();
  assert.ok(items[0].includes('Restored'), `newest revision should be the restore: ${items[0]}`);
  assert.ok(
    items.some((t) => t.includes('First draft')),
    'the checkpoint is still in history',
  );
  step('history preview + confirmed restore brings old content back as a new revision; history kept');

  await page.getByRole('button', { name: 'Focus view' }).click();
  await page.waitForURL(/focus=1/);
  await page.getByRole('complementary', { name: 'Sheets', exact: true }).waitFor({ state: 'detached', timeout: 5000 });
  await page.reload();
  await page.getByRole('button', { name: 'Exit focus view' }).waitFor();
  assert.equal(await page.getByRole('complementary', { name: 'Sheets', exact: true }).count(), 0);
  await page.locator('body').click({ position: { x: 5, y: 300 } });
  await page.keyboard.press('Escape');
  await page.getByRole('heading', { name: 'Day 2 Team: overview' }).waitFor();
  step('focus view hides the sidebar, survives reload, and Escape returns to the overview');

  // Two tabs on the same sheet: since Day 3 both edits merge instead of conflicting.
  const a = page;
  const b = await context.newPage();
  await a.goto(planUrl);
  await b.goto(planUrl);
  await a.getByLabel('Block 1 text').waitFor();
  await b.getByLabel('Block 1 text').waitFor();
  await a.getByLabel('Block 1 text').fill('Tab A');
  await b.waitForFunction(() => document.querySelector('[aria-label="Block 1 text"]').value === 'Tab A');
  await b.getByLabel('Block 1 text').press('End');
  await b.getByLabel('Block 1 text').pressSequentially(' and tab B');
  await a.waitForFunction(() => document.querySelector('[aria-label="Block 1 text"]').value === 'Tab A and tab B');
  await saved(a);
  await saved(b);
  step('two tabs on the same sheet merge live (no stale-save conflict since Day 3)');

  await a.goto(planUrl.replace(/s\/[0-9a-f-]+/, 's/00000000-0000-4000-8000-000000000000'));
  await a
    .getByRole('alert')
    .getByText(/not found, or you do not have access/i)
    .waitFor();
  await a.getByRole('link', { name: /Workspace overview/ }).waitFor();
  step('a guessed sheet ID shows the not-found state with a way back');
} finally {
  await browser.close();
}
