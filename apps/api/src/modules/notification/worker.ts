import type { Metrics } from '../../lib/metrics.ts';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { MANDATORY_NOTIFICATION_TYPES, parseMentionIds, splitMentions, type NotificationType } from '@collab/shared';
import type { Queryable } from '../../db/pool.ts';
import { authorize } from '../workspace/policy.ts';
import type { OutboxEvent } from './outbox.ts';

/**
 * Background worker for the transactional outbox.
 *
 * Delivery contract
 * - At-least-once: an event is claimed with a lease (`locked_until`). If the worker dies, the lease
 *   expires and another worker claims it again.
 * - Exactly-once EFFECT: every notification row carries an idempotency key derived from the event
 *   (UNIQUE (user_id, idempotency_key)), and the rows are inserted in the SAME transaction that
 *   marks the event done, guarded by "I still hold the lease". A duplicate claim, a retry after a
 *   crash, or two workers racing can therefore never create a second notification.
 * - Live push (Redis publish) happens after that commit. If the process dies in between, the
 *   notification is stored but not pushed; the stream's replay on reconnect and the REST list
 *   show it (once).
 * - Failures retry with exponential backoff (base * 2^(attempt-1), capped, with jitter). After
 *   `max_attempts` the event is parked as `failed` (dead letter) with its last error.
 *
 * All time comes from an injected clock, so tests control retry timing without real sleeps.
 */
export type Clock = () => Date;

export interface WorkerOptions {
  clock?: Clock;
  workerId?: string;
  batchSize?: number;
  leaseMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** 0..1; defaults to Math.random. Delay = backoff * (0.5 + 0.5 * random()). */
  random?: () => number;
  /** Called after commit for every new notification (live push). */
  publish?: (userId: string, notificationId: string) => void;
  log?: { warn: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
  /** Day 7: job results and delivery delay (Prometheus). */
  metrics?: Pick<Metrics, 'outboxJobs' | 'notificationDelay'>;
  /** Test hooks: simulate a crash at a given point. */
  hooks?: {
    /** Inside the delivery transaction, after notifications were inserted, before commit. */
    beforeCommit?: (eventId: string) => Promise<void> | void;
    /** After commit, before the live push. */
    afterCommit?: (eventId: string) => Promise<void> | void;
  };
}

interface EventRow {
  id: string;
  event_type: OutboxEvent['type'];
  workspace_id: string | null;
  payload: OutboxEvent['payload'];
  idempotency_key: string;
  attempts: number;
  max_attempts: number;
  created_at: Date;
}

export interface NewNotification {
  userId: string;
  type: NotificationType;
  workspaceId: string | null;
  actorId: string | null;
  sheetId: string | null;
  threadId: string | null;
  payload: Record<string, unknown>;
  /** Unique per user. */
  key: string;
}

/** Raised when the lease was lost (another worker took the event over). Not an error to retry. */
class LeaseLost extends Error {}

export function backoffMs(attempt: number, base: number, max: number, random: () => number): number {
  const raw = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  return Math.round(raw * (0.5 + 0.5 * Math.min(1, Math.max(0, random()))));
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

async function names(db: Queryable, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const { rows } = await db.query<{ id: string; display_name: string }>('SELECT id, display_name FROM users WHERE id = ANY($1::uuid[])', [
    ids,
  ]);
  return new Map(rows.map((r) => [r.id, r.display_name]));
}

/** Mentions rendered as "@Name" for a short plain-text excerpt. */
async function excerpt(db: Queryable, body: string): Promise<string> {
  const n = await names(db, parseMentionIds(body));
  const text = splitMentions(body)
    .map((p) => ('text' in p ? p.text : `@${n.get(p.userId) ?? 'someone'}`))
    .join('');
  return clip(text.replace(/\s+/g, ' ').trim(), 160);
}

async function canRead(db: Queryable, userId: string, workspaceId: string): Promise<boolean> {
  try {
    await authorize(db, userId, workspaceId, 'sheet.read');
    return true;
  } catch {
    return false;
  }
}

/** Turn one event into notification rows. Runs inside the delivery transaction. */
export async function notificationsFor(db: Queryable, ev: EventRow): Promise<NewNotification[]> {
  const ws = ev.workspace_id;
  const out: NewNotification[] = [];
  const wsName = async () => {
    if (!ws) return null;
    const { rows } = await db.query<{ name: string }>('SELECT name FROM workspaces WHERE id = $1', [ws]);
    return rows[0]?.name ?? null;
  };
  const sheetTitle = async (sheetId: string) => {
    const { rows } = await db.query<{ title: string }>('SELECT title FROM sheets WHERE workspace_id = $1 AND id = $2', [ws, sheetId]);
    return rows[0]?.title ?? null;
  };

  switch (ev.event_type) {
    case 'comment.created':
    case 'comment.edited': {
      const p = ev.payload as Extract<OutboxEvent, { type: 'comment.created' | 'comment.edited' }>['payload'];
      const { rows } = await db.query<{ body: string; deleted_at: Date | null; thread_created_by: string | null }>(
        `SELECT c.body, c.deleted_at, t.created_by AS thread_created_by
           FROM comments c JOIN comment_threads t ON t.workspace_id = c.workspace_id AND t.id = c.thread_id
          WHERE c.workspace_id = $1 AND c.id = $2`,
        [ws, p.commentId],
      );
      const c = rows[0];
      if (!c || c.deleted_at) return []; // deleted before delivery: nothing to say
      const title = await sheetTitle(p.sheetId);
      if (title === null) return [];
      const mentioned = new Set(parseMentionIds(c.body));
      // Only mentions that are still in the body (an edit may have removed some) and, for edits, new ones.
      const targets =
        ev.event_type === 'comment.edited'
          ? (p as { addedMentionIds: string[] }).addedMentionIds.filter((id) => mentioned.has(id))
          : [...mentioned];
      const text = await excerpt(db, c.body);
      const base = { workspaceId: ws, actorId: p.authorId, sheetId: p.sheetId, threadId: p.threadId };
      const payload = { sheetTitle: title, excerpt: text, commentId: p.commentId, workspaceName: await wsName() };
      for (const userId of targets) {
        if (userId === p.authorId) continue;
        // One mention notification per (comment, user), however often it is edited or redelivered.
        out.push({ ...base, userId, type: 'mention', payload, key: `mention:${p.commentId}` });
      }
      if (ev.event_type === 'comment.created' && (p as { isReply: boolean }).isReply) {
        const prior = await db.query<{ author_id: string }>(
          `SELECT DISTINCT author_id FROM comments
            WHERE workspace_id = $1 AND thread_id = $2 AND id <> $3 AND author_id IS NOT NULL AND deleted_at IS NULL`,
          [ws, p.threadId, p.commentId],
        );
        const participants = new Set(prior.rows.map((r) => r.author_id));
        if (c.thread_created_by) participants.add(c.thread_created_by);
        for (const userId of participants) {
          if (userId === p.authorId || mentioned.has(userId)) continue;
          out.push({ ...base, userId, type: 'comment_reply', payload, key: `reply:${p.commentId}` });
        }
      }
      break;
    }
    case 'task.assigned': {
      const p = ev.payload as Extract<OutboxEvent, { type: 'task.assigned' }>['payload'];
      if (p.userId === p.actorId) return [];
      const title = await sheetTitle(p.sheetId);
      if (title === null) return [];
      out.push({
        userId: p.userId,
        type: 'assignment',
        workspaceId: ws,
        actorId: p.actorId,
        sheetId: p.sheetId,
        threadId: null,
        payload: { sheetTitle: title, taskId: p.taskId, taskTitle: clip(p.taskTitle, 160), workspaceName: await wsName() },
        key: `assignment:${p.assignmentEventId}`,
      });
      break;
    }
    case 'member.permission_changed': {
      const p = ev.payload as Extract<OutboxEvent, { type: 'member.permission_changed' }>['payload'];
      if (p.userId === p.actorId && p.change !== 'ownership_given') return [];
      out.push({
        userId: p.userId,
        type: 'permission_change',
        workspaceId: ws,
        actorId: p.actorId,
        sheetId: null,
        threadId: null,
        payload: { workspaceName: await wsName(), change: p.change, from: p.from, to: p.to },
        key: `permission:${ev.idempotency_key}`,
      });
      break;
    }
    case 'sheet.restored': {
      const p = ev.payload as Extract<OutboxEvent, { type: 'sheet.restored' }>['payload'];
      const title = await sheetTitle(p.sheetId);
      if (title === null) return [];
      // People who worked on the sheet: its creator, revision authors and live editors.
      const { rows } = await db.query<{ user_id: string }>(
        `SELECT created_by AS user_id FROM sheets WHERE workspace_id = $1 AND id = $2
         UNION SELECT created_by FROM sheet_versions WHERE sheet_id = $2
         UNION SELECT created_by FROM sheet_crdt_updates WHERE workspace_id = $1 AND sheet_id = $2 AND created_by IS NOT NULL
         UNION SELECT author_id FROM comments c JOIN comment_threads t ON t.id = c.thread_id
                WHERE t.workspace_id = $1 AND t.sheet_id = $2 AND c.author_id IS NOT NULL
         LIMIT 200`,
        [ws, p.sheetId],
      );
      for (const r of rows) {
        if (r.user_id === p.actorId) continue;
        out.push({
          userId: r.user_id,
          type: 'sheet_restored',
          workspaceId: ws,
          actorId: p.actorId,
          sheetId: p.sheetId,
          threadId: null,
          payload: {
            sheetTitle: title,
            restoredRevisionNumber: p.restoredRevisionNumber,
            newRevisionNumber: p.newRevisionNumber,
            workspaceName: await wsName(),
          },
          key: `restored:${p.revisionId}`,
        });
      }
      break;
    }
    default:
      throw new Error(`unknown outbox event type ${String(ev.event_type)}`);
  }

  // Recipient filter at delivery time: muted types are skipped, and workspace notifications go only
  // to people who can still read the workspace. A permission change is always delivered (it may be
  // the removal itself).
  const kept: NewNotification[] = [];
  for (const n of out) {
    if (!MANDATORY_NOTIFICATION_TYPES.includes(n.type)) {
      const pref = await db.query<{ in_app: boolean }>('SELECT in_app FROM notification_preferences WHERE user_id = $1 AND type = $2', [
        n.userId,
        n.type,
      ]);
      if (pref.rows[0] && !pref.rows[0].in_app) continue;
      if (n.workspaceId && !(await canRead(db, n.userId, n.workspaceId))) continue;
    }
    kept.push(n);
  }
  return kept;
}

export class OutboxWorker {
  readonly id: string;
  private readonly clock: Clock;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<number> | null = null;
  private again = false;
  private stopped = false;

  constructor(
    private readonly pool: pg.Pool,
    private readonly opts: WorkerOptions = {},
  ) {
    this.id = opts.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.clock = opts.clock ?? (() => new Date());
  }

  private get leaseMs() {
    return this.opts.leaseMs ?? 30_000;
  }

  /** Claim due events (pending and due, or processing with an expired lease). */
  async claim(): Promise<EventRow[]> {
    const now = this.clock();
    const { rows } = await this.pool.query<EventRow>(
      `UPDATE outbox_events SET status = 'processing', attempts = attempts + 1, locked_by = $3,
              locked_until = $1::timestamptz + ($4::int * interval '1 millisecond')
        WHERE id IN (
          SELECT id FROM outbox_events
           WHERE (status = 'pending' AND next_attempt_at <= $1) OR (status = 'processing' AND locked_until <= $1)
           ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED)
        RETURNING id::text, event_type, workspace_id, payload, idempotency_key, attempts, max_attempts, created_at`,
      [now, this.opts.batchSize ?? 20, this.id, this.leaseMs],
    );
    return rows.sort((a, b) => Number(a.id) - Number(b.id));
  }

  /** Process one claimed event. Returns the ids of notifications created. */
  async deliver(ev: EventRow): Promise<Array<{ userId: string; id: string }>> {
    const client = await this.pool.connect();
    const created: Array<{ userId: string; id: string }> = [];
    try {
      await client.query('BEGIN');
      const done = await client.query(
        `UPDATE outbox_events SET status = 'done', processed_at = $3, locked_until = NULL, last_error = NULL
          WHERE id = $1 AND locked_by = $2 AND status = 'processing'`,
        [ev.id, this.id, this.clock()],
      );
      if (done.rowCount !== 1) throw new LeaseLost();
      const list = await notificationsFor(client, ev);
      for (const n of list) {
        const r = await client.query<{ id: string }>(
          `INSERT INTO notifications (user_id, workspace_id, type, actor_id, sheet_id, thread_id, payload, idempotency_key, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (user_id, idempotency_key) DO NOTHING RETURNING id::text`,
          [n.userId, n.workspaceId, n.type, n.actorId, n.sheetId, n.threadId, JSON.stringify(n.payload), n.key, this.clock()],
        );
        if (r.rows[0]) created.push({ userId: n.userId, id: r.rows[0].id });
      }
      await this.opts.hooks?.beforeCommit?.(ev.id);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    this.opts.metrics?.outboxJobs.inc({ result: 'done' });
    if (ev.created_at) this.opts.metrics?.notificationDelay.observe(Math.max(0, (Date.now() - new Date(ev.created_at).getTime()) / 1000));
    await this.opts.hooks?.afterCommit?.(ev.id);
    for (const c of created) this.opts.publish?.(c.userId, c.id);
    return created;
  }

  private async fail(ev: EventRow, err: unknown) {
    const message = clip(err instanceof Error ? err.message : String(err), 500);
    const exhausted = ev.attempts >= ev.max_attempts;
    const delay = backoffMs(
      ev.attempts,
      this.opts.backoffBaseMs ?? 1000,
      this.opts.backoffMaxMs ?? 300_000,
      this.opts.random ?? Math.random,
    );
    await this.pool.query(
      `UPDATE outbox_events SET status = $3::outbox_status, locked_until = NULL, last_error = $4,
              next_attempt_at = $5::timestamptz + ($6::int * interval '1 millisecond')
        WHERE id = $1 AND locked_by = $2 AND status = 'processing'`,
      [ev.id, this.id, exhausted ? 'failed' : 'pending', message, this.clock(), delay],
    );
    this.opts.metrics?.outboxJobs.inc({ result: exhausted ? 'dead' : 'retry' });
    if (exhausted) this.opts.log?.error({ eventId: ev.id, type: ev.event_type, attempts: ev.attempts }, 'outbox: event failed permanently');
    else
      this.opts.log?.warn(
        { eventId: ev.id, type: ev.event_type, attempts: ev.attempts, retryInMs: delay },
        'outbox: delivery failed, will retry',
      );
  }

  /** Claim and process one batch. Returns how many events were claimed. */
  async runOnce(): Promise<number> {
    const events = await this.claim();
    for (const ev of events) {
      try {
        await this.deliver(ev);
      } catch (err) {
        if (err instanceof LeaseLost) continue;
        await this.fail(ev, err).catch((e) => this.opts.log?.error({ err: e }, 'outbox: could not record failure'));
      }
    }
    return events.length;
  }

  /** Process until nothing is due (bounded). */
  async drain(maxRounds = 50): Promise<void> {
    for (let i = 0; i < maxRounds; i++) if ((await this.runOnce()) === 0) return;
  }

  /** Run soon (after a business change committed an event). Coalesces concurrent calls. */
  kick() {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.runOnce()
      .catch((err) => {
        this.opts.log?.error({ err }, 'outbox: worker round failed');
        return 0;
      })
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  start(pollMs: number) {
    this.stopped = false;
    this.timer = setInterval(() => this.kick(), pollMs);
    this.timer.unref();
    this.kick();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }
}
