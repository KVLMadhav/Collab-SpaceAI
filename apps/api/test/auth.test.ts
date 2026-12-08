import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, createTestApp, PASSWORD, signup, type TestCtx } from './helpers.ts';
import { TEST_DATABASE_URL } from './env.ts';

let ctx: TestCtx;
beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(async () => ctx.close());

describe('signup and login', () => {
  it('sets HttpOnly, Secure, SameSite=Strict session cookies and stores only an argon2id hash', async () => {
    const client = new Client(ctx.app);
    const email = `cookie-${Date.now()}@example.test`;
    const res = await client.req('POST', '/api/v1/auth/signup', { email, password: PASSWORD, displayName: 'C' });
    expect(res.statusCode).toBe(201);
    expect(res.json().user).toMatchObject({ email, displayName: 'C' });
    expect(res.json().user.passwordHash).toBeUndefined();
    for (const c of res.cookies) {
      expect(c.httpOnly).toBe(true);
      expect(c.secure).toBe(true);
      expect(c.sameSite).toBe('Strict');
    }
    expect(res.cookies.map((c) => c.name).sort()).toEqual(['csa_access', 'csa_refresh']);

    const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    const user = await pool.query('SELECT password_hash FROM users WHERE email = $1', [email]);
    expect(user.rows[0].password_hash).toMatch(/^\$argon2id\$/);
    const refresh = res.cookies.find((c) => c.name === 'csa_refresh')!.value;
    const session = await pool.query(
      `SELECT count(*)::int AS n FROM sessions WHERE refresh_token_hash = sha256(convert_to($1, 'UTF8'))`,
      [refresh],
    );
    expect(session.rows[0].n).toBe(1); // stored as a hash, found by hashing
    const plain = await pool.query(`SELECT count(*)::int AS n FROM sessions WHERE encode(refresh_token_hash, 'escape') = $1`, [refresh]);
    expect(plain.rows[0].n).toBe(0);
    await pool.end();
  });

  it('rejects duplicate emails and weak passwords with structured JSON errors', async () => {
    const { email } = await signup(ctx.app, 'dup');
    const dup = await new Client(ctx.app).req('POST', '/api/v1/auth/signup', { email, password: PASSWORD, displayName: 'x' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('EMAIL_TAKEN');

    const weak = await new Client(ctx.app).req('POST', '/api/v1/auth/signup', {
      email: 'weak@example.test',
      password: 'short',
      displayName: 'x',
    });
    expect(weak.statusCode).toBe(400);
    expect(weak.json().error).toMatchObject({ code: 'VALIDATION_ERROR', requestId: expect.any(String) });
    expect(weak.headers['x-request-id']).toBe(weak.json().error.requestId);
  });

  it('returns the same stable 401 for wrong password and unknown email', async () => {
    const { email } = await signup(ctx.app, 'login');
    const wrong = await new Client(ctx.app).req('POST', '/api/v1/auth/login', { email, password: 'not the password!!' });
    const unknown = await new Client(ctx.app).req('POST', '/api/v1/auth/login', {
      email: 'nobody@example.test',
      password: 'not the password!!',
    });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json().error.code).toBe('INVALID_CREDENTIALS');
    expect(unknown.json().error.message).toBe(wrong.json().error.message);

    const ok = await new Client(ctx.app).req('POST', '/api/v1/auth/login', { email, password: PASSWORD });
    expect(ok.statusCode).toBe(200);
  });
});

describe('unauthenticated and invalid credentials', () => {
  it.each([
    ['GET', '/api/v1/auth/me'],
    ['GET', '/api/v1/workspaces'],
    ['POST', '/api/v1/workspaces'],
    ['GET', '/api/v1/workspaces/00000000-0000-4000-8000-000000000000/sheets'],
  ])('%s %s without a session returns 401', async (method, url) => {
    const res = await new Client(ctx.app).req(method, url, method === 'POST' ? { name: 'x' } : undefined);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHENTICATED');
  });

  it('rejects a tampered or foreign-signed access token', async () => {
    const { client } = await signup(ctx.app, 'tamper');
    const token = client.cookies.get('csa_access')!;
    const [h, p] = token.split('.');
    client.cookies.set('csa_access', `${h}.${p}.invalidsignature`);
    expect((await client.req('GET', '/api/v1/auth/me')).statusCode).toBe(401);
  });
});

describe('refresh rotation and revocation', () => {
  it('rotates the refresh token; the old one stops working', async () => {
    const { client } = await signup(ctx.app, 'rotate');
    const old = client.cookies.get('csa_refresh')!;
    const r1 = await client.req('POST', '/api/v1/auth/refresh');
    expect(r1.statusCode).toBe(200);
    const fresh = client.cookies.get('csa_refresh')!;
    expect(fresh).not.toBe(old);
    // Use the new token again: still fine.
    expect((await client.req('POST', '/api/v1/auth/refresh')).statusCode).toBe(200);
  });

  it('reusing a rotated refresh token revokes the whole session (theft signal)', async () => {
    const { client } = await signup(ctx.app, 'reuse');
    const stolen = client.cookies.get('csa_refresh')!;
    expect((await client.req('POST', '/api/v1/auth/refresh')).statusCode).toBe(200);
    const attacker = new Client(ctx.app);
    attacker.cookies.set('csa_refresh', stolen);
    expect((await attacker.req('POST', '/api/v1/auth/refresh')).statusCode).toBe(401);
    // The legitimate user's session is now revoked too.
    expect((await client.req('GET', '/api/v1/auth/me')).statusCode).toBe(401);
    expect((await client.req('POST', '/api/v1/auth/refresh')).statusCode).toBe(401);
  });

  it('logout revokes the session: a replayed access token gets 401 before it expires', async () => {
    const { client } = await signup(ctx.app, 'logout');
    const access = client.cookies.get('csa_access')!;
    const refresh = client.cookies.get('csa_refresh')!;
    expect((await client.req('POST', '/api/v1/auth/logout')).statusCode).toBe(204);
    expect(client.cookies.has('csa_access')).toBe(false);
    const replay = new Client(ctx.app);
    replay.cookies.set('csa_access', access);
    replay.cookies.set('csa_refresh', refresh);
    expect((await replay.req('GET', '/api/v1/workspaces')).statusCode).toBe(401);
    expect((await replay.req('POST', '/api/v1/auth/refresh')).statusCode).toBe(401);
  });
});

describe('cross-site protection', () => {
  it('rejects state-changing requests from a foreign Origin', async () => {
    const { client } = await signup(ctx.app, 'csrf');
    const res = await client.req('POST', '/api/v1/workspaces', { name: 'x' }, { origin: 'https://evil.example' });
    expect(res.statusCode).toBe(403);
    const same = await client.req('POST', '/api/v1/workspaces', { name: 'x' }, { origin: ctx.config.WEB_ORIGIN });
    expect(same.statusCode).toBe(201);
  });
});

describe('observability', () => {
  it('echoes a well-formed X-Request-Id and mints one otherwise', async () => {
    const res = await new Client(ctx.app).req('GET', '/health/live', undefined, { 'x-request-id': 'trace-abc-12345' });
    expect(res.headers['x-request-id']).toBe('trace-abc-12345');
    const bad = await new Client(ctx.app).req('GET', '/health/live', undefined, { 'x-request-id': 'bad id\n' });
    expect(bad.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('health endpoints report liveness and dependency readiness', async () => {
    expect((await ctx.app.inject({ url: '/health/live' })).json()).toEqual({ status: 'ok' });
    const ready = await ctx.app.inject({ url: '/health/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ok', checks: { database: 'ok', redis: 'ok' } });
  });

  it('serves OpenAPI documentation', async () => {
    const res = await ctx.app.inject({ url: '/docs/json' });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().paths)).toContain('/api/v1/workspaces/{workspaceId}/sheets');
  });

  it('never writes passwords, tokens or cookies to the logs', async () => {
    const { client, email } = await signup(ctx.app, 'logs');
    await client.req('POST', '/api/v1/auth/refresh');
    await new Client(ctx.app).req('POST', '/api/v1/auth/login', { email, password: PASSWORD });
    await client.req('GET', '/api/v1/auth/me', undefined, { authorization: 'Bearer should-not-be-logged' });
    const all = ctx.logs.join('\n');
    expect(all.length).toBeGreaterThan(0);
    expect(all).not.toContain(PASSWORD);
    expect(all).not.toContain(client.cookies.get('csa_access')!);
    expect(all).not.toContain(client.cookies.get('csa_refresh')!);
    expect(all).not.toContain('should-not-be-logged');
    expect(all).toContain('"requestId"');
  });
});

describe('login rate limiting', () => {
  it('returns 429 with Retry-After after too many attempts for one account', async () => {
    const limited = await createTestApp({ LOGIN_RATE_LIMIT_MAX: '3' });
    try {
      const { email } = await signup(ctx.app, 'ratelimit');
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) {
        codes.push((await new Client(limited.app).req('POST', '/api/v1/auth/login', { email, password: 'wrong password!!' })).statusCode);
      }
      expect(codes).toEqual([401, 401, 401, 429, 429]);
      const blocked = await new Client(limited.app).req('POST', '/api/v1/auth/login', { email, password: PASSWORD });
      expect(blocked.statusCode).toBe(429); // even the right password waits for the window
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(blocked.json().error.code).toBe('RATE_LIMITED');
    } finally {
      await limited.close();
    }
  });
});
