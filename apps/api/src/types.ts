import type pg from 'pg';
import type { Redis } from 'ioredis';
import type { Config } from './config.ts';
import type { TokenService } from './modules/identity/tokens.ts';
import type { CollabHub } from './modules/collaboration/hub.ts';
import type { NotificationStreams } from './modules/notification/stream.ts';

export interface Deps {
  config: Config;
  pool: pg.Pool;
  redis: Redis;
  tokens: TokenService;
}

export interface AuthContext {
  userId: string;
  sessionId: string;
}

declare module 'fastify' {
  interface FastifyInstance {
    deps: Deps;
    /** Real-time collaboration hub of this instance (rooms, presence, permission rechecks). */
    collab: CollabHub;
    /** Asks the local outbox worker to run soon (no-op when the worker is disabled). */
    outbox: { kick(): void };
    /** Live notification streams of this instance. */
    notificationStreams: NotificationStreams;
    /** preHandler that rejects the request with 401 unless it carries a valid, unrevoked session. */
    requireAuth: (req: FastifyRequest) => Promise<void>;
  }
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}

/** Use inside handlers that ran `requireAuth`. */
export function authOf(req: { auth: AuthContext | null }): AuthContext {
  if (!req.auth) throw new Error('requireAuth did not run for this route');
  return req.auth;
}
