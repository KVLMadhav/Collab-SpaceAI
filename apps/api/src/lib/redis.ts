import { Redis } from 'ioredis';

export function createRedis(url: string, onError?: (err: Error) => void): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: 2, enableOfflineQueue: true, lazyConnect: false });
  // ioredis reconnects by itself; without a listener every failed attempt prints an "Unhandled error
  // event" line to stderr outside the structured log (found by the Day 7 Redis fault test).
  redis.on('error', (err) => onError?.(err));
  return redis;
}

/**
 * Fixed-window counter in Redis. Returns whether the call is allowed and seconds until reset.
 * Shared by every API instance, unlike an in-memory counter.
 */
export async function hitRateLimit(
  redis: Redis,
  key: string,
  max: number,
  windowSeconds: number,
): Promise<{ allowed: boolean; retryAfter: number }> {
  const results = await redis.multi().incr(key).expire(key, windowSeconds, 'NX').ttl(key).exec();
  const count = Number(results?.[0]?.[1] ?? 0);
  const ttl = Number(results?.[2]?.[1] ?? windowSeconds);
  return { allowed: count <= max, retryAfter: ttl > 0 ? ttl : windowSeconds };
}
