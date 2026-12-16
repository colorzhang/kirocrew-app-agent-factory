#!/usr/bin/env node
// Builds the usage-guide video: guide/guide.<lang>.mp4 with guide.<lang>.srt and chapters.<lang>.json beside it.
//
//   (cd guide && npm install)                                 once: playwright-core, which drives the Chrome that is installed
//   AWS_PROFILE=<profile> node guide/make.mjs                 the English guide
//   AWS_PROFILE=<profile> node guide/make.mjs --lang zh       the Chinese one
//
//   --lang <code>      whose words: guide/words.<code>.mjs (default en). The control room is shown in that language.
//   --plan             read the narration, print the timeline it gives, and stop
//   --only a,b         a cut of these scenes only, written to the work directory (for looking at a change)
//   --retake           record the scenes of the cut again even when nothing about them changed
//   --preview          quarter size, fast encode, written to the work directory
//   --voice say        read the narration with macOS's own voice instead of Amazon Polly (no AWS account needed)
//   --data <dir>       the data directory the control room shows (default: unpacked from dist/agent-factory-*-demo.tar.gz,
//                      scripts/kirocrew-app.sh pack demo). The control plane opens it: give it a copy of its own.
//   --work <dir>       where narration, frames and lists are kept between builds, a directory per language
//                      (default: the system temp directory)
//
// In order: the narration is read (one clip per caption, kept in the work directory) and its lengths set the
// timeline; a control plane is started on the demo data, the way demo mode runs it (AF_ROLE=viewer: no orchestrator,
// no sessions, no model calls); every scene of the storyboard (storyboard.mjs) is played in headless Chrome while its
// frames are taken down; ffmpeg cuts the scenes together through their camera moves, with the captions over them and
// the narration under them. A scene is recorded again only when its narration, its words, its actions or its card
// changed.
//
// Needs Google Chrome, ffmpeg, the checkout's .venv, and for the narration the AWS CLI with access to Amazon Polly
// (a build reads about 2,000 characters in English with a generative voice, about 800 in Chinese with a neural one).
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { captions as captionLayer } from './lib/cards.mjs';
import { compose, OUT } from './lib/compose.mjs';
import { FPS, Stage } from './lib/stage.mjs';
import { RATE, speak, writeWav } from './lib/tts.mjs';
import { ASSETS, CHAPTERS, LENGTH, RUN, storyboard } from './storyboard.mjs';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.dirname(HERE);
const LEAD = 0.35, GAP = 0.28, TAIL = 0.4;      // seconds of quiet before a scene's first line, between lines, after its last
const log = (...a) => console.log('[guide]', ...a);

function options(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (key === argv[i]) throw new Error(`unexpected argument ${argv[i]} (see the head of guide/make.mjs)`);
    if (['plan', 'retake', 'preview'].includes(key)) opt[key] = true; else opt[key] = argv[++i];
  }
  return opt;
}

const opt = options(process.argv.slice(2));
const lang = opt.lang ?? 'en';
const base = path.resolve(opt.work ?? path.join(os.tmpdir(), 'agent-factory-guide')), work = path.join(base, lang);
const words = (await import(`./words.${lang}.mjs`)).default;
const board = storyboard(words);
const only = opt.only?.split(',');
for (const id of only ?? []) if (!board.scenes.some((s) => s.id === id)) throw new Error(`no scene ${id} in storyboard.mjs`);
const dirs = Object.fromEntries(['voice', 'frames', 'cards', 'captions', 'lists'].map((d) => [d, path.join(work, d)]));
for (const d of Object.values(dirs)) await fs.mkdir(d, { recursive: true });

// ---------------------------------------------------------------- the narration sets the timeline

const voice = opt.voice === 'say' ? { provider: 'say', ...words.say, lexicon: words.voice.lexicon } : words.voice;
const plans = [];
for (const scene of board.scenes) {
  const cues = [];
  let at = scene.lead ?? LEAD;
  for (const cue of scene.cues) {
    const pcm = await speak(cue.text, voice, dirs.voice);
    cues.push({ ...cue, pcm, start: at, end: at + pcm.length / RATE });
    at = cues.at(-1).end + GAP;
  }
  plans.push({ id: scene.id, ticks: Math.ceil((at - GAP + (scene.tail ?? TAIL)) * FPS), cues });
}
// what is left of the planned length is held on the closing card (up to 2 s) and after the other scenes' last lines
const spare = Math.round(LENGTH * FPS) - plans.reduce((n, p) => n + p.ticks, 0);
if (spare > 0) {
  const close = Math.min(spare, 2 * FPS), each = Math.floor((spare - close) / (plans.length - 1));
  plans.forEach((p, i) => { p.ticks += i < plans.length - 1 ? each : spare - each * (plans.length - 1); });
} else if (spare < 0) log(`the narration runs ${(-spare / FPS).toFixed(1)} s over the ${LENGTH} s the storyboard plans`);
for (const p of plans) p.dur = p.ticks / FPS;

const cut = board.scenes.map((scene, i) => ({ scene, plan: plans[i] })).filter(({ scene }) => !only || only.includes(scene.id));
let ticks = 0;
for (const c of cut) { c.start = ticks; ticks += c.plan.ticks; }
log(`${cut.length} scene(s), ${(ticks / FPS).toFixed(2)} s:`);
for (const { scene, plan, start } of cut) log(`  ${(start / FPS).toFixed(1).padStart(6)}  ${scene.id.padEnd(10)} ${plan.dur.toFixed(2).padStart(6)} s  ${plan.cues.map((c) => (c.end - c.start).toFixed(1)).join(' + ')}`);
if (opt.plan) process.exit(0);

// ---------------------------------------------------------------- the control room

/** The demo package's data directory, unpacked once into the work directory (the languages share it). */
async function demoData() {
  const dist = path.join(ROOT, 'dist');
  const pack = (await fs.readdir(dist).catch(() => [])).filter((f) => /^agent-factory-.*-demo\.tar\.gz$/.test(f)).sort().at(-1);
  if (!pack) throw new Error('no demo package in dist/: run scripts/kirocrew-app.sh pack demo, or pass --data <a data directory>');
  const dir = path.join(base, 'demo', pack.replace(/\.tar\.gz$/, ''));
  if (!(await fs.stat(path.join(dir, 'data', 'factory.duckdb')).catch(() => null))) {
    log(`unpacking ${pack}`);
    await fs.mkdir(path.dirname(dir), { recursive: true });
    await run('tar', ['-xzf', path.join(dist, pack), '-C', path.dirname(dir), `${path.basename(dir)}/data`]);
  }
  return path.join(dir, 'data');
}

/** A control plane on `data` the way demo mode runs it; resolves once it answers. */
async function controlPlane(data) {
  const port = await new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
  const password = randomBytes(12).toString('hex'), base = `http://127.0.0.1:${port}`;
  const child = spawn(path.join(ROOT, '.venv', 'bin', 'python'), ['-m', 'uvicorn', 'factory.main:app', '--host', '127.0.0.1', '--port', String(port), '--log-level', 'warning'], {
    cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, AF_DEV: '1', AF_ROLE: 'viewer', AF_EDGE: 'cloudfront', AF_PUBLIC_URL: '', AF_HOST: '127.0.0.1', AF_PORT: String(port), AF_DATA_DIR: data, AF_SECRET_AGENT_FACTORY_ADMIN_PASSWORD: password },
  });
  const gone = new Promise((_, reject) => child.once('exit', (code) => reject(new Error(`the control plane exited (${code}) before it answered`))));
  const up = (async () => {
    for (let i = 0; i < 240; i++) {
      if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('the control plane did not answer within a minute');
  })();
  await Promise.race([up, gone]).catch((e) => { child.kill(); throw e; });
  return { base, password, stop: () => child.kill('SIGTERM') };
}

// ---------------------------------------------------------------- the takes

// What a take was made from: the scene's own timeline, words, actions and card, and what every scene shares — the
// stage, the storyboard up to its list of scenes (the control-room helpers) and the control room's labels.
const shared = [await fs.readFile(path.join(HERE, 'lib', 'stage.mjs'), 'utf8'), (await fs.readFile(path.join(HERE, 'storyboard.mjs'), 'utf8')).split('const scenes = [')[0], words.ui];
const sign = (scene, plan) => createHash('sha1').update(JSON.stringify([
  shared, plan.ticks, plan.cues.map((c) => [c.start, c.end]), words.scenes[scene.id], String(scene.prep), String(scene.play), scene.card?.() ?? null,
])).digest('hex');
const takeFile = (id) => path.join(dirs.frames, id, 'take.json');

for (const c of cut) {
  c.sign = sign(c.scene, c.plan);
  c.take = opt.retake ? null : await fs.readFile(takeFile(c.scene.id), 'utf8').then(JSON.parse, () => null);
  if (c.take?.sign !== c.sign) c.take = null;
}

const captions = [], lines = [];     // [picture, ticks] over the cut; what the .srt holds
const stage = await Stage.open({ lang });
let plane = null;
try {
  if (cut.some((c) => !c.take)) {
    const data = opt.data ? path.resolve(opt.data) : await demoData();
    for (const [name, file] of Object.entries(ASSETS)) {     // what the cards show of the run's product
      const { stdout } = await run('git', ['--git-dir', path.join(data, 'repos', `${RUN}.git`), 'show', `main:${file}`], { encoding: 'buffer', maxBuffer: 64 << 20 });
      await fs.writeFile(path.join(dirs.cards, name), stdout);
    }
    plane = await controlPlane(data);
    const env = { base: plane.base, password: plane.password };
    await board.setup(stage.director(env));
    for (const c of cut) {
      if (c.take) continue;
      const { scene, plan } = c, html = scene.card?.(), page = path.join(dirs.cards, `${scene.id}.html`);
      if (html) await fs.writeFile(page, html);
      const prep = async (d) => {
        if (html) await d.page.goto(pathToFileURL(page).href);
        await scene.prep?.(d);
      };
      const took = await stage.record({ ...scene, prep }, plan, env, path.join(dirs.frames, scene.id));
      const late = took.played - plan.dur;
      log(`recorded ${scene.id}: ${took.frames.length} pictures over ${plan.dur.toFixed(2)} s${late > 0.05 ? ` — its actions ran ${late.toFixed(2)} s past the end and are cut there` : `, ${(-late).toFixed(2)} s to spare`}`);
      c.take = { sign: c.sign, frames: took.frames, camera: took.camera };
      await fs.writeFile(takeFile(scene.id), JSON.stringify(c.take));
    }
  }

  // ---------------------------------------------------------------- captions: one transparent picture per line

  const context = await stage.browser.newContext({ viewport: OUT, deviceScaleFactor: 1 });
  const layer = await context.newPage();
  await layer.setContent(captionLayer(lang));
  const picture = async (name, state) => {
    await layer.evaluate((s) => window.show(s), state);
    const file = path.join(dirs.captions, `${name}.png`);
    await layer.screenshot({ path: file, omitBackground: true });
    return file;
  };
  const blank = await picture('blank', {});
  const tagged = new Set();
  let shown = 0;     // ticks of the cut the captions cover so far
  for (const { scene, plan, start } of cut) {
    for (const [i, cue] of plan.cues.entries()) {
      const tag = !tagged.has(scene.chapter) && words.chapters[scene.chapter].tag;
      tagged.add(scene.chapter);
      // a line stays up a moment after it has been said, but not into the next one
      const from = start + Math.round(cue.start * FPS), to = start + Math.min(Math.round((cue.end + 0.2) * FPS), plan.cues[i + 1] ? Math.round(plan.cues[i + 1].start * FPS) : plan.ticks);
      if (from > shown) captions.push([blank, from - shown]);
      captions.push([await picture(`${scene.id}-${i}`, { text: cue.text, tag: tag || '', top: !!cue.top }), to - from]);
      lines.push({ from: from / FPS, to: to / FPS, text: cue.text });
      shown = to;
    }
  }
  if (ticks > shown) captions.push([blank, ticks - shown]);
} finally {
  await stage.close();
  plane?.stop();
}

// ---------------------------------------------------------------- the narration track

const track = new Int16Array(Math.round((ticks / FPS) * RATE));
for (const { plan, start } of cut) for (const cue of plan.cues) track.set(cue.pcm, Math.round((start / FPS + cue.start) * RATE));
const audio = path.join(work, 'narration.wav');
await writeWav(audio, track);

// ---------------------------------------------------------------- the cut

const whole = !only && !opt.preview;
const out = whole ? path.join(HERE, `guide.${lang}.mp4`) : path.join(work, only ? 'cut.mp4' : 'preview.mp4');
log(`composing ${out}`);
await compose({
  scenes: cut.map(({ scene, plan, take }) => ({ id: scene.id, dir: path.join(dirs.frames, scene.id), frames: take.frames, dur: plan.dur, camera: take.camera, fade: scene.fade })),
  captions, audio, out, work: dirs.lists, preview: !!opt.preview,
});

if (whole) {
  const stamp = (t) => { const ms = Math.round(t * 1000), p = (v, w = 2) => String(v).padStart(w, '0'); return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`; };
  await fs.writeFile(path.join(HERE, `guide.${lang}.srt`), lines.map((l, i) => `${i + 1}\n${stamp(l.from)} --> ${stamp(l.to)}\n${l.text}\n`).join('\n'));
  const chapters = CHAPTERS.map((id) => {
    const mine = cut.filter((c) => c.scene.chapter === id);
    return { id, title: words.chapters[id].title, start: +(mine[0].start / FPS).toFixed(3), end: +((mine.at(-1).start + mine.at(-1).plan.ticks) / FPS).toFixed(3) };
  });
  await fs.writeFile(path.join(HERE, `chapters.${lang}.json`), `${JSON.stringify({ title: words.title, duration: ticks / FPS, chapters }, null, 1)}\n`);
}
log(`done: ${out} (${(ticks / FPS).toFixed(2)} s, ${((await fs.stat(out)).size / 1e6).toFixed(1)} MB)`);
