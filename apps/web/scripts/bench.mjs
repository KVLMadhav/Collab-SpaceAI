// Day 7: LOCAL performance measurements against a RUNNING Java API. Synthetic data only (generated names,
// repeated filler words); nothing private. Results are for this machine and this data size: they are not a
// production capacity claim.
//
//   API_URL=http://127.0.0.1:4000 node apps/web/scripts/bench.mjs > docs/measurements/day7-java-bench.json
//
// Start the API with generous limits first, for example:
//   RATE_LIMIT_MAX=1000000 AI_RATE_LIMIT_PER_MINUTE=100000 java -jar backend-java/target/collab-space-api-java-*.jar
//
// Environment: WORKSPACES (default 50), SHEETS_PER_WS (5), TABLE_ROWS (1000), REQUESTS (1000), CONCURRENCY (10).
// Optional PSQL_URL (for example postgresql://collab:collab_local_dev@127.0.0.1:5432/collab_space) adds storage sizes
// read with the psql command-line client; without it those numbers are skipped.
import os from 'node:os';
import { randomUUID as uuid } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { LoadWebSocket } from './ws-client.mjs';

const API = process.env.API_URL ?? 'http://127.0.0.1:4000';
const WORKSPACES = Number(process.env.WORKSPACES ?? 50);
const SHEETS_PER_WS = Number(process.env.SHEETS_PER_WS ?? 5);
const TABLE_ROWS = Number(process.env.TABLE_ROWS ?? 1000);
const REQUESTS = Number(process.env.REQUESTS ?? 1000);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 10);
const PSQL_URL = process.env.PSQL_URL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WORDS = 'alpha budget launch venue pricing survey roadmap design review metric quarter hiring vendor risk scope'.split(' ');
const words = (n) => Array.from({ length: n }, (_, i) => WORDS[(i * 7 + n) % WORDS.length]).join(' ');

/** One sheet's storage sizes, or null without PSQL_URL. The id is a UUID we generated, never user input. */
function sql(query) {
  if (!PSQL_URL) return null;
  return execFileSync('psql', [PSQL_URL, '-tAF', ',', '-c', query], { encoding: 'utf8' }).trim();
}

class User {
  cookies = new Map();
  id = '';
  email = '';
  async req(method, path, body) {
    const res = await fetch(`${API}/api/v1${path}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      this.cookies.set(kv.slice(0, i), kv.slice(i + 1));
    }
    const text = await res.text();
    if (res.status >= 400) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  }
  get cookie() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  static async create(name) {
    const u = new User();
    u.email = `bench-${name}-${uuid().slice(0, 8)}@example.test`;
    u.id = (await u.req('POST', '/auth/signup', { email: u.email, password: 'correct horse battery staple', displayName: name })).user.id;
    return u;
  }
}

function pct(values) {
  const s = [...values].sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
  const r = (x) => Math.round(x * 10) / 10;
  return { n: s.length, p50: r(at(50)), p95: r(at(95)), p99: r(at(99)), max: r(s[s.length - 1]) };
}

async function measure(n, concurrency, fn) {
  const times = [];
  let errors = 0;
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < n) {
        const i = next++;
        const t = performance.now();
        try {
          await fn(i);
          times.push(performance.now() - t);
        } catch {
          errors++;
        }
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;
  return { ...pct(times), errors, throughputPerSecond: Math.round((n / seconds) * 10) / 10, unit: 'ms' };
}

/** A minimal live-editing peer for a NOTE sheet (same wire protocol as the web editor). */
function notePeer(ws, sheetId, user) {
  return new Promise((resolve, reject) => {
    const doc = new Y.Doc();
    const text = doc.getText('t:text');
    const frame = (write) => {
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, 0);
      write(e);
      return encoding.toUint8Array(e);
    };
    const sock = new LoadWebSocket(`${API.replace('http', 'ws')}/api/v1/collab/workspaces/${ws}/sheets/${sheetId}?protocol=1`, {
      headers: { cookie: user.cookie },
    });
    sock.binaryType = 'arraybuffer';
    let saved = 0;
    doc.on('update', (u, origin) => {
      if (origin !== 'remote' && sock.readyState === 1) sock.send(frame((e) => syncProtocol.writeUpdate(e, u)));
    });
    sock.addEventListener('open', () => sock.send(Buffer.concat([Buffer.from([2]), Buffer.from(JSON.stringify({ t: 'hello', v: 1 }))])));
    sock.addEventListener('error', reject);
    sock.addEventListener('message', ({ data }) => {
      const buf = new Uint8Array(data);
      const d = decoding.createDecoder(buf);
      const kind = decoding.readVarUint(d);
      if (kind === 2) {
        const msg = JSON.parse(Buffer.from(buf.subarray(1)).toString());
        if (msg.t === 'welcome') {
          sock.send(frame((e) => syncProtocol.writeSyncStep1(e, doc)));
          resolve({ text, doc, close: () => sock.close(), saved: () => saved });
        }
        if (msg.t === 'saved') saved = msg.n;
        return;
      }
      if (kind === 0) {
        const type = decoding.readVarUint(d);
        if (type === 0) {
          const sv = decoding.readVarUint8Array(d);
          sock.send(frame((e) => syncProtocol.writeSyncStep2(e, doc, sv)));
        } else Y.applyUpdate(doc, decoding.readVarUint8Array(d), 'remote');
      }
    });
  });
}

const results = {
  environment: {
    measuredAt: new Date().toISOString(),
    cpu: os.cpus()[0]?.model,
    cpus: os.cpus().length,
    memoryGb: Math.round(os.totalmem() / 1e9),
    node: process.version,
    api: 'Java 21 / Spring Boot backend (backend-java), started from the packaged jar',
    note: 'API, PostgreSQL, Redis and this load generator all ran on the same machine. Local numbers only.',
  },
  config: { WORKSPACES, SHEETS_PER_WS, TABLE_ROWS, REQUESTS, CONCURRENCY },
};

// ------------------------------------------------------------------ synthetic data
const t0 = performance.now();
const owner = await User.create('owner');
const member = await User.create('member');
const workspaces = [];
const sheetIds = [];
const TYPES = ['RICH_TEXT', 'TABLE', 'TASK_BOARD', 'DIAGRAM', 'NOTE'];
for (let w = 0; w < WORKSPACES; w++) {
  const ws = (await owner.req('POST', '/workspaces', { name: `Bench ${w}` })).id;
  workspaces.push(ws);
  if (w === 0) await owner.req('POST', `/workspaces/${ws}/members`, { email: member.email, role: 'EDITOR' });
  for (let s = 0; s < SHEETS_PER_WS; s++) {
    const type = TYPES[s % TYPES.length];
    const id = (await owner.req('POST', `/workspaces/${ws}/sheets`, { type, title: `${words(3)} ${s}` })).id;
    sheetIds.push({ ws, id, type });
    if (type === 'NOTE')
      await owner.req('PUT', `/workspaces/${ws}/sheets/${id}/content`, {
        baseVersion: 1,
        content: { schemaVersion: 2, text: `${words(60)} ${w}`, links: [] },
      });
  }
}
const ws0 = workspaces[0];
const table = (await owner.req('POST', `/workspaces/${ws0}/sheets`, { type: 'TABLE', title: 'Large table' })).id;
const cols = [
  { id: uuid(), name: 'Item', type: 'text' },
  { id: uuid(), name: 'Amount', type: 'number' },
  { id: uuid(), name: 'Done', type: 'boolean' },
];
const rows = Array.from({ length: TABLE_ROWS }, (_, i) => ({
  id: uuid(),
  cells: { [cols[0].id]: `${words(2)} ${i}`, [cols[1].id]: i, [cols[2].id]: i % 2 === 0 },
}));
await owner.req('PUT', `/workspaces/${ws0}/sheets/${table}/content`, {
  baseVersion: 1,
  content: { schemaVersion: 2, columns: cols, rows, sort: null },
});
const tableJsonBytes = Buffer.byteLength(JSON.stringify((await owner.req('GET', `/workspaces/${ws0}/sheets/${table}/content`)).content));
results.data = {
  workspaces: WORKSPACES,
  sheets: sheetIds.length + 1,
  largeTableRows: TABLE_ROWS,
  largeTableJsonBytes: tableJsonBytes,
  setupSeconds: Math.round((performance.now() - t0) / 100) / 10,
};

// ------------------------------------------------------------------ REST API latency
const small = sheetIds.find((s) => s.ws === ws0).id;
results.api = {
  listSheets: await measure(REQUESTS, CONCURRENCY, (i) => owner.req('GET', `/workspaces/${workspaces[i % WORKSPACES]}/sheets`)),
  getSmallContent: await measure(REQUESTS, CONCURRENCY, () => owner.req('GET', `/workspaces/${ws0}/sheets/${small}/content`)),
  getLargeTable: await measure(Math.min(REQUESTS, 200), CONCURRENCY, () => owner.req('GET', `/workspaces/${ws0}/sheets/${table}/content`)),
};

// ------------------------------------------------------------------ saves and revisions
const note = sheetIds.find((s) => s.ws === ws0 && s.type === 'NOTE').id;
let version = (await owner.req('GET', `/workspaces/${ws0}/sheets/${note}/content`)).version;
results.saves = {
  restSave: await measure(100, 1, async (i) => {
    const r = await owner.req('PUT', `/workspaces/${ws0}/sheets/${note}/content`, {
      baseVersion: version,
      content: { schemaVersion: 2, text: `${words(40)} save ${i}`, links: [] },
    });
    version = r.version;
  }),
  checkpointRevision: await measure(50, 1, (i) =>
    owner.req('POST', `/workspaces/${ws0}/sheets/${note}/checkpoint`, { label: `bench ${i}` }),
  ),
};

// ------------------------------------------------------------------ indexing (in-process indexer, fake embeddings)
const indexStart = performance.now();
let status = null;
for (let i = 0; i < 600; i++) {
  const all = await Promise.all(workspaces.map((ws) => owner.req('GET', `/workspaces/${ws}/ai/status`)));
  status = all.reduce((acc, s) => ({ indexed: acc.indexed + s.index.indexedSheets, stale: acc.stale + s.index.staleSheets }), {
    indexed: 0,
    stale: 0,
  });
  if (status.stale === 0) break;
  await sleep(500);
}
results.indexing = {
  sheets: sheetIds.length + 1,
  indexed: status.indexed,
  stillStale: status.stale,
  secondsUntilAllIndexed: Math.round((performance.now() - indexStart) / 100) / 10,
  note: 'measured from the end of data setup; the in-process indexer had already started on early sheets',
};

// ------------------------------------------------------------------ search and assistant (fake provider)
results.search = await measure(Math.min(REQUESTS, 300), CONCURRENCY, (i) =>
  owner.req('GET', `/workspaces/${workspaces[i % WORKSPACES]}/ai/search?q=${encodeURIComponent(WORDS[i % WORDS.length] + ' plan')}`),
);
results.assistantAskFakeProvider = await measure(50, 1, () =>
  owner.req('POST', `/workspaces/${ws0}/ai/ask`, { question: 'What is the pricing survey about?' }),
);

// ------------------------------------------------------------------ notification delay
const delays = [];
for (let i = 0; i < 30; i++) {
  const before = (await member.req('GET', '/notifications/unread-count')).unreadCount;
  const t = performance.now();
  await owner.req('POST', `/workspaces/${ws0}/sheets/${note}/threads`, {
    anchor: { kind: 'sheet' },
    body: `<@${member.id}> check ${i}`,
    clientRequestId: uuid(),
  });
  for (let k = 0; k < 500; k++) {
    if ((await member.req('GET', '/notifications/unread-count')).unreadCount > before) break;
    await sleep(10);
  }
  delays.push(performance.now() - t);
}
results.notificationDelay = {
  ...pct(delays),
  unit: 'ms',
  note: 'comment POST -> mention visible in the member unread count (the outbox worker is woken after the comment commits; OUTBOX_POLL_MS, default 1000, is only the fallback poll)',
};

// ------------------------------------------------------------------ live edits: save acknowledgement and storage growth
const growth = (await owner.req('POST', `/workspaces/${ws0}/sheets`, { type: 'NOTE', title: 'Growth' })).id;
const peer = await notePeer(ws0, growth, owner);
const sizes = () => {
  const out = sql(
    `SELECT (SELECT coalesce(sum(octet_length(data)), 0) FROM sheet_crdt_updates WHERE sheet_id = '${growth}')::int,
            (SELECT count(*) FROM sheet_crdt_updates WHERE sheet_id = '${growth}')::int,
            (SELECT coalesce(octet_length(snapshot), 0) FROM sheet_crdt_documents WHERE sheet_id = '${growth}'),
            (SELECT byte_size FROM sheet_contents WHERE sheet_id = '${growth}')`,
  );
  if (out === null) return { storage: 'skipped (no PSQL_URL)' };
  const [logBytes, logRows, crdtSnapshotBytes, headBytes] = out.split(',').map((x) => Number(x || 0));
  return { logBytes, logRows, crdtSnapshotBytes, headBytes };
};
const growthRows = [];
const ackTimes = [];
let edits = 0;
for (let round = 1; round <= 4; round++) {
  for (let i = 0; i < 250; i++) {
    const cur = peer.text.toString();
    peer.doc.transact(() => {
      if (cur.length > 2000) peer.text.delete(0, cur.length - 2000);
      peer.text.insert(peer.text.length, ` ${WORDS[i % WORDS.length]}`);
    });
    edits++;
    if (i % 50 === 0) {
      const t = performance.now();
      const want = edits;
      while (peer.saved() < want && performance.now() - t < 10_000) await sleep(2);
      ackTimes.push(performance.now() - t);
    }
    await sleep(25); // stay under the per-connection message rate (60 per second)
  }
  await sleep(1500);
  growthRows.push({ edits: round * 250, ...sizes() });
}
peer.close();
await sleep(Number(process.env.ROOM_IDLE_WAIT_MS ?? 32_000)); // the room idles out: final compaction
growthRows.push({ afterRoomUnload: true, ...sizes() });
results.liveSaveAck = {
  ...pct(ackTimes),
  unit: 'ms',
  note: 'edit sent -> "saved" acknowledgement (the edit is in the durable update log); COLLAB_PERSIST_DELAY_MS batches writes (default 100)',
};
results.snapshotGrowth = {
  rows: growthRows,
  note: 'One note edited 1000 times, keeping the text near 2 KB (old text deleted). logBytes/logRows: the durable update log, folded into the CRDT snapshot by compaction; crdtSnapshotBytes: the stored Yjs document; headBytes: the REST copy.',
};

console.log(JSON.stringify(results, null, 2));
process.exit(0);
