import type { Metrics } from '../../lib/metrics.ts';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { WebSocket } from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import {
  CLOSE,
  COLLAB_RATE_BURST,
  COLLAB_RATE_PER_SECOND,
  MSG_AWARENESS,
  MSG_CONTROL,
  MSG_SYNC,
  PRESENCE_TTL_MS,
  can,
  colorForUser,
  materialize,
  reconcile,
  upgradeSheetContent,
  type ControlMessage,
  type PeerUser,
  type SheetContent,
  type SheetType,
  type WorkspaceRole,
} from '@collab/shared';
import { AppError } from '../../lib/errors.ts';
import { authorize } from '../workspace/policy.ts';
import type { Actor } from '../workspace/service.ts';
import type { IdentityService } from '../identity/service.ts';
import type { SheetContentService } from '../sheets/content-service.ts';
import { loadSheetRow, type SheetRow } from '../sheets/rows.ts';
import * as store from './store.ts';

export interface HubOptions {
  maxConnections: number;
  maxConnectionsPerUser: number;
  maxConnectionsPerRoom: number;
  snapshotDebounceMs: number;
  snapshotMaxWaitMs: number;
  roomIdleMs: number;
  compactAfterUpdates: number;
  authRecheckMs: number;
  heartbeatMs: number;
  persistDelayMs: number;
}

/** Messages exchanged between API instances through Redis pub/sub. */
const RELAY_UPDATE = 1;
const RELAY_AWARENESS = 2;
const RELAY_RESET = 3;
const RELAY_COMMENTS = 4;

type AuthEvent = { workspaceId: string; userId?: string; sessionId?: string; sheetId?: string };

const UUIDISH = /^[0-9a-fA-F-]{1,64}$/;
const FIELD = /^[A-Za-z0-9:/_.-]{1,200}$/;

function controlFrame(msg: ControlMessage): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(msg));
  const out = new Uint8Array(json.length + 1);
  out[0] = MSG_CONTROL;
  out.set(json, 1);
  return out;
}

function syncFrame(write: (e: encoding.Encoder) => void): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MSG_SYNC);
  write(e);
  return encoding.toUint8Array(e);
}

function awarenessFrame(update: Uint8Array): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MSG_AWARENESS);
  encoding.writeVarUint8Array(e, update);
  return encoding.toUint8Array(e);
}

/** One open WebSocket of one user on one sheet. */
export class Conn {
  readonly id = randomUUID();
  /** Yjs client IDs this connection may publish awareness for (bound on first use, max 4). */
  readonly clientIds = new Set<number>();
  canEdit = false;
  role: WorkspaceRole = 'VIEWER';
  sheetStatus: 'ACTIVE' | 'ARCHIVED' = 'ACTIVE';
  alive = true;
  closed = false;
  /** Number of document-changing sync messages (step 2 / update) received from the client. */
  received = 0;
  /** Set synchronously when membership may have changed; updates wait for the recheck. */
  authCheck: Promise<void> | null = null;
  private tokens = COLLAB_RATE_BURST;
  private lastRefill = Date.now();

  constructor(
    readonly socket: WebSocket,
    readonly userId: string,
    readonly sessionId: string,
    readonly peer: PeerUser,
    readonly room: Room,
  ) {}

  send(frame: Uint8Array) {
    if (this.closed || this.socket.readyState !== 1) return;
    this.socket.send(frame, { binary: true });
  }
  control(msg: ControlMessage) {
    this.send(controlFrame(msg));
  }
  close(code: number, reason: string) {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.close(code, reason);
    } catch {
      this.socket.terminate();
    }
  }
  /** Token bucket: COLLAB_RATE_PER_SECOND on average, bursts up to COLLAB_RATE_BURST. */
  allow(): boolean {
    const now = Date.now();
    this.tokens = Math.min(COLLAB_RATE_BURST, this.tokens + ((now - this.lastRefill) / 1000) * COLLAB_RATE_PER_SECOND);
    this.lastRefill = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

interface Pending {
  update: Uint8Array;
  conn: Conn | null;
  n: number;
  userId: string | null;
  /** Day 7: when the update arrived (persistence lag metric). */
  at: number;
}

/** The live shared document of one sheet on this API instance. */
export class Room {
  doc = new Y.Doc();
  awareness: awarenessProtocol.Awareness;
  readonly conns = new Set<Conn>();
  epoch = 0;
  private pending: Pending[] = [];
  private persistTimer: NodeJS.Timeout | null = null;
  private persisting: Promise<void> | null = null;
  private snapshotTimer: NodeJS.Timeout | null = null;
  private snapshotFirstRequest = 0;
  private snapshotRunning: Promise<void> | null = null;
  private snapshotAgain = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private rowsSinceCompact = 0;
  /** Who made the latest local change (credited with the next head snapshot). */
  private lastEditor: string | null = null;
  disposed = false;

  constructor(
    readonly hub: CollabHub,
    readonly workspaceId: string,
    readonly sheetId: string,
    readonly type: SheetType,
  ) {
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.awareness.setLocalState(null); // the server is not a participant
  }

  async load() {
    const stored = await store.loadOrCreate(this.hub.pool, this.workspaceId, this.sheetId, this.type);
    this.epoch = stored.epoch;
    this.rowsSinceCompact = stored.updates.length;
    Y.applyUpdate(this.doc, stored.snapshot, 'load');
    for (const u of stored.updates) Y.applyUpdate(this.doc, u.data, 'load');
    this.doc.on('update', (update: Uint8Array, origin: unknown) => this.onDocUpdate(update, origin));
    this.awareness.on('update', (change: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) =>
      this.onAwarenessUpdate(change, origin),
    );
  }

  private onDocUpdate(update: Uint8Array, origin: unknown) {
    const frame = syncFrame((e) => syncProtocol.writeUpdate(e, update));
    for (const c of this.conns) if (c !== origin) c.send(frame);
    if (origin === 'redis' || origin === 'load') return;
    // Local change (a client of this instance, or a REST save): persist it and tell other instances.
    const conn = origin instanceof Conn ? origin : null;
    const userId =
      conn?.userId ?? (typeof origin === 'object' && origin && 'userId' in origin ? String((origin as { userId: string }).userId) : null);
    if (userId) this.lastEditor = userId;
    this.pending.push({ update, conn, n: conn?.received ?? 0, userId, at: Date.now() });
    this.hub.relay(this.sheetId, RELAY_UPDATE, update);
    this.schedulePersist();
    this.scheduleSnapshot();
  }

  private onAwarenessUpdate(change: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) {
    const changed = [...change.added, ...change.updated, ...change.removed];
    if (!changed.length) return;
    const update = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed);
    const frame = awarenessFrame(update);
    for (const c of this.conns) c.send(frame);
    if (origin !== 'redis') this.hub.relay(this.sheetId, RELAY_AWARENESS, update);
  }

  hasPendingFrom(conn: Conn) {
    return this.pending.some((p) => p.conn === conn);
  }

  private schedulePersist() {
    if (this.persistTimer || this.disposed) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persist();
    }, this.hub.opts.persistDelayMs);
  }

  /** Day 7: milliseconds since the oldest update that is not stored yet (0 when none). */
  oldestPendingAt(): number | null {
    return this.pending[0]?.at ?? null;
  }

  /** Write pending updates as one merged row, then acknowledge them to their senders. */
  async persist(): Promise<void> {
    if (this.persisting) {
      await this.persisting;
      if (this.pending.length) return this.persist();
      return;
    }
    if (!this.pending.length) return;
    const batch = this.pending;
    this.pending = [];
    this.persisting = (async () => {
      try {
        const merged = Y.mergeUpdates(batch.map((p) => p.update));
        const author = [...batch].reverse().find((p) => p.userId)?.userId ?? null;
        const ok = await store.appendUpdate(this.hub.pool, this.workspaceId, this.sheetId, this.epoch, merged, author);
        if (!ok) {
          // The epoch moved on (a restore on another instance): these edits belong to the old document.
          this.hub.log.info({ sheetId: this.sheetId, epoch: this.epoch }, 'collab: dropped updates from a replaced epoch');
          void this.hub.resetRoom(this.sheetId, null);
          return;
        }
        this.rowsSinceCompact++;
        const acked = new Map<Conn, number>();
        for (const p of batch) if (p.conn) acked.set(p.conn, Math.max(acked.get(p.conn) ?? 0, p.n));
        for (const [conn, n] of acked) conn.control({ t: 'saved', n: this.hasPendingFrom(conn) ? n : conn.received });
        if (this.rowsSinceCompact >= this.hub.opts.compactAfterUpdates) await this.compact();
      } catch (err) {
        // Keep the updates and retry; clients keep showing "saving" until the ack arrives.
        this.hub.metrics?.collabPersistFailures.inc();
        this.hub.log.warn({ err, sheetId: this.sheetId }, 'collab: persisting updates failed, will retry');
        this.pending = [...batch, ...this.pending];
        setTimeout(() => this.schedulePersist(), 1000);
      }
    })();
    try {
      await this.persisting;
    } finally {
      this.persisting = null;
    }
  }

  async compact() {
    const res = await store.compact(this.hub.pool, this.workspaceId, this.sheetId, this.epoch, Y.encodeStateAsUpdate(this.doc));
    if (res) this.rowsSinceCompact = 0;
    return res;
  }

  private scheduleSnapshot() {
    if (this.disposed) return;
    const now = Date.now();
    if (!this.snapshotTimer) this.snapshotFirstRequest = now;
    else clearTimeout(this.snapshotTimer);
    const wait = Math.max(0, Math.min(this.hub.opts.snapshotDebounceMs, this.snapshotFirstRequest + this.hub.opts.snapshotMaxWaitMs - now));
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      void this.snapshot();
    }, wait);
  }

  /**
   * Materialize the shared document and write it to the validated head (sheet_contents). The CRDT log
   * is persisted first, so the head never contains something the log could lose.
   */
  async snapshot(
    opts: { checkpoint?: boolean; label?: string | null; actor?: Actor } = {},
  ): Promise<Awaited<ReturnType<SheetContentService['writeFromCollaboration']>>> {
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    if (this.snapshotRunning && !opts.checkpoint) {
      this.snapshotAgain = true;
      return null;
    }
    await this.snapshotRunning;
    let result: Awaited<ReturnType<SheetContentService['writeFromCollaboration']>> = null;
    const run = (async () => {
      await this.persist();
      const content = materialize(this.doc, this.type, { mode: 'storage' });
      const actor: Actor = opts.actor ?? { userId: this.lastEditor ?? '', requestId: `collab-${this.sheetId}`, ip: null };
      if (!actor.userId) return;
      try {
        result = await this.hub.contents.writeFromCollaboration(actor, this.workspaceId, this.sheetId, content, opts);
        if (result && !result.unchanged) {
          for (const c of this.conns) c.control({ t: 'snapshot', version: result.version, checksum: result.checksum });
        }
      } catch (err) {
        if (err instanceof AppError && (err.statusCode === 400 || err.statusCode === 413)) {
          this.hub.metrics?.collabSnapshotFailures.inc({ kind: 'validation' });
          this.hub.log.warn({ sheetId: this.sheetId, code: err.code }, 'collab: snapshot rejected by validation');
          for (const c of this.conns) c.control({ t: 'snapshot_failed', code: err.code, message: err.message });
          if (opts.checkpoint) throw err;
          return;
        }
        if (err instanceof AppError && err.statusCode === 404) return; // sheet deleted meanwhile
        throw err;
      }
    })();
    this.snapshotRunning = run;
    try {
      await run;
    } catch (err) {
      if (opts.checkpoint) throw err;
      this.hub.metrics?.collabSnapshotFailures.inc({ kind: 'error' });
      this.hub.log.warn({ err, sheetId: this.sheetId }, 'collab: snapshot failed, will retry');
      // Day 7 fix (found by fault injection): a transient failure (database down) used to leave the head
      // (sheet_contents, which REST, search and the assistant read) stale until the next edit. The CRDT
      // log already holds the edits, so retrying the snapshot is safe and idempotent.
      if (!this.disposed) this.snapshotAgain = true;
    } finally {
      this.snapshotRunning = null;
    }
    if (this.snapshotAgain) {
      this.snapshotAgain = false;
      this.scheduleSnapshot();
    }
    return result;
  }

  add(conn: Conn) {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.conns.add(conn);
  }

  remove(conn: Conn) {
    this.conns.delete(conn);
    if (conn.clientIds.size) awarenessProtocol.removeAwarenessStates(this.awareness, [...conn.clientIds], conn);
    if (this.conns.size === 0 && !this.disposed) {
      this.idleTimer = setTimeout(() => void this.hub.unload(this), this.hub.opts.roomIdleMs);
    }
  }

  /** Flush everything durable, then free memory. */
  async close(persistFirst: boolean) {
    if (this.disposed) return;
    this.disposed = true;
    for (const t of [this.persistTimer, this.snapshotTimer, this.idleTimer]) if (t) clearTimeout(t);
    if (persistFirst) {
      this.disposed = false;
      try {
        await this.snapshot();
        if (this.rowsSinceCompact > 0) await this.compact();
      } catch (err) {
        this.hub.log.warn({ err, sheetId: this.sheetId }, 'collab: final flush failed');
      }
      this.disposed = true;
    }
    this.awareness.destroy();
    this.doc.destroy();
  }
}

/**
 * The collaboration hub of one API instance: rooms, connections, Redis relay between instances,
 * expiring presence, and permission rechecks.
 */
export class CollabHub {
  readonly instanceId = randomUUID();
  readonly rooms = new Map<string, Room>();
  private loading = new Map<string, Promise<Room>>();
  private readonly conns = new Set<Conn>();
  private readonly perUser = new Map<string, number>();
  private sub: Redis;
  private heartbeat: NodeJS.Timeout;
  private lastRecheck = Date.now();
  private readonly prefix: string;

  constructor(
    readonly pool: pg.Pool,
    readonly redis: Redis,
    readonly identity: IdentityService,
    readonly contents: SheetContentService,
    readonly log: FastifyBaseLogger,
    readonly opts: HubOptions,
    redisUrl: string,
  ) {
    // Pub/sub channels are global to a Redis server (not per database), so include the DB index.
    this.prefix = `collab:${new URL(redisUrl).pathname.replace('/', '') || '0'}`;
    this.sub = redis.duplicate();
    this.sub.on('error', (err: Error) => log.warn({ err: err.message }, 'collab: redis subscriber error'));
    this.sub.subscribe(`${this.prefix}:auth`).catch((err: Error) => log.warn({ err: err.message }, 'collab: subscribe failed'));
    this.sub.on('messageBuffer', (channel: Buffer, message: Buffer) => this.onRelay(channel.toString(), message));
    this.heartbeat = setInterval(() => void this.tick(), opts.heartbeatMs);
    this.heartbeat.unref();
  }

  get connectionCount() {
    return this.conns.size;
  }

  /** Day 7: Prometheus metrics, set by the app (null in unit setups). */
  metrics: Metrics | null = null;

  /** Age in seconds of the oldest update on this instance that is not in PostgreSQL yet. */
  persistLagSeconds(): number {
    let oldest = Infinity;
    for (const r of this.rooms.values()) oldest = Math.min(oldest, r.oldestPendingAt() ?? Infinity);
    return oldest === Infinity ? 0 : (Date.now() - oldest) / 1000;
  }

  // ---------------------------------------------------------------------------- relay (Redis)
  relay(sheetId: string, kind: number, payload: Uint8Array) {
    const head = Buffer.alloc(17);
    head[0] = kind;
    Buffer.from(this.instanceId.replace(/-/g, ''), 'hex').copy(head, 1);
    void this.redis.publish(`${this.prefix}:sheet:${sheetId}`, Buffer.concat([head, Buffer.from(payload)])).catch(() => {});
  }

  private onRelay(channel: string, message: Buffer) {
    if (channel === `${this.prefix}:auth`) {
      try {
        const ev = JSON.parse(message.toString()) as AuthEvent & { from: string };
        if (ev.from !== this.instanceId) this.handleAuthEvent(ev);
      } catch {
        /* ignore malformed */
      }
      return;
    }
    const sheetId = channel.slice(`${this.prefix}:sheet:`.length);
    if (message.length < 17 || message.subarray(1, 17).toString('hex') === this.instanceId.replace(/-/g, '')) return;
    const kind = message[0];
    const payload = new Uint8Array(message.subarray(17));
    if (kind === RELAY_RESET) {
      void this.resetRoom(sheetId, null);
      return;
    }
    if (kind === RELAY_COMMENTS) {
      this.signalLocal(sheetId, Buffer.from(payload).toString('utf8'));
      return;
    }
    const room = this.rooms.get(sheetId);
    if (!room || room.disposed) return;
    if (kind === RELAY_UPDATE) Y.applyUpdate(room.doc, payload, 'redis');
    else if (kind === RELAY_AWARENESS) awarenessProtocol.applyAwarenessUpdate(room.awareness, payload, 'redis');
  }

  // ---------------------------------------------------------------------------- rooms
  async join(sheet: SheetRow): Promise<Room> {
    const existing = this.rooms.get(sheet.id);
    if (existing && !existing.disposed) return existing;
    let p = this.loading.get(sheet.id);
    if (!p) {
      p = (async () => {
        const room = new Room(this, sheet.workspace_id, sheet.id, sheet.type);
        await this.sub.subscribe(`${this.prefix}:sheet:${sheet.id}`);
        await room.load();
        this.rooms.set(sheet.id, room);
        return room;
      })().finally(() => this.loading.delete(sheet.id));
      this.loading.set(sheet.id, p);
    }
    return p;
  }

  async unload(room: Room) {
    if (room.conns.size > 0 || room.disposed) return;
    this.rooms.delete(room.sheetId);
    await room.close(true);
    if (!this.rooms.has(room.sheetId)) await this.sub.unsubscribe(`${this.prefix}:sheet:${room.sheetId}`).catch(() => {});
  }

  /**
   * The document was replaced (restore) or its epoch moved on: tell every client to drop its copy,
   * close the sockets (clients reconnect and load the new epoch), and forget the room without
   * persisting old-epoch edits.
   */
  async resetRoom(sheetId: string, epoch: number | null) {
    const room = this.rooms.get(sheetId);
    if (!room) return;
    this.rooms.delete(sheetId);
    for (const c of [...room.conns]) {
      if (epoch !== null) c.control({ t: 'reset', epoch, reason: 'restored' });
      c.close(CLOSE.EPOCH_CHANGED, 'epoch changed');
    }
    await room.close(false);
  }

  // ---------------------------------------------------------------------------- hooks used by REST
  async afterRestSave(workspaceId: string, sheetId: string, type: SheetType, content: SheetContent, actor: Actor) {
    const room = this.rooms.get(sheetId);
    if (room && !room.disposed && room.workspaceId === workspaceId) {
      room.doc.transact(() => reconcile(room.doc, type, content, null), { userId: actor.userId });
      return;
    }
    const loaded = await store.loadDoc(this.pool, workspaceId, sheetId);
    if (!loaded) return; // no collaborative document yet: it will be built from the new head
    const updates: Uint8Array[] = [];
    loaded.doc.on('update', (u: Uint8Array) => updates.push(u));
    loaded.doc.transact(() => reconcile(loaded.doc, type, content, null));
    loaded.doc.destroy();
    if (!updates.length) return;
    const merged = Y.mergeUpdates(updates);
    if (await store.appendUpdate(this.pool, workspaceId, sheetId, loaded.epoch, merged, actor.userId))
      this.relay(sheetId, RELAY_UPDATE, merged);
  }

  async afterEpochReset(_workspaceId: string, sheetId: string, epoch: number) {
    this.relay(sheetId, RELAY_RESET, new Uint8Array());
    await this.resetRoom(sheetId, epoch);
  }

  async flush(_workspaceId: string, sheetId: string) {
    const room = this.rooms.get(sheetId);
    if (room && !room.disposed) await room.snapshot();
  }

  /** Named version from consistent shared state (not from any one client's copy). */
  async checkpoint(actor: Actor, workspaceId: string, sheetId: string, label: string | null) {
    await authorize(this.pool, actor.userId, workspaceId, 'sheet.update');
    const sheet = await loadSheetRow(this.pool, workspaceId, sheetId);
    const room = this.rooms.get(sheetId);
    if (room && !room.disposed) {
      const res = await room.snapshot({ checkpoint: true, label, actor });
      if (res) return res;
    }
    const loaded = await store.loadDoc(this.pool, workspaceId, sheetId);
    let content: SheetContent;
    if (loaded) {
      content = materialize(loaded.doc, sheet.type, { mode: 'storage' });
      loaded.doc.destroy();
    } else {
      const { rows } = await this.pool.query<{ content: unknown }>(
        'SELECT content FROM sheet_contents WHERE workspace_id = $1 AND sheet_id = $2',
        [workspaceId, sheetId],
      );
      content = upgradeSheetContent(sheet.type, rows[0]!.content);
    }
    const res = await this.contents.writeFromCollaboration(actor, workspaceId, sheetId, content, { checkpoint: true, label });
    return res!;
  }

  // ---------------------------------------------------------------------------- comments (Day 4)
  /**
   * Tell everyone who has the sheet open (on every instance) that its comments changed. Only a
   * signal with the thread id: each client re-reads comments over REST, where authorize() runs.
   */
  signalComments(sheetId: string, threadId: string) {
    this.signalLocal(sheetId, threadId);
    this.relay(sheetId, RELAY_COMMENTS, Buffer.from(threadId, 'utf8'));
  }

  /**
   * The live document of a sheet loaded on THIS instance, materialized (or null). The head in
   * sheet_contents lags live editing by up to COLLAB_SNAPSHOT_MAX_WAIT_MS, so comment anchors look
   * here first. Callers have already authorized the sheet.
   */
  liveContent(workspaceId: string, sheetId: string): SheetContent | null {
    const room = this.rooms.get(sheetId);
    if (!room || room.disposed || room.workspaceId !== workspaceId) return null;
    try {
      return materialize(room.doc, room.type, { mode: 'storage' });
    } catch {
      return null;
    }
  }

  private signalLocal(sheetId: string, threadId: string) {
    if (!/^[0-9a-f-]{36}$/.test(threadId)) return;
    const room = this.rooms.get(sheetId);
    if (!room || room.disposed) return;
    for (const c of room.conns) c.control({ t: 'comments', threadId });
  }

  // ---------------------------------------------------------------------------- permissions
  /**
   * Membership, role, session or sheet status changed. Matching connections are marked at once
   * (their next update waits for the recheck), then rechecked against the database. The event is
   * also published so other API instances do the same.
   */
  notifyAuthChange(ev: AuthEvent) {
    this.handleAuthEvent(ev);
    void this.redis.publish(`${this.prefix}:auth`, JSON.stringify({ ...ev, from: this.instanceId })).catch(() => {});
  }

  private handleAuthEvent(ev: AuthEvent) {
    for (const c of this.conns) {
      if (c.room.workspaceId !== ev.workspaceId && ev.workspaceId !== '*') continue;
      if (ev.userId && c.userId !== ev.userId) continue;
      if (ev.sessionId && c.sessionId !== ev.sessionId) continue;
      if (ev.sheetId && c.room.sheetId !== ev.sheetId) continue;
      this.scheduleRecheck(c);
    }
  }

  scheduleRecheck(c: Conn) {
    const p = this.recheck(c).catch((err) => {
      this.log.warn({ err }, 'collab: permission recheck failed; closing connection');
      c.close(CLOSE.GOING_AWAY, 'recheck failed');
    });
    c.authCheck = p.finally(() => {
      if (c.authCheck === p) c.authCheck = null;
    });
  }

  async recheck(c: Conn) {
    if (c.closed) return;
    if (!(await this.identity.isSessionActive(c.sessionId, c.userId))) {
      c.control({ t: 'error', code: 'UNAUTHENTICATED', message: 'Your session ended' });
      return c.close(CLOSE.UNAUTHENTICATED, 'session ended');
    }
    let role: WorkspaceRole;
    try {
      role = (await authorize(this.pool, c.userId, c.room.workspaceId, 'sheet.read')).role;
    } catch {
      c.control({ t: 'error', code: 'ACCESS_REVOKED', message: 'You no longer have access to this workspace' });
      return c.close(CLOSE.ACCESS_REVOKED, 'access revoked');
    }
    const { rows } = await this.pool.query<{ status: 'ACTIVE' | 'ARCHIVED' }>(
      'SELECT status FROM sheets WHERE workspace_id = $1 AND id = $2',
      [c.room.workspaceId, c.room.sheetId],
    );
    if (!rows[0]) {
      c.control({ t: 'error', code: 'NOT_FOUND', message: 'This sheet no longer exists' });
      return c.close(CLOSE.NOT_FOUND, 'not found');
    }
    const canEdit = can(role, 'sheet.update') && rows[0].status === 'ACTIVE';
    if (canEdit !== c.canEdit || role !== c.role || rows[0].status !== c.sheetStatus) {
      c.canEdit = canEdit;
      c.role = role;
      c.sheetStatus = rows[0].status;
      c.control({ t: 'permission', canEdit, role, sheetStatus: rows[0].status });
    }
  }

  // ---------------------------------------------------------------------------- connections
  /** Called by the route after the HTTP upgrade was authenticated (requireAuth). */
  async accept(socket: WebSocket, auth: { userId: string; sessionId: string }, workspaceId: string, sheetId: string) {
    // Collect messages until the connection is set up; hello is handled out of band.
    let helloResolve: (epoch: number | null) => void = () => {};
    const hello = new Promise<number | null>((resolve) => (helloResolve = resolve));
    const early: Uint8Array[] = [];
    let conn: Conn | null = null;
    let chain: Promise<void> = Promise.resolve();
    let gotHello = false;

    const onMessage = (data: Buffer | ArrayBuffer | Buffer[]) => {
      const buf =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : Array.isArray(data)
            ? new Uint8Array(Buffer.concat(data))
            : new Uint8Array(data);
      if (!gotHello) {
        try {
          const msg = buf[0] === MSG_CONTROL ? (JSON.parse(new TextDecoder().decode(buf.subarray(1))) as ControlMessage) : null;
          if (msg?.t === 'hello') {
            gotHello = true;
            helloResolve(Number.isInteger(msg.epoch) ? msg.epoch : null);
            return;
          }
        } catch {
          /* fall through */
        }
        socket.close(CLOSE.BAD_MESSAGE, 'expected hello');
        return;
      }
      if (!conn) {
        if (early.length > 200) socket.close(CLOSE.RATE_LIMITED, 'too many messages');
        else early.push(buf);
        return;
      }
      const c = conn;
      if (!c.allow()) {
        this.metrics?.collabUpdateErrors.inc({ reason: 'rate_limited' });
        c.control({ t: 'error', code: 'RATE_LIMITED', message: 'Too many messages' });
        c.close(CLOSE.RATE_LIMITED, 'rate limited');
        return;
      }
      chain = chain
        .then(() => this.handle(c, buf))
        .catch((err) => {
          this.metrics?.collabUpdateErrors.inc({ reason: 'bad_message' });
          this.log.debug({ err }, 'collab: bad message');
          c.close(CLOSE.BAD_MESSAGE, 'bad message');
        });
    };
    socket.on('message', onMessage);
    socket.on('close', (code: number) => this.metrics?.collabCloses.inc({ code: closeLabel(code) }));

    const fail = (code: number, errCode: string, message: string) => {
      this.metrics?.collabRejections.inc({ reason: errCode });
      if (socket.readyState === 1) socket.send(controlFrame({ t: 'error', code: errCode, message }), { binary: true });
      socket.close(code, errCode.toLowerCase());
    };

    // Limits before touching the database.
    if (this.conns.size >= this.opts.maxConnections) return fail(CLOSE.TOO_MANY_CONNECTIONS, 'TOO_MANY_CONNECTIONS', 'Server is busy');
    if ((this.perUser.get(auth.userId) ?? 0) >= this.opts.maxConnectionsPerUser) {
      return fail(CLOSE.TOO_MANY_CONNECTIONS, 'TOO_MANY_CONNECTIONS', 'Too many open sheets for this user');
    }
    this.perUser.set(auth.userId, (this.perUser.get(auth.userId) ?? 0) + 1);
    let counted = true;
    const release = () => {
      if (!counted) return;
      counted = false;
      const n = (this.perUser.get(auth.userId) ?? 1) - 1;
      if (n <= 0) this.perUser.delete(auth.userId);
      else this.perUser.set(auth.userId, n);
    };
    socket.on('close', release);

    // Authorization: the room comes from the database row loaded with the caller's membership.
    let role: WorkspaceRole;
    let sheet: SheetRow;
    let name: string;
    try {
      role = (await authorize(this.pool, auth.userId, workspaceId, 'sheet.read')).role;
      sheet = await loadSheetRow(this.pool, workspaceId, sheetId);
      const { rows } = await this.pool.query<{ display_name: string }>('SELECT display_name FROM users WHERE id = $1', [auth.userId]);
      name = rows[0]?.display_name ?? 'Member';
    } catch (err) {
      if (err instanceof AppError) return fail(CLOSE.NOT_FOUND, 'NOT_FOUND', 'Sheet not found');
      throw err;
    }
    const epochTimeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 10_000).unref());
    const knownEpoch = await Promise.race([hello, epochTimeout]);
    if (knownEpoch === 'timeout') return fail(CLOSE.BAD_MESSAGE, 'BAD_MESSAGE', 'Expected hello');
    if (socket.readyState !== 1) return;

    const room = await this.join(sheet);
    if (room.conns.size >= this.opts.maxConnectionsPerRoom)
      return fail(CLOSE.TOO_MANY_CONNECTIONS, 'TOO_MANY_CONNECTIONS', 'Too many people in this sheet');
    const peer: PeerUser = { id: auth.userId, name, color: colorForUser(auth.userId) };
    const c = new Conn(socket, auth.userId, auth.sessionId, peer, room);
    c.role = role;
    c.sheetStatus = sheet.status;
    c.canEdit = can(role, 'sheet.update') && sheet.status === 'ACTIVE';
    room.add(c);
    this.conns.add(c);
    void this.presenceAdd(c);
    socket.on('pong', () => (c.alive = true));
    socket.on('close', () => {
      c.closed = true;
      this.conns.delete(c);
      room.remove(c);
      void this.presenceRemove(c);
    });

    if (knownEpoch !== null && knownEpoch !== room.epoch) c.control({ t: 'reset', epoch: room.epoch, reason: 'epoch_mismatch' });
    this.metrics?.collabConnectionsOpened.inc();
    c.control({ t: 'welcome', epoch: room.epoch, canEdit: c.canEdit, role, user: peer, sheetStatus: sheet.status });
    c.send(syncFrame((e) => syncProtocol.writeSyncStep1(e, room.doc)));
    const states = [...room.awareness.getStates().keys()];
    if (states.length) c.send(awarenessFrame(awarenessProtocol.encodeAwarenessUpdate(room.awareness, states)));
    conn = c;
    for (const buf of early.splice(0)) chain = chain.then(() => this.handle(c, buf));
  }

  private async handle(c: Conn, buf: Uint8Array) {
    if (c.closed) return;
    const room = c.room;
    if (room.disposed) return;
    const decoder = decoding.createDecoder(buf);
    const kind = decoding.readVarUint(decoder);
    if (kind === MSG_SYNC) {
      const type = decoding.readVarUint(decoder);
      if (type === syncProtocol.messageYjsSyncStep1) {
        const sv = decoding.readVarUint8Array(decoder);
        c.send(syncFrame((e) => syncProtocol.writeSyncStep2(e, room.doc, sv)));
        return;
      }
      if (type !== syncProtocol.messageYjsSyncStep2 && type !== syncProtocol.messageYjsUpdate) throw new Error('unknown sync type');
      const update = decoding.readVarUint8Array(decoder);
      c.received++;
      if (c.authCheck) await c.authCheck; // a membership change is being rechecked: wait for it
      if (c.closed || room.disposed) return;
      if (!c.canEdit) {
        if (this.wouldChange(room.doc, update)) {
          this.metrics?.collabUpdateErrors.inc({ reason: 'read_only' });
          c.control({ t: 'error', code: 'READ_ONLY', message: 'You can view this sheet but not edit it' });
          // The client's copy now holds edits the server refused: make it start over from the server state.
          c.control({ t: 'reset', epoch: room.epoch, reason: 'epoch_mismatch' });
          c.close(CLOSE.EPOCH_CHANGED, 'read only');
        }
        c.control({ t: 'saved', n: c.received });
        return;
      }
      Y.applyUpdate(room.doc, update, c);
      this.metrics?.collabUpdates.inc();
      if (!room.hasPendingFrom(c)) c.control({ t: 'saved', n: c.received });
      return;
    }
    if (kind === MSG_AWARENESS) {
      const update = decoding.readVarUint8Array(decoder);
      const clean = this.sanitizeAwareness(c, update);
      if (clean) awarenessProtocol.applyAwarenessUpdate(room.awareness, clean, c);
      return;
    }
    if (kind === MSG_CONTROL) {
      const msg = JSON.parse(new TextDecoder().decode(buf.subarray(1))) as ControlMessage;
      if (msg.t === 'ping') c.control({ t: 'pong', at: msg.at });
      return;
    }
    throw new Error('unknown message kind');
  }

  /** Would applying `update` change the document? (Used only for read-only connections.) */
  private wouldChange(doc: Y.Doc, update: Uint8Array): boolean {
    const probe = new Y.Doc();
    Y.applyUpdate(probe, Y.encodeStateAsUpdate(doc));
    let changed = false;
    probe.on('update', () => (changed = true));
    Y.applyUpdate(probe, update);
    probe.destroy();
    return changed;
  }

  /**
   * Rebuild an awareness update with only allowed fields. The user's name and colour come from the
   * server (never from the client), emails are never included, and a connection may only speak for
   * the Yjs client IDs it owns.
   */
  private sanitizeAwareness(c: Conn, update: Uint8Array): Uint8Array | null {
    const d = decoding.createDecoder(update);
    const n = decoding.readVarUint(d);
    if (n > 8) return null;
    const out: Array<{ id: number; clock: number; state: string }> = [];
    for (let i = 0; i < n; i++) {
      const id = decoding.readVarUint(d);
      const clock = decoding.readVarUint(d);
      const raw = decoding.readVarString(d);
      if (raw.length > 4096) continue;
      const ownedElsewhere = [...c.room.conns].some((o) => o !== c && o.clientIds.has(id));
      if (ownedElsewhere) continue;
      if (!c.clientIds.has(id)) {
        if (c.clientIds.size >= 4) continue;
        c.clientIds.add(id);
      }
      let state: unknown;
      try {
        state = JSON.parse(raw);
      } catch {
        continue;
      }
      if (state === null) {
        out.push({ id, clock, state: 'null' });
        continue;
      }
      const s = state as {
        cursor?: { field?: unknown; anchor?: unknown; head?: unknown } | null;
        focus?: { itemId?: unknown; field?: unknown } | null;
      };
      const cursor =
        s.cursor &&
        typeof s.cursor.field === 'string' &&
        FIELD.test(s.cursor.field) &&
        JSON.stringify([s.cursor.anchor, s.cursor.head]).length <= 600
          ? { field: s.cursor.field, anchor: s.cursor.anchor ?? null, head: s.cursor.head ?? null }
          : null;
      const focus =
        s.focus && typeof s.focus.itemId === 'string' && UUIDISH.test(s.focus.itemId)
          ? { itemId: s.focus.itemId, ...(typeof s.focus.field === 'string' && FIELD.test(s.focus.field) ? { field: s.focus.field } : {}) }
          : null;
      out.push({ id, clock, state: JSON.stringify({ user: c.peer, cursor, focus }) });
    }
    if (!out.length) return null;
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, out.length);
    for (const o of out) {
      encoding.writeVarUint(e, o.id);
      encoding.writeVarUint(e, o.clock);
      encoding.writeVarString(e, o.state);
    }
    return encoding.toUint8Array(e);
  }

  // ---------------------------------------------------------------------------- presence (Redis, expiring)
  private presenceKey(workspaceId: string) {
    return `presence:${workspaceId}`;
  }
  private async presenceAdd(c: Conn) {
    await this.redis
      .multi()
      .zadd(this.presenceKey(c.room.workspaceId), Date.now() + PRESENCE_TTL_MS, `${c.userId}|${c.room.sheetId}|${c.id}`)
      .pexpire(this.presenceKey(c.room.workspaceId), PRESENCE_TTL_MS * 2)
      .exec()
      .catch(() => {});
  }
  private async presenceRemove(c: Conn) {
    await this.redis.zrem(this.presenceKey(c.room.workspaceId), `${c.userId}|${c.room.sheetId}|${c.id}`).catch(() => {});
  }

  /** Who has which sheet open right now (entries expire after PRESENCE_TTL_MS without a heartbeat). */
  async presence(actor: Actor, workspaceId: string) {
    await authorize(this.pool, actor.userId, workspaceId, 'sheet.read');
    const key = this.presenceKey(workspaceId);
    await this.redis.zremrangebyscore(key, '-inf', Date.now());
    const members = await this.redis.zrange(key, 0, -1);
    const seen = new Map<string, Set<string>>();
    for (const m of members) {
      const [userId, sheetId] = m.split('|');
      if (!userId || !sheetId) continue;
      if (!seen.has(userId)) seen.set(userId, new Set());
      seen.get(userId)!.add(sheetId);
    }
    if (!seen.size) return [];
    // Only current members are shown, with display names only (no emails).
    const { rows } = await this.pool.query<{ user_id: string; display_name: string }>(
      `SELECT m.user_id, u.display_name FROM workspace_members m JOIN users u ON u.id = m.user_id
        WHERE m.workspace_id = $1 AND m.user_id = ANY($2::uuid[]) ORDER BY u.display_name, m.user_id`,
      [workspaceId, [...seen.keys()]],
    );
    const { rows: sheets } = await this.pool.query<{ id: string }>(
      'SELECT id FROM sheets WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
      [workspaceId, [...new Set([...seen.values()].flatMap((s) => [...s]))]],
    );
    const validSheets = new Set(sheets.map((s) => s.id));
    return rows.map((r) => ({
      userId: r.user_id,
      displayName: r.display_name,
      color: colorForUser(r.user_id),
      sheetIds: [...seen.get(r.user_id)!].filter((s) => validSheets.has(s)).sort(),
    }));
  }

  // ---------------------------------------------------------------------------- heartbeat
  private async tick() {
    const recheck = Date.now() - this.lastRecheck >= this.opts.authRecheckMs;
    if (recheck) this.lastRecheck = Date.now();
    for (const c of this.conns) {
      if (!c.alive) {
        c.closed = true;
        c.socket.terminate();
        continue;
      }
      c.alive = false;
      try {
        c.socket.ping();
      } catch {
        /* closed */
      }
      void this.presenceAdd(c);
      if (recheck) this.scheduleRecheck(c);
    }
  }

  async close() {
    clearInterval(this.heartbeat);
    for (const c of this.conns) c.close(CLOSE.GOING_AWAY, 'server shutting down');
    await Promise.all([...this.rooms.values()].map((r) => r.close(true)));
    this.rooms.clear();
    this.sub.disconnect();
  }
}

const CLOSE_NAMES = new Map<number, string>([
  ...Object.entries(CLOSE).map(([k, v]) => [v as number, k.toLowerCase()] as [number, string]),
  [1000, 'normal'],
  [1005, 'no_status'],
  [1006, 'abnormal'],
  [1009, 'too_big'],
]);
/** Close codes as a small fixed label set for metrics. */
function closeLabel(code: number): string {
  return CLOSE_NAMES.get(code) ?? 'other';
}
