// A minimal RFC 6455 WebSocket client for the load and benchmark scripts (binary frames, no extensions).
//
// Why not Node's built-in WebSocket: on Day 7 the built-in client added most of the measured latency.
// With 200 sockets in one Node process, the server sent each edit within about 4 ms of the edit
// (measured inside the server), yet the built-in client reported it about 200 ms later, while the
// Node event loop was idle. The same run with this client measured p50 4 ms. The TypeScript API's
// Day 7 numbers were taken with the `ws` package, so this keeps the comparison fair without a new
// dependency. It implements only what the scripts use: open/message/close/error listeners,
// binaryType 'arraybuffer', send(binary), close(), readyState and bufferedAmount.
import net from 'node:net';
import crypto from 'node:crypto';

export class LoadWebSocket {
  constructor(url, { headers = {} } = {}) {
    const u = new URL(url);
    if (u.protocol !== 'ws:') throw new Error('LoadWebSocket supports ws:// only');
    this.readyState = 0;
    this.binaryType = 'arraybuffer';
    this.listeners = {};
    const socket = net.connect(Number(u.port || 80), u.hostname);
    socket.setNoDelay(true);
    this.socket = socket;
    const key = crypto.randomBytes(16).toString('base64');
    socket.on('connect', () => {
      let head =
        `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n`;
      for (const [k, v] of Object.entries(headers)) head += `${k}: ${v}\r\n`;
      socket.write(`${head}\r\n`);
    });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    let parts = [];
    socket.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const status = buf.subarray(0, buf.indexOf('\r\n')).toString();
        if (!/^HTTP\/1\.1 101/.test(status)) {
          this.fail(new Error(`upgrade refused: ${status}`));
          return;
        }
        upgraded = true;
        buf = buf.subarray(end + 4);
        this.readyState = 1;
        this.emit('open', {});
      }
      for (;;) {
        if (buf.length < 2) return;
        const fin = buf[0] & 0x80;
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          if (this.readyState === 1) this.frame(0x8, payload.subarray(0, 2));
          this.readyState = 3;
          this.emit('close', { code });
          socket.end();
          return;
        }
        if (op === 0x9) {
          this.frame(0xa, payload);
          continue;
        }
        if (op === 0xa) continue;
        parts.push(Buffer.from(payload));
        if (fin) {
          const all = parts.length === 1 ? parts[0] : Buffer.concat(parts);
          parts = [];
          this.emit('message', { data: all.buffer.slice(all.byteOffset, all.byteOffset + all.length) });
        }
      }
    });
    socket.on('error', (e) => this.fail(e));
    socket.on('close', () => {
      if (this.readyState !== 3) {
        this.readyState = 3;
        this.emit('close', { code: 1006 });
      }
    });
  }

  get bufferedAmount() {
    return this.socket.writableLength;
  }

  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }

  emit(type, ev) {
    for (const fn of this.listeners[type] ?? []) fn(ev);
  }

  fail(err) {
    this.emit('error', err);
    this.socket.destroy();
  }

  frame(op, data) {
    const payload = Buffer.from(data);
    const mask = crypto.randomBytes(4);
    let head;
    if (payload.length < 126) {
      head = Buffer.from([0x80 | op, 0x80 | payload.length]);
    } else if (payload.length < 65536) {
      head = Buffer.alloc(4);
      head[0] = 0x80 | op;
      head[1] = 0x80 | 126;
      head.writeUInt16BE(payload.length, 2);
    } else {
      head = Buffer.alloc(10);
      head[0] = 0x80 | op;
      head[1] = 0x80 | 127;
      head.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.socket.write(Buffer.concat([head, mask, payload]));
  }

  send(data) {
    if (this.readyState === 1) this.frame(0x2, data);
  }

  close(code = 1000) {
    if (this.readyState !== 1) return;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code, 0);
    this.frame(0x8, body);
    this.readyState = 2;
  }
}
