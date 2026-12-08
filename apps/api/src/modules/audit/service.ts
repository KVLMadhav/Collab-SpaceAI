import type { Queryable } from '../../db/pool.ts';

const SECRET_KEY = /pass(word)?|token|secret|authorization|cookie|hash/i;

/** Remove any key that looks like it could hold a secret, at any depth. */
export function sanitizeMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeMetadata);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([k]) => !SECRET_KEY.test(k))
        .map(([k, v]) => [k, sanitizeMetadata(v)]),
    );
  }
  return value;
}

export interface AuditInput {
  action: string;
  workspaceId?: string | null;
  actorUserId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
  requestId?: string | null;
  ip?: string | null;
}

/** Call with the same transaction client as the change, so both commit or neither does. */
export async function recordAudit(db: Queryable, e: AuditInput): Promise<void> {
  await db.query(
    `INSERT INTO audit_events (workspace_id, actor_user_id, action, target_type, target_id, metadata, request_id, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      e.workspaceId ?? null,
      e.actorUserId ?? null,
      e.action,
      e.targetType ?? null,
      e.targetId ?? null,
      JSON.stringify(sanitizeMetadata(e.metadata ?? {})),
      e.requestId ?? null,
      e.ip ?? null,
    ],
  );
}
