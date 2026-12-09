import { z } from 'zod';

/**
 * All configuration comes from environment variables and is validated at startup.
 * The process refuses to start with a missing or weak secret instead of failing later.
 */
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
  })
  .superRefine((env, ctx) => {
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
