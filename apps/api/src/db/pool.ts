import pg from 'pg';

export interface PoolOptions {
  /** Called when an IDLE pooled connection fails (database restart, network reset). */
  onIdleError?: (err: Error) => void;
}

// Return bigint/int8 as string (audit ids) and keep timestamps as Date.
export function createPool(connectionString: string, opts: PoolOptions = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    // Fail a checkout instead of waiting forever when the database is unreachable (Day 7 fault tests).
    connectionTimeoutMillis: 5_000,
  });
  // Day 7 fix (found by fault injection): an idle client whose connection is reset makes the pool emit
  // 'error'. Without a listener Node treats it as an uncaught exception and the whole process exits.
  // The broken client is already removed from the pool; the next checkout opens a new connection.
  pool.on('error', (err) => opts.onIdleError?.(err));
  return pool;
}

export type Queryable = Pick<pg.PoolClient, 'query'>;

/** Run `fn` inside a transaction and always release the client. */
export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
