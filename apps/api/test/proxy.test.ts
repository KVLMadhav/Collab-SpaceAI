import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/config.ts';
import { createTestApp, TEST_JWT_SECRET, type TestCtx } from './helpers.ts';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './env.ts';

// Day 6: behind the container's nginx every request arrives from the proxy's address. Without
// TRUST_PROXY all users would share one IP rate limit; with it, each client keeps its own, and a
// client-supplied X-Forwarded-For is ignored when no proxy is trusted.

let ctx: TestCtx | null = null;
afterEach(async () => {
  await ctx?.close();
  ctx = null;
});

const ip = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
async function login(c: TestCtx, forwardedFor: string) {
  const res = await c.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { 'x-forwarded-for': forwardedFor, origin: c.config.WEB_ORIGIN },
    payload: { email: `nobody-${randomUUID()}@example.test`, password: 'wrong password here' },
  });
  return res.statusCode;
}

describe('TRUST_PROXY', () => {
  it('parses false and address lists, and rejects "true" and hop counts', () => {
    const base = { NODE_ENV: 'test', DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL, JWT_SECRET: TEST_JWT_SECRET };
    expect(loadConfig(base).TRUST_PROXY).toBe(false);
    expect(() => loadConfig({ ...base, TRUST_PROXY: '1' })).toThrow(/TRUST_PROXY/);
    expect(loadConfig({ ...base, TRUST_PROXY: 'uniquelocal' }).TRUST_PROXY).toEqual(['uniquelocal']);
    expect(loadConfig({ ...base, TRUST_PROXY: '172.16.0.0/12, 10.0.0.1' }).TRUST_PROXY).toEqual(['172.16.0.0/12', '10.0.0.1']);
    expect(() => loadConfig({ ...base, TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
  });

  it('behind a trusted proxy, each forwarded client has its own login rate limit', async () => {
    // Injected requests come from 127.0.0.1, which plays the proxy here.
    ctx = await createTestApp({ TRUST_PROXY: '127.0.0.1', LOGIN_RATE_LIMIT_MAX: '1' });
    const a = ip();
    // Per-IP limit is 3 x LOGIN_RATE_LIMIT_MAX; every attempt uses a new email so only the IP counts.
    expect([await login(ctx, a), await login(ctx, a), await login(ctx, a)]).toEqual([401, 401, 401]);
    expect(await login(ctx, a)).toBe(429);
    expect(await login(ctx, ip())).toBe(401);
    // A client cannot pick its address by prepending entries: only the entry the trusted proxy added counts.
    expect(await login(ctx, `${ip()}, ${a}`)).toBe(429);
  });

  it('without a trusted proxy, X-Forwarded-For is ignored (spoofing cannot dodge the limit)', async () => {
    ctx = await createTestApp({ LOGIN_RATE_LIMIT_MAX: '1' });
    // All injected requests share the socket address; clear its bucket first by using a fresh window key.
    await ctx.app.deps.redis.del('rl:login:ip:127.0.0.1');
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push(await login(ctx, ip()));
    expect(codes).toEqual([401, 401, 401, 429]);
    await ctx.app.deps.redis.del('rl:login:ip:127.0.0.1');
  });
});
