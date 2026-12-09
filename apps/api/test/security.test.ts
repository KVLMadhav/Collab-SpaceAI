import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID as uuid } from 'node:crypto';
import type { RichTextContent } from '@collab/shared';
import { createTestApp, signup, type Client, type TestCtx } from './helpers.ts';
import { TestPeer } from './collab-client.ts';

/**
 * Day 7 security checks that earlier days did not cover. The full scenario-to-test map is in
 * docs/threat-model.md; most scenarios are covered by the Day 1-6 suites and are only referenced there.
 */
const FAST = { COLLAB_PERSIST_DELAY_MS: '10', COLLAB_SNAPSHOT_DEBOUNCE_MS: '20', COLLAB_SNAPSHOT_MAX_WAIT_MS: '100' };
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let ctx: TestCtx;
let base: string;
let owner: Client;
let ws: string;
const peers: TestPeer[] = [];

beforeAll(async () => {
  ctx = await createTestApp(FAST);
  base = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  owner = (await signup(ctx.app, 'owner')).client;
  ws = (await owner.req('POST', '/api/v1/workspaces', { name: 'Security' })).json().id;
});
afterAll(async () => {
  for (const p of peers) p.close();
  await ctx.close();
});

async function newSheet(type: string) {
  const res = await owner.req('POST', `/api/v1/workspaces/${ws}/sheets`, { type, title: type });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

describe('malicious rich text', () => {
  it('a javascript: link typed into the live document is dropped: other clients and the stored head keep only the text', async () => {
    const sheet = await newSheet('RICH_TEXT');
    const a = new TestPeer(base, ws, sheet, 'RICH_TEXT', owner);
    const b = new TestPeer(base, ws, sheet, 'RICH_TEXT', owner);
    peers.push(a, b);
    await a.connect();
    await b.connect();
    const id = uuid();
    // A modified client writes the inline shorthand straight into the shared text.
    a.edit((c) => ({
      ...(c as RichTextContent),
      blocks: [
        ...(c as RichTextContent).blocks,
        {
          id,
          type: 'paragraph',
          spans: [
            { text: 'click me', link: { kind: 'url', href: 'javascript:alert(document.cookie)' } },
            { text: ' <img src=x onerror=alert(1)>' },
          ],
        },
      ],
    }));
    await a.synced();
    await b.until(() => JSON.stringify(b.view()).includes('click me'), 'edit relayed');
    expect(JSON.stringify(b.view())).not.toMatch(/javascript:/i);
    let stored = '';
    for (let i = 0; i < 40 && !stored.includes('click me'); i++) {
      await sleep(50);
      stored = (await owner.req('GET', `/api/v1/workspaces/${ws}/sheets/${sheet}/content`)).body;
    }
    expect(stored).toContain('click me');
    expect(stored).not.toMatch(/javascript:/i);
    // HTML stays inert text (React escapes it when rendering; nothing is parsed as markup).
    expect(stored).toContain('<img src=x onerror=alert(1)>');
  });

  it('the REST save path refuses a javascript: or data: link with a validation error', async () => {
    const sheet = await newSheet('RICH_TEXT');
    for (const href of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:x']) {
      const res = await owner.req('PUT', `/api/v1/workspaces/${ws}/sheets/${sheet}/content`, {
        baseVersion: 1,
        content: { schemaVersion: 2, blocks: [{ id: uuid(), type: 'paragraph', spans: [{ text: 'x', link: { kind: 'url', href } }] }] },
      });
      expect(res.statusCode, href).toBe(400);
    }
  });
});

describe('transport and headers', () => {
  it('API responses carry security headers', async () => {
    const res = await ctx.app.inject({ url: '/health/live' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['strict-transport-security']).toMatch(/max-age=/);
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('a JSON body over 1 MB is refused with 413 before it is parsed', async () => {
    const res = await owner.req('POST', `/api/v1/workspaces`, { name: 'x'.repeat(1_100_000) });
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBeTruthy();
  });

  it('health checks are not rate limited (a Redis outage must surface as 503, see resilience.test.ts)', async () => {
    const limited = await createTestApp({ RATE_LIMIT_MAX: '2' });
    try {
      for (let i = 0; i < 5; i++) expect((await limited.app.inject({ url: '/health/ready' })).statusCode).toBe(200);
      const codes = [];
      for (let i = 0; i < 4; i++) codes.push((await limited.app.inject({ url: '/api/v1/auth/me' })).statusCode);
      expect(codes).toContain(429);
    } finally {
      await limited.close();
    }
  });
});

describe('production exposure', () => {
  it('in production the interactive API docs and unauthenticated metrics are not served', async () => {
    const prod = await createTestApp({ NODE_ENV: 'production' });
    try {
      expect((await prod.app.inject({ url: '/docs' })).statusCode).toBe(404);
      expect((await prod.app.inject({ url: '/metrics' })).statusCode).toBe(404);
    } finally {
      await prod.close();
    }
  });

  it('with METRICS_TOKEN, /metrics needs the bearer token; a wrong token gets 404', async () => {
    const token = 'metrics-token-0123456789';
    const prod = await createTestApp({ NODE_ENV: 'production', METRICS_TOKEN: token });
    try {
      expect((await prod.app.inject({ url: '/metrics' })).statusCode).toBe(404);
      expect((await prod.app.inject({ url: '/metrics', headers: { authorization: 'Bearer wrong-token-0123456789' } })).statusCode).toBe(
        404,
      );
      const ok = await prod.app.inject({ url: '/metrics', headers: { authorization: `Bearer ${token}` } });
      expect(ok.statusCode).toBe(200);
      expect(ok.body).toContain('csa_http_requests_total');
    } finally {
      await prod.close();
    }
  });
});

describe('metrics stay low-cardinality and free of identifiers', () => {
  it('after real traffic (REST, WebSocket, errors) no metric label contains an id, e-mail or token', async () => {
    const sheet = await newSheet('NOTE');
    await owner.req('GET', `/api/v1/workspaces/${ws}/sheets/${sheet}/content`);
    await owner.req('GET', `/api/v1/workspaces/${uuid()}/sheets`); // 404
    const p = new TestPeer(base, ws, sheet, 'NOTE', owner);
    peers.push(p);
    await p.connect();
    p.edit((c) => ({ ...(c as { text: string }), text: 'metrics' }) as never);
    await p.synced();
    p.close();
    await p.closed();
    const body = (await ctx.app.inject({ url: '/metrics' })).body;
    const samples = body.split('\n').filter((l) => l && !l.startsWith('#'));
    expect(samples.length).toBeGreaterThan(50);
    for (const line of samples) {
      expect(line, line).not.toMatch(UUID);
      expect(line, line).not.toMatch(/@|csa_access|csa_refresh/);
    }
    // The route label is the template, not the concrete path.
    expect(body).toMatch(/route="\/api\/v1\/workspaces\/:workspaceId\/sheets\/:sheetId\/content"/);
    expect(body).toMatch(/csa_api_errors_total\{code="NOT_FOUND"\} [1-9]/);
    expect(body).toMatch(/csa_collab_connections_opened_total [1-9]/);
    expect(body).toMatch(/csa_collab_updates_total [1-9]/);
    expect(body).toMatch(/csa_collab_persist_lag_seconds 0/);
  });
});
