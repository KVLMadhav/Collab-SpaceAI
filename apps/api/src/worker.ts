import { loadConfig } from './config.ts';
import { createPool } from './db/pool.ts';
import { createRedis } from './lib/redis.ts';
import { OutboxWorker } from './modules/notification/worker.ts';
import pino from 'pino';
import { AiIndexer } from './modules/ai/indexer.ts';
import { buildAiProviders } from './modules/ai/providers.ts';

/**
 * Standalone background worker (`pnpm worker`): notification outbox + AI indexer. Use it with OUTBOX_WORKER_ENABLED=false on the API, or
 * next to API instances that also run one: claims use SKIP LOCKED + leases, and notification
 * idempotency keys make overlapping workers harmless.
 */
const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
const pool = createPool(config.DATABASE_URL, { onIdleError: (err) => log.warn({ err: err.message }, 'postgres: idle connection lost') });
const redis = createRedis(config.REDIS_URL, (err) => log.warn({ err: err.message }, 'redis: connection error'));
const channel = `notify:${new URL(config.REDIS_URL).pathname.replace('/', '') || '0'}:user`;
const worker = new OutboxWorker(pool, {
  leaseMs: config.OUTBOX_LEASE_MS,
  backoffBaseMs: config.OUTBOX_BACKOFF_BASE_MS,
  backoffMaxMs: config.OUTBOX_BACKOFF_MAX_MS,
  publish: (userId, id) => void redis.publish(channel, JSON.stringify({ userId, id })).catch(() => {}),
  log,
});
worker.start(config.OUTBOX_POLL_MS);
// Day 5: the AI indexer runs here too (several indexers are safe: per-sheet advisory locks).
const indexer = new AiIndexer(pool, buildAiProviders(config).embedder, log);
indexer.start(config.AI_INDEXER_POLL_MS);
log.info({ workerId: worker.id }, 'outbox worker started');
const shutdown = async () => {
  await Promise.all([worker.stop(), indexer.stop()]);
  await pool.end();
  redis.disconnect();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
