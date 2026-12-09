import type { ServerResponse } from 'node:http';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { NotificationDto } from '@collab/shared';
import type { IdentityService } from '../identity/service.ts';
import type { NotificationService } from './service.ts';

/**
 * Live in-app notifications over Server-Sent Events.
 *
 * - The channel is the AUTHENTICATED user: the route takes no user id, so there is nothing to guess.
 * - The worker publishes only `{userId, id}` on Redis (`notify:<db>:user`); each instance re-reads
 *   the row with the visibility rules before sending it, so a removed member gets nothing more
 *   from that workspace.
 * - Reconnect reconciliation: EventSource sends `Last-Event-ID`. The server subscribes FIRST,
 *   replays rows with id > Last-Event-ID, then forwards live events with id > the last one sent.
 *   Each notification therefore arrives once even if it was published during the replay.
 * - The session is rechecked periodically; logout or revocation closes the stream.
 */
export interface StreamOptions {
  heartbeatMs: number;
  recheckMs: number;
  maxPerUser: number;
}

interface Listener {
  userId: string;
  sessionId: string;
  push: (id: string) => void;
  close: () => void;
}

export class NotificationStreams {
  private readonly sub: Redis;
  private readonly channel: string;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(
    private readonly redis: Redis,
    private readonly notifications: NotificationService,
    private readonly identity: IdentityService,
    private readonly log: FastifyBaseLogger,
    private readonly opts: StreamOptions,
    redisUrl: string,
  ) {
    this.channel = `notify:${new URL(redisUrl).pathname.replace('/', '') || '0'}:user`;
    this.sub = redis.duplicate();
    this.sub.on('error', (err: Error) => log.warn({ err: err.message }, 'notifications: redis subscriber error'));
    // A rejected subscribe (Redis gone during startup or shutdown) must not become an unhandled rejection;
    // ioredis re-subscribes on reconnect.
    this.sub.subscribe(this.channel).catch((err: Error) => log.warn({ err: err.message }, 'notifications: subscribe failed'));
    this.sub.on('message', (_ch: string, message: string) => {
      try {
        const { userId, id } = JSON.parse(message) as { userId: string; id: string };
        if (typeof userId !== 'string' || typeof id !== 'string' || !/^\d+$/.test(id)) return;
        for (const l of this.listeners.get(userId) ?? []) l.push(id);
      } catch {
        /* ignore malformed */
      }
    });
  }

  /** Called by the worker after commit, on any instance. */
  publish(userId: string, id: string) {
    void this.redis.publish(this.channel, JSON.stringify({ userId, id })).catch(() => {});
  }

  count(userId?: string) {
    if (userId) return this.listeners.get(userId)?.size ?? 0;
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }

  /** Close every stream of a session (logout) or of a user. */
  closeWhere(pred: (l: { userId: string; sessionId: string }) => boolean) {
    for (const set of this.listeners.values()) for (const l of [...set]) if (pred(l)) l.close();
  }

  async open(raw: ServerResponse, auth: { userId: string; sessionId: string }, lastEventId: string | null): Promise<void> {
    const { userId, sessionId } = auth;
    const set = this.listeners.get(userId) ?? new Set<Listener>();
    if (set.size >= this.opts.maxPerUser) {
      raw.writeHead(429, { 'content-type': 'application/json' });
      raw.end(JSON.stringify({ error: { code: 'TOO_MANY_STREAMS', message: 'Too many open notification streams' } }));
      return;
    }
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    });
    let closed = false;
    let lastSent = 0n;
    let replaying = true;
    const queued: string[] = [];
    const write = (s: string) => {
      if (!closed) raw.write(s);
    };
    const send = (n: NotificationDto) => {
      const id = BigInt(n.id);
      if (id <= lastSent) return; // already delivered (replay / live overlap)
      lastSent = id;
      write(`id: ${n.id}\nevent: notification\ndata: ${JSON.stringify(n)}\n\n`);
    };
    const sendUnread = async () =>
      write(`event: unread\ndata: ${JSON.stringify({ unreadCount: await this.notifications.unreadCount(userId) })}\n\n`);

    // Serialise everything this stream sends, so events stay in id order.
    let chain: Promise<void> = Promise.resolve();
    const enqueue = (fn: () => Promise<void>) => {
      chain = chain.then(fn).catch((err) => this.log.warn({ err }, 'notification stream: send failed'));
    };

    const listener: Listener = {
      userId,
      sessionId,
      push: (id) => {
        if (replaying) return void queued.push(id);
        enqueue(async () => {
          if (BigInt(id) <= lastSent) return;
          const n = await this.notifications.getVisible(userId, id);
          if (n) {
            send(n);
            await sendUnread();
          }
        });
      },
      close: () => cleanup(),
    };
    const heartbeat = setInterval(() => write(`: keep-alive\n\n`), this.opts.heartbeatMs);
    const recheck = setInterval(() => {
      void this.identity
        .isSessionActive(sessionId, userId)
        .then((ok) => {
          if (!ok) {
            write(`event: error\ndata: ${JSON.stringify({ code: 'UNAUTHENTICATED' })}\n\n`);
            cleanup();
          }
        })
        .catch(() => cleanup());
    }, this.opts.recheckMs);
    heartbeat.unref();
    recheck.unref();
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearInterval(recheck);
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(userId);
      raw.end();
    };
    raw.on('close', cleanup);

    // 1) subscribe first, 2) replay, 3) flush what arrived meanwhile.
    set.add(listener);
    this.listeners.set(userId, set);
    write(`retry: 3000\n\n`);
    enqueue(async () => {
      if (lastEventId && /^\d{1,19}$/.test(lastEventId)) {
        lastSent = BigInt(lastEventId);
        let after = lastEventId;
        // Bounded replay: at most 5 pages of 200. Older ones are in the REST list.
        for (let page = 0; page < 5; page++) {
          const rows = await this.notifications.since(userId, after, 200);
          for (const n of rows) send(n);
          if (rows.length < 200) break;
          after = rows[rows.length - 1]!.id;
        }
      } else {
        lastSent = BigInt(await this.notifications.latestId(userId));
      }
      write(`event: ready\ndata: ${JSON.stringify({ lastId: lastSent.toString() })}\n\n`);
      await sendUnread();
      replaying = false;
      for (const id of queued.splice(0)) listener.push(id);
    });
  }

  async close() {
    this.closeWhere(() => true);
    await this.sub.quit().catch(() => this.sub.disconnect());
  }
}
