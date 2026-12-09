// Deterministic demo data through the public API (so every rule, audit and index path runs).
// Idempotent: existing demo users are signed in, an existing "Demo team" workspace is reused.
//
//   node scripts/seed-demo.mjs                      # API at http://127.0.0.1:4000 (pnpm dev:api)
//   SEED_BASE=http://localhost:8080 node scripts/seed-demo.mjs   # containers (through nginx)
//
// Accounts (local demo only, never use these anywhere real):
//   ann@demo.local (owner), ben@demo.local (editor), vic@demo.local (viewer); password: demo password 123
import { randomUUID } from 'node:crypto';

const BASE = (process.env.SEED_BASE ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
const PASSWORD = 'demo password 123';

function session() {
  const jar = new Map();
  return async function call(method, path, body) {
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    return { status: res.status, data };
  };
}

async function account(name, email) {
  const call = session();
  let r = await call('POST', '/auth/signup', { email, password: PASSWORD, displayName: name });
  if (r.status === 409) r = await call('POST', '/auth/login', { email, password: PASSWORD });
  if (r.status >= 300) throw new Error(`${email}: ${r.status} ${JSON.stringify(r.data)}`);
  return call;
}

async function put(call, ws, sheet, content) {
  const head = await call('GET', `/workspaces/${ws}/sheets/${sheet}/content`);
  const r = await call('PUT', `/workspaces/${ws}/sheets/${sheet}/content`, { baseVersion: head.data.version, content });
  if (r.status !== 200) throw new Error(`save ${sheet}: ${r.status} ${JSON.stringify(r.data)}`);
}

const ann = await account('Ann', 'ann@demo.local');
await account('Ben', 'ben@demo.local');
await account('Vic', 'vic@demo.local');

const existing = (await ann('GET', '/workspaces?limit=100')).data.items.find((w) => w.name === 'Demo team');
if (existing) {
  console.log(`"Demo team" already exists (${existing.id}); nothing to do.`);
  process.exit(0);
}
const ws = (await ann('POST', '/workspaces', { name: 'Demo team' })).data.id;
for (const [email, role] of [
  ['ben@demo.local', 'EDITOR'],
  ['vic@demo.local', 'VIEWER'],
]) {
  const r = await ann('POST', `/workspaces/${ws}/members`, { email, role });
  if (r.status !== 201) throw new Error(`add ${email}: ${r.status}`);
}
const sheet = async (type, title) => (await ann('POST', `/workspaces/${ws}/sheets`, { type, title })).data.id;

const plan = await sheet('RICH_TEXT', 'Launch plan');
await put(ann, ws, plan, {
  schemaVersion: 2,
  blocks: [
    { id: randomUUID(), type: 'heading', level: 1, spans: [{ text: 'Launch plan' }] },
    {
      id: randomUUID(),
      type: 'paragraph',
      spans: [{ text: 'The public launch is scheduled for ' }, { text: '2027-03-15', marks: ['bold'] }, { text: ' in Lisbon.' }],
    },
    { id: randomUUID(), type: 'heading', level: 2, spans: [{ text: 'Budget' }] },
    { id: randomUUID(), type: 'paragraph', spans: [{ text: 'The marketing budget is 40000 euros for the first quarter.' }] },
    { id: randomUUID(), type: 'paragraph', spans: [{ text: 'Should we price the team plan at 12 euros or 15 euros per seat?' }] },
  ],
});
const costs = await sheet('TABLE', 'Vendor costs');
const [cv, cc, cs] = [randomUUID(), randomUUID(), randomUUID()];
const [yes, no] = [randomUUID(), randomUUID()];
await put(ann, ws, costs, {
  schemaVersion: 2,
  columns: [
    { id: cv, name: 'Vendor', type: 'text' },
    { id: cc, name: 'Monthly cost (EUR)', type: 'number' },
    {
      id: cs,
      name: 'Signed',
      type: 'select',
      options: [
        { id: yes, label: 'Yes' },
        { id: no, label: 'No' },
      ],
    },
  ],
  rows: [
    { id: randomUUID(), cells: { [cv]: 'Hetzner hosting', [cc]: 1800, [cs]: yes } },
    { id: randomUUID(), cells: { [cv]: 'Mailgun', [cc]: 90, [cs]: no } },
  ],
  sort: null,
});
const board = await sheet('TASK_BOARD', 'Sprint board');
const [todo, doing, done] = [randomUUID(), randomUUID(), randomUUID()];
await put(ann, ws, board, {
  schemaVersion: 2,
  columns: [
    { id: todo, name: 'To do', category: 'todo' },
    { id: doing, name: 'Doing', category: 'in_progress' },
    { id: done, name: 'Done', category: 'done' },
  ],
  labels: [],
  tasks: [
    { id: randomUUID(), columnId: todo, title: 'Book the venue', description: '', assigneeIds: [], dueDate: '2027-02-01', labelIds: [] },
    { id: randomUUID(), columnId: doing, title: 'Draft the press release', description: '', assigneeIds: [], dueDate: null, labelIds: [] },
  ],
});
const arch = await sheet('DIAGRAM', 'Architecture');
const [web, api, db] = [randomUUID(), randomUUID(), randomUUID()];
await put(ann, ws, arch, {
  schemaVersion: 2,
  nodes: [
    { id: web, type: 'rectangle', label: 'Web app', x: 0, y: 0, width: 140, height: 60 },
    { id: api, type: 'rectangle', label: 'API', x: 220, y: 0, width: 140, height: 60 },
    { id: db, type: 'ellipse', label: 'PostgreSQL', x: 440, y: 0, width: 140, height: 60 },
  ],
  edges: [
    { id: randomUUID(), type: 'arrow', from: web, to: api, label: 'HTTPS' },
    { id: randomUUID(), type: 'arrow', from: api, to: db, label: 'SQL' },
  ],
});
const notes = await sheet('NOTE', 'Meeting notes');
await put(ann, ws, notes, {
  schemaVersion: 2,
  text: 'Kickoff.\n\nAnn needs to send the pricing survey to the pilot agencies by 2027-01-20.',
  links: [plan],
});
console.log(`Seeded "Demo team" (${ws}) with 5 sheets. Sign in as ann@demo.local / "${PASSWORD}".`);
