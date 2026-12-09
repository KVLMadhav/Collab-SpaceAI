// Day 1 browser smoke test against the REAL running stack (API + Vite dev server + Postgres + Redis).
// Usage: CHROME_PATH=/usr/bin/google-chrome WEB_URL=http://localhost:5173 node apps/web/e2e/smoke.mjs
// Day 6 replaces this with a full Playwright test suite.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const WEB = process.env.WEB_URL ?? 'http://localhost:5173';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const step = (m) => console.log(`PASS ${m}`);
try {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${WEB}/`);
  await page.waitForURL('**/login');
  step('signed-out visit to / redirects to /login');

  await page.getByRole('link', { name: /sign up/i }).click();
  await page.getByLabel('Display name').fill('Browser User');
  await page.getByLabel('Email').fill(`browser-${Date.now()}@example.test`);
  await page.getByLabel('Password').fill('short');
  await page.getByRole('button', { name: /create account/i }).click();
  await page
    .getByRole('alert')
    .getByText(/at least 12 characters/i)
    .waitFor();
  step('validation state shown for a weak password');

  await page.getByLabel('Password').fill('correct horse battery staple');
  await page.getByRole('button', { name: /create account/i }).click();
  await page.getByText(/not in any workspace yet/i).waitFor();
  step('signup works and the empty workspace state renders');

  await page.getByLabel('New workspace name').fill('Browser Team');
  await page.getByRole('button', { name: /create workspace/i }).click();
  await page.getByRole('heading', { name: 'Browser Team', exact: true }).waitFor();
  await page.getByText('No sheets yet.').waitFor();
  step('workspace created and selected; empty sheet state shown');

  for (const [type, title] of [
    ['Table', 'Budget'],
    ['Note', 'Ideas'],
    ['Task board', 'Sprint'],
  ]) {
    await page.getByLabel('Type').selectOption({ label: type });
    await page.getByLabel('Title').fill(title);
    await page.getByRole('button', { name: 'Add sheet' }).click();
    await page.locator('.sheet-title', { hasText: title }).waitFor();
  }
  const titles = async () => page.locator('.sheet-list .sheet-title').allTextContents();
  assert.deepEqual(await titles(), ['Budget', 'Ideas', 'Sprint']);
  step('three sheets created through the real API, in order');

  await page.getByRole('button', { name: 'Move Sprint up' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.sheet-list .sheet-title')[1]?.textContent === 'Sprint');
  assert.deepEqual(await titles(), ['Budget', 'Sprint', 'Ideas']);
  step('reorder persisted');

  await page.locator('li', { hasText: 'Ideas' }).getByRole('button', { name: 'Archive' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.sheet-list .sheet-title').length === 2);
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  await page.locator('li', { hasText: 'Ideas' }).getByText('Archived').waitFor();
  step('archived sheet appears in the Archived view with its state');

  await page.reload();
  await page.getByRole('heading', { name: 'Browser Team', exact: true }).waitFor();
  assert.deepEqual(await titles(), ['Budget', 'Sprint']);
  step('after reload, the catalog comes back from the database');

  const otherWs = '00000000-0000-4000-8000-000000000000';
  await page.goto(`${WEB}/w/${otherWs}`);
  await page
    .getByRole('alert')
    .getByText(/not found, or you do not have access/i)
    .waitFor();
  step('a guessed workspace ID shows the not-found/forbidden state');

  await page.goto(`${WEB}/`);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL('**/login');
  await page.goto(`${WEB}/`);
  await page.waitForURL('**/login');
  step('sign out ends the session; protected route redirects to login');
} finally {
  await browser.close();
}
