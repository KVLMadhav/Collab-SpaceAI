import { loadConfig } from './config.ts';
import { createPool } from './db/pool.ts';
import { createRedis } from './lib/redis.ts';
import { createTokenService } from './modules/identity/tokens.ts';
import { buildApp } from './app.ts';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const redis = createRedis(config.REDIS_URL);
const tokens = createTokenService(config.JWT_SECRET, config.ACCESS_TOKEN_TTL_SECONDS);
const app = await buildApp({ config, pool, redis, tokens });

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
