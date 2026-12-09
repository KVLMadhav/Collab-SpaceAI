import { vi } from 'vitest';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import {
  CLOSE,
  MSG_CONTROL,
  MSG_SYNC,
  docFromContent,
  materialize,
  type ControlMessage,
  type SheetContent,
  type SheetType,
} from '@collab/shared';

/**
 * In-memory stand-in for the real-time server, used ONLY by component tests (jsdom has no server).
 * It speaks the same wire protocol with real Yjs documents, so the real CollabProvider and editors
 * run unchanged. It is a mock: it does not prove the server, persistence or two browsers work
 * (apps/api/test/collab.test.ts and apps/web/e2e/day3.mjs do).
 */
export function installFakeCollab(
  seed: (sheetId: string) => { type: SheetType; content: SheetContent } | null,
  opts: { canEdit?: boolean } = {},
) {
  const docs = new Map<string, { doc: Y.Doc; type: SheetType; epoch: number }>();
  const sockets = new Set<FakeSocket>();
  let holdAcks = false;

  const room = (sheetId: string) => {
    let r = docs.get(sheetId);
    if (!r) {
      const s = seed(sheetId);
      if (!s) return null;
      r = { doc: docFromContent(s.type, s.content), type: s.type, epoch: 1 };
      docs.set(sheetId, r);
    }
    return r;
  };
  const control = (msg: ControlMessage) => {
    const json = new TextEncoder().encode(JSON.stringify(msg));
    const out = new Uint8Array(json.length + 1);
    out[0] = MSG_CONTROL;
    out.set(json, 1);
    return out;
  };
  const sync = (write: (e: encoding.Encoder) => void) => {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MSG_SYNC);
    write(e);
    return encoding.toUint8Array(e);
  };

  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    binaryType = 'arraybuffer';
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    sheetId: string;
    received = 0;
    constructor(url: string) {
      this.sheetId = /sheets\/([^/?]+)/.exec(url)![1]!;
      sockets.add(this);
      setTimeout(() => {
        this.readyState = 1;
        this.onopen?.();
      }, 0);
    }
    deliver(frame: Uint8Array) {
      setTimeout(() => {
        if (this.readyState === 1) this.onmessage?.({ data: frame.slice().buffer });
      }, 0);
    }
    send(data: Uint8Array) {
      const r = room(this.sheetId);
      if (!r) return this.close(CLOSE.NOT_FOUND);
      const d = decoding.createDecoder(data);
      const kind = decoding.readVarUint(d);
      if (kind === MSG_CONTROL) {
        const msg = JSON.parse(new TextDecoder().decode(data.subarray(1))) as ControlMessage;
        if (msg.t === 'hello') {
          this.deliver(
            control({
              t: 'welcome',
              epoch: r.epoch,
              canEdit: opts.canEdit ?? true,
              role: 'EDITOR',
              user: { id: 'me', name: 'Me', color: '#2e86ab' },
              sheetStatus: 'ACTIVE',
            }),
          );
          this.deliver(sync((e) => syncProtocol.writeSyncStep1(e, r.doc)));
        }
        return;
      }
      if (kind !== MSG_SYNC) return;
      const type = decoding.readVarUint(d);
      if (type === syncProtocol.messageYjsSyncStep1) {
        const sv = decoding.readVarUint8Array(d);
        this.deliver(sync((e) => syncProtocol.writeSyncStep2(e, r.doc, sv)));
        return;
      }
      const update = decoding.readVarUint8Array(d);
      this.received++;
      if (opts.canEdit ?? true) {
        Y.applyUpdate(r.doc, update);
        for (const s of sockets) if (s !== this && s.sheetId === this.sheetId) s.deliver(sync((e) => syncProtocol.writeUpdate(e, update)));
      }
      if (!holdAcks) this.deliver(control({ t: 'saved', n: this.received }));
    }
    close(code = 1000) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      sockets.delete(this);
      setTimeout(() => this.onclose?.({ code }), 0);
    }
  }
  vi.stubGlobal('WebSocket', FakeSocket);

  return {
    /** What the fake server holds for a sheet (materialized like the real server does for storage). */
    content: (sheetId: string) => {
      const r = docs.get(sheetId);
      return r ? materialize(r.doc, r.type, { mode: 'storage' }) : null;
    },
    holdAcks: (on: boolean) => {
      holdAcks = on;
    },
    /** Like a restore on the real server: a new epoch with this content; clients reset and reconnect. */
    reset: (sheetId: string, content: SheetContent) => {
      const r = room(sheetId)!;
      r.epoch++;
      r.doc = docFromContent(r.type, content);
      for (const s of [...sockets]) {
        if (s.sheetId !== sheetId) continue;
        s.deliver(control({ t: 'reset', epoch: r.epoch, reason: 'restored' }));
        setTimeout(() => s.close(CLOSE.EPOCH_CHANGED), 5);
      }
    },
    /** Drop every connection as a network failure would. */
    dropAll: () => {
      for (const s of [...sockets]) s.close(1006);
    },
  };
}
