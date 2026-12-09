import { z } from 'zod';

/**
 * All configuration comes from environment variables and is validated at startup.
 * The process refuses to start with a missing or weak secret instead of failing later.
 */
const bool = (d: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(d)
    .transform((v) => v === 'true');

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    DATABASE_URL: z.string().url(),
    REDIS_URL: z.string().url(),
    JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
    WEB_ORIGIN: z.string().url().default('http://localhost:5173'),
    /**
     * Which reverse proxies to believe about the client address (X-Forwarded-For). "false" (default):
     * none, the socket address is the client. Otherwise a comma-separated list of proxy addresses or
     * CIDRs, or the names loopback / linklocal / uniquelocal (the containers use uniquelocal: nginx on
     * the private compose network). Only a request whose immediate peer is in the list may set the client
     * address. Rate limits and audit IPs depend on it: without it, every user behind the proxy shares
     * one address and one rate limit. Hop counts are refused: Fastify ignores them (fail closed).
     */
    TRUST_PROXY: z
      .string()
      .default('false')
      .transform((v): false | string[] => {
        const t = v.trim();
        if (t === 'false' || t === '') return false;
        return t
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
      }),
    /** Only false for plain-HTTP local development. Always true in production. */
    COOKIE_SECURE: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    /** General per-IP request limit per minute (shared across instances through Redis). */
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(600),
    LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
    LOGIN_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),
    /** A save seals un-historied head content into an autosave revision after this long (default 10 min). */
    REVISION_AUTOSAVE_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(86_400).default(600),
    // Real-time collaboration (Day 3)
    COLLAB_MAX_CONNECTIONS: z.coerce.number().int().min(1).default(2000),
    COLLAB_MAX_CONNECTIONS_PER_USER: z.coerce.number().int().min(1).default(20),
    COLLAB_MAX_CONNECTIONS_PER_ROOM: z.coerce.number().int().min(1).default(100),
    /** Head snapshot (sheet_contents) is written this long after the last edit, at most COLLAB_SNAPSHOT_MAX_WAIT_MS after the first. */
    COLLAB_SNAPSHOT_DEBOUNCE_MS: z.coerce.number().int().min(0).default(1000),
    COLLAB_SNAPSHOT_MAX_WAIT_MS: z.coerce.number().int().min(0).default(5000),
    /** Updates are batched into one database row at most this often. */
    COLLAB_PERSIST_DELAY_MS: z.coerce.number().int().min(0).default(100),
    /** A room with no connections is flushed, compacted and unloaded after this long. */
    COLLAB_ROOM_IDLE_MS: z.coerce.number().int().min(0).default(30_000),
    /** Compact the update log into the snapshot after this many stored rows. */
    COLLAB_COMPACT_AFTER_UPDATES: z.coerce.number().int().min(1).default(200),
    COLLAB_HEARTBEAT_MS: z.coerce.number().int().min(100).default(15_000),
    /** Backstop: every connection's session and role are rechecked this often (events recheck at once). */
    COLLAB_AUTH_RECHECK_MS: z.coerce.number().int().min(100).default(30_000),
    // Notifications (Day 4)
    /** Run the outbox worker inside the API process. Set false when running `pnpm worker` separately. */
    OUTBOX_WORKER_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    OUTBOX_POLL_MS: z.coerce.number().int().min(50).default(1000),
    OUTBOX_LEASE_MS: z.coerce.number().int().min(1000).default(30_000),
    OUTBOX_BACKOFF_BASE_MS: z.coerce.number().int().min(1).default(1000),
    OUTBOX_BACKOFF_MAX_MS: z.coerce.number().int().min(1).default(300_000),
    NOTIFY_STREAM_HEARTBEAT_MS: z.coerce.number().int().min(100).default(25_000),
    NOTIFY_STREAM_RECHECK_MS: z.coerce.number().int().min(100).default(15_000),
    NOTIFY_STREAM_MAX_PER_USER: z.coerce.number().int().min(1).default(10),
    // Workspace-aware AI (Day 5). Defaults never call a paid service.
    AI_ENABLED: bool('true'),
    /** fake = deterministic local provider (tests, development); anthropic = Claude via the official SDK. */
    AI_CHAT_PROVIDER: z.enum(['fake', 'anthropic']).default('fake'),
    AI_CHAT_MODEL: z.string().min(1).default('claude-opus-5-5'),
    AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(256).max(16_000).default(4000),
    ANTHROPIC_API_KEY: z.string().optional(),
    /** Cost kill switch: without true, no external model is ever called, whatever the provider. */
    AI_REAL_CALLS_ENABLED: bool('false'),
    AI_DAILY_REAL_CALL_LIMIT: z.coerce.number().int().min(0).default(200),
    AI_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(20_000),
    AI_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(20),
    AI_EMBEDDING_PROVIDER: z.enum(['fake', 'http']).default('fake'),
    AI_EMBEDDING_URL: z.string().url().optional(),
    AI_EMBEDDING_MODEL: z.string().min(1).default('voyage-3.5-lite'),
    AI_EMBEDDING_API_KEY: z.string().optional(),
    AI_EMBEDDING_DIM: z.coerce.number().int().min(8).max(4096).default(256),
    /** Run the background indexer in this process. */
    AI_INDEXER_ENABLED: bool('true'),
    AI_INDEXER_POLL_MS: z.coerce.number().int().min(50).default(2000),
    // Day 7: operations
    /** Bearer token for GET /metrics. Without it /metrics is served only outside production. */
    METRICS_TOKEN: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(16, 'METRICS_TOKEN must be at least 16 characters').optional(),
    ),
    /** Interactive API docs at /docs. Default: on, except in production. */
    API_DOCS_ENABLED: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === 'true')),
  })
  .superRefine((env, ctx) => {
    if (env.AI_CHAT_PROVIDER === 'anthropic' && !env.ANTHROPIC_API_KEY) {
      ctx.addIssue({ code: 'custom', path: ['ANTHROPIC_API_KEY'], message: 'required when AI_CHAT_PROVIDER=anthropic' });
    }
    if (env.AI_EMBEDDING_PROVIDER === 'http' && (!env.AI_EMBEDDING_URL || !env.AI_EMBEDDING_API_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['AI_EMBEDDING_URL'],
        message: 'AI_EMBEDDING_URL and AI_EMBEDDING_API_KEY are required when AI_EMBEDDING_PROVIDER=http',
      });
    }
    if (Array.isArray(env.TRUST_PROXY) && env.TRUST_PROXY.some((x) => x === 'true' || /^\d+$/.test(x))) {
      ctx.addIssue({
        code: 'custom',
        path: ['TRUST_PROXY'],
        message: 'list proxy addresses or CIDRs (e.g. uniquelocal), not "true" or a hop count',
      });
    }
    if (env.NODE_ENV === 'production' && !env.COOKIE_SECURE) {
      ctx.addIssue({ code: 'custom', path: ['COOKIE_SECURE'], message: 'must be true in production' });
    }
    if (env.NODE_ENV === 'production' && /change-me|example/i.test(env.JWT_SECRET)) {
      ctx.addIssue({ code: 'custom', path: ['JWT_SECRET'], message: 'placeholder secret in production' });
    }
  });

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    // Print variable names and reasons only, never values.
    const problems = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return parsed.data;
}
