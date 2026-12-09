import { Writable } from 'node:stream';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { loadConfig, type Config } from '../src/config.ts';
import { createPool } from '../src/db/pool.ts';
import { createRedis } from '../src/lib/redis.ts';
import { createTokenService } from '../src/modules/identity/tokens.ts';
import { buildApp } from '../src/app.ts';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './env.ts';
import { randomUUID } from 'node:crypto';
import type { AiProviders } from '../src/modules/ai/providers.ts';

export interface TestCtx {
  app: FastifyInstance;
  logs: string[];
  config: Config;
  close: () => Promise<void>;
}

export const TEST_JWT_SECRET = 'test-only-secret-0123456789abcdefghijklmnopqrstuv';

export async function createTestApp(env: Record<string, string> = {}, aiProviders?: AiProviders): Promise<TestCtx> {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: TEST_REDIS_URL,
    JWT_SECRET: TEST_JWT_SECRET,
    COOKIE_SECURE: 'true',
    LOG_LEVEL: 'debug',
    LOGIN_RATE_LIMIT_MAX: '1000',
    ...env,
  });
  const pool = createPool(config.DATABASE_URL);
  const redis = createRedis(config.REDIS_URL);
  const tokens = createTokenService(config.JWT_SECRET, config.ACCESS_TOKEN_TTL_SECONDS);
  const logs: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      logs.push(String(chunk));
      cb();
    },
  });
  const app = await buildApp({ config, pool, redis, tokens, ...(aiProviders ? { aiProviders } : {}) }, { stream } as never);
  await app.ready();
  return {
    app,
    logs,
    config,
    close: async () => {
      await app.close();
      await pool.end();
      redis.disconnect();
    },
  };
}

/** A tiny cookie jar so each simulated user keeps their own session cookies. */
export class Client {
  cookies = new Map<string, string>();
  constructor(private app: FastifyInstance) {}

  async req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await this.app.inject({
      method: method as 'GET',
      url,
      headers: {
        ...(this.cookies.size ? { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...headers,
      },
      ...(body !== undefined ? { payload: body as object } : {}),
    });
    this.absorb(res);
    return res;
  }

  absorb(res: LightMyRequestResponse) {
    for (const c of res.cookies) {
      if (c.value === '' || (c.maxAge !== undefined && c.maxAge <= 0) || (c.expires && c.expires.getTime() < Date.now())) {
        this.cookies.delete(c.name);
      } else {
        this.cookies.set(c.name, c.value);
      }
    }
  }
}

export const PASSWORD = 'correct horse battery staple';

export async function signup(app: FastifyInstance, name = 'user') {
  const client = new Client(app);
  const email = `${name}-${randomUUID().slice(0, 8)}@example.test`;
  const res = await client.req('POST', '/api/v1/auth/signup', { email, password: PASSWORD, displayName: name });
  if (res.statusCode !== 201) throw new Error(`signup failed ${res.statusCode} ${res.body}`);
  const user = res.json().user as { id: string; email: string };
  return { client, user, email };
}
