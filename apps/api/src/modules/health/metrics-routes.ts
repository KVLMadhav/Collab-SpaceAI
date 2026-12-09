import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

/**
 * Day 7: Prometheus scrape endpoint. Metrics reveal traffic shape, so:
 *  - with METRICS_TOKEN set, a scrape must send `Authorization: Bearer <token>`;
 *  - without it, /metrics exists only outside production (local development, tests);
 *  - nginx does not proxy /metrics (only /api/), so browsers never reach it through the web origin.
 * Wrong or missing token gets 404 (the endpoint does not admit it exists).
 */
export async function metricsRoutes(app: FastifyInstance) {
  const { config } = app.deps;
  const token = config.METRICS_TOKEN;
  if (!token && config.NODE_ENV === 'production') return;
  const expected = token ? Buffer.from(`Bearer ${token}`) : null;

  app.get('/metrics', { schema: { hide: true }, config: { rateLimit: false } }, async (req, reply) => {
    if (expected) {
      const got = Buffer.from(String(req.headers.authorization ?? ''));
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
        return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found', requestId: String(req.id) } });
      }
    }
    reply.header('content-type', app.metrics.registry.contentType);
    reply.header('cache-control', 'no-store');
    return app.metrics.registry.metrics();
  });
}
