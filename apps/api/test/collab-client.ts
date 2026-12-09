import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import {
  COLLAB_PROTOCOL_VERSION,
  MSG_AWARENESS,
  MSG_CONTROL,
  MSG_SYNC,
  materialize,
  reconcile,
  type ControlMessage,
  type SheetContent,
  type SheetType,
} from '@collab/shared';
import type { Client } from './helpers.ts';

/**
 * A real protocol client for tests: a real WebSocket, a real Y.Doc and y-protocols messages,
 * exactly like the browser client but without React. Nothing here is mocked.
 */
export class TestPeer {
  ws!: WebSocket;
  doc = new Y.Doc();
  awareness = new awarenessProtocol.Awareness(this.doc);
  controls: ControlMessage[] = [];
  closeCode: number | null = null;
  epoch: number | null = null;
  sent = 0;
  savedN = 0;
  rawFrames: Buffer[] = [];
  private waiters: Array<() => void> = [];

  constructor(
    readonly baseUrl: string,
    readonly workspaceId: string,
    readonly sheetId: string,
    readonly type: SheetType,
    readonly client: Client,
    readonly opts: { origin?: string; protocol?: number; autoPong?: boolean } = {},
  ) {
    this.doc.on('update', (u: Uint8Array, origin: unknown) => {
      if (origin === 'remote' || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this.sent++;
      this.sendRaw(this.syncFrame((e) => syncProtocol.writeUpdate(e, u)));
    });
    this.awareness.on(
      'update',
      ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
        if (origin === 'remote' || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        const changed = [...added, ...updated, ...removed].filter((id) => id === this.doc.clientID);
        if (!changed.length) return;
        const e = encoding.createEncoder();
        encoding.writeVarUint(e, MSG_AWARENESS);
        encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed));
        this.sendRaw(encoding.toUint8Array(e));
      },
    );
  }

  private syncFrame(write: (e: encoding.Encoder) => void) {
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MSG_SYNC);
    write(e);
    return encoding.toUint8Array(e);
  }

  sendRaw(frame: Uint8Array) {
    this.ws.send(frame);
  }
  control(msg: ControlMessage) {
    const json = new TextEncoder().encode(JSON.stringify(msg));
    const out = new Uint8Array(json.length + 1);
    out[0] = MSG_CONTROL;
    out.set(json, 1);
    this.sendRaw(out);
  }

  private notify() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  /** Wait until `pred` is true (re-evaluated after every received frame or close). */
  async until(pred: () => boolean, label = 'condition', timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 50);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  /** Open the socket. Resolves on welcome, or rejects with the HTTP status / close code. */
  async connect(): Promise<this> {
    this.controls = [];
    this.closeCode = null;
    // Acknowledgement counters are per connection.
    this.sent = 0;
    this.savedN = 0;
    const url = `${this.baseUrl.replace('http', 'ws')}/api/v1/collab/workspaces/${this.workspaceId}/sheets/${this.sheetId}?protocol=${this.opts.protocol ?? COLLAB_PROTOCOL_VERSION}`;
    const headers: Record<string, string> = {};
    if (this.client.cookies.size) headers.cookie = [...this.client.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (this.opts.origin) headers.origin = this.opts.origin;
    this.ws = new WebSocket(url, { headers, autoPong: this.opts.autoPong ?? true });
    this.ws.binaryType = 'nodebuffer';
    return new Promise((resolve, reject) => {
      this.ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      this.ws.on('error', (err) => reject(err));
      this.ws.on('open', () => this.control({ t: 'hello', epoch: this.epoch }));
      this.ws.on('close', (code) => {
        this.closeCode = code;
        this.notify();
        reject(new Error(`closed ${code}`));
      });
      this.ws.on('message', (data: Buffer) => {
        this.rawFrames.push(data);
        this.onFrame(new Uint8Array(data), resolve);
        this.notify();
      });
    });
  }

  private onFrame(buf: Uint8Array, resolveWelcome: (v: this) => void) {
    const d = decoding.createDecoder(buf);
    const kind = decoding.readVarUint(d);
    if (kind === MSG_CONTROL) {
      const msg = JSON.parse(new TextDecoder().decode(buf.subarray(1))) as ControlMessage;
      this.controls.push(msg);
      if (msg.t === 'reset') {
        // Drop the local copy and start again from the server's document.
        this.doc.destroy();
        this.doc = new Y.Doc();
        this.awareness = new awarenessProtocol.Awareness(this.doc);
        this.doc.on('update', (u: Uint8Array, origin: unknown) => {
          if (origin === 'remote' || this.ws.readyState !== WebSocket.OPEN) return;
          this.sent++;
          this.sendRaw(this.syncFrame((e) => syncProtocol.writeUpdate(e, u)));
        });
        this.epoch = msg.epoch;
      }
      if (msg.t === 'saved') this.savedN = msg.n;
      if (msg.t === 'welcome') {
        this.epoch = msg.epoch;
        // Our sync step 1: ask for what we are missing; the server's step 1 asks us for our edits.
        this.sendRaw(this.syncFrame((e) => syncProtocol.writeSyncStep1(e, this.doc)));
        resolveWelcome(this);
      }
      return;
    }
    if (kind === MSG_SYNC) {
      const type = decoding.readVarUint(d);
      if (type === syncProtocol.messageYjsSyncStep1) {
        const sv = decoding.readVarUint8Array(d);
        this.sent++;
        this.sendRaw(this.syncFrame((e) => syncProtocol.writeSyncStep2(e, this.doc, sv)));
      } else {
        Y.applyUpdate(this.doc, decoding.readVarUint8Array(d), 'remote');
      }
      return;
    }
    if (kind === MSG_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(d), 'remote');
    }
  }

  view(): SheetContent {
    return materialize(this.doc, this.type);
  }
  edit(f: (c: SheetContent) => SheetContent) {
    const base = this.view();
    const next = f(structuredClone(base));
    this.doc.transact(() => reconcile(this.doc, this.type, next, base));
  }
  /** All local edits durable on the server. */
  async synced() {
    await this.until(() => this.savedN >= this.sent, `saved ${this.sent}`);
  }
  close() {
    this.ws?.close();
  }
  async closed(timeoutMs = 5000) {
    await this.until(() => this.closeCode !== null, 'close', timeoutMs);
    return this.closeCode;
  }
}
