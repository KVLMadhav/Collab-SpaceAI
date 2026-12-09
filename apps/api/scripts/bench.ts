// Day 7: LOCAL performance measurements against a RUNNING API. Synthetic data only (generated names,
// lorem-style text); nothing private. Results are for this machine and this data size: they are not a
// production capacity claim.
//
//   API_URL=http://127.0.0.1:4000 DATABASE_URL=... pnpm --filter @collab/api exec tsx scripts/bench.ts
//
// Start the API with generous limits first, for example:
//   RATE_LIMIT_MAX=1000000 AI_RATE_LIMIT_PER_MINUTE=100000 LOG_LEVEL=warn node --import tsx src/server.ts
//
// Environment: WORKSPACES (default 50), SHEETS_PER_WS (5), TABLE_ROWS (1000), REQUESTS (1000), CONCURRENCY (10).
import os from 'node:os';
import { randomUUID as uuid } from 'node:crypto';
import pg from 'pg';
import { TestPeer } from '../test/collab-client.ts';
import type { NoteContent } from '@collab/shared';

const API = process.env.API_URL ?? 'http://127.0.0.1:4000';
const WORKSPACES = Number(process.env.WORKSPACES ?? 50);
const SHEETS_PER_WS = Number(process.env.SHEETS_PER_WS ?? 5);
const TABLE_ROWS = Number(process.env.TABLE_ROWS ?? 1000);
const REQUESTS = Number(process.env.REQUESTS ?? 1000);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 10);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WORDS = 'alpha budget launch venue pricing survey roadmap design review metric quarter hiring vendor risk scope'.split(' ');
const words = (n: number) => Array.from({ length: n }, (_, i) => WORDS[(i * 7 + n) % WORDS.length]).join(' ');

class User {
  cookies = new Map<string, string>();
  id = '';
  email = '';
  async req(method: string, path: string, body?: unknown) {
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
      const i = kv!.indexOf('=');
      this.cookies.set(kv!.slice(0, i), kv!.slice(i + 1));
    }
    const text = await res.text();
    if (res.status >= 400) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  }
  static async create(name: string) {
    const u = new User();
    u.email = `bench-${name}-${uuid().slice(0, 8)}@example.test`;
    u.id = (await u.req('POST', '/auth/signup', { email: u.email, password: 'correct horse battery staple', displayName: name })).user.id;
    return u;
  }
}

function pct(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
  const r = (x: number) => Math.round(x * 10) / 10;
  return { n: s.length, p50: r(at(50)), p95: r(at(95)), p99: r(at(99)), max: r(s[s.length - 1]!) };
}
async function measure(n: number, concurrency: number, fn: (i: number) => Promise<unknown>) {
  const times: number[] = [];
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

const results: Record<string, unknown> = {
  environment: {
    measuredAt: new Date().toISOString(),
    cpu: os.cpus()[0]?.model,
    cpus: os.cpus().length,
    memoryGb: Math.round(os.totalmem() / 1e9),
    node: process.version,
    note: 'API, PostgreSQL, Redis and this load generator all ran on the same machine. Local numbers only.',
  },
  config: { WORKSPACES, SHEETS_PER_WS, TABLE_ROWS, REQUESTS, CONCURRENCY },
};

// ------------------------------------------------------------------ synthetic data
const t0 = performance.now();
const owner = await User.create('owner');
const member = await User.create('member');
const workspaces: string[] = [];
const sheetIds: Array<{ ws: string; id: string }> = [];
const TYPES = ['RICH_TEXT', 'TABLE', 'TASK_BOARD', 'DIAGRAM', 'NOTE'];
for (let w = 0; w < WORKSPACES; w++) {
  const ws = (await owner.req('POST', '/workspaces', { name: `Bench ${w}` })).id as string;
  workspaces.push(ws);
  if (w === 0) await owner.req('POST', `/workspaces/${ws}/members`, { email: member.email, role: 'EDITOR' });
  for (let s = 0; s < SHEETS_PER_WS; s++) {
    const type = TYPES[s % TYPES.length]!;
    const id = (await owner.req('POST', `/workspaces/${ws}/sheets`, { type, title: `${words(3)} ${s}` })).id as string;
    sheetIds.push({ ws, id });
    if (type === 'NOTE')
      await owner.req('PUT', `/workspaces/${ws}/sheets/${id}/content`, {
        baseVersion: 1,
        content: { schemaVersion: 2, text: `${words(60)} ${w}`, links: [] },
      });
  }
}
// One large table in the first workspace.
const ws0 = workspaces[0]!;
const table = (await owner.req('POST', `/workspaces/${ws0}/sheets`, { type: 'TABLE', title: 'Large table' })).id as string;
const cols = [
  { id: uuid(), name: 'Item', type: 'text' },
  { id: uuid(), name: 'Amount', type: 'number' },
  { id: uuid(), name: 'Done', type: 'boolean' },
];
const rows = Array.from({ length: TABLE_ROWS }, (_, i) => ({
  id: uuid(),
  cells: { [cols[0]!.id]: `${words(2)} ${i}`, [cols[1]!.id]: i, [cols[2]!.id]: i % 2 === 0 },
}));
await owner.req('PUT', `/workspaces/${ws0}/sheets/${table}/content`, {
  baseVersion: 1,
  content: { schemaVersion: 2, columns: cols, rows, sort: null },
});
const tableBytes = (await pool.query('SELECT byte_size FROM sheet_contents WHERE sheet_id = $1', [table])).rows[0].byte_size;
results.data = {
  workspaces: WORKSPACES,
  sheets: sheetIds.length + 1,
  largeTableRows: TABLE_ROWS,
  largeTableBytes: tableBytes,
  setupSeconds: Math.round((performance.now() - t0) / 100) / 10,
};

// ------------------------------------------------------------------ REST API latency
const small = sheetIds.find((s) => s.ws === ws0)!.id;
results.api = {
  listSheets: await measure(REQUESTS, CONCURRENCY, (i) => owner.req('GET', `/workspaces/${workspaces[i % WORKSPACES]}/sheets`)),
  getSmallContent: await measure(REQUESTS, CONCURRENCY, () => owner.req('GET', `/workspaces/${ws0}/sheets/${small}/content`)),
  getLargeTable: await measure(Math.min(REQUESTS, 200), CONCURRENCY, () => owner.req('GET', `/workspaces/${ws0}/sheets/${table}/content`)),
};

// ------------------------------------------------------------------ saves and revisions
const note = sheetIds.find((s) => s.ws === ws0 && sheetIds.indexOf(s) % 5 === 4)!.id;
let version = (await owner.req('GET', `/workspaces/${ws0}/sheets/${note}/content`)).version as number;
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

// ------------------------------------------------------------------ indexing
const indexStart = performance.now();
const totalSheets = sheetIds.length + 1;
let indexed = 0;
for (let i = 0; i < 600; i++) {
  indexed = Number(
    (
      await pool.query(
        'SELECT count(*) FROM ai_index_state st JOIN sheets s ON s.id = st.sheet_id WHERE s.workspace_id = ANY($1::uuid[])',
        [workspaces],
      )
    ).rows[0].count,
  );
  if (indexed >= totalSheets) break;
  await sleep(500);
}
results.indexing = {
  sheets: totalSheets,
  indexed,
  secondsUntilAllIndexed: Math.round((performance.now() - indexStart) / 100) / 10,
  note: 'measured from the end of data setup; the in-process indexer had already started on early sheets',
};

// ------------------------------------------------------------------ search and assistant (fake provider)
results.search = await measure(Math.min(REQUESTS, 300), CONCURRENCY, (i) =>
  owner.req('GET', `/workspaces/${workspaces[i % WORKSPACES]}/ai/search?q=${encodeURIComponent(WORDS[i % WORDS.length]! + ' plan')}`),
);
results.assistantAskFakeProvider = await measure(50, 1, () =>
  owner.req('POST', `/workspaces/${ws0}/ai/ask`, { question: 'What is the pricing survey about?' }),
);

// ------------------------------------------------------------------ notification delay
const delays: number[] = [];
for (let i = 0; i < 30; i++) {
  const before = (await member.req('GET', '/notifications/unread-count')).unreadCount as number;
  const t = performance.now();
  await owner.req('POST', `/workspaces/${ws0}/sheets/${note}/threads`, {
    anchor: { kind: 'sheet' },
    body: `<@${member.id}> check ${i}`,
    clientRequestId: uuid(),
  });
  for (let k = 0; k < 500; k++) {
    if (((await member.req('GET', '/notifications/unread-count')).unreadCount as number) > before) break;
    await sleep(10);
  }
  delays.push(performance.now() - t);
}
results.notificationDelay = {
  ...pct(delays),
  unit: 'ms',
  note: 'comment POST -> mention visible in unread count (outbox poll interval matters)',
};

// ------------------------------------------------------------------ snapshot growth under live edits
const growth = (await owner.req('POST', `/workspaces/${ws0}/sheets`, { type: 'NOTE', title: 'Growth' })).id as string;
const peer = new TestPeer(API, ws0, growth, 'NOTE', owner as never);
await peer.connect();
const sizes = async () =>
  (
    await pool.query(
      `SELECT (SELECT coalesce(sum(octet_length(data)), 0) FROM sheet_crdt_updates WHERE sheet_id = $1)::int AS log_bytes,
              (SELECT count(*) FROM sheet_crdt_updates WHERE sheet_id = $1)::int AS log_rows,
              (SELECT coalesce(snapshot_bytes, 0) FROM sheet_crdt_documents WHERE sheet_id = $1) AS crdt_snapshot_bytes,
              (SELECT byte_size FROM sheet_contents WHERE sheet_id = $1) AS head_bytes`,
      [growth],
    )
  ).rows[0];
const growthRows: unknown[] = [];
for (let round = 1; round <= 4; round++) {
  for (let i = 0; i < 250; i++) {
    peer.edit((c) => ({ ...(c as NoteContent), text: `${(c as NoteContent).text.slice(-2000)} ${WORDS[i % WORDS.length]}` }));
    await sleep(25); // stay under the per-connection message rate (COLLAB_RATE_PER_SECOND)
  }
  await peer.synced();
  await sleep(1500);
  growthRows.push({ edits: round * 250, ...(await sizes()) });
}
peer.close();
await sleep(Number(process.env.ROOM_IDLE_WAIT_MS ?? 32_000)); // room idles out: final compaction
growthRows.push({ afterRoomUnload: true, ...(await sizes()) });
results.snapshotGrowth = {
  rows: growthRows,
  note: 'One note edited 1000 times, keeping the text near 2 KB (old text deleted). The CRDT keeps deletion metadata, so its snapshot grows while the head stays small.',
};

console.log(JSON.stringify(results, null, 2));
await pool.end();
process.exit(0);
