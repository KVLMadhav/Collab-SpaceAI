import { hash, verify } from '@node-rs/argon2';
import type pg from 'pg';
import { withTransaction } from '../../db/pool.ts';
import { conflict, invalidCredentials, unauthenticated } from '../../lib/errors.ts';
import { recordAudit } from '../audit/service.ts';
import { hashToken, newRefreshToken, type TokenService } from './tokens.ts';
import type { UserDto } from '@collab/shared';

// Argon2id with OWASP's recommended minimum (19 MiB, t=2, p=1); library defaults match this.
const ARGON2_OPTIONS = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;
// Used to spend the same time on unknown emails as on wrong passwords.
let dummyHash: Promise<string> | undefined;

export interface RequestMeta {
  requestId: string;
  ip: string | null;
  userAgent: string | null;
}

export interface IssuedSession {
  user: UserDto;
  accessToken: string;
  refreshToken: string;
}

interface UserRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
}

const toUser = (r: Pick<UserRow, 'id' | 'email' | 'display_name'>): UserDto => ({
  id: r.id,
  email: r.email,
  displayName: r.display_name,
});

export function createIdentityService(pool: pg.Pool, tokens: TokenService, refreshTtlDays: number) {
  async function openSession(client: pg.PoolClient, user: UserDto, meta: RequestMeta): Promise<IssuedSession> {
    const refreshToken = newRefreshToken();
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO sessions (user_id, refresh_token_hash, expires_at, user_agent, ip)
       VALUES ($1, $2, now() + make_interval(days => $3), $4, $5) RETURNING id`,
      [user.id, hashToken(refreshToken), refreshTtlDays, meta.userAgent?.slice(0, 300) ?? null, meta.ip],
    );
    const sessionId = rows[0]!.id;
    const accessToken = await tokens.signAccess({ userId: user.id, sessionId });
    return { user, accessToken, refreshToken };
  }

  return {
    async signup(input: { email: string; password: string; displayName: string }, meta: RequestMeta) {
      const passwordHash = await hash(input.password, ARGON2_OPTIONS);
      return withTransaction(pool, async (client) => {
        const inserted = await client.query<UserRow>(
          `INSERT INTO users (email, display_name, password_hash) VALUES ($1, $2, $3)
           ON CONFLICT (email) DO NOTHING RETURNING id, email, display_name`,
          [input.email, input.displayName, passwordHash],
        );
        const row = inserted.rows[0];
        if (!row) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
        const user = toUser(row);
        await recordAudit(client, {
          action: 'auth.signup',
          actorUserId: user.id,
          targetType: 'user',
          targetId: user.id,
          requestId: meta.requestId,
          ip: meta.ip,
        });
        return openSession(client, user, meta);
      });
    },

    async login(input: { email: string; password: string }, meta: RequestMeta) {
      const { rows } = await pool.query<UserRow>(
        'SELECT id, email, display_name, password_hash FROM users WHERE email = $1',
        [input.email],
      );
      const row = rows[0];
      dummyHash ??= hash('not-a-real-password-placeholder', ARGON2_OPTIONS);
      const ok = await verify(row?.password_hash ?? (await dummyHash), input.password).catch(() => false);
      if (!row || !ok) {
        await recordAudit(pool, {
          action: 'auth.login_failed',
          targetType: 'user',
          targetId: row?.id ?? null,
          metadata: { reason: row ? 'wrong_credential' : 'unknown_account' },
          requestId: meta.requestId,
          ip: meta.ip,
        });
        throw invalidCredentials();
      }
      return withTransaction(pool, async (client) => {
        const session = await openSession(client, toUser(row), meta);
        await recordAudit(client, {
          action: 'auth.login',
          actorUserId: row.id,
          targetType: 'user',
          targetId: row.id,
          requestId: meta.requestId,
          ip: meta.ip,
        });
        return session;
      });
    },

    /**
     * Rotate the refresh token. The UPDATE is atomic, so two concurrent refreshes with the same
     * token cannot both succeed. Presenting an already-rotated token revokes the whole session.
     */
    async refresh(refreshToken: string, meta: RequestMeta): Promise<IssuedSession> {
      const oldHash = hashToken(refreshToken);
      const next = newRefreshToken();
      const { rows } = await pool.query<{ session_id: string; id: string; email: string; display_name: string }>(
        `UPDATE sessions s
            SET previous_refresh_token_hash = s.refresh_token_hash,
                refresh_token_hash = $2, last_used_at = now()
           FROM users u
          WHERE s.refresh_token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.id = s.user_id
        RETURNING s.id AS session_id, u.id, u.email, u.display_name`,
        [oldHash, hashToken(next)],
      );
      const row = rows[0];
      if (!row) {
        const reused = await pool.query<{ id: string; user_id: string }>(
          `UPDATE sessions SET revoked_at = now()
            WHERE previous_refresh_token_hash = $1 AND revoked_at IS NULL RETURNING id, user_id`,
          [oldHash],
        );
        const victim = reused.rows[0];
        if (victim) {
          await recordAudit(pool, {
            action: 'auth.refresh_reuse_detected',
            actorUserId: victim.user_id,
            targetType: 'session',
            targetId: victim.id,
            requestId: meta.requestId,
            ip: meta.ip,
          });
        }
        throw unauthenticated();
      }
      const accessToken = await tokens.signAccess({ userId: row.id, sessionId: row.session_id });
      return { user: toUser(row), accessToken, refreshToken: next };
    },

    async logout(sessionId: string, userId: string, meta: RequestMeta) {
      await withTransaction(pool, async (client) => {
        await client.query('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL', [
          sessionId,
          userId,
        ]);
        await recordAudit(client, {
          action: 'auth.logout',
          actorUserId: userId,
          targetType: 'session',
          targetId: sessionId,
          requestId: meta.requestId,
          ip: meta.ip,
        });
      });
    },

    /** Used on every authenticated request so that logout/revocation takes effect immediately. */
    async isSessionActive(sessionId: string, userId: string): Promise<boolean> {
      const { rowCount } = await pool.query(
        'SELECT 1 FROM sessions WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()',
        [sessionId, userId],
      );
      return rowCount === 1;
    },

    async getUser(userId: string): Promise<UserDto | null> {
      const { rows } = await pool.query<UserRow>('SELECT id, email, display_name FROM users WHERE id = $1', [userId]);
      return rows[0] ? toUser(rows[0]) : null;
    },
  };
}
export type IdentityService = ReturnType<typeof createIdentityService>;
