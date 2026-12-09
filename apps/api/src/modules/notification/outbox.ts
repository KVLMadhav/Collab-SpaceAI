import type { Queryable } from '../../db/pool.ts';

/**
 * Transactional outbox. `enqueue` MUST be called with the same transaction client as the business
 * change, so the change and its event commit together or not at all. The background worker
 * (worker.ts) turns events into notifications later.
 */
export type OutboxEvent =
  | {
      type: 'comment.created';
      workspaceId: string;
      payload: { commentId: string; threadId: string; sheetId: string; authorId: string; isReply: boolean };
    }
  | {
      type: 'comment.edited';
      workspaceId: string;
      payload: { commentId: string; threadId: string; sheetId: string; authorId: string; addedMentionIds: string[] };
    }
  | {
      type: 'task.assigned';
      workspaceId: string;
      payload: { sheetId: string; taskId: string; taskTitle: string; userId: string; actorId: string; assignmentEventId: string };
    }
  | {
      type: 'member.permission_changed';
      workspaceId: string;
      payload: {
        userId: string;
        actorId: string;
        change: 'added' | 'role_changed' | 'removed' | 'ownership_received' | 'ownership_given' | 'invitation_accepted';
        from: string | null;
        to: string | null;
      };
    }
  | {
      type: 'sheet.restored';
      workspaceId: string;
      payload: { sheetId: string; actorId: string; revisionId: string; restoredRevisionNumber: number; newRevisionNumber: number };
    };

export type OutboxEventType = OutboxEvent['type'];

/**
 * Insert an event. `idempotencyKey` names the business change; enqueueing the same key twice
 * (for example a retried request that reached this point again) keeps one event.
 */
export async function enqueue(db: Queryable, idempotencyKey: string, ev: OutboxEvent): Promise<void> {
  await db.query(
    `INSERT INTO outbox_events (event_type, workspace_id, payload, idempotency_key)
     VALUES ($1, $2, $3, $4) ON CONFLICT (idempotency_key) DO NOTHING`,
    [ev.type, ev.workspaceId, JSON.stringify(ev.payload), idempotencyKey],
  );
}

/** Lets code that just committed an outbox event ask the local worker to run soon (lower latency). */
export interface OutboxKicker {
  kick(): void;
}
export const noKick: OutboxKicker = { kick() {} };
