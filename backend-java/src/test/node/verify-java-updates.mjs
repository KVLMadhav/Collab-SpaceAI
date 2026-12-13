// Checks that yjs reads the updates the Java port writes. Run after `mvn test` in backend-java:
//   node backend-java/src/test/node/verify-java-updates.mjs
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.resolve(here, '../../../../packages/shared/package.json'));
const Y = require('yjs');

const canonical = (v) => {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical(v[k])]),
    );
  return v;
};
const snapshot = (doc) =>
  JSON.stringify(
    canonical({
      m: doc.getMap('m').toJSON(),
      m2: doc.getMap('m2').toJSON(),
      t: doc.getText('t').toString(),
      t2: doc.getText('t2').toString(),
    }),
  );

const scenarios = JSON.parse(readFileSync(path.resolve(here, '../../../target/yjs-java-updates.json'), 'utf8'));
let failures = 0;
for (const s of scenarios) {
  const expected = JSON.stringify(canonical(s.expected));
  const forward = new Y.Doc();
  for (const u of s.updates) Y.applyUpdate(forward, Buffer.from(u, 'base64'));
  const backward = new Y.Doc();
  for (const u of [...s.updates].reverse()) Y.applyUpdate(backward, Buffer.from(u, 'base64'));
  const merged = new Y.Doc();
  Y.applyUpdate(merged, Buffer.from(s.merged, 'base64'));
  for (const [name, doc] of [
    ['forward', forward],
    ['backward', backward],
    ['merged', merged],
  ]) {
    if (snapshot(doc) !== expected) {
      failures++;
      console.error(`seed ${s.seed} ${name}: yjs state differs\n  yjs:  ${snapshot(doc)}\n  java: ${expected}`);
    }
  }
}
console.log(`${scenarios.length} scenarios, ${failures} failures`);
process.exit(failures ? 1 : 0);
