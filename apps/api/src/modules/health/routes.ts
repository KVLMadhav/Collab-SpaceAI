import type { FastifyInstance } from 'fastify';

export async function healthRoutes(app: FastifyInstance) {
  const { pool, redis } = app.deps;

  // Liveness: the process is up. Never touches dependencies.
  app.get('/health/live', { schema: { tags: ['health'] }, config: { rateLimit: false } }, async () => ({ status: 'ok' }));

  // Readiness: dependencies answer. Returns 503 so a load balancer stops sending traffic.
  // Day 7: health checks are exempt from the shared rate limiter. Otherwise a Redis outage made the
  // limiter fail closed and readiness answered 500 instead of a 503 that names the broken dependency.
  app.get('/health/ready', { schema: { tags: ['health'] }, config: { rateLimit: false } }, async (_req, reply) => {
    const check = async (fn: () => Promise<unknown>) => {
      try {
        await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000))]);
        return 'ok' as const;
      } catch {
        return 'unavailable' as const;
      }
    };
    const [database, cache] = await Promise.all([check(() => pool.query('SELECT 1')), check(() => redis.ping())]);
    const ok = database === 'ok' && cache === 'ok';
    return reply.code(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', checks: { database, redis: cache } });
  });
}
