import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyServerOptions } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { Deps } from './types.ts';
import { AppError } from './lib/errors.ts';
import { createIdentityService } from './modules/identity/service.ts';
import { identityRoutes } from './modules/identity/routes.ts';
import { authPlugin } from './modules/identity/auth-plugin.ts';
import { createWorkspaceService } from './modules/workspace/service.ts';
import { workspaceRoutes } from './modules/workspace/routes.ts';
import { createSheetService } from './modules/sheets/service.ts';
import { sheetRoutes } from './modules/sheets/routes.ts';
import { createSheetContentService } from './modules/sheets/content-service.ts';
import { healthRoutes } from './modules/health/routes.ts';
import websocket from '@fastify/websocket';
import { COLLAB_MAX_MESSAGE_BYTES } from '@collab/shared';
import { CollabHub } from './modules/collaboration/hub.ts';
import { collaborationRoutes } from './modules/collaboration/routes.ts';
import { createDiscussionService } from './modules/discussion/service.ts';
import { discussionRoutes } from './modules/discussion/routes.ts';
import { createNotificationService } from './modules/notification/service.ts';
import { notificationRoutes } from './modules/notification/routes.ts';
import { NotificationStreams } from './modules/notification/stream.ts';
import { OutboxWorker } from './modules/notification/worker.ts';
import { noKick } from './modules/notification/outbox.ts';
import { AiIndexer } from './modules/ai/indexer.ts';
import { createAiService } from './modules/ai/service.ts';
import { aiRoutes } from './modules/ai/routes.ts';
import { buildAiProviders } from './modules/ai/providers.ts';
import { addGauge, createMetrics, statusClass } from './lib/metrics.ts';
import { metricsRoutes } from './modules/health/metrics-routes.ts';

const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** Paths whose values pino replaces with "[Redacted]" if they are ever logged. */
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.accessToken',
  '*.refreshToken',
  '*.token',
  '*.passwordHash',
  '*.password_hash',
  '*.apiKey',
  '*.api_key',
  'req.headers["x-api-key"]',
];

export async function buildApp(deps: Deps, logger: FastifyServerOptions['logger'] = true) {
  const app = Fastify({
    logger:
      logger === false ? false : { level: deps.config.LOG_LEVEL, redact: LOG_REDACT_PATHS, ...(typeof logger === 'object' ? logger : {}) },
    // Correlation ID: reuse a well-formed incoming X-Request-Id, otherwise mint one.
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    },
    logController: new LogController({ requestIdLogLabel: 'requestId' }),
    // Only the configured proxies are believed about the client address (see TRUST_PROXY).
    trustProxy: deps.config.TRUST_PROXY,
    bodyLimit: 1_000_000,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('deps', deps);
  // Day 7: Prometheus metrics (one registry per app). Labels are route TEMPLATES, never ids.
  const metrics = createMetrics();
  app.decorate('metrics', metrics);
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    if (route === '/metrics') return;
    metrics.httpRequests.inc({ method: req.method, route, status: statusClass(reply.statusCode) });
    metrics.httpDuration.observe({ method: req.method, route }, reply.elapsedTime / 1000);
  });

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  // Structured JSON errors. Unknown errors never leak internals to the client.
  app.setErrorHandler((err, req, reply) => {
    const requestId = String(req.id);
    if (hasZodFastifySchemaValidationErrors(err)) {
      metrics.apiErrors.inc({ code: 'VALIDATION_ERROR' });
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          requestId,
          details: err.validation.map((v) => ({
            path: `${err.validationContext ?? ''}${v.instancePath}`,
            message: v.message,
          })),
        },
      });
    }
    if (err instanceof AppError) {
      metrics.apiErrors.inc({ code: err.code });
      if (err.statusCode === 429) {
        const retry = (err.details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds;
        if (retry) reply.header('retry-after', String(retry));
      }
      return reply.code(err.statusCode).send({
        error: { code: err.code, message: err.message, requestId, ...(err.details ? { details: err.details } : {}) },
      });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      // Fastify's own client errors (bad JSON, 415, 413, rate limit plugin, etc.).
      metrics.apiErrors.inc({ code: status === 429 ? 'RATE_LIMITED' : `HTTP_${status}` });
      return reply.code(status).send({
        error: { code: (err as { code?: string }).code ?? 'BAD_REQUEST', message: (err as Error).message, requestId },
      });
    }
    metrics.apiErrors.inc({ code: 'INTERNAL_ERROR' });
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong', requestId } });
  });

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found', requestId: String(req.id) } }),
  );

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cookie);
  // General per-IP limit shared across instances through Redis. Login has its own stricter limit.
  await app.register(rateLimit, {
    global: true,
    max: deps.config.RATE_LIMIT_MAX,
    timeWindow: '1 minute',
    redis: deps.redis,
    nameSpace: 'rl:global:',
    skipOnError: false,
  });

  await app.register(swagger, {
    openapi: {
      info: { title: 'Collab Space AI API', version: '0.1.0' },
      components: { securitySchemes: { cookieAuth: { type: 'apiKey', in: 'cookie', name: 'csa_access' } } },
    },
    transform: jsonSchemaTransform,
  });
  // Day 7: the interactive API browser is off in production unless API_DOCS_ENABLED=true.
  if (deps.config.API_DOCS_ENABLED ?? deps.config.NODE_ENV !== 'production') await app.register(swaggerUi, { routePrefix: '/docs' });
  // Frames above the limit close the socket with 1009 before any parsing.
  await app.register(websocket, { options: { maxPayload: COLLAB_MAX_MESSAGE_BYTES } });

  const identity = createIdentityService(deps.pool, deps.tokens, deps.config.REFRESH_TOKEN_TTL_DAYS);
  await app.register(authPlugin, { identity });
  await app.register(healthRoutes);
  await app.register(metricsRoutes);
  const contents = createSheetContentService(deps.pool, { autosaveIntervalMs: deps.config.REVISION_AUTOSAVE_INTERVAL_SECONDS * 1000 });
  const c = deps.config;
  const hub = new CollabHub(
    deps.pool,
    deps.redis,
    identity,
    contents,
    app.log,
    {
      maxConnections: c.COLLAB_MAX_CONNECTIONS,
      maxConnectionsPerUser: c.COLLAB_MAX_CONNECTIONS_PER_USER,
      maxConnectionsPerRoom: c.COLLAB_MAX_CONNECTIONS_PER_ROOM,
      snapshotDebounceMs: c.COLLAB_SNAPSHOT_DEBOUNCE_MS,
      snapshotMaxWaitMs: c.COLLAB_SNAPSHOT_MAX_WAIT_MS,
      persistDelayMs: c.COLLAB_PERSIST_DELAY_MS,
      roomIdleMs: c.COLLAB_ROOM_IDLE_MS,
      compactAfterUpdates: c.COLLAB_COMPACT_AFTER_UPDATES,
      heartbeatMs: c.COLLAB_HEARTBEAT_MS,
      authRecheckMs: c.COLLAB_AUTH_RECHECK_MS,
    },
    c.REDIS_URL,
  );
  contents.setCollabHooks(hub);
  hub.metrics = metrics;
  addGauge(metrics, 'csa_collab_connections_active', 'Open WebSocket connections on this instance', () => hub.connectionCount);
  addGauge(metrics, 'csa_collab_rooms_active', 'Sheets loaded in memory on this instance', () => hub.rooms.size);
  addGauge(metrics, 'csa_collab_persist_lag_seconds', 'Age of the oldest update not yet written to PostgreSQL (0 = all stored)', () =>
    hub.persistLagSeconds(),
  );
  app.decorate('collab', hub);
  // Close sockets and flush rooms before the pool and Redis are closed.
  app.addHook('preClose', async () => hub.close());

  // Day 4: notifications. The worker can run in this process (default) or as `pnpm worker`.
  const notifications = createNotificationService(deps.pool);
  const streams = new NotificationStreams(
    deps.redis,
    notifications,
    identity,
    app.log,
    { heartbeatMs: c.NOTIFY_STREAM_HEARTBEAT_MS, recheckMs: c.NOTIFY_STREAM_RECHECK_MS, maxPerUser: c.NOTIFY_STREAM_MAX_PER_USER },
    c.REDIS_URL,
  );
  app.decorate('notificationStreams', streams);
  const worker = c.OUTBOX_WORKER_ENABLED
    ? new OutboxWorker(deps.pool, {
        leaseMs: c.OUTBOX_LEASE_MS,
        backoffBaseMs: c.OUTBOX_BACKOFF_BASE_MS,
        backoffMaxMs: c.OUTBOX_BACKOFF_MAX_MS,
        publish: (userId, id) => streams.publish(userId, id),
        log: app.log,
        metrics,
      })
    : null;
  const kicker = worker ?? noKick;
  app.decorate('outbox', kicker);
  contents.setOutboxKicker(kicker);
  const discussion = createDiscussionService(deps.pool, kicker);
  discussion.setHooks({
    liveContent: (w, s) => hub.liveContent(w, s),
    signalComments: (s, t) => hub.signalComments(s, t),
  });
  if (worker) {
    app.addHook('onReady', async () => worker.start(c.OUTBOX_POLL_MS));
    app.addHook('preClose', async () => worker.stop());
  }
  app.addHook('preClose', async () => streams.close());

  await app.register(identityRoutes(identity), { prefix: '/api/v1' });
  await app.register(workspaceRoutes(createWorkspaceService(deps.pool, kicker)), { prefix: '/api/v1' });
  await app.register(discussionRoutes(discussion), { prefix: '/api/v1' });
  await app.register(notificationRoutes(notifications, streams), { prefix: '/api/v1' });
  // Day 5: workspace-aware AI. Providers come from configuration (fake by default, no paid calls).
  const providers = deps.aiProviders ?? buildAiProviders(c);
  const indexer = new AiIndexer(deps.pool, providers.embedder, app.log);
  app.decorate('aiIndexer', indexer);
  indexer.metrics = metrics;
  addGauge(metrics, 'csa_ai_index_lag_sheets', 'Sheets whose search index is behind their content (capped at 1000)', () =>
    indexer.staleCount(),
  );
  addGauge(metrics, 'csa_outbox_dead_letters', 'Outbox events that failed permanently and need an operator', async () =>
    Number((await deps.pool.query(`SELECT count(*)::int AS n FROM outbox_events WHERE status = 'failed'`)).rows[0].n),
  );
  addGauge(metrics, 'csa_outbox_pending', 'Outbox events waiting to be delivered (notification backlog)', async () =>
    Number((await deps.pool.query(`SELECT count(*)::int AS n FROM outbox_events WHERE status IN ('pending', 'processing')`)).rows[0].n),
  );
  if (c.AI_INDEXER_ENABLED) {
    app.addHook('onReady', async () => indexer.start(c.AI_INDEXER_POLL_MS));
    app.addHook('preClose', async () => indexer.stop());
  }
  const ai = createAiService(
    deps.pool,
    deps.redis,
    contents,
    providers.embedder,
    providers.chat,
    indexer,
    {
      enabled: c.AI_ENABLED,
      realCallsEnabled: c.AI_REAL_CALLS_ENABLED,
      timeoutMs: c.AI_TIMEOUT_MS,
      ratePerMinute: c.AI_RATE_LIMIT_PER_MINUTE,
      dailyRealCallLimit: c.AI_DAILY_REAL_CALL_LIMIT,
    },
    app.log,
  );
  instrumentAi(ai, metrics);
  app.decorate('ai', ai);
  await app.register(aiRoutes(ai), { prefix: '/api/v1' });

  await app.register(sheetRoutes(createSheetService(deps.pool), contents), { prefix: '/api/v1' });
  await app.register(collaborationRoutes(hub), { prefix: '/api/v1' });

  return app;
}

/** Day 7: time every assistant call and count its outcome without touching the AI service itself. */
function instrumentAi(ai: Record<string, unknown>, metrics: ReturnType<typeof createMetrics>) {
  for (const kind of ['ask', 'summary', 'decisions', 'proposeTasks'] as const) {
    const fn = ai[kind] as (...args: unknown[]) => Promise<unknown>;
    ai[kind] = async (...args: unknown[]) => {
      const end = metrics.aiDuration.startTimer({ kind });
      try {
        const out = (await fn(...args)) as { status?: string } | undefined;
        metrics.aiRequests.inc({ kind, result: out?.status === 'insufficient_evidence' ? 'insufficient_evidence' : 'ok' });
        return out;
      } catch (err) {
        const code = err instanceof AppError ? err.code : 'INTERNAL_ERROR';
        metrics.aiRequests.inc({ kind, result: code.toLowerCase() });
        throw err;
      } finally {
        end();
      }
    };
  }
}
