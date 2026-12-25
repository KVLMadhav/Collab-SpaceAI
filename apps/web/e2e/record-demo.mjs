// Records the README demo: two real browsers against the running containers, with the seeded "Demo team".
// Run from the repository root after the README's three commands and scripts/seed-demo.mjs:
//
//   node apps/web/e2e/record-demo.mjs <output folder>     (needs Chrome, ffmpeg and the docker CLI)
//
// The API container is really killed and the clip is not cut. The captions are added afterwards.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { WEB, launch, sleep } from './lib.mjs';

const OUT = process.argv[2] ?? '/tmp/demo';
const SIZE = { width: 800, height: 760 };
if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET must be the one the containers started with: the API is restarted');
mkdirSync(OUT, { recursive: true });

const compose = (...args) => execFileSync('docker', ['compose', '--profile', 'app', ...args], { stdio: 'ignore' });
const browser = await launch();
const captions = [];
let t0 = 0;
const say = (text) => captions.push({ at: (Date.now() - t0) / 1000, text });

/** Signs in without recording, then opens a recorded window with the same session. */
async function person(name) {
  const login = await browser.newContext();
  const p = await login.newPage();
  await p.goto(`${WEB}/login`);
  await p.getByLabel('Email').fill(`${name}@demo.local`);
  await p.getByLabel('Password').fill('demo password 123');
  await p.getByRole('button', { name: /sign in/i }).click();
  await p.getByRole('link', { name: 'Demo team' }).first().waitFor();
  const storageState = await login.storageState();
  await login.close();
  return storageState;
}
const window = async (storageState) => {
  const ctx = await browser.newContext({ storageState, viewport: SIZE, recordVideo: { dir: OUT, size: SIZE } });
  const started = Date.now();
  return { page: await ctx.newPage(), ctx, started };
};

const sessions = [await person('ann'), await person('ben')];
const probe = await browser.newContext({ storageState: sessions[0] });
const get = async (path) => (await (await probe.request.get(`${WEB}/api/v1${path}`)).json()).items;
const ws = (await get('/workspaces?limit=100')).find((w) => w.name === 'Demo team').id;
const plan = (await get(`/workspaces/${ws}/sheets`)).find((s) => s.title === 'Launch plan').id;
await probe.close();

const ann = await window(sessions[0]);
const ben = await window(sessions[1]);
const [A, B] = [ann.page, ben.page];
const url = `${WEB}/w/${ws}/s/${plan}`;
const live = (p, text) => p.getByRole('status').filter({ hasText: text }).first().waitFor({ timeout: 60_000 });
await Promise.all([A.goto(url), B.goto(url)]);
await Promise.all([live(A, 'Live: all changes saved'), live(B, 'Live: all changes saved')]);

const BLOCK = 'Block 4 text';
for (const p of [A, B]) {
  await p.getByLabel(BLOCK).scrollIntoViewIfNeeded();
  await p.getByLabel(BLOCK).evaluate((e) => e.scrollIntoView({ block: 'center' }));
}
t0 = Date.now();
say('Ann (left) and Ben (right) are signed in to the same sheet.');
await sleep(2500);
say('Both type in the same paragraph at the same time. Both edits survive.');
await A.getByLabel(BLOCK).click();
await A.keyboard.press('Control+Home');
await B.getByLabel(BLOCK).click();
await B.keyboard.press('Control+End');
await Promise.all([A.keyboard.type('Agreed: ', { delay: 170 }), B.keyboard.type(' Ben will confirm it.', { delay: 80 })]);
await live(A, 'Live: all changes saved');
await sleep(2500);

say('Now the server is killed (docker compose kill -s KILL api). Ann keeps typing.');
compose('kill', '-s', 'KILL', 'api');
await A.keyboard.press('Control+End');
await A.keyboard.type(' Written while the server was down.', { delay: 70 });
await sleep(2500);
say('The server starts again. The browser reconnects and sends what was missing.');
compose('up', '-d', 'api');
await live(A, 'Live: all changes saved');
await B.waitForFunction((label) => document.querySelector(`[aria-label="${label}"]`)?.value.includes('server was down'), BLOCK, {
  timeout: 60_000,
});
say('Nothing was lost: Ben has the text that Ann wrote while the server was down.');
await sleep(4000);

say('The assistant answers from sheets Ann may read, and links the source. (Rule-based test model.)');
await A.goto(`${WEB}/w/${ws}/assistant`);
await A.getByLabel('Question').pressSequentially('When is the public launch?', { delay: 50 });
await A.getByRole('button', { name: 'Ask' }).click();
await A.locator('.ai-answer li').first().waitFor({ timeout: 15_000 });
await A.locator('.ai-answer').first().scrollIntoViewIfNeeded();
await sleep(4500);
say('Without evidence it says so instead of guessing.');
await A.getByLabel('Question').fill('');
await A.getByLabel('Question').pressSequentially('Who won the football match?', { delay: 50 });
await A.getByRole('button', { name: 'Ask' }).click();
await sleep(5000);
say('Ben opens an address with a random workspace id. A real one that is not his looks the same.');
await B.goto(`${WEB}/w/${randomUUID()}`);
await sleep(4500);
const length = (Date.now() - t0) / 1000;

const videos = [];
for (const w of [ann, ben]) {
  const v = w.page.video();
  await w.ctx.close();
  videos.push({ file: await v.path(), skip: (t0 - w.started) / 1000 });
}
await browser.close();

const stamp = (s) => `0:${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(2).padStart(5, '0')}`;
writeFileSync(
  `${OUT}/captions.ass`,
  `[Script Info]\nPlayResX: 1604\nPlayResY: 850\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, Alignment, MarginL, MarginR, MarginV, Bold, BorderStyle, Outline\n` +
    `Style: D,Inter,34,&H00FFFFFF,2,40,40,26,0,1,0\n\n[Events]\nFormat: Start, End, Style, Text\n` +
    captions.map((c, i) => `Dialogue: ${stamp(c.at)},${stamp(captions[i + 1]?.at ?? length)},D,${c.text}`).join('\n'),
);
const cut = (i) => `[${i}:v]trim=start=${videos[i].skip.toFixed(2)},setpts=PTS-STARTPTS,fps=15`;
execFileSync(
  'ffmpeg',
  [
    ...['-y', '-v', 'error', '-i', videos[0].file, '-i', videos[1].file, '-filter_complex'],
    `${cut(0)},pad=804:760:0:0:0x334155[a];${cut(1)}[b];[a][b]hstack,pad=1604:850:0:0:0x0f172a,ass=${OUT}/captions.ass[v]`,
    ...['-map', '[v]', '-t', length.toFixed(2), '-c:v', 'libx264', '-crf', '27', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'],
    `${OUT}/demo.mp4`,
  ],
  { stdio: 'inherit' },
);
console.log(`${OUT}/demo.mp4, ${length.toFixed(0)} s`);
