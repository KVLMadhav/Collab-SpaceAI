// Day 7 fault injection: kill the API process with SIGKILL (no graceful shutdown) while two clients type,
// restart it, and check the durability promise: every edit the server ACKNOWLEDGED ("saved") before the
// crash is still there after the restart, and both clients converge again.
//
//   pnpm --filter @collab/api exec tsx scripts/crash-recovery.ts [rounds=5]
//
// Needs PostgreSQL and Redis from apps/api/.env (the development database, not the test database).
// Starts its own API processes on a free port; nothing else is touched.
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { TestPeer } from '../test/collab-client.ts';
import type { NoteContent } from '@collab/shared';

const here = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.resolve(here, '..');
const ROUNDS = Number(process.argv[2] ?? 5);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function envFile(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(path.join(apiDir, '.env'), 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}
async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const env = {
  ...process.env,
  ...envFile(),
  PORT: String(port),
  LOG_LEVEL: 'warn',
  RATE_LIMIT_MAX: '100000',
  LOGIN_RATE_LIMIT_MAX: '1000',
  COLLAB_PERSIST_DELAY_MS: '100',
};

function startApi(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: apiDir, env, stdio: ['ignore', 'ignore', 'inherit'] });
  return (async () => {
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`${base}/health/ready`)).ok) return child;
      } catch {
        /* not up yet */
      }
      await sleep(100);
    }
    throw new Error('API did not become ready');
  })();
}

class Jar {
  cookies = new Map<string, string>();
  async req(method: string, p: string, body?: unknown) {
    const res = await fetch(`${base}/api/v1${p}`, {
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
    return { status: res.status, json: res.status === 204 ? null : await res.json() };
  }
}

let api = await startApi();
const a = new Jar();
const b = new Jar();
const emailB = `crash-b-${randomUUID().slice(0, 8)}@example.test`;
await a.req('POST', '/auth/signup', {
  email: `crash-a-${randomUUID().slice(0, 8)}@example.test`,
  password: 'correct horse battery staple',
  displayName: 'A',
});
await b.req('POST', '/auth/signup', { email: emailB, password: 'correct horse battery staple', displayName: 'B' });
const ws = (await a.req('POST', '/workspaces', { name: 'Crash test' })).json.id as string;
await a.req('POST', `/workspaces/${ws}/members`, { email: emailB, role: 'EDITOR' });

const results: Array<{
  round: number;
  typed: number;
  acked: number;
  survived: number;
  lostAcked: number;
  afterReconnect: number;
  converged: boolean;
}> = [];
for (let round = 1; round <= ROUNDS; round++) {
  const sheet = (await a.req('POST', `/workspaces/${ws}/sheets`, { type: 'NOTE', title: `Crash ${round}` })).json.id as string;
  const pa = await new TestPeer(base, ws, sheet, 'NOTE', a as never).connect();
  const pb = await new TestPeer(base, ws, sheet, 'NOTE', b as never).connect();
  // Each edit appends one numbered line; the line set is what we compare.
  let typed = 0;
  let ackedLines = 0;
  const ackAt: number[] = []; // sent-counter value after each edit
  const timer = setInterval(() => {
    typed++;
    const p = typed % 2 ? pa : pb;
    p.edit((c) => ({ ...(c as NoteContent), text: `${(c as NoteContent).text}L${typed}\n` }));
    ackAt[typed] = p.sent;
  }, 20);
  await sleep(500 + Math.random() * 500);
  api.kill('SIGKILL');
  clearInterval(timer);
  // Lines whose sending peer had them acknowledged before the crash.
  for (let i = 1; i <= typed; i++) {
    const p = i % 2 ? pa : pb;
    if (p.savedN >= ackAt[i]!) ackedLines++;
  }
  const ackedSet = new Set<number>();
  for (let i = 1; i <= typed; i++) if ((i % 2 ? pa : pb).savedN >= ackAt[i]!) ackedSet.add(i);
  await Promise.all([pa.closed(), pb.closed()]);
  api = await startApi();
  // The validated head may lag the CRDT log by the snapshot debounce; a live client sees the log.
  const check = await new TestPeer(base, ws, sheet, 'NOTE', a as never).connect();
  await sleep(300);
  const text = (check.view() as NoteContent).text;
  const lines = new Set(
    text
      .split('\n')
      .filter(Boolean)
      .map((l) => Number(l.slice(1))),
  );
  const lostAcked = [...ackedSet].filter((n) => !lines.has(n)).length;
  // Reconnect the old clients with their local documents: unacknowledged edits come back from them.
  const ra = new TestPeer(base, ws, sheet, 'NOTE', a as never);
  const { applyUpdate, encodeStateAsUpdate } = await import('yjs');
  applyUpdate(ra.doc, encodeStateAsUpdate(pa.doc), 'remote');
  ra.epoch = pa.epoch;
  await ra.connect();
  const rb = new TestPeer(base, ws, sheet, 'NOTE', b as never);
  applyUpdate(rb.doc, encodeStateAsUpdate(pb.doc), 'remote');
  rb.epoch = pb.epoch;
  await rb.connect();
  await sleep(500);
  const converged =
    (ra.view() as NoteContent).text === (rb.view() as NoteContent).text &&
    (check.view() as NoteContent).text === (ra.view() as NoteContent).text;
  const afterReconnect = new Set((ra.view() as NoteContent).text.split('\n').filter(Boolean)).size;
  results.push({ round, typed, acked: ackedLines, survived: lines.size, lostAcked, afterReconnect, converged });
  for (const p of [check, ra, rb]) p.close();
}
api.kill('SIGTERM');
console.log(JSON.stringify({ rounds: results }, null, 2));
const bad = results.filter((r) => r.lostAcked > 0 || !r.converged || r.afterReconnect !== r.typed);
console.log(
  bad.length
    ? `FAIL: ${bad.length} round(s) lost acknowledged edits or did not converge`
    : 'PASS: no acknowledged edit was lost; after the old clients reconnected every typed line was back and all clients converged',
);
process.exit(bad.length ? 1 : 0);
