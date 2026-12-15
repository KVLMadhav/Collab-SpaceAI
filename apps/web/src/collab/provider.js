import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import {
  CLOSE,
  COLLAB_AWARENESS_THROTTLE_MS,
  COLLAB_PING_INTERVAL_MS,
  COLLAB_PONG_TIMEOUT_MS,
  COLLAB_PROTOCOL_VERSION,
  FATAL_CLOSE_CODES,
  MSG_AWARENESS,
  MSG_CONTROL,
  MSG_SYNC,
} from '@collab/shared';
import { tryRefresh } from '../api.js';

/** Bounded exponential backoff with full jitter: random(0, min(cap, base * 2^attempt)). */
export function backoffDelay(attempt, random = Math.random, baseMs = 500, capMs = 15_000) {
  return Math.floor(random() * Math.min(capMs, baseMs * 2 ** attempt));
}

/**
 * One sheet's real-time connection: a Yjs document kept in sync with the server over a WebSocket.
 *
 * Offline edits: the document stays editable while disconnected. Edits live in this tab's memory and
 * are sent by the state-vector exchange after reconnecting; they are lost if the tab is closed first
 * (the page warns before unloading). Nothing is stored in IndexedDB.
 */
export class CollabProvider {
  workspaceId;
  sheetId;
  url;
  doc;
  awareness;
  state = {
    status: 'connecting',
    canEdit: false,
    role: null,
    sheetStatus: null,
    unsaved: false,
    synced: false,
    me: null,
    epoch: null,
    failure: null,
    notice: null,
    reconnectAttempt: 0,
    nextRetryAt: null,
    snapshotVersion: 0,
  };
  /** Increments on every awareness change (cheap snapshot for React). */
  awarenessVersion = 0;
  ws = null;
  listeners = new Set();
  docListeners = new Set();
  awarenessListeners = new Set();
  commentListeners = new Set();
  sent = 0;
  acked = 0;
  welcomed = false;
  destroyed = false;
  retryTimer = null;
  pingTimer = null;
  lastMessageAt = 0;
  pendingAwareness = null;
  lastAwarenessSent = 0;
  refreshedOnce = false;
  resetPending = false;

  constructor(workspaceId, sheetId, url = defaultUrl(workspaceId, sheetId)) {
    this.workspaceId = workspaceId;
    this.sheetId = sheetId;
    this.url = url;
    this.newDoc();
    window.addEventListener('online', this.onOnline);
    window.addEventListener('offline', this.onOffline);
    this.connect();
  }

  // ------------------------------------------------------------------ subscriptions
  onState(f) {
    this.listeners.add(f);
    return () => void this.listeners.delete(f);
  }
  /** Day 4: the server signals that this sheet's comments changed (re-read them over REST). */
  onComments(f) {
    this.commentListeners.add(f);
    return () => void this.commentListeners.delete(f);
  }
  onDoc(f) {
    this.docListeners.add(f);
    return () => void this.docListeners.delete(f);
  }
  onAwareness(f) {
    this.awarenessListeners.add(f);
    return () => void this.awarenessListeners.delete(f);
  }
  set(patch) {
    this.state = { ...this.state, ...patch };
    for (const f of this.listeners) f();
  }

  // ------------------------------------------------------------------ document
  newDoc() {
    if (this.awareness) this.awareness.destroy();
    if (this.doc) this.doc.destroy();
    this.doc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.awareness.setLocalState({ cursor: null, focus: null });
    this.doc.on('update', (update, origin) => {
      if (origin !== 'remote') {
        if (this.ws?.readyState === WebSocket.OPEN && this.welcomed) {
          this.sent++;
          this.send(syncFrame((e) => syncProtocol.writeUpdate(e, update)));
        }
        this.set({ unsaved: true });
      }
      for (const f of this.docListeners) f();
    });
    this.awareness.on('change', () => {
      this.awarenessVersion++;
      for (const f of this.awarenessListeners) f();
    });
    this.awareness.on('update', ({ added, updated, removed }, origin) => {
      if (origin === 'remote') return;
      if ([...added, ...updated, ...removed].includes(this.doc.clientID)) this.sendAwarenessSoon();
    });
    for (const f of this.docListeners) f();
  }

  /** Update this person's cursor / focus. Sent at most every COLLAB_AWARENESS_THROTTLE_MS. */
  setLocal(patch) {
    const cur = this.awareness.getLocalState() ?? {};
    this.awareness.setLocalState({ ...cur, ...patch });
  }

  sendAwarenessSoon() {
    if (this.pendingAwareness) return;
    const wait = Math.max(0, this.lastAwarenessSent + COLLAB_AWARENESS_THROTTLE_MS - Date.now());
    this.pendingAwareness = setTimeout(() => {
      this.pendingAwareness = null;
      this.lastAwarenessSent = Date.now();
      if (this.ws?.readyState !== WebSocket.OPEN || !this.welcomed) return;
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MSG_AWARENESS);
      encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
      this.send(encoding.toUint8Array(e));
    }, wait);
  }

  // ------------------------------------------------------------------ connection
  connect() {
    if (this.destroyed) return;
    // Never run two sockets at once (an 'online' event can race the backoff timer).
    if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) return;
    this.welcomed = false;
    this.sent = 0;
    this.acked = 0;
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.lastMessageAt = Date.now();
      this.control({ t: 'hello', epoch: this.state.synced ? this.state.epoch : null });
      this.startHeartbeat();
    };
    ws.onmessage = (ev) => {
      this.lastMessageAt = Date.now();
      this.onFrame(new Uint8Array(ev.data));
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopHeartbeat();
      // Remote cursors are meaningless while disconnected.
      const others = [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID);
      if (others.length) awarenessProtocol.removeAwarenessStates(this.awareness, others, 'remote');
      void this.onClosed(ev.code, opened);
    };
  }

  async onClosed(code, opened) {
    if (this.destroyed) return;
    if (FATAL_CLOSE_CODES.includes(code)) {
      const failure = this.state.failure ?? {
        code: code === CLOSE.NOT_FOUND ? 'NOT_FOUND' : code === CLOSE.ACCESS_REVOKED ? 'ACCESS_REVOKED' : 'PROTOCOL_MISMATCH',
        message:
          code === CLOSE.PROTOCOL_MISMATCH
            ? 'This page is out of date. Reload to keep editing.'
            : code === CLOSE.ACCESS_REVOKED
              ? 'You no longer have access to this workspace.'
              : 'This sheet is not available.',
      };
      this.set({ status: 'failed', failure, canEdit: false });
      return;
    }
    // Upgrade refused before opening (often an expired access cookie) or session ended: refresh once.
    if (code === CLOSE.UNAUTHENTICATED || !opened) {
      if (!this.refreshedOnce) {
        this.refreshedOnce = true;
        const ok = await tryRefresh();
        if (!ok && code === CLOSE.UNAUTHENTICATED) {
          this.set({
            status: 'failed',
            failure: { code: 'UNAUTHENTICATED', message: 'You are signed out. Sign in again to keep editing.' },
            canEdit: false,
          });
          return;
        }
      }
    }
    if (code === CLOSE.EPOCH_CHANGED) {
      // The document was replaced (restore). Reconnect at once with the fresh document.
      this.set({ status: 'reconnecting' });
      this.connect();
      return;
    }
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.destroyed) return;
    const attempt = this.state.reconnectAttempt;
    const delay = backoffDelay(attempt);
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    this.set({ status: offline ? 'offline' : 'reconnecting', reconnectAttempt: attempt + 1, nextRetryAt: Date.now() + delay });
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  onOnline = () => {
    if (this.ws || this.destroyed || this.state.status === 'failed') return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.connect();
  };
  onOffline = () => {
    if (this.state.status === 'failed') return;
    // The browser says the network is gone: stop trusting the socket (it may linger half-open) and
    // keep edits locally. Reconnection starts on the 'online' event (or the backoff timer).
    this.set({ status: 'offline' });
    this.ws?.close();
  };

  startHeartbeat() {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastMessageAt > COLLAB_PING_INTERVAL_MS + COLLAB_PONG_TIMEOUT_MS) {
        this.ws?.close(); // dead connection: onclose schedules a reconnect
        return;
      }
      this.control({ t: 'ping', at: Date.now() });
    }, COLLAB_PING_INTERVAL_MS);
  }
  stopHeartbeat() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  send(frame) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(frame);
  }
  control(msg) {
    const json = new TextEncoder().encode(JSON.stringify(msg));
    const out = new Uint8Array(json.length + 1);
    out[0] = MSG_CONTROL;
    out.set(json, 1);
    this.send(out);
  }

  onFrame(buf) {
    const d = decoding.createDecoder(buf);
    const kind = decoding.readVarUint(d);
    if (kind === MSG_CONTROL) return this.onControl(JSON.parse(new TextDecoder().decode(buf.subarray(1))));
    if (kind === MSG_SYNC) {
      const type = decoding.readVarUint(d);
      if (type === syncProtocol.messageYjsSyncStep1) {
        const sv = decoding.readVarUint8Array(d);
        // Our step 2: everything the server is missing, including edits made while offline.
        this.sent++;
        this.send(syncFrame((e) => syncProtocol.writeSyncStep2(e, this.doc, sv)));
        return;
      }
      Y.applyUpdate(this.doc, decoding.readVarUint8Array(d), 'remote');
      if (type === syncProtocol.messageYjsSyncStep2 && !this.state.synced) this.set({ synced: true });
      return;
    }
    if (kind === MSG_AWARENESS) awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(d), 'remote');
  }

  onControl(msg) {
    switch (msg.t) {
      case 'welcome':
        this.welcomed = true;
        this.refreshedOnce = false;
        this.set({
          status: 'connected',
          canEdit: msg.canEdit,
          role: msg.role,
          sheetStatus: msg.sheetStatus,
          me: msg.user,
          epoch: msg.epoch,
          failure: null,
          reconnectAttempt: 0,
          nextRetryAt: null,
        });
        // Ask for what we miss; the server's own step 1 (next frame) asks for our edits.
        this.send(syncFrame((e) => syncProtocol.writeSyncStep1(e, this.doc)));
        this.sendAwarenessSoon();
        return;
      case 'reset': {
        // Our copy belongs to a replaced document (restore) or held refused edits: start over.
        const lost = this.state.unsaved && !this.resetPending;
        this.resetPending = false;
        this.newDoc();
        this.set({
          epoch: msg.epoch,
          synced: false,
          unsaved: false,
          notice:
            msg.reason === 'restored' || msg.reason === 'epoch_mismatch'
              ? lost
                ? 'This sheet was restored to an earlier version. Edits from this tab that had not reached the server were not applied.'
                : 'This sheet was restored to an earlier version.'
              : 'This sheet was upgraded; it was reloaded from the server.',
        });
        return;
      }
      case 'permission':
        this.set({ canEdit: msg.canEdit, role: msg.role, sheetStatus: msg.sheetStatus });
        return;
      case 'saved':
        this.acked = Math.max(this.acked, msg.n);
        this.set({ unsaved: this.acked < this.sent });
        return;
      case 'snapshot':
        this.set({ snapshotVersion: msg.version, ...(this.state.notice?.startsWith('Not saved') ? { notice: null } : {}) });
        return;
      case 'comments':
        for (const f of this.commentListeners) f(msg.threadId);
        return;
      case 'snapshot_failed':
        this.set({ notice: `Not saved to history: ${msg.message}` });
        return;
      case 'error':
        if (msg.code === 'READ_ONLY')
          this.set({ canEdit: false, notice: 'You can view this sheet but not edit it. Your last change was not applied.' });
        else if (['ACCESS_REVOKED', 'NOT_FOUND', 'UNAUTHENTICATED'].includes(msg.code))
          this.set({ failure: { code: msg.code, message: msg.message } });
        else this.set({ notice: msg.message });
        return;
      default:
        return;
    }
  }

  /** The caller restored a revision: the coming reset is expected, not a loss. */
  expectReset() {
    this.resetPending = true;
  }
  dismissNotice() {
    this.set({ notice: null });
  }

  /** Debug/test hook: drop the socket as a network failure would (the provider reconnects). */
  dropConnection() {
    this.ws?.close();
  }

  destroy() {
    this.destroyed = true;
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pendingAwareness) clearTimeout(this.pendingAwareness);
    this.stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    ws?.close(1000, 'closed');
    this.awareness.destroy();
    this.doc.destroy();
  }
}

function syncFrame(write) {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MSG_SYNC);
  write(e);
  return encoding.toUint8Array(e);
}

function defaultUrl(workspaceId, sheetId) {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${window.location.host}/api/v1/collab/workspaces/${workspaceId}/sheets/${sheetId}?protocol=${COLLAB_PROTOCOL_VERSION}`;
}
