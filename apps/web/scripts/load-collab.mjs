// Small real-time load test against a RUNNING API (default http://127.0.0.1:4000).
//
//   node apps/web/scripts/load-collab.mjs [rooms=10] [clientsPerRoom=10] [editsPerSecondPerClient=2] [seconds=20]
//
// Real WebSockets, real Yjs documents, real PostgreSQL/Redis behind the API. Every client types into
// the shared note of its room; each edit carries its send time, so receivers measure end-to-end latency
// (sender transaction -> server -> other client). At the end it checks that every client in a room holds
// identical text and that the stored snapshot (GET .../content) equals it.
import os from 'node:os';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { LoadWebSocket } from './ws-client.mjs';

const API = process.env.API_URL ?? 'http://127.0.0.1:4000';
const [ROOMS = 10, PER_ROOM = 10, RATE = 2, SECONDS = 20] = process.argv.slice(2).map(Number);
const USERS = Math.max(1, Math.ceil((ROOMS * PER_ROOM) / 15)); // stay under 20 sockets per user
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function http(method, path, body, cookie) {
  const res = await fetch(`${API}/api/v1${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  const jar = setCookie.map((c) => c.split(';')[0]).join('; ');
  return { status: res.status, body: res.status === 204 ? null : await res.json(), cookie: jar || cookie };
}

const users = [];
for (let i = 0; i < USERS; i++) {
  const email = `load-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${i}@example.test`;
  const r = await http('POST', '/auth/signup', { email, password: 'correct horse battery staple', displayName: `Load ${i}` });
  if (r.status !== 201) throw new Error(`signup ${r.status} ${JSON.stringify(r.body)}`);
  users.push({ email, cookie: r.cookie, id: r.body.user.id });
}
const owner = users[0];
const ws = (await http('POST', '/workspaces', { name: 'Load test' }, owner.cookie)).body.id;
for (const u of users.slice(1)) await http('POST', `/workspaces/${ws}/members`, { email: u.email, role: 'EDITOR' }, owner.cookie);
const sheets = [];
for (let i = 0; i < ROOMS; i++)
  sheets.push((await http('POST', `/workspaces/${ws}/sheets`, { type: 'NOTE', title: `Room ${i}` }, owner.cookie)).body.id);

const frame = (kind, write) => {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, kind);
  write(e);
  return encoding.toUint8Array(e);
};
const control = (msg) => Buffer.concat([Buffer.from([2]), Buffer.from(JSON.stringify(msg))]);

const latencies = [];
let sentEdits = 0;
let errors = 0;
const closes = new Map();

function client(sheetId, user, idx) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const doc = new Y.Doc();
    const text = doc.getText('t:text');
    const sock = new LoadWebSocket(`${API.replace('http', 'ws')}/api/v1/collab/workspaces/${ws}/sheets/${sheetId}?protocol=1`, {
      headers: { cookie: user.cookie },
    });
    const c = { doc, text, sock, idx, sheetId, connectMs: 0 };
    doc.on('update', (u, origin) => {
      if (origin === 'remote' || sock.readyState !== 1) return;
      sock.send(frame(0, (e) => syncProtocol.writeUpdate(e, u)));
    });
    text.observe((ev) => {
      if (!ev.transaction.origin || ev.transaction.origin !== 'remote') return;
      const now = Date.now();
      for (const d of ev.delta) {
        if (typeof d.insert !== 'string') continue;
        for (const m of d.insert.matchAll(/\|(\d+)@(\d+)\|/g)) latencies.push(now - Number(m[2]));
      }
    });
    // LoadWebSocket (ws-client.mjs) sends the session cookie in the upgrade request.
    sock.binaryType = 'arraybuffer';
    sock.addEventListener('open', () => sock.send(control({ t: 'hello', epoch: null })));
    sock.addEventListener('error', reject);
    sock.addEventListener('close', (ev) => closes.set(ev.code, (closes.get(ev.code) ?? 0) + 1));
    sock.addEventListener('message', ({ data }) => {
      const buf = new Uint8Array(data);
      const d = decoding.createDecoder(buf);
      const kind = decoding.readVarUint(d);
      if (kind === 2) {
        const msg = JSON.parse(Buffer.from(buf.subarray(1)).toString());
        if (msg.t === 'welcome') {
          sock.send(frame(0, (e) => syncProtocol.writeSyncStep1(e, doc)));
          c.connectMs = performance.now() - t0;
          resolve(c);
        }
        if (msg.t === 'error') errors++;
        return;
      }
      if (kind === 0) {
        const type = decoding.readVarUint(d);
        if (type === 0) {
          const sv = decoding.readVarUint8Array(d);
          sock.send(frame(0, (e) => syncProtocol.writeSyncStep2(e, doc, sv)));
        } else Y.applyUpdate(doc, decoding.readVarUint8Array(d), 'remote');
      }
    });
  });
}

const tConnect = performance.now();
const clients = [];
for (let r = 0; r < ROOMS; r++) {
  for (let k = 0; k < PER_ROOM; k++) {
    const n = r * PER_ROOM + k;
    clients.push(client(sheets[r], users[n % USERS], n));
  }
}
const all = await Promise.all(clients);
const connectWall = performance.now() - tConnect;
console.log(`connected ${all.length} sockets in ${connectWall.toFixed(0)} ms`);

const tEdit = Date.now();
const timers = all.map((c) =>
  setInterval(() => {
    const pos = Math.floor(Math.random() * (c.text.length + 1));
    c.text.insert(pos, `|${c.idx}@${Date.now()}|`);
    sentEdits++;
  }, 1000 / RATE),
);
await sleep(SECONDS * 1000);
for (const t of timers) clearInterval(t);
const editWall = (Date.now() - tEdit) / 1000;
await sleep(3000); // let the last updates and the debounced snapshot settle

// Convergence: every client in a room holds the same text, and the stored head equals it.
let roomsConverged = 0;
let snapshotsEqual = 0;
for (let r = 0; r < ROOMS; r++) {
  const texts = all.filter((c) => c.sheetId === sheets[r]).map((c) => c.text.toString());
  if (texts.every((t) => t === texts[0])) roomsConverged++;
  const head = await http('GET', `/workspaces/${ws}/sheets/${sheets[r]}/content`, null, owner.cookie);
  if (head.body.content.text === texts[0]) snapshotsEqual++;
}
for (const c of all) c.sock.close();

latencies.sort((a, b) => a - b);
const q = (p) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))];
const connects = all.map((c) => c.connectMs).sort((a, b) => a - b);
console.log(
  JSON.stringify(
    {
      environment: {
        cpu: os.cpus()[0]?.model,
        cores: os.cpus().length,
        memoryGiB: +(os.totalmem() / 2 ** 30).toFixed(1),
        node: process.version,
        note: 'load generator, API, PostgreSQL and Redis all on this one machine',
      },
      config: { rooms: ROOMS, clientsPerRoom: PER_ROOM, sockets: all.length, editsPerSecondPerClient: RATE, seconds: SECONDS },
      connect: {
        wallMs: Math.round(connectWall),
        p50Ms: Math.round(connects[Math.floor(connects.length / 2)]),
        maxMs: Math.round(connects.at(-1)),
      },
      edits: {
        sent: sentEdits,
        perSecond: Math.round(sentEdits / editWall),
        deliveriesMeasured: latencies.length,
        expectedDeliveries: sentEdits * (PER_ROOM - 1),
      },
      latencyMs: { p50: q(50), p95: q(95), p99: q(99), max: latencies.at(-1) },
      roomsConverged: `${roomsConverged}/${ROOMS}`,
      snapshotsEqualToClients: `${snapshotsEqual}/${ROOMS}`,
      serverErrors: errors,
      closeCodes: Object.fromEntries(closes),
    },
    null,
    2,
  ),
);
process.exit(roomsConverged === ROOMS && snapshotsEqual === ROOMS ? 0 : 1);
