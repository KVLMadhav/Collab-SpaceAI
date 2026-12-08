import pg from 'pg';
import { migrate } from '../src/db/migrate.ts';
import { Redis } from 'ioredis';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from './env.ts';

/** Rebuild the isolated test database from migrations before the suite. */
export default async function setup() {
  const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
  try {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(pool);
    const redis = new Redis(TEST_REDIS_URL);
    await redis.flushdb(); // test Redis uses its own logical DB (15)
    redis.disconnect();
  } finally {
    await pool.end();
  }
}
