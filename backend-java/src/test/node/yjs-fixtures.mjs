// Generates differential-test fixtures for the Java Yjs port from the real yjs package.
// Run from the repository root after `pnpm install`:
//   node backend-java/src/test/node/yjs-fixtures.mjs
// Output: backend-java/src/test/resources/yjs/fixtures.json (committed, so CI needs no Node).
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(here, '../../../../packages/shared/package.json'));
const Y = require('yjs');

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const b64 = (u) => Buffer.from(u).toString('base64');
const WORDS = ['a', 'bc', 'héllo', 'wörld', '😀', 'x y', '\n', 'Ω', 'long text segment ', ''];
const VALUES = [1, -7, 2.5, 1e12, 0.1, 'str', true, false, null, [1, 'a', null], { x: 1, y: [2, 3] }, 2 ** 31, -(2 ** 31) + 1];

function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = canonical(v[k]);
    return o;
  }
  return v;
}

function snapshot(doc) {
  const out = {};
  for (const name of ['m', 'm2']) out[name] = doc.getMap(name).toJSON();
  for (const name of ['t', 't2']) out[name] = doc.getText(name).toString();
  return canonical(out);
}

function randomOp(r, doc) {
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const op = r();
  if (op < 0.35) {
    const t = doc.getText(pick(['t', 't2']));
    const i = Math.floor(r() * (t.length + 1));
    t.insert(i, pick(WORDS));
  } else if (op < 0.55) {
    const t = doc.getText(pick(['t', 't2']));
    if (t.length > 0) {
      const i = Math.floor(r() * t.length);
      t.delete(i, Math.min(t.length - i, 1 + Math.floor(r() * 4)));
    }
  } else if (op < 0.7) {
    doc.getMap(pick(['m', 'm2'])).set(pick(['k1', 'k2', 'k3', 'k4']), pick(VALUES));
  } else if (op < 0.8) {
    const m = doc.getMap('m');
    const key = pick(['n1', 'n2']);
    if (r() < 0.5 || !(m.get(key) instanceof Y.Map)) {
      const nested = new Y.Map();
      m.set(key, nested);
      nested.set('v', pick(VALUES));
      const text = new Y.Text();
      nested.set('text', text);
      text.insert(0, pick(WORDS));
    } else {
      const nested = m.get(key);
      const text = nested.get('text');
      if (r() < 0.5) nested.set('v', pick(VALUES));
      else if (text instanceof Y.Text) text.insert(Math.floor(r() * (text.length + 1)), pick(WORDS));
    }
  } else if (op < 0.9) {
    const m = doc.getMap(pick(['m', 'm2']));
    m.delete(pick(['k1', 'k2', 'k3', 'k4', 'n1', 'n2']));
  } else {
    const m = doc.getMap('m');
    const nested = m.get(pick(['n1', 'n2']));
    if (nested instanceof Y.Map && nested.get('text') instanceof Y.Text) {
      const text = nested.get('text');
      if (text.length > 0) text.delete(0, Math.min(text.length, 2));
    }
  }
}

function scenario(seed, clients, steps) {
  const r = rng(seed);
  const docs = [];
  const updates = [];
  for (let i = 0; i < clients; i++) {
    const doc = new Y.Doc();
    doc.clientID = 1000 + i * 7 + seed;
    doc.on('update', (u, origin) => {
      if (origin !== 'sync') updates.push(b64(u));
    });
    docs.push(doc);
  }
  for (let s = 0; s < steps; s++) {
    const doc = docs[Math.floor(r() * clients)];
    doc.transact(() => {
      const n = 1 + Math.floor(r() * 3);
      for (let k = 0; k < n; k++) randomOp(r, doc);
    });
    if (r() < 0.3) {
      const a = docs[Math.floor(r() * clients)];
      const b = docs[Math.floor(r() * clients)];
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)), 'sync');
    }
  }
  for (const a of docs) for (const b of docs) Y.applyUpdate(b, Y.encodeStateAsUpdate(a), 'sync');
  const expected = snapshot(docs[0]);
  for (const d of docs) {
    if (JSON.stringify(snapshot(d)) !== JSON.stringify(expected)) throw new Error('yjs did not converge');
  }
  return { seed, updates, expected, merged: b64(Y.encodeStateAsUpdate(docs[0])) };
}

const scenarios = [];
for (let seed = 1; seed <= 40; seed++) scenarios.push(scenario(seed, 2 + (seed % 3), 30 + seed * 3));
writeFileSync(path.resolve(here, '../resources/yjs/fixtures.json'), JSON.stringify({ yjs: '13.6.33', scenarios }) + '\n');
console.log(`wrote ${scenarios.length} scenarios`);
