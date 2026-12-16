// The stage: one headless Chrome page, a director that works it at the pace of the narration, and a recorder that
// takes the page's frames down while a scene plays.
//
// The page is laid out at VIEW (CSS px) and captured at DSF times that, so the camera can close in on a part of it
// and still have every output pixel backed by a captured one.
import { chromium } from 'playwright-core';
import fs from 'node:fs/promises';
import path from 'node:path';

export const VIEW = { width: 1440, height: 810 };
export const DSF = 2;
export const FPS = 30;

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const ease = (p) => (p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2);

/* Runs in every document before its own scripts: the dashboard's language, a pointer that follows the synthetic mouse
   (headless Chrome draws none) and the spotlight the director puts on what the narration is about. Both are drawn
   over the page and take no input: the page does what it would do without them. */
function inPage(lang) {
  if (window.top !== window || window.__guide) return;
  try { localStorage.setItem('af.language', lang); } catch { /* file: and about: documents have no storage */ }
  const g = (window.__guide = { x: -99, y: -99 });
  const css = `
#guide-pointer{position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;width:24px;height:24px;transform:translate(-99px,-99px);filter:drop-shadow(0 2px 3px rgba(0,0,0,.6))}
.guide-ripple{position:fixed;z-index:2147483646;pointer-events:none;width:46px;height:46px;margin:-23px 0 0 -23px;border-radius:50%;border:2px solid #ff8a4c;background:rgba(255,138,76,.28);animation:guide-ripple .5s ease-out forwards}
@keyframes guide-ripple{from{transform:scale(.2);opacity:1}to{transform:scale(1.2);opacity:0}}
#guide-spot{position:fixed;z-index:2147483645;pointer-events:none;border:2px solid #ff8a4c;border-radius:10px;box-shadow:0 0 0 200vmax rgba(7,8,10,.6),0 0 26px rgba(255,138,76,.5);opacity:0;transition:opacity .3s ease}
#guide-spot.on{opacity:1}
#guide-spot b{position:absolute;left:-2px;bottom:calc(100% + 8px);font:600 12px/1 ui-monospace,Menlo,monospace;letter-spacing:.12em;text-transform:uppercase;white-space:nowrap;color:#14110e;background:#ff8a4c;padding:6px 9px;border-radius:5px}
#guide-spot b:empty{display:none}`;
  const place = (x, y) => {
    g.x = x; g.y = y;
    const p = document.getElementById('guide-pointer');
    if (p) p.style.transform = `translate(${x - 4}px,${y - 3}px)`;   // the arrow's tip sits at (4, 3) of its box
  };
  const mount = () => {
    if (!document.documentElement || document.getElementById('guide-pointer')) return;
    const style = document.createElement('style');
    style.textContent = css;
    const pointer = document.createElement('div');
    pointer.id = 'guide-pointer';
    pointer.innerHTML = '<svg viewBox="0 0 24 24" width="24" height="24"><path d="M4 3v17.2l4.7-4.3 3.1 7 3-1.3-3.1-6.9h6.4z" fill="#15161a" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    const spot = document.createElement('div');
    spot.id = 'guide-spot';
    spot.appendChild(document.createElement('b'));
    document.documentElement.append(style, spot, pointer);
    try {
      const at = JSON.parse(sessionStorage.getItem('guide.pointer'));   // where it was before this page loaded
      if (at) place(at.x, at.y);
    } catch { /* no storage */ }
  };
  g.spot = (r, label) => {
    const s = document.getElementById('guide-spot');
    Object.assign(s.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` });
    s.firstChild.textContent = label;
    s.classList.add('on');
  };
  g.unspot = () => document.getElementById('guide-spot')?.classList.remove('on');
  addEventListener('mousemove', (e) => place(e.clientX, e.clientY), true);
  addEventListener('mousedown', (e) => {
    const r = document.createElement('div');
    r.className = 'guide-ripple';
    r.style.left = `${e.clientX}px`;
    r.style.top = `${e.clientY}px`;
    r.addEventListener('animationend', () => r.remove());
    document.documentElement.appendChild(r);
  }, true);
  addEventListener('pagehide', () => {
    try { sessionStorage.setItem('guide.pointer', JSON.stringify({ x: g.x, y: g.y })); } catch { /* no storage */ }
  });
  mount();
  document.addEventListener('DOMContentLoaded', mount);
}

/** What a scene's `prep` and `play` are given: the page, the clock of the scene, a hand on the mouse and the camera. */
class Director {
  constructor(stage, env, plan) {
    this.stage = stage;
    this.page = stage.page;
    this.env = env;
    this.plan = plan;
    this.camera = [];       // { t, dur, cx, cy, z }: where the camera goes, in scene time
    this.t0 = null;         // set when the recording starts; before that the scene clock stands at 0
  }

  // ---- the clock
  now() { return this.t0 == null ? 0 : (performance.now() - this.t0) / 1000; }
  sleep(s) { return sleep(s); }
  /** Wait until `t` seconds into the scene. */
  async at(t) { const wait = t - this.now(); if (wait > 0) await sleep(wait); }
  /** Wait until the narration reaches cue `i` (plus `offset` seconds). */
  cue(i, offset = 0) {
    const c = this.plan.cues[i];
    if (!c) throw new Error(`scene ${this.plan.id} has no cue ${i}`);
    return this.at(c.start + offset);
  }
  /** Wait until `frac` of the way through cue `i`. */
  during(i, frac) {
    const c = this.plan.cues[i];
    return this.at(c.start + (c.end - c.start) * frac);
  }
  /** On a card: bring in what is marked for step `n`. */
  step(n) { return this.page.evaluate((k) => window.step(k), n); }

  // ---- geometry
  /** Bounding box (CSS px) of a selector, a locator, a box, or the union of several of those. */
  async box(target) {
    if (Array.isArray(target)) {
      const bs = await Promise.all(target.map((t) => this.box(t)));
      const x = Math.min(...bs.map((b) => b.x)), y = Math.min(...bs.map((b) => b.y));
      return { x, y, width: Math.max(...bs.map((b) => b.x + b.width)) - x, height: Math.max(...bs.map((b) => b.y + b.height)) - y };
    }
    if (typeof target === 'object' && 'width' in target) return target;
    const loc = typeof target === 'string' ? this.page.locator(target).first() : target;
    await loc.waitFor({ state: 'visible', timeout: 15000 });
    const b = await loc.boundingBox();
    if (!b) throw new Error(`scene ${this.plan.id}: ${target} has no box`);
    return b;
  }

  async point(target, at = [0.5, 0.5]) {
    if (typeof target === 'object' && !Array.isArray(target) && 'x' in target && !('width' in target)) return target;
    const b = await this.box(target);
    return { x: b.x + b.width * at[0], y: b.y + b.height * at[1] };
  }

  // ---- the mouse
  /** Put the pointer somewhere at once (between scenes). */
  async park(target, at) {
    const to = await this.point(target, at);
    await this.page.mouse.move(to.x, to.y);
    this.stage.mouse = to;
  }

  /** Glide the pointer to a target along a slight arc. `dur` defaults to something a hand would do for the distance. */
  async moveTo(target, { dur, at } = {}) {
    const to = await this.point(target, at), from = this.stage.mouse;
    const dx = to.x - from.x, dy = to.y - from.y, dist = Math.hypot(dx, dy);
    if (dist < 1) return;
    const T = (dur ?? clamp(0.28 + dist / 1500, 0.3, 0.95)) * 1000;
    const bend = Math.min(46, dist * 0.07) * (dx >= 0 ? -1 : 1);
    const start = performance.now();
    for (;;) {
      const p = Math.min(1, (performance.now() - start) / T), e = ease(p), arc = Math.sin(Math.PI * e) * bend;
      await this.page.mouse.move(from.x + dx * e - (dy / dist) * arc, from.y + dy * e + (dx / dist) * arc);
      if (p >= 1) break;
      await sleep(0.008);
    }
    this.stage.mouse = to;
  }

  async click(target, opts) {
    await this.moveTo(target, opts);
    await sleep(0.09);
    await this.page.mouse.down();
    await sleep(0.07);
    await this.page.mouse.up();
  }

  /** Press the mouse on a target just before the scene ends and let go after the cut: the click lands off camera, and
   *  the next scene opens on what it led to. */
  async exit(target, opts) {
    await this.moveTo(target, opts);
    await this.at(this.plan.dur - 0.2);
    await this.page.mouse.down();
    this.stage.held = true;
  }

  /** Drag from where the pointer is through each of `targets`, then let go. */
  async drag(targets, { dur = 0.7 } = {}) {
    await this.page.mouse.down();
    for (const t of targets) await this.moveTo(t, { dur });
    await this.page.mouse.up();
  }

  /** Scroll by `dy` CSS px under the pointer, eased over `dur` seconds. */
  async wheel(dy, { dur = 0.9 } = {}) {
    const start = performance.now();
    let sent = 0;
    for (;;) {
      const p = Math.min(1, (performance.now() - start) / (dur * 1000));
      const step = Math.round(dy * ease(p) - sent);
      if (step) { await this.page.mouse.wheel(0, step); sent += step; }
      if (p >= 1) break;
      await sleep(0.012);
    }
  }

  // ---- the keyboard
  /** Type `text`, spread over `over` seconds when given. */
  type(text, { over } = {}) {
    return this.page.keyboard.type(text, { delay: over ? (over * 1000) / text.length : 30 });
  }

  /** Click a field, select what is in it and type over it. */
  async retype(target, text, opts) {
    await this.click(target);
    await this.page.keyboard.press('ControlOrMeta+a');
    await this.type(text, opts);
  }

  // ---- the camera and the spotlight
  /** Close in on a target (or pull back to the whole page with no target) over `dur` seconds. Returns at once: the
   *  move is made when the video is composed. `max` caps the magnification, `pad` is the margin around the target. */
  async zoom(target, { dur = 0.8, pad = 28, max = 2 } = {}) {
    let key = { cx: 0.5, cy: 0.5, z: 1 };
    if (target) {
      const b = await this.box(target), ar = VIEW.width / VIEW.height;
      let w = b.width + pad * 2, h = b.height + pad * 2;
      if (w / h < ar) w = h * ar;
      w = clamp(w, VIEW.width / max, VIEW.width);
      h = w / ar;
      const x = clamp(b.x + b.width / 2 - w / 2, 0, VIEW.width - w), y = clamp(b.y + b.height / 2 - h / 2, 0, VIEW.height - h);
      key = { cx: (x + w / 2) / VIEW.width, cy: (y + h / 2) / VIEW.height, z: VIEW.width / w };
    }
    this.camera.push({ t: this.now(), dur, ...key });
  }

  /** Dim the page around a target and frame it, with an optional label above it. */
  async spot(target, { label = '', pad = 6 } = {}) {
    const b = await this.box(target);
    await this.page.evaluate(([r, text]) => window.__guide.spot(r, text),
      [{ x: b.x - pad, y: b.y - pad, width: b.width + pad * 2, height: b.height + pad * 2 }, label]);
  }

  unspot() { return this.page.evaluate(() => window.__guide.unspot()); }
}

export class Stage {
  static async open({ lang = 'en' } = {}) {
    // without the flag a headless window is 1x and the screencast comes out at CSS size, whatever the page is told
    const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--hide-scrollbars', `--force-device-scale-factor=${DSF}`] });
    const context = await browser.newContext({ viewport: VIEW, deviceScaleFactor: DSF, locale: lang === 'zh' ? 'zh-CN' : 'en-US', colorScheme: 'dark' });
    await context.addInitScript(inPage, lang);
    const stage = new Stage();
    Object.assign(stage, { browser, context, page: await context.newPage(), mouse: { x: VIEW.width / 2, y: VIEW.height / 2 }, held: false });
    stage.cdp = await context.newCDPSession(stage.page);
    return stage;
  }

  close() { return this.browser.close(); }

  director(env, plan = { id: 'setup', dur: 0, cues: [] }) { return new Director(this, env, plan); }

  /**
   * Play a scene and take its frames down into `dir`. Returns the frame of every 1/FPS tick of the scene as run-length
   * pairs [file, ticks], the camera moves, and when `play` finished (later than plan.dur = the scene was cut short).
   */
  async record(scene, plan, env, dir) {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    const d = this.director(env, plan);
    if (scene.prep) await scene.prep(d);

    const writes = [], slots = new Set();
    let before = null, S = Infinity;
    const onFrame = (f) => {
      this.cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
      const data = Buffer.from(f.data, 'base64'), k = Math.floor((f.metadata.timestamp - S) * FPS);
      if (k < 0) before = data;                       // the picture the scene opens on
      else if (!slots.has(k)) { slots.add(k); writes.push(fs.writeFile(path.join(dir, `${k}.jpg`), data)); }
    };
    this.cdp.on('Page.screencastFrame', onFrame);
    await this.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, everyNthFrame: 1 });
    let played;
    try {
      for (let i = 0; i < 100 && !before; i++) await sleep(0.02);
      if (!before) before = await this.page.screenshot({ type: 'jpeg', quality: 92 });   // a page that is not repainting
      S = Date.now() / 1000;      // frame timestamps are wall-clock seconds
      d.t0 = performance.now();
      if (scene.play) await scene.play(d);
      played = d.now();
      await d.at(plan.dur);
    } finally {
      await this.cdp.send('Page.stopScreencast').catch(() => {});
      this.cdp.off('Page.screencastFrame', onFrame);
    }
    if (this.held) { await this.page.mouse.up(); this.held = false; }
    await Promise.all(writes);
    await fs.writeFile(path.join(dir, 'before.jpg'), before);

    const frames = [];
    let file = 'before.jpg';
    for (let k = 0, n = Math.round(plan.dur * FPS); k < n; k++) {
      if (slots.has(k)) file = `${k}.jpg`;
      if (frames.length && frames.at(-1)[0] === file) frames.at(-1)[1]++; else frames.push([file, 1]);
    }
    return { frames, camera: d.camera, played };
  }
}
