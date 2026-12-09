import { loadConfig } from '../config.ts';
import { createPool } from './pool.ts';
import { migrate } from './migrate.ts';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
try {
  const applied = await migrate(pool, (m) => console.log(m));
  console.log(applied.length ? `migrations applied: ${applied.length}` : 'database is up to date');
} catch (err) {
  console.error('migration failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
