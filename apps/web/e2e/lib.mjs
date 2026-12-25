// Shared helpers for the browser checks: start the real Java API, sign up isolated users, call the API
// from a signed-in page, and run axe-core accessibility scans.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

export const WEB = process.env.WEB_URL ?? 'http://localhost:5173';
export const API = process.env.API_URL ?? 'http://127.0.0.1:4000';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const require = createRequire(import.meta.url);
const AXE_SOURCE = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

/** The Java backend's runnable jar (build it with `mvn -B -ntp -DskipTests package` in backend-java). */
export const API_JAR = process.env.API_JAR ?? 'backend-java/target/collab-space-api-java-0.1.0.jar';

/**
 * Starts the Java backend as a child process. Run from the repository root. The database settings
 * default to the local development database; JWT_SECRET must be set in the environment.
 */
export function spawnApi(env = {}) {
  return spawn('java', ['-jar', API_JAR], {
    env: {
      JDBC_DATABASE_URL: 'jdbc:postgresql://localhost:5432/collab_space',
      COOKIE_SECURE: 'false',
      ...process.env,
      LOGGING_LEVEL_ROOT: 'WARN',
      ...env,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
}

/** Starts the API unless E2E_EXTERNAL_API=1 (then an already running one is used). */
export async function startApi(extraEnv = {}) {
  let child = null;
  if (process.env.E2E_EXTERNAL_API !== '1') {
    child = spawnApi({
      RATE_LIMIT_MAX: '5000',
      AI_CHAT_PROVIDER: 'fake',
      AI_EMBEDDING_PROVIDER: 'fake',
      AI_INDEXER_POLL_MS: '250',
      ...extraEnv,
    });
  }
  // The JVM needs a few seconds to start.
  for (let i = 0; i < 600; i++) {
    try {
      if ((await fetch(process.env.E2E_READY_URL ?? `${API}/health/ready`)).ok) break;
    } catch {
      /* not yet */
    }
    if (i === 599) throw new Error('API did not become ready');
    await sleep(100);
  }
  return async () => {
    if (!child) return;
    const p = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    await p;
  };
}

export async function launch() {
  return chromium.launch({
    executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome',
    args: ['--no-sandbox', ...(process.env.CHROME_ARGS?.split(' ') ?? [])],
  });
}

/**
 * A fresh, isolated browser context per user. Console errors and failed requests are collected so a
 * failing step can print them (evidence only on failure).
 */
export async function newUser(browser, name, { viewport = { width: 1366, height: 768 }, run = Date.now() } = {}) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const evidence = [];
  page.on('pageerror', (e) => evidence.push(`page error: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && evidence.push(`console: ${m.text()}`));
  // Day 7: the containers serve a strict Content-Security-Policy; any violation is recorded as evidence.
  await page.exposeFunction('__cspViolation', (v) => evidence.push(`csp violation: ${v}`));
  await page.addInitScript(() =>
    document.addEventListener('securitypolicyviolation', (e) =>
      window.__cspViolation(`${e.violatedDirective} blocked ${e.blockedURI || 'inline'}`),
    ),
  );
  page.on('response', (r) => r.status() >= 500 && evidence.push(`HTTP ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`));
  const email = `${name.toLowerCase()}-${run}@example.test`;
  await page.goto(`${WEB}/signup`);
  await page.getByLabel('Display name').fill(name);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('correct horse battery staple');
  await page.getByRole('button', { name: /create account/i }).click();
  await page.getByLabel('New workspace name').waitFor();
  return { context, page, email, name, evidence };
}

export const call = (page, method, path, body) =>
  page.evaluate(
    async ([m, p, b]) => {
      const r = await fetch(`/api/v1${p}`, {
        method: m,
        headers: b ? { 'content-type': 'application/json' } : {},
        body: b ? JSON.stringify(b) : undefined,
      });
      return { status: r.status, body: r.status === 204 ? null : await r.json().catch(() => null) };
    },
    [method, path, body],
  );

/**
 * Runs axe-core (WCAG 2.0/2.1/2.2 A and AA rules) on the current page and returns violations.
 * `exclude` takes selectors to skip (only used for documented third-party or known issues).
 */
export async function axe(page, { exclude = [] } = {}) {
  // Evaluated through the browser protocol, not a <script> tag, so the app's Content-Security-Policy does not block it.
  if (!(await page.evaluate(() => 'axe' in window))) await page.evaluate(AXE_SOURCE);
  return page.evaluate(async (ex) => {
    const res = await window.axe.run(ex.length ? { exclude: ex.map((s) => [s]) } : document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] },
      resultTypes: ['violations'],
    });
    return res.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.slice(0, 4).map((n) => n.target.join(' ')),
      count: v.nodes.length,
    }));
  }, exclude);
}

export function formatViolations(where, violations) {
  return violations.map((v) => `  [${where}] ${v.id} (${v.impact}, ${v.count}x): ${v.help}\n      ${v.nodes.join('\n      ')}`).join('\n');
}
