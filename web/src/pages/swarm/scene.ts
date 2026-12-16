// The swarm canvas scene: owns per-agent typed arrays (position, tween, activity, slot), re-reads the run store /
// replay sample every frame (cheap identity checks), regroups agents only when something changed, and draws
// everything in a handful of batched paths. No React in here; SwarmCanvas.tsx wires pointer events and tooltips.
import type { Activity, Feature } from '../../api/types';
import type { StageFrame } from '../../components/CanvasStage';
import { translate } from '../../i18n';
import { getRunState } from '../../store/run';
import { sampleAt } from '../../store/timeline';
import { getViewState, getViewT } from '../../store/view';
import { ACTIVITIES, withAlpha } from '../../theme/colors';
import { buildLayout, PLATE_HEAD, ringSlots, UNCATEGORISED, type SwarmLayout } from './layout';
import { BERTHS, berthOf, passingAt, viewAgents, type AgentView } from './model';

export interface Hit {
  kind: 'agent' | 'feature';
  id: string;
  /** Canvas CSS pixels: centre and radius of the thing under the pointer. */
  x: number; y: number; r: number;
}

const ACT_INDEX = new Map<Activity, number>(ACTIVITIES.map((a, i) => [a, i]));
const OFF = ACT_INDEX.get('off')!;
const QUIET = new Set([ACT_INDEX.get('idle')!, ACT_INDEX.get('wait')!, OFF]);
const GROUP_NONE = -99;
const GLIDE_MS = 600;
const PULSE_MS = 1500;
const FLASH_MS = 480;
const GRID = 24;
const TAU = Math.PI * 2;

interface Palette {
  plate: string; plateLine: string; tail: string; link: string; linkBack: string; haloSoft: string;
}

export class SwarmScene {
  /** Called when the thing under the pointer changes (or moves). */
  onHover: (hit: Hit | null) => void = () => {};
  /** Smoothed cost of one frame in ms — for performance checks in the console (`__swarm.drawMs`). */
  drawMs = 0;

  private layout: SwarmLayout | null = null;
  private layoutSig = '';
  private layoutN = -1;
  private runId: string | null = null;

  // agents
  private ids: string[] = [];
  private index = new Map<string, number>();
  private n = 0;
  private x = new Float32Array(0); private y = new Float32Array(0);
  private sx = new Float32Array(0); private sy = new Float32Array(0);
  private tx = new Float32Array(0); private ty = new Float32Array(0);
  private cx = new Float32Array(0); private cy = new Float32Array(0);
  private rad = new Float32Array(0);
  private t0 = new Float64Array(0);
  private moving = new Uint8Array(0);
  private placed = new Uint8Array(0);
  private present = new Uint8Array(0);
  private act = new Uint8Array(0);
  private mark = new Uint8Array(0);
  private lead = new Uint8Array(0);
  private group = new Int32Array(0);
  private slot = new Int32Array(0);
  private stamp = new Int32Array(0);
  private stampNow = 0;
  private scratch = new Float32Array(0);
  private nodeMembers: number[][] = [];
  private berthMembers: number[][] = BERTHS.map(() => []);
  private anyMoving = false;
  private glideMs = GLIDE_MS;

  // features
  private nodePassing = new Uint8Array(0);
  /** Outer radius of the agent rings around each node (0 = nobody there): ids drawn under a node clear it. */
  private nodeOuter = new Float32Array(0);
  private platePassed: number[] = [];
  private pulses = new Map<number, number>();
  private featureList: readonly Feature[] = [];

  // change detection
  private kAgents: unknown = null;
  private kFeatureMap: unknown = null;
  private kFeatures: unknown = null;
  private kCodes: string | null = null;
  private kFocus: unknown = null;
  private kReplay = false;
  private kPassKey: unknown = null;
  private passPrimed = false;
  private kPassT = 0;

  // pointer / hit testing
  private px = 0; private py = 0; private pointerIn = false;
  private hover: Hit | null = null;
  private gridHead = new Int32Array(0);
  private gridNext = new Int32Array(0);
  private gridCols = 0; private gridRows = 0;
  private gridDirty = true;

  private flashes: { i: number; t0: number; act: number }[] = [];
  private pal: Palette | null = null;
  private labelKey = '';
  private plateLabels: string[] = [];
  private depsFor: string | null = null;
  private deps: { to: number; back: boolean }[] = [];

  // ---------------------------------------------------------------- public

  setPointer(x: number, y: number) {
    this.px = x; this.py = y; this.pointerIn = true;
    this.refreshHover();
  }
  clearPointer() {
    this.pointerIn = false;
    if (this.hover) { this.hover = null; this.onHover(null); }
  }
  hitAt(x: number, y: number): Hit | null {
    return this.hitTest(x, y);
  }
  /** A tool call just happened: ring the agent's dot once. */
  flash(agentId: string, activity: Activity | undefined) {
    const i = this.index.get(agentId);
    if (i === undefined || !this.present[i]) return;
    if (this.flashes.length > 160) this.flashes.shift();
    this.flashes.push({ i, t0: performance.now(), act: ACT_INDEX.get(activity ?? 'shell') ?? this.act[i]! });
  }

  frame(f: StageFrame) {
    const started = performance.now();
    this.sync(f);
    this.step(f.now, f.reducedMotion);
    this.draw(f);
    if (this.pointerIn && (this.anyMoving || this.gridDirty)) this.refreshHover();
    this.drawMs += (performance.now() - started - this.drawMs) * 0.05;
  }

  // ---------------------------------------------------------------- state sync

  private grow(need: number) {
    if (need <= this.x.length) return;
    const cap = Math.max(64, need * 2);
    const f32 = (old: Float32Array) => { const a = new Float32Array(cap); a.set(old); return a; };
    const u8 = (old: Uint8Array) => { const a = new Uint8Array(cap); a.set(old); return a; };
    const i32 = (old: Int32Array, fill = 0) => { const a = new Int32Array(cap).fill(fill); a.set(old); return a; };
    this.x = f32(this.x); this.y = f32(this.y); this.sx = f32(this.sx); this.sy = f32(this.sy);
    this.tx = f32(this.tx); this.ty = f32(this.ty); this.cx = f32(this.cx); this.cy = f32(this.cy); this.rad = f32(this.rad);
    const t0 = new Float64Array(cap); t0.set(this.t0); this.t0 = t0;
    this.moving = u8(this.moving); this.placed = u8(this.placed); this.present = u8(this.present);
    this.act = u8(this.act); this.mark = u8(this.mark); this.lead = u8(this.lead);
    this.group = i32(this.group, GROUP_NONE); this.slot = i32(this.slot); this.stamp = i32(this.stamp);
    this.gridNext = new Int32Array(cap);
    this.gridDirty = true;
    this.scratch = new Float32Array(cap * 2);
  }

  private reset(runId: string | null) {
    this.runId = runId;
    this.ids = []; this.index.clear(); this.n = 0;
    this.present.fill(0); this.placed.fill(0); this.moving.fill(0); this.group.fill(GROUP_NONE);
    this.nodeMembers = []; this.berthMembers = BERTHS.map(() => []);
    this.layout = null; this.layoutSig = ''; this.layoutN = -1;
    this.kAgents = this.kFeatureMap = this.kFeatures = this.kFocus = this.kPassKey = null; this.kCodes = null;
    this.pulses.clear(); this.flashes = []; this.passPrimed = false; this.hover = null;
  }

  private membersOf(g: number): number[] {
    return g >= 0 ? this.nodeMembers[g]! : this.berthMembers[-1 - g]!;
  }

  private leave(i: number) {
    const g = this.group[i]!;
    if (g === GROUP_NONE) return;
    const list = this.membersOf(g);
    const s = this.slot[i]!;
    const last = list.pop()!;
    if (last !== i) { list[s] = last; this.slot[last] = s; }   // the outermost dot fills the hole: everyone else stays put
    this.group[i] = GROUP_NONE;
  }

  private sync(f: StageFrame) {
    const st = getRunState();
    if (st.runId !== this.runId) this.reset(st.runId);
    const vt = getViewT();
    const sample = vt == null ? null : sampleAt(vt);
    const replay = sample != null;

    // ---- layout: depends on the canvas size, the checklist's ids + categories and the team size
    let relaid = false;
    if (st.features !== this.kFeatures) {
      this.kFeatures = st.features;
      this.featureList = st.features;
      let sig = '';
      for (const ft of st.features) sig += `${ft.id}\u0001${ft.category}\u0002`;
      if (sig !== this.layoutSig) { this.layoutSig = sig; this.layout = null; }
    }
    const agentsChanged = st.agents !== this.kAgents || st.featureById !== this.kFeatureMap
      || replay !== this.kReplay || (sample?.activityCodes ?? null) !== this.kCodes || (sample?.focusRow ?? null) !== this.kFocus;
    let views: AgentView[] | null = null;
    if (agentsChanged) {
      views = viewAgents(st.agents, st.featureById, sample);
      if (views.length !== this.layoutN) { this.layoutN = views.length; this.layout = null; }
    }
    if (!this.layout || f.resized) {
      this.layout = buildLayout(f.width, f.height, this.featureList, Math.max(1, this.layoutN));
      this.nodeMembers = this.layout.nodes.map(() => []);
      this.berthMembers = BERTHS.map(() => []);
      this.group.fill(GROUP_NONE);
      this.nodePassing = new Uint8Array(this.layout.nodes.length);
      this.nodeOuter = new Float32Array(this.layout.nodes.length);
      this.pulses.clear();
      this.passPrimed = false;
      this.kPassKey = null;
      this.labelKey = '';
      this.depsFor = null;
      const cols = Math.ceil(f.width / GRID) + 1, rows = Math.ceil(f.height / GRID) + 1;
      this.gridCols = cols; this.gridRows = rows;
      this.gridHead = new Int32Array(cols * rows);
      relaid = true;
      views ??= viewAgents(st.agents, st.featureById, sample);
    }
    const L = this.layout;

    // ---- features: passing flags (live: from the store; replay: from first-pass times), pulse the ones that just turned
    // Pulse only what turned green since the previous frame — not after a mode switch or a scrub jump.
    const jump = replay ? sample.t - this.kPassT : 0;
    this.kPassT = replay ? sample.t : 0;
    const passKey = replay ? sample.passedCount : st.features;
    if (passKey !== this.kPassKey || replay !== this.kReplay) {
      const sameMode = replay === this.kReplay && this.passPrimed && jump >= 0 && jump <= 120;
      this.kPassKey = passKey;
      this.platePassed = L.plates.map(() => 0);
      for (let k = 0; k < L.nodes.length; k++) {
        const ft = this.featureList[k];
        const pass = ft ? passingAt(ft, replay ? sample.t : null) : false;
        if (pass && !this.nodePassing[k] && sameMode && !f.reducedMotion) this.pulses.set(k, f.now);
        this.nodePassing[k] = pass ? 1 : 0;
        if (pass) this.platePassed[L.nodes[k]!.plate]!++;
      }
      this.passPrimed = true;
    }

    if (views) {
      this.kAgents = st.agents; this.kFeatureMap = st.featureById; this.kReplay = replay;
      this.kCodes = sample?.activityCodes ?? null; this.kFocus = sample?.focusRow ?? null;
      // playback at high speed switches samples faster than a full glide: shorten it so dots still arrive
      const view = getViewState();
      this.glideMs = replay && view.playing ? Math.max(160, Math.min(GLIDE_MS, 900 / view.speed)) : GLIDE_MS;
      this.regroup(views, L, f.now, relaid || f.reducedMotion);
    }
  }

  private regroup(views: AgentView[], L: SwarmLayout, now: number, snap: boolean) {
    this.grow(this.n + views.length);
    const stamp = ++this.stampNow;
    const dirty = new Set<number>();
    for (const v of views) {
      let i = this.index.get(v.id);
      if (i === undefined) {
        i = this.n++;
        this.grow(this.n);
        this.index.set(v.id, i);
        this.ids[i] = v.id;
        this.group[i] = GROUP_NONE;
      }
      this.stamp[i] = stamp;
      this.present[i] = 1;
      this.act[i] = ACT_INDEX.get(v.activity) ?? OFF;
      this.mark[i] = v.mark;
      this.lead[i] = v.role === 'lead' ? 1 : 0;
      const node = v.focus != null ? L.nodeIndex.get(v.focus) : undefined;
      const g = node !== undefined ? node : -1 - BERTHS.indexOf(berthOf(v.activity));
      const old = this.group[i]!;
      if (g !== old) {
        this.leave(i);
        if (old !== GROUP_NONE) dirty.add(old);
        const list = this.membersOf(g);
        this.slot[i] = list.length;
        list.push(i);
        this.group[i] = g;
        dirty.add(g);
      }
    }
    for (let i = 0; i < this.n; i++) {
      if (this.present[i] && this.stamp[i] !== stamp) {
        dirty.add(this.group[i]!);
        this.leave(i);
        this.present[i] = 0; this.placed[i] = 0; this.moving[i] = 0;
      }
    }
    if (snap) {
      for (let g = 0; g < L.nodes.length; g++) this.place(g, L, now, true);
      for (let b = 0; b < BERTHS.length; b++) this.place(-1 - b, L, now, true);
    } else {
      for (const g of dirty) if (g !== GROUP_NONE) this.place(g, L, now, false);
    }
    this.gridDirty = true;
  }

  /** Assign target positions to every member of one group (a feature's rings or a berth's grid). */
  private place(g: number, L: SwarmLayout, now: number, snap: boolean) {
    const list = this.membersOf(g);
    if (g >= 0) this.nodeOuter[g] = 0;
    if (list.length === 0) return;
    if (g >= 0) {
      const node = L.nodes[g]!;
      const scale = ringSlots(list.length, node, L.dotR, L.pitch, this.scratch);
      const lastSlot = (list.length - 1) * 2;   // the last slot sits on the outermost ring
      this.nodeOuter[g] = Math.hypot(this.scratch[lastSlot]!, this.scratch[lastSlot + 1]!) + L.dotR * scale;
      for (let s = 0; s < list.length; s++) {
        const i = list[s]!;
        this.aim(i, node.x + this.scratch[s * 2]!, node.y + this.scratch[s * 2 + 1]!, this.lead[i] ? Math.max(L.dotR * 1.7, 5.5) : Math.max(1.2, L.dotR * scale), now, snap);
      }
    } else {
      const b = L.berths[-1 - g]!;
      for (let s = 0; s < list.length; s++) {
        const i = list[s]!;
        this.aim(i, b.ox + ((s % b.cols) + 0.5) * b.cell, b.oy + (Math.floor(s / b.cols) + 0.5) * b.cell, this.lead[i] ? Math.max(L.dotR * 1.7, 5.5) : L.dotR, now, snap);
      }
    }
  }

  private aim(i: number, tx: number, ty: number, r: number, now: number, snap: boolean) {
    this.rad[i] = r;
    if (snap || !this.placed[i]) {
      this.x[i] = this.tx[i] = tx; this.y[i] = this.ty[i] = ty;
      this.placed[i] = 1; this.moving[i] = 0;
      return;
    }
    if (Math.abs(tx - this.tx[i]!) < 0.25 && Math.abs(ty - this.ty[i]!) < 0.25) return;
    const x = this.x[i]!, y = this.y[i]!;
    const dx = tx - x, dy = ty - y;
    const dist = Math.hypot(dx, dy);
    this.sx[i] = x; this.sy[i] = y; this.tx[i] = tx; this.ty[i] = ty;
    // long hops bow sideways (alternating sides) and start slightly staggered; short shuffles go straight
    const bow = dist > 36 ? (i % 2 ? 0.2 : -0.2) : 0;
    this.cx[i] = x + dx / 2 - dy * bow; this.cy[i] = y + dy / 2 + dx * bow;
    this.t0[i] = now + (dist > 36 ? (i * 7919) % 110 : 0);
    this.moving[i] = 1;
    this.anyMoving = true;
  }

  private step(now: number, reduced: boolean) {
    if (!this.anyMoving) return;
    let any = false;
    const dur = this.glideMs;
    for (let i = 0; i < this.n; i++) {
      if (!this.moving[i]) continue;
      const p = reduced ? 1 : (now - this.t0[i]!) / dur;
      if (p >= 1) {
        this.x[i] = this.tx[i]!; this.y[i] = this.ty[i]!; this.moving[i] = 0;
        continue;
      }
      any = true;
      if (p <= 0) continue;
      const q = 1 - p, e = 1 - q * q * q * q, u = 1 - e;   // close to cubic-bezier(.2,.8,.2,1)
      this.x[i] = u * u * this.sx[i]! + 2 * u * e * this.cx[i]! + e * e * this.tx[i]!;
      this.y[i] = u * u * this.sy[i]! + 2 * u * e * this.cy[i]! + e * e * this.ty[i]!;
    }
    this.anyMoving = any;
    this.gridDirty = true;
  }

  // ---------------------------------------------------------------- hit testing

  private rebuildGrid() {
    this.gridDirty = false;
    this.gridHead.fill(-1);
    const cols = this.gridCols, rows = this.gridRows;
    for (let i = 0; i < this.n; i++) {
      if (!this.present[i]) continue;
      const gx = Math.min(cols - 1, Math.max(0, (this.x[i]! / GRID) | 0));
      const gy = Math.min(rows - 1, Math.max(0, (this.y[i]! / GRID) | 0));
      const k = gy * cols + gx;
      this.gridNext[i] = this.gridHead[k]!;
      this.gridHead[k] = i;
    }
  }

  private hitTest(px: number, py: number): Hit | null {
    const L = this.layout;
    if (!L) return null;
    if (this.gridDirty) this.rebuildGrid();
    const cols = this.gridCols, rows = this.gridRows;
    const gx = (px / GRID) | 0, gy = (py / GRID) | 0;
    let best = -1, bestD = Infinity;
    for (let yy = Math.max(0, gy - 1); yy <= Math.min(rows - 1, gy + 1); yy++) {
      for (let xx = Math.max(0, gx - 1); xx <= Math.min(cols - 1, gx + 1); xx++) {
        for (let i = this.gridHead[yy * cols + xx]!; i >= 0; i = this.gridNext[i]!) {
          const dx = this.x[i]! - px, dy = this.y[i]! - py;
          const d = dx * dx + dy * dy;
          const reach = Math.max(this.rad[i]!, 3) + 3;
          if (d <= reach * reach && d < bestD) { best = i; bestD = d; }
        }
      }
    }
    if (best >= 0) return { kind: 'agent', id: this.ids[best]!, x: this.x[best]!, y: this.y[best]!, r: this.rad[best]! };
    for (const nd of L.nodes) {
      const dx = nd.x - px, dy = nd.y - py;
      const reach = Math.max(nd.r, 5) + 3;
      if (dx * dx + dy * dy <= reach * reach) return { kind: 'feature', id: nd.id, x: nd.x, y: nd.y, r: nd.r };
    }
    return null;
  }

  private refreshHover() {
    const hit = this.hitTest(this.px, this.py);
    const cur = this.hover;
    if (hit?.kind === cur?.kind && hit?.id === cur?.id) {
      // same target: follow it once it has settled somewhere else
      if (hit && cur && !this.anyMoving && (Math.abs(hit.x - cur.x) > 1 || Math.abs(hit.y - cur.y) > 1)) { this.hover = hit; this.onHover(hit); }
      return;
    }
    this.hover = hit;
    this.onHover(hit);
  }

  // ---------------------------------------------------------------- drawing

  private draw(f: StageFrame) {
    const { ctx, colors: c, now } = f;
    const L = this.layout;
    if (!L) return;
    if (!this.pal || f.themeChanged) {
      this.pal = {
        plate: withAlpha(c.bg2, 0.72), plateLine: c.line, tail: withAlpha(c.ink2, 0.22),
        link: withAlpha(c.accent2, 0.7), linkBack: withAlpha(c.accent2, 0.35), haloSoft: withAlpha(c.accent, 0.5),
      };
      this.labelKey = '';
    }
    const pal = this.pal;
    const key = getViewState().lang;
    ctx.lineJoin = 'round';

    // ---- plates (berths + categories)
    ctx.fillStyle = pal.plate;
    ctx.strokeStyle = pal.plateLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const b of L.berths) ctx.roundRect(Math.round(b.x) + 0.5, Math.round(b.y) + 0.5, Math.round(b.w), Math.round(b.h), 6);
    for (const p of L.plates) ctx.roundRect(Math.round(p.x) + 0.5, Math.round(p.y) + 0.5, Math.round(p.w), Math.round(p.h), 6);
    ctx.fill();
    ctx.stroke();

    // ---- plate headers
    ctx.textBaseline = 'middle';
    const headFont = `600 12px ${c.sans}`;
    const numFont = `500 11.5px ${c.mono}`;
    if (this.labelKey !== key) {
      this.labelKey = key;
      ctx.font = headFont;
      this.plateLabels = L.plates.map((p) => fitText(ctx, p.name === UNCATEGORISED ? translate('swarm.uncategorised') : p.name, p.w - 64));
    }
    for (let b = 0; b < L.berths.length; b++) {
      const berth = L.berths[b]!;
      const count = this.berthMembers[b]!.length;
      ctx.font = headFont; ctx.textAlign = 'left'; ctx.fillStyle = count ? c.ink2 : c.muted;
      ctx.fillText(fitText(ctx, translate(`swarm.berth.${berth.key}`), berth.w - 50), berth.x + 10, berth.y + PLATE_HEAD / 2 + 1);
      ctx.font = numFont; ctx.textAlign = 'right'; ctx.fillStyle = count ? c.ink : c.faint;
      ctx.fillText(String(count), berth.x + berth.w - 10, berth.y + PLATE_HEAD / 2 + 1);
    }
    for (let k = 0; k < L.plates.length; k++) {
      const p = L.plates[k]!;
      const passed = this.platePassed[k] ?? 0, total = p.nodes.length;
      ctx.font = headFont; ctx.textAlign = 'left'; ctx.fillStyle = c.ink2;
      ctx.fillText(this.plateLabels[k] ?? '', p.x + 10, p.y + PLATE_HEAD / 2 + 1);
      ctx.font = numFont; ctx.textAlign = 'right'; ctx.fillStyle = passed === total ? c.accent : c.muted;
      ctx.fillText(`${passed}/${total}`, p.x + p.w - 10, p.y + PLATE_HEAD / 2 + 1);
    }
    if (L.nodes.length === 0) {
      ctx.textAlign = 'center';
      ctx.font = `14px ${c.sans}`; ctx.fillStyle = c.ink2;
      ctx.fillText(translate('swarm.empty.features'), L.field.x + L.field.w / 2, L.field.y + L.field.h / 2 - 10);
      ctx.font = `12.5px ${c.sans}`; ctx.fillStyle = c.muted;
      ctx.fillText(translate('swarm.empty.featuresHint'), L.field.x + L.field.w / 2, L.field.y + L.field.h / 2 + 12);
    }

    // ---- hover links: the hovered agent's focus, or the hovered feature's dependencies
    const hover = this.hover;
    if (hover?.kind === 'feature') this.drawDeps(ctx, L, hover.id, pal);
    else if (hover?.kind === 'agent') {
      const i = this.index.get(hover.id);
      const g = i === undefined ? GROUP_NONE : this.group[i]!;
      if (i !== undefined && g >= 0) {
        const nd = L.nodes[g]!;
        ctx.strokeStyle = pal.link; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(this.x[i]!, this.y[i]!); ctx.lineTo(nd.x, nd.y); ctx.stroke();
      }
    }

    // ---- features: hollow ring = failing (brighter when someone is on it), filled = passing
    const nodes = L.nodes;
    for (let pass = 0; pass < 3; pass++) {
      ctx.beginPath();
      for (let k = 0; k < nodes.length; k++) {
        const kind = this.nodePassing[k] ? 2 : this.nodeMembers[k]!.length ? 1 : 0;
        if (kind !== pass) continue;
        const nd = nodes[k]!;
        ctx.moveTo(nd.x + nd.r, nd.y);
        ctx.arc(nd.x, nd.y, nd.r, 0, TAU);
      }
      if (pass === 2) { ctx.fillStyle = c.accent; ctx.fill(); }
      else {
        ctx.fillStyle = c.surface; ctx.fill();
        ctx.strokeStyle = pass === 1 ? c.ink2 : c.faint; ctx.lineWidth = 1.5; ctx.stroke();
      }
    }
    ctx.textAlign = 'center';
    for (let k = 0; k < nodes.length; k++) {
      const nd = nodes[k]!;
      if (!nd.label) continue;
      if (nd.labelInside) {
        ctx.font = `600 ${(nd.r * 0.64).toFixed(1)}px ${c.mono}`;
        ctx.fillStyle = this.nodePassing[k] ? c.onAccent : this.nodeMembers[k]!.length ? c.ink : c.muted;
        ctx.fillText(nd.id, nd.x, nd.y + 0.5);
      } else {
        ctx.font = `9.5px ${c.mono}`;
        ctx.fillStyle = this.nodePassing[k] ? c.accent : c.muted;
        ctx.fillText(nd.id, nd.x, nd.y + Math.max(nd.r, this.nodeOuter[k]!) + 8);
      }
    }
    if (this.pulses.size) {
      ctx.lineWidth = 2;
      for (const [k, t0] of this.pulses) {
        const p = (now - t0) / PULSE_MS;
        if (p >= 1) { this.pulses.delete(k); continue; }
        const nd = nodes[k]!;
        for (let ring = 0; ring < 2; ring++) {
          const q = p - ring * 0.22;
          if (q <= 0) continue;
          ctx.strokeStyle = withAlpha(c.accent, (1 - q) * 0.8);
          ctx.beginPath(); ctx.arc(nd.x, nd.y, nd.r + 2 + q * Math.max(18, nd.reach * 0.7), 0, TAU); ctx.stroke();
        }
      }
    }

    // ---- agents: tails of the ones in flight, then one filled path per activity
    const n = this.n, x = this.x, y = this.y, rad = this.rad, act = this.act, present = this.present;
    if (this.anyMoving && !f.reducedMotion) {
      ctx.strokeStyle = pal.tail; ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        if (!this.moving[i] || !present[i]) continue;
        // a short streak behind the dot: where it was 5 % of the glide ago, at most 26 px long
        const p = Math.max(0, (now - this.t0[i]!) / this.glideMs - 0.05);
        const q = 1 - p, e = 1 - q * q * q * q, u = 1 - e;
        let dx = u * u * this.sx[i]! + 2 * u * e * this.cx[i]! + e * e * this.tx[i]! - x[i]!;
        let dy = u * u * this.sy[i]! + 2 * u * e * this.cy[i]! + e * e * this.ty[i]! - y[i]!;
        const len = Math.hypot(dx, dy);
        if (len < 1) continue;
        if (len > 26) { dx *= 26 / len; dy *= 26 / len; }
        ctx.moveTo(x[i]! + dx, y[i]! + dy);
        ctx.lineTo(x[i]!, y[i]!);
      }
      ctx.stroke();
    }
    for (let a = 0; a < ACTIVITIES.length; a++) {
      ctx.beginPath();
      let any = false;
      for (let i = 0; i < n; i++) {
        if (act[i] !== a || !present[i] || this.lead[i]) continue;
        any = true;
        ctx.moveTo(x[i]! + rad[i]!, y[i]!);
        ctx.arc(x[i]!, y[i]!, rad[i]!, 0, TAU);
      }
      if (!any) continue;
      ctx.fillStyle = c.act[ACTIVITIES[a]!];
      ctx.fill();
      if (a === OFF) { ctx.strokeStyle = c.faint; ctx.lineWidth = 1; ctx.stroke(); }   // "off" is nearly the plate colour: outline it
    }

    // ---- marks: red ring = blocked by the monitor, red cross = removed / failed
    ctx.strokeStyle = c.bad; ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      if (!present[i] || !this.mark[i]) continue;
      const r = rad[i]! + 2.4;
      if (this.mark[i] === 1) { ctx.moveTo(x[i]! + r, y[i]!); ctx.arc(x[i]!, y[i]!, r, 0, TAU); }
      else {
        ctx.moveTo(x[i]! - r, y[i]! - r); ctx.lineTo(x[i]! + r, y[i]! + r);
        ctx.moveTo(x[i]! + r, y[i]! - r); ctx.lineTo(x[i]! - r, y[i]! + r);
      }
    }
    ctx.stroke();

    // ---- lead: bigger dot, halo, label; the halo breathes while the lead is busy
    for (let i = 0; i < n; i++) {
      if (!this.lead[i] || !present[i]) continue;
      const r = rad[i]!;
      ctx.fillStyle = c.act[ACTIVITIES[act[i]!]!];
      ctx.strokeStyle = c.surface; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(x[i]!, y[i]!, r, 0, TAU); ctx.fill(); ctx.stroke();
      ctx.strokeStyle = c.accent; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(x[i]!, y[i]!, r + 3.5, 0, TAU); ctx.stroke();
      if (!f.reducedMotion && !QUIET.has(act[i]!)) {
        const p = (now % 1600) / 1600;
        ctx.strokeStyle = withAlpha(c.accent, (1 - p) * 0.55); ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(x[i]!, y[i]!, r + 3.5 + p * 9, 0, TAU); ctx.stroke();
      }
      // label: pushed outward from the feature it circles; in a berth only when the slot to its right is free
      const g = this.group[i]!;
      let lx = x[i]! + r + 9, ly = y[i]! + 0.5;
      ctx.textAlign = 'left';
      if (g >= 0) {
        const nd = L.nodes[g]!;
        const dx = x[i]! - nd.x, dy = y[i]! - nd.y, len = Math.hypot(dx, dy) || 1;
        const ux = dx / len, uy = dy / len;
        lx = x[i]! + ux * (r + 9); ly = y[i]! + uy * (r + 11) + 0.5;
        ctx.textAlign = ux > 0.35 ? 'left' : ux < -0.35 ? 'right' : 'center';
      } else if (g !== GROUP_NONE) {
        const berth = L.berths[-1 - g]!, s = this.slot[i]!;
        if (s !== this.berthMembers[-1 - g]!.length - 1 || (s % berth.cols) * berth.cell > berth.w - 70) continue;
      }
      ctx.font = `700 10px ${c.mono}`;
      ctx.lineWidth = 3; ctx.strokeStyle = c.surface; ctx.strokeText('LEAD', lx, ly);
      ctx.fillStyle = c.accent; ctx.fillText('LEAD', lx, ly);
    }

    // ---- tool-call flashes
    if (this.flashes.length) {
      ctx.lineWidth = 1.5;
      let w = 0;
      for (const fl of this.flashes) {
        const p = (now - fl.t0) / FLASH_MS;
        if (p >= 1 || !present[fl.i]) continue;
        this.flashes[w++] = fl;
        if (p < 0 || f.reducedMotion) continue;
        ctx.strokeStyle = withAlpha(c.act[ACTIVITIES[fl.act]!], (1 - p) * 0.85);
        ctx.beginPath(); ctx.arc(x[fl.i]!, y[fl.i]!, rad[fl.i]! + 1.5 + p * 8, 0, TAU); ctx.stroke();
      }
      this.flashes.length = w;
    }

    // ---- selection (open drawer) and hover rings
    const drawer = getViewState().drawer;
    if (drawer && (drawer.kind === 'agent' || drawer.kind === 'feature')) {
      const at = this.locate(drawer.kind, drawer.id, L);
      if (at) {
        ctx.strokeStyle = c.accent2; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(at.x, at.y, at.r + 5.5, 0, TAU); ctx.stroke();
        ctx.beginPath();
        for (let q = 0; q < 4; q++) {
          const a = (q * Math.PI) / 2 + Math.PI / 4, r1 = at.r + 8, r2 = at.r + 13;
          ctx.moveTo(at.x + Math.cos(a) * r1, at.y + Math.sin(a) * r1); ctx.lineTo(at.x + Math.cos(a) * r2, at.y + Math.sin(a) * r2);
        }
        ctx.stroke();
      }
    }
    if (hover) {
      const at = this.locate(hover.kind, hover.id, L);
      if (at) {
        ctx.strokeStyle = c.ink; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(at.x, at.y, at.r + 3.5, 0, TAU); ctx.stroke();
      }
    }
  }

  private locate(kind: 'agent' | 'feature', id: string, L: SwarmLayout): { x: number; y: number; r: number } | null {
    if (kind === 'agent') {
      const i = this.index.get(id);
      return i === undefined || !this.present[i] ? null : { x: this.x[i]!, y: this.y[i]!, r: this.rad[i]! };
    }
    const k = L.nodeIndex.get(id);
    return k === undefined ? null : L.nodes[k]!;
  }

  /** Faint curves from the hovered feature to what it depends on (solid) and to what depends on it (dashed). */
  private drawDeps(ctx: CanvasRenderingContext2D, L: SwarmLayout, id: string, pal: Palette) {
    if (this.depsFor !== id) {
      this.depsFor = id;
      this.deps = [];
      const self = L.nodeIndex.get(id);
      const ft = self === undefined ? undefined : this.featureList[self];
      for (const dep of ft?.depends_on ?? []) {
        const k = L.nodeIndex.get(dep);
        if (k !== undefined) this.deps.push({ to: k, back: false });
      }
      this.featureList.forEach((other, k) => { if (other.depends_on.includes(id)) this.deps.push({ to: k, back: true }); });
    }
    const self = L.nodeIndex.get(id);
    if (self === undefined || this.deps.length === 0) return;
    const from = L.nodes[self]!;
    ctx.lineWidth = 1.2;
    for (const back of [false, true]) {
      ctx.strokeStyle = back ? pal.linkBack : pal.link;
      ctx.setLineDash(back ? [4, 4] : []);
      ctx.beginPath();
      for (const d of this.deps) {
        if (d.back !== back) continue;
        const to = L.nodes[d.to]!;
        const dx = to.x - from.x, dy = to.y - from.y;
        ctx.moveTo(from.x, from.y);
        ctx.quadraticCurveTo(from.x + dx / 2 - dy * 0.12, from.y + dy / 2 + dx * 0.12, to.x, to.y);
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }
}

/** Truncate with an ellipsis so `text` fits `maxWidth` in the context's current font. */
function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxWidth) lo = mid; else hi = mid - 1;
  }
  return lo > 0 ? `${text.slice(0, lo)}…` : '';
}
