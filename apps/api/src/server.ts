import { loadConfig } from './config.ts';
import { createPool } from './db/pool.ts';
import { createRedis } from './lib/redis.ts';
import { createTokenService } from './modules/identity/tokens.ts';
import { buildApp } from './app.ts';

const config = loadConfig();
// Dependency errors are logged (message only, never connection strings) and the clients reconnect.
let log: { warn: (o: object, m: string) => void } | null = null;
const pool = createPool(config.DATABASE_URL, { onIdleError: (err) => log?.warn({ err: err.message }, 'postgres: idle connection lost') });
const redis = createRedis(config.REDIS_URL, (err) => log?.warn({ err: err.message }, 'redis: connection error'));
const tokens = createTokenService(config.JWT_SECRET, config.ACCESS_TOKEN_TTL_SECONDS);
const app = await buildApp({ config, pool, redis, tokens });
log = app.log;

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await pool.end();
  redis.disconnect();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ host: config.HOST, port: config.PORT });
