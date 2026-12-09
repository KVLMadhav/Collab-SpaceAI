import client from 'prom-client';

/**
 * Day 7: Prometheus metrics for the critical paths. One registry per app instance (tests build several).
 *
 * Cardinality rule: labels only take values from small fixed sets (HTTP method, route TEMPLATE, status
 * class, error code, close reason, job result). Never a user, workspace, sheet, task or request id.
 */
export function createMetrics() {
  const registry = new client.Registry();
  client.collectDefaultMetrics({ register: registry, prefix: 'csa_' });
  const reg = { registers: [registry] };

  const m = {
    registry,
    httpRequests: new client.Counter({
      name: 'csa_http_requests_total',
      help: 'HTTP requests by method, route template and status class',
      labelNames: ['method', 'route', 'status'] as const,
      ...reg,
    }),
    httpDuration: new client.Histogram({
      name: 'csa_http_request_duration_seconds',
      help: 'HTTP request duration by method and route template',
      labelNames: ['method', 'route'] as const,
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      ...reg,
    }),
    /** Every structured API error by its stable code (UNAUTHENTICATED, FORBIDDEN, NOT_FOUND, RATE_LIMITED, ...). */
    apiErrors: new client.Counter({
      name: 'csa_api_errors_total',
      help: 'Structured API errors by error code; authorization denials are UNAUTHENTICATED, FORBIDDEN and NOT_FOUND',
      labelNames: ['code'] as const,
      ...reg,
    }),
    collabConnectionsOpened: new client.Counter({
      name: 'csa_collab_connections_opened_total',
      help: 'WebSocket connections that reached welcome',
      ...reg,
    }),
    collabRejections: new client.Counter({
      name: 'csa_collab_connection_rejections_total',
      help: 'WebSocket connections refused during setup, by reason',
      labelNames: ['reason'] as const,
      ...reg,
    }),
    collabCloses: new client.Counter({
      name: 'csa_collab_connection_closes_total',
      help: 'WebSocket closes by close code',
      labelNames: ['code'] as const,
      ...reg,
    }),
    collabUpdates: new client.Counter({ name: 'csa_collab_updates_total', help: 'Document updates applied from clients', ...reg }),
    collabUpdateErrors: new client.Counter({
      name: 'csa_collab_update_errors_total',
      help: 'Client messages that were refused (bad message, read only, rate limited)',
      labelNames: ['reason'] as const,
      ...reg,
    }),
    collabPersistFailures: new client.Counter({
      name: 'csa_collab_persist_failures_total',
      help: 'Failed writes of the CRDT update log (retried)',
      ...reg,
    }),
    collabSnapshotFailures: new client.Counter({
      name: 'csa_collab_snapshot_failures_total',
      help: 'Failed head snapshots by kind (validation = content refused; error = dependency failure, retried)',
      labelNames: ['kind'] as const,
      ...reg,
    }),
    outboxJobs: new client.Counter({
      name: 'csa_outbox_jobs_total',
      help: 'Outbox events processed by result (done, retry, dead)',
      labelNames: ['result'] as const,
      ...reg,
    }),
    notificationDelay: new client.Histogram({
      name: 'csa_notification_delay_seconds',
      help: 'Time from the business change (outbox event created) to the stored notification',
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 300],
      ...reg,
    }),
    indexRuns: new client.Counter({
      name: 'csa_ai_index_runs_total',
      help: 'Sheet (re)index attempts by result',
      labelNames: ['result'] as const,
      ...reg,
    }),
    aiRequests: new client.Counter({
      name: 'csa_ai_requests_total',
      help: 'Assistant requests by kind and result (ok, insufficient_evidence, model_error, timeout, bad_output, retrieval_error, refused)',
      labelNames: ['kind', 'result'] as const,
      ...reg,
    }),
    aiDuration: new client.Histogram({
      name: 'csa_ai_request_duration_seconds',
      help: 'Assistant request duration by kind (retrieval + model)',
      labelNames: ['kind'] as const,
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 60],
      ...reg,
    }),
  };
  return m;
}

export type Metrics = ReturnType<typeof createMetrics>;

/** Gauges whose value is read when Prometheus scrapes (no bookkeeping on the hot path). */
export function addGauge(metrics: Metrics, name: string, help: string, collect: () => number | Promise<number>) {
  new client.Gauge({
    name,
    help,
    registers: [metrics.registry],
    async collect() {
      try {
        this.set(await collect());
      } catch {
        this.set(Number.NaN);
      }
    },
  });
}

export function statusClass(code: number): string {
  return `${Math.floor(code / 100)}xx`;
}
