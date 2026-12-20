// The factory-topology canvas (DASHBOARD.md §3.1.1): session stack → gateway → Claude / Git / DuckDB, with one
// particle per live event. Pure canvas logic, no React: the component feeds it frames, events and pointer positions.
import type { Activity, Agent, FactoryEvent } from '../../api/types';
import type { StageFrame } from '../../components/CanvasStage';
import { translate } from '../../i18n';
import { clamp, fmtCompact, fmtPct, fmtUsd } from '../../lib/format';
import { getRunState } from '../../store/run';
import { getTimeline, sampleAt, type TimelineSample } from '../../store/timeline';
import { getViewT } from '../../store/view';
import { ACTIVITIES, mixColor, withAlpha, type ThemeColors } from '../../theme/colors';

const ACT_INDEX = Object.fromEntries(ACTIVITIES.map((a, i) => [a, i])) as Record<Activity, number>;
const A_OFF = ACT_INDEX.off, A_BLOCKED = ACT_INDEX.blocked;

const F_LEAD = 1, F_REMOVED = 2, F_BLOCKED = 4, F_CROSS = 8;

// particle colors (indices into a per-theme palette)
const C_LLM = 0, C_GIT = 1, C_MR = 2, C_READ = 3, C_WRITE = 4, C_ALLOW = 5, C_FLAG = 6, C_BLOCK = 7;
const N_COLORS = 8;

const MAX_PARTICLES = 250;
const SPAWN_PER_S = 40;        // target-bound particles; above this events are sampled
const GATE_SPAWN_PER_S = 18;   // tool-call probes to the classifier gate

const OUT_MS = 1500, DWELL_MS = 140, BACK_MS = 1300;
const GATE_OUT_MS = 620, GATE_BACK_MS = 520, GATE_HOLD_MS = 2600;

// components that can be dimmed / carry safety labels
const SB = 0, R0 = 1, OFF = 5, T0 = 6;
const N_COMP = 9;

/** Safety layer -> [component, label keys]. Each component hosts labels of at most one layer. */
const LAYER_LABELS: readonly (readonly [number, readonly string[]])[][] = [
  [[SB, ['oneSession', 'workspace', 'asOperator', 'hookFirst', 'noNetIsolation']]],
  [[R0, ['identity']], [R0 + 1, ['everyCall', 'failClosed']], [T0 + 1, ['ownBranch', 'mergeJob']], [T0 + 2, ['dbRole']]],
  [[R0 + 2, ['logsOutside']], [OFF, ['crossAgent', 'alert']]],
];
const HOST_LAYER = new Int8Array(N_COMP).fill(-1);
LAYER_LABELS.forEach((groups, layer) => groups.forEach(([comp]) => { HOST_LAYER[comp] = layer; }));

interface Rect { x: number; y: number; w: number; h: number }
interface Lut { x: Float32Array; y: Float32Array; d: Float32Array; total: number }

interface Particle {
  on: boolean;
  /** 0..2 target, 3 = classifier gate */
  k: number;
  col: number;
  sx: number; sy: number;
  /** length of the lead-in from the tile to the session stack's port */
  la: number;
  t: number;
  /** 0 round trip · 1 return leg only · 2 stopped at the gate (blocked) */
  mode: number;
  pinged: boolean;
}

interface Layout {
  W: number; H: number; s: number;
  sandbox: Rect; grid: Rect; port: { x: number; y: number };
  gw: Rect; rows: Rect[]; offline: Rect; gate: { x: number; y: number };
  targets: Rect[];
  luts: Lut[];            // 0..2 port -> target, 3 port -> gate
  outY: number[];
  // tiles
  n: number; size: number; leadSize: number; gap: number;
  tx: Float32Array; ty: Float32Array;
}

interface Readings {
  replay: boolean;
  agents: number;
  checked: number; flagged: number; blocked: number; logged: number;
  cost: number; budget: number;
  tokIn: number; tokOut: number; llm: number;
  credits: number;            // Kiro credits; at a replay cursor, the cost there at the run's own rate
  branches: number | null; merged: number; commits: number | null;
  reads: number; writes: number;
  tables: string[];
  findings: number | null; findingsOpen: number;
}

function cubic(out: number[], x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, n: number) {
  for (let i = out.length ? 1 : 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    out.push(
      u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
      u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
    );
  }
}
function toLut(pts: number[]): Lut {
  const n = pts.length / 2;
  const x = new Float32Array(n), y = new Float32Array(n), d = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = pts[i * 2]!; y[i] = pts[i * 2 + 1]!;
    d[i] = i ? d[i - 1]! + Math.hypot(x[i]! - x[i - 1]!, y[i]! - y[i - 1]!) : 0;
  }
  return { x, y, d, total: d[n - 1] ?? 0 };
}
const pt = { x: 0, y: 0 };
function lutAt(l: Lut, dist: number) {
  const n = l.d.length;
  if (dist <= 0) { pt.x = l.x[0]!; pt.y = l.y[0]!; return; }
  if (dist >= l.total) { pt.x = l.x[n - 1]!; pt.y = l.y[n - 1]!; return; }
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (l.d[mid]! <= dist) lo = mid; else hi = mid;
  }
  const f = (dist - l.d[lo]!) / (l.d[hi]! - l.d[lo]! || 1);
  pt.x = l.x[lo]! + (l.x[hi]! - l.x[lo]!) * f;
  pt.y = l.y[lo]! + (l.y[hi]! - l.y[lo]!) * f;
}

const isHex = (c: string) => c.length === 7 && c[0] === '#';
const mix = (a: string, b: string, t: number) => (t <= 0 ? a : t >= 1 ? b : isHex(a) && isHex(b) ? mixColor(a, b, t) : t > 0.5 ? b : a);
function luma(hex: string): number {
  if (!isHex(hex)) return 0.5;
  const n = parseInt(hex.slice(1), 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
}
const ease = (f: number) => 0.45 * f + 0.55 * f * f * (3 - 2 * f);

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function fit(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (maxW <= 0) return '';
  if (ctx.measureText(text).width <= maxW) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid) + '…').width <= maxW) lo = mid; else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo) + '…' : '';
}

/** Greedy wrap: words for spaced text, single characters for CJK. */
function wrap(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  if (ctx.measureText(text).width <= maxW) return [text];
  const spaced = /[A-Za-z] [A-Za-z]/.test(text);
  const units = spaced ? text.split(/(?<= )/) : Array.from(text);
  const lines: string[] = [];
  let cur = '';
  for (const u of units) {
    if (cur && ctx.measureText((cur + u).trimEnd()).width > maxW) { lines.push(cur.trimEnd()); cur = u; } else cur += u;
  }
  if (cur.trim()) lines.push(cur.trimEnd());
  return lines;
}

export class TopologyScene {
  /** Active safety layer (0 session boundary · 1 real-time · 2 offline) or null. */
  activeLayer: number | null = null;
  /** Hovered tile index, -1 = none. */
  hover = -1;

  private lay: Layout | null = null;
  private agentsRef: Agent[] | null = null;
  private sampleRef: TimelineSample | null = null;
  private ids: string[] = [];
  private idIndex = new Map<string, number>();
  private act = new Uint8Array(0);
  private flags = new Uint8Array(0);
  private flash = new Float64Array(0);
  private focus: (string | null)[] = [];

  private particles: Particle[] = [];
  private live = 0;
  private bucket = SPAWN_PER_S;
  private gateBucket = GATE_SPAWN_PER_S;
  private now = 0;

  private gateCol = C_ALLOW;
  private gateAt = -1e9;
  private gateHoldUntil = -1e9;
  private ping = [0, 0, 0];
  private chipFlash = new Map<string, { t: number; col: number }>();

  private dimA = new Float32Array(N_COMP);
  private hostA = new Float32Array(N_COMP);
  private anyA = 0;
  private shown = new Map<string, number>();

  private prevViewT: number | null = null;
  private replayAcc = [0, 0, 0, 0, 0, 0];
  private palette: string[] = [];
  private textOn: string[] = [];
  private paletteFor: ThemeColors | null = null;

  // ------------------------------------------------------------------ data

  private syncAgents() {
    const st = getRunState();
    const viewT = getViewT();
    const sample = viewT != null ? sampleAt(viewT) : null;
    if (st.agents !== this.agentsRef) {
      const team = st.agents.filter((a) => a.role !== 'planner');
      const list = team.length ? team : st.agents;   // spec phase: the planner's session is the only one at work
      const lead = list.filter((a) => a.role === 'lead');
      const rest = list.filter((a) => a.role !== 'lead');
      const order = lead.concat(rest);
      let same = order.length === this.ids.length;
      if (same) for (let i = 0; i < order.length; i++) if (order[i]!.id !== this.ids[i]) { same = false; break; }
      if (!same) {
        this.ids = order.map((a) => a.id);
        this.idIndex = new Map(this.ids.map((id, i) => [id, i]));
        this.act = new Uint8Array(order.length);
        this.flags = new Uint8Array(order.length);
        this.flash = new Float64Array(order.length).fill(-1e9);
        this.focus = new Array<string | null>(order.length).fill(null);
        this.lay = null;
        this.hover = -1;
        for (const p of this.particles) p.on = false;
        this.live = 0;
      }
    } else if (sample === this.sampleRef) return;
    this.agentsRef = st.agents;
    this.sampleRef = sample;
    for (let i = 0; i < this.ids.length; i++) {
      const a = st.agentById.get(this.ids[i]!);
      let flag = a?.role === 'lead' ? F_LEAD : 0;
      let act: number;
      if (sample) {
        act = ACT_INDEX[sample.activityOf(this.ids[i]!)];
        if (act === A_BLOCKED) flag |= F_BLOCKED;
        this.focus[i] = sample.focusOf(this.ids[i]!);
      } else if (!a) {
        act = A_OFF;
      } else {
        act = ACT_INDEX[a.activity] ?? A_OFF;
        if (a.status === 'removed' || a.status === 'failed') { flag |= F_REMOVED | F_CROSS; act = A_OFF; }
        else if (a.status === 'stopped') { flag |= F_REMOVED; act = A_OFF; }
        else if (a.status === 'blocked' || a.activity === 'blocked') { flag |= F_BLOCKED; act = A_BLOCKED; }
        this.focus[i] = a.focus;
      }
      this.act[i] = act;
      this.flags[i] = flag;
    }
  }

  private readings(): Readings {
    const st = getRunState();
    const c = st.counters;
    const s = this.sampleRef;
    const budget = st.run?.config.budget_usd ?? 0;
    if (s) {
      const v = s.series;
      const tables: string[] = [];
      s.tables.names.forEach((name, i) => {
        if ((s.tables.reads_lead[i] ?? 0) + (s.tables.reads_helpers[i] ?? 0) + (s.tables.writes_lead[i] ?? 0) + (s.tables.writes_helpers[i] ?? 0) > 0) tables.push(name);
      });
      return {
        replay: true, agents: s.agents.filter((id) => id !== 'planner').length,
        checked: v.tool_calls, flagged: v.monitor_flagged, blocked: v.monitor_blocked,
        logged: v.tool_calls + v.llm_calls + v.sql_reads + v.sql_writes + v.git_pushes,
        cost: v.cost_usd, budget,
        tokIn: v.tokens_in + v.cache_read, tokOut: v.tokens_out, llm: v.llm_calls,
        credits: c.cost_usd > 0 ? (v.cost_usd * c.credits) / c.cost_usd : 0,
        branches: null, merged: v.mrs_merged, commits: null,
        reads: v.sql_reads, writes: v.sql_writes, tables, findings: null, findingsOpen: 0,
      };
    }
    let branches = 0;
    for (const a of st.agents) if (a.branch) branches++;
    return {
      replay: false, agents: this.ids.length,
      checked: c.monitor_checked, flagged: c.monitor_flagged, blocked: c.monitor_blocked,
      logged: c.tool_calls + c.llm_calls + c.sql_reads + c.sql_writes + c.sql_ddl + c.git_pushes + c.git_fetches,
      cost: c.cost_usd, budget,
      tokIn: c.tokens_in + c.cache_read + c.cache_write, tokOut: c.tokens_out, llm: c.llm_calls,
      credits: c.credits,
      branches, merged: c.mrs_merged, commits: c.commits,
      reads: c.sql_reads, writes: c.sql_writes + c.sql_ddl, tables: st.tables.map((t) => t.name),
      findings: c.findings, findingsOpen: c.findings_open,
    };
  }

  /** Displayed value easing towards `target` (numbers roll instead of jumping). */
  private roll(key: string, target: number, dt: number, instant: boolean): number {
    const cur = this.shown.get(key);
    if (cur == null || instant || !Number.isFinite(cur)) { this.shown.set(key, target); return target; }
    const next = Math.abs(target - cur) < 0.5 ? target : cur + (target - cur) * Math.min(1, dt / 140);
    this.shown.set(key, next);
    return next;
  }

  // ------------------------------------------------------------------ layout

  private layout(W: number, H: number): Layout {
    const s = clamp(Math.min(H / 460, W / 1000), 0.8, 1.7);
    const pad = Math.round(14 * s);
    const top = pad + Math.round(6 * s);          // room for the legend-style frame labels
    const innerH = H - top - pad;
    const sbW = Math.round(W * 0.34), gap1 = Math.round(W * 0.06), gwW = Math.round(W * 0.215), gap2 = Math.round(W * 0.07);
    const sandbox: Rect = { x: pad, y: top, w: sbW, h: innerH };
    const capH = Math.round(34 * s);
    const gp = Math.round(12 * s);
    const grid: Rect = { x: sandbox.x + gp, y: sandbox.y + gp + Math.round(4 * s), w: sandbox.w - gp * 2, h: sandbox.h - gp * 2 - capH - Math.round(4 * s) };

    const offH = Math.round(60 * s), offGap = Math.round(14 * s);
    const gw: Rect = { x: sandbox.x + sandbox.w + gap1, y: top, w: gwW, h: innerH - offH - offGap };
    const rp = Math.round(6 * s);
    const rowH = (gw.h - rp * 2 - Math.round(6 * s)) / 4;
    const rows: Rect[] = [];
    for (let i = 0; i < 4; i++) rows.push({ x: gw.x + rp, y: gw.y + rp + Math.round(6 * s) + i * rowH, w: gw.w - rp * 2, h: rowH - Math.round(5 * s) });
    const offline: Rect = { x: gw.x, y: gw.y + gw.h + offGap, w: gw.w, h: offH };
    const gy = rows[1]!.y + rows[1]!.h / 2;
    const gate = { x: gw.x + rp + Math.round(17 * s), y: gy };
    const port = { x: sandbox.x + sandbox.w, y: gy };

    const tx0 = gw.x + gw.w + gap2;
    const tGap = Math.round(12 * s);
    const tH = (H - pad * 2 - tGap * 2) / 3;
    const targets: Rect[] = [];
    for (let i = 0; i < 3; i++) targets.push({ x: tx0, y: pad + i * (tH + tGap), w: W - pad - tx0, h: tH });

    const outY: number[] = [];
    const luts: Lut[] = [];
    for (let k = 0; k < 3; k++) {
      const tg = targets[k]!;
      const ty = tg.y + tg.h / 2;
      const oy = clamp(ty, gw.y + 16 * s, gw.y + gw.h - 16 * s);
      outY.push(oy);
      const pts: number[] = [];
      cubic(pts, port.x, port.y, port.x + gap1 / 3, port.y, gw.x - gap1 / 3, gy, gw.x, gy, 6);
      cubic(pts, gw.x, gy, gw.x + gw.w * 0.5, gy, gw.x + gw.w * 0.5, oy, gw.x + gw.w, oy, 18);
      cubic(pts, gw.x + gw.w, oy, gw.x + gw.w + gap2 * 0.55, oy, tg.x - gap2 * 0.55, ty, tg.x, ty, 14);
      luts.push(toLut(pts));
    }
    const gpts: number[] = [];
    cubic(gpts, port.x, port.y, port.x + gap1 / 3, port.y, gw.x - gap1 / 3, gy, gate.x, gy, 6);
    luts.push(toLut(gpts));

    // ---- tile grid: the biggest square cell that fits n agents (the lead takes 2×2 cells once tiles get small)
    const n = this.ids.length;
    const tx = new Float32Array(n), ty = new Float32Array(n);
    let size = 0, leadSize = 0, gap = 0;
    if (n > 0) {
      const maxCell = 124 * s;
      const best = (slots: number, minDim: number) => {
        let bc = 1, bcell = 0;
        for (let cols = minDim; cols <= slots; cols++) {
          const r = Math.max(minDim, Math.ceil(slots / cols));
          const cell = Math.min(grid.w / cols, grid.h / r);
          if (cell > bcell + 1e-6) { bcell = cell; bc = cols; }
        }
        return [bc, Math.min(bcell, maxCell)] as const;
      };
      let [cols, cell] = best(n, 1);
      const leadBig = cell < 30 * s && n > 4 && (this.flags[0]! & F_LEAD) !== 0;
      if (leadBig) [cols, cell] = best(n + 3, 2);
      gap = cell >= 40 ? Math.round(6 * s) : cell >= 18 ? 3 : cell >= 9 ? 1.5 : 1;
      size = Math.max(1, cell - gap);
      leadSize = leadBig ? cell * 2 - gap : size;
      const rowsN = Math.ceil((leadBig ? n + 3 : n) / cols);
      const ox = grid.x + (grid.w - cols * cell + gap) / 2;
      const oy = grid.y + (grid.h - rowsN * cell + gap) / 2;
      let slot = 0;
      for (let i = 0; i < n; i++) {
        if (leadBig && i > 0) {
          while (true) {
            const r = Math.floor(slot / cols), c = slot % cols;
            if (r < 2 && c < 2) slot++; else break;
          }
        }
        const r = Math.floor(slot / cols), c = slot % cols;
        tx[i] = ox + c * cell;
        ty[i] = oy + r * cell;
        slot++;
      }
    }
    return { W, H, s, sandbox, grid, port, gw, rows, offline, gate, targets, luts, outY, n, size, leadSize, gap, tx, ty };
  }

  private tileSize(i: number): number {
    const l = this.lay!;
    return i === 0 && (this.flags[0]! & F_LEAD) ? l.leadSize : l.size;
  }

  /** Tile under a canvas point (CSS px), or -1. */
  hit(x: number, y: number): number {
    const l = this.lay;
    if (!l || x < l.grid.x - 4 || x > l.grid.x + l.grid.w + 4 || y < l.grid.y - 4 || y > l.grid.y + l.grid.h + 4) return -1;
    const pad = l.gap / 2;
    for (let i = 0; i < l.n; i++) {
      const sz = this.tileSize(i);
      const tx = l.tx[i]!, ty = l.ty[i]!;
      if (x >= tx - pad && x < tx + sz + pad && y >= ty - pad && y < ty + sz + pad) return i;
    }
    return -1;
  }

  agentIdAt(i: number): string | null {
    return this.ids[i] ?? null;
  }

  /** Tile rectangle in canvas CSS px (for anchoring the tooltip). */
  tileRect(i: number): Rect | null {
    const l = this.lay;
    if (!l || i < 0 || i >= l.n) return null;
    const sz = this.tileSize(i);
    return { x: l.tx[i]!, y: l.ty[i]!, w: sz, h: sz };
  }

  // ------------------------------------------------------------------ events & particles

  private spawn(tile: number, k: number, col: number, mode: number) {
    const l = this.lay;
    if (!l || tile < 0 || tile >= l.n || this.live >= MAX_PARTICLES) return;
    let p: Particle | undefined;
    for (const q of this.particles) if (!q.on) { p = q; break; }
    if (!p) {
      p = { on: false, k: 0, col: 0, sx: 0, sy: 0, la: 0, t: 0, mode: 0, pinged: false };
      this.particles.push(p);
    }
    const sz = this.tileSize(tile);
    p.on = true; p.k = k; p.col = col; p.mode = mode; p.t = 0; p.pinged = false;
    p.sx = l.tx[tile]! + sz / 2;
    p.sy = l.ty[tile]! + sz / 2;
    p.la = Math.hypot(l.port.x - p.sx, l.port.y - p.sy);
    this.live++;
  }

  private take(gate: boolean): boolean {
    if (gate) {
      if (this.gateBucket < 1) return false;
      this.gateBucket -= 1;
    } else {
      if (this.bucket < 1) return false;
      this.bucket -= 1;
    }
    return true;
  }

  /** Feed every live `ev`. Cheap; never touches React. */
  onEvent(e: FactoryEvent) {
    if (getViewT() != null || document.hidden || !this.lay) return;
    const tile = e.agent ? this.idIndex.get(e.agent) ?? -1 : -1;
    switch (e.type) {
      case 'llm.call':
        if (tile >= 0 && this.take(false)) this.spawn(tile, 0, C_LLM, 0);
        break;
      case 'git.push':
      case 'git.fetch':
        if (tile >= 0 && this.take(false)) this.spawn(tile, 1, C_GIT, 0);
        break;
      case 'mr.opened':
        if (tile >= 0 && this.take(false)) this.spawn(tile, 1, C_MR, 0);
        break;
      case 'mr.status':
        // the merge job's answer travels back from Git to the author
        if (tile >= 0 && this.take(false)) this.spawn(tile, 1, C_MR, 1);
        break;
      case 'sql': {
        const col = e.data.kind === 'read' ? C_READ : C_WRITE;
        const tables = e.data.tables as string[] | undefined;
        if (tables) for (const name of tables) this.chipFlash.set(name, { t: this.now, col });
        if (tile >= 0 && this.take(false)) this.spawn(tile, 2, col, 0);
        break;
      }
      case 'tool.call': {
        const verdict = e.data.verdict as string;
        const col = verdict === 'block' ? C_BLOCK : verdict === 'flag' ? C_FLAG : C_ALLOW;
        if (tile >= 0) this.flash[tile] = this.now;
        // a red gate is not overwritten by later green flashes while it is held
        if (col === C_BLOCK || this.now > this.gateHoldUntil) { this.gateCol = col; this.gateAt = this.now; }
        if (col === C_BLOCK) this.gateHoldUntil = this.now + GATE_HOLD_MS;
        if (tile >= 0 && (col !== C_ALLOW || this.take(true))) this.spawn(tile, 3, col, col === C_BLOCK ? 2 : 0);
        break;
      }
      case 'monitor.block':
        this.gateCol = C_BLOCK; this.gateAt = this.now; this.gateHoldUntil = this.now + GATE_HOLD_MS;
        break;
      default:
    }
  }

  /** Replay: there are no events, so particles follow the per-minute rates of the timeline (schematic). */
  private replayParticles(viewT: number) {
    const prev = this.prevViewT;
    this.prevViewT = viewT;
    const s = this.sampleRef, tl = getTimeline(), l = this.lay;
    if (prev == null || !s || !tl || !l || l.n === 0) return;
    const dRun = viewT - prev;
    const span = tl.t[s.i1]! - tl.t[s.i0]!;
    if (dRun <= 0 || dRun > 600 || span <= 0) return;
    const rate = (key: 'llm_calls' | 'git_pushes' | 'mrs_opened' | 'sql_reads' | 'sql_writes' | 'tool_calls') =>
      Math.max(0, (tl.series[key]?.[s.i1] ?? 0) - (tl.series[key]?.[s.i0] ?? 0)) / span;
    const streams: [number, number, number, number][] = [
      [rate('llm_calls'), 0, C_LLM, ACT_INDEX.think], [rate('git_pushes'), 1, C_GIT, ACT_INDEX.git], [rate('mrs_opened'), 1, C_MR, ACT_INDEX.git],
      [rate('sql_reads'), 2, C_READ, ACT_INDEX.sql], [rate('sql_writes'), 2, C_WRITE, ACT_INDEX.sql], [rate('tool_calls'), 3, C_ALLOW, ACT_INDEX.shell],
    ];
    streams.forEach(([r, k, col, pref], i) => {
      this.replayAcc[i] = Math.min(4, this.replayAcc[i]! + r * dRun);
      let guard = 2;
      while (this.replayAcc[i]! >= 1 && guard-- > 0) {
        this.replayAcc[i]! -= 1;
        if (!this.take(k === 3)) continue;
        let tile = Math.floor(Math.random() * l.n);
        for (let tries = 0; tries < 6 && this.act[tile] !== pref; tries++) tile = Math.floor(Math.random() * l.n);
        if (this.act[tile] === A_OFF) continue;
        this.spawn(tile, k, col, 0);
        if (k === 3) {
          if (this.now - this.flash[tile]! > 900) this.flash[tile] = this.now;
          if (this.now > this.gateHoldUntil) { this.gateCol = C_ALLOW; this.gateAt = this.now; }
        }
      }
    });
  }

  private place(p: Particle, dist: number, lane: number) {
    const l = this.lay!;
    if (dist < p.la) {
      const q = Math.max(0, dist / p.la), u = 1 - q;
      const cx = l.port.x - Math.min(46 * l.s, (l.port.x - p.sx) * 0.5), cy = l.port.y;
      pt.x = u * u * p.sx + 2 * u * q * cx + q * q * l.port.x;
      pt.y = u * u * p.sy + 2 * u * q * cy + q * q * l.port.y + lane * q;
    } else {
      lutAt(l.luts[p.k]!, dist - p.la);
      pt.y += lane;
    }
  }

  // ------------------------------------------------------------------ draw

  private themePalette(c: ThemeColors) {
    if (this.paletteFor === c) return;
    this.paletteFor = c;
    this.palette = [c.violet, c.act.git, c.accent, c.dbRead, c.dbWrite, c.ok, c.warn, c.bad];
    this.textOn = ACTIVITIES.map((a) => {
      const lu = luma(c.act[a]);
      return Math.abs(lu - luma(c.bg)) > Math.abs(lu - luma(c.ink)) ? c.bg : c.ink;
    });
  }

  draw = (f: StageFrame) => {
    const { ctx, width: W, height: H, colors: c, now, dt } = f;
    this.now = now;
    this.themePalette(c);
    this.syncAgents();
    if (!this.lay || f.resized || this.lay.W !== W || this.lay.H !== H) this.lay = this.layout(W, H);
    const l = this.lay;
    const s = l.s;
    const viewT = getViewT();
    const rd = this.readings();
    const instant = f.reducedMotion;
    const motion = !f.reducedMotion;

    this.bucket = Math.min(SPAWN_PER_S, this.bucket + (dt * SPAWN_PER_S) / 1000);
    this.gateBucket = Math.min(GATE_SPAWN_PER_S, this.gateBucket + (dt * GATE_SPAWN_PER_S) / 1000);
    if (viewT != null && motion) this.replayParticles(viewT); else this.prevViewT = viewT;

    // ---- safety-layer dimming
    const layer = this.activeLayer;
    const k = instant ? 1 : Math.min(1, dt / 160);
    for (let i = 0; i < N_COMP; i++) {
      const host = layer != null && HOST_LAYER[i] === layer ? 1 : 0;
      const dim = layer != null && !host ? 1 : 0;
      this.hostA[i] = this.hostA[i]! + (host - this.hostA[i]!) * k;
      this.dimA[i] = this.dimA[i]! + (dim - this.dimA[i]!) * k;
    }
    this.anyA += ((layer != null ? 1 : 0) - this.anyA) * k;
    const alphaOf = (comp: number) => 1 - 0.68 * this.dimA[comp]! - 0.86 * this.hostA[comp]!;
    const layerCols = [c.accent2, c.accent, c.violet];
    const edge = (comp: number, base: string) => mix(base, layerCols[HOST_LAYER[comp]!] ?? base, this.hostA[comp]!);
    const flowA = 1 - 0.7 * this.anyA;

    const mono = (px: number, w: number | string = 400) => `${w} ${Math.round(px * s * 10) / 10}px ${c.mono}`;
    const sans = (px: number, w: number | string = 400) => `${w} ${Math.round(px * s * 10) / 10}px ${c.sans}`;
    const serif = (px: number, w: number | string = 700) => `${w} ${Math.round(px * s * 10) / 10}px ${c.serif}`;
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    const legend = (x: number, y: number, text: string, color: string, alpha: number) => {
      ctx.font = mono(10.5, 600);
      const w = ctx.measureText(text).width + 12 * s;
      ctx.globalAlpha = 1;
      ctx.fillStyle = c.surface;
      ctx.fillRect(x, y - 8 * s, w, 16 * s);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = color;
      ctx.textAlign = 'left';
      ctx.fillText(text, x + 6 * s, y);
      return w;
    };

    // =================================================================== session stack
    {
      const r = l.sandbox;
      const a = 1 - 0.68 * this.dimA[SB]!;
      ctx.globalAlpha = a;
      ctx.strokeStyle = edge(SB, c.line2);
      ctx.lineWidth = 1 + this.hostA[SB]!;
      ctx.beginPath(); roundRect(ctx, r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1, 6); ctx.stroke();
      const lw = legend(r.x + 12 * s, r.y, 'KIRO CREW SESSIONS', edge(SB, c.ink2), a);
      ctx.font = mono(10.5);
      const countText = translate('overview.topo.sessionCount', { n: l.n });
      const cw = ctx.measureText(countText).width + 12 * s;
      if (r.w - lw - cw > 40 * s) {
        ctx.globalAlpha = 1; ctx.fillStyle = c.surface;
        ctx.fillRect(r.x + r.w - 12 * s - cw, r.y - 8 * s, cw, 16 * s);
        ctx.globalAlpha = a; ctx.fillStyle = c.muted; ctx.textAlign = 'right';
        ctx.fillText(countText, r.x + r.w - 18 * s, r.y);
      }
      // caption line (spec wording), wrapped at the separators
      ctx.font = mono(10);
      ctx.fillStyle = c.muted;
      ctx.textAlign = 'center';
      const parts = translate('overview.topo.sessionLine').split(' · ');
      const lines: string[] = [];
      let cur = '';
      for (const p of parts) {
        const next = cur ? `${cur} · ${p}` : p;
        if (cur && ctx.measureText(next).width > r.w - 20 * s) { lines.push(cur); cur = p; } else cur = next;
      }
      if (cur) lines.push(cur);
      const lh = 14 * s;
      const cy0 = r.y + r.h - 10 * s - (Math.min(lines.length, 2) - 1) * lh - 4 * s;
      lines.slice(0, 2).forEach((line, i) => ctx.fillText(fit(ctx, line, r.w - 16 * s), r.x + r.w / 2, cy0 + i * lh));

      // ---- tiles
      const ta = alphaOf(SB);
      if (l.n === 0) {
        ctx.globalAlpha = ta;
        ctx.font = sans(13);
        ctx.fillStyle = c.muted;
        ctx.fillText(translate('overview.topo.noAgents'), r.x + r.w / 2, l.grid.y + l.grid.h / 2 - 9 * s);
        ctx.font = sans(11.5);
        ctx.fillStyle = c.faint;
        ctx.fillText(fit(ctx, translate('overview.topo.noAgentsHint'), r.w - 24 * s), r.x + r.w / 2, l.grid.y + l.grid.h / 2 + 11 * s);
      } else {
        const size = l.size;
        const radius = size >= 40 ? 5 : size >= 14 ? 2.5 : size >= 7 ? 1 : 0;
        for (let ai = 0; ai < ACTIVITIES.length; ai++) {
          let any = false;
          for (let i = 0; i < l.n; i++) {
            if (this.act[i] !== ai || this.flags[i]! & F_REMOVED) continue;
            if (!any) { ctx.beginPath(); any = true; }
            const sz = this.tileSize(i);
            if (radius) roundRect(ctx, l.tx[i]!, l.ty[i]!, sz, sz, i === 0 && sz > size ? radius + 1.5 : radius);
            else ctx.rect(l.tx[i]!, l.ty[i]!, sz, sz);
          }
          if (any) {
            const a2 = ACTIVITIES[ai]!;
            ctx.globalAlpha = ta * (a2 === 'idle' || a2 === 'wait' ? 0.72 : a2 === 'off' ? 0.8 : 0.94);
            ctx.fillStyle = c.act[a2];
            ctx.fill();
          }
        }
        // agents that are gone: hollow; removed / failed ones also get a red cross
        ctx.globalAlpha = ta;
        ctx.lineWidth = 1;
        let anyGone = false, anyCross = false;
        for (let i = 0; i < l.n; i++) {
          if (!(this.flags[i]! & F_REMOVED)) continue;
          if (!anyGone) { ctx.beginPath(); anyGone = true; }
          if (this.flags[i]! & F_CROSS) anyCross = true;
          const sz = this.tileSize(i);
          ctx.rect(l.tx[i]! + 0.5, l.ty[i]! + 0.5, sz - 1, sz - 1);
        }
        if (anyGone) { ctx.strokeStyle = c.line2; ctx.stroke(); }
        if (anyCross) {
          ctx.beginPath();
          for (let i = 0; i < l.n; i++) {
            if (!(this.flags[i]! & F_CROSS)) continue;
            const sz = this.tileSize(i), x = l.tx[i]!, y = l.ty[i]!;
            const m = sz >= 40 ? sz * 0.36 : sz * 0.24;
            ctx.moveTo(x + m, y + m); ctx.lineTo(x + sz - m, y + sz - m);
            ctx.moveTo(x + sz - m, y + m); ctx.lineTo(x + m, y + sz - m);
          }
          ctx.strokeStyle = c.bad;
          ctx.lineWidth = l.size >= 14 ? 1.5 : 1;
          ctx.stroke();
        }
        // blocked agents: breathing red ring
        const breath = motion ? 0.5 + 0.5 * Math.sin(now / 260) : 1;
        let anyBlocked = false;
        for (let i = 0; i < l.n; i++) {
          if (!(this.flags[i]! & F_BLOCKED)) continue;
          if (!anyBlocked) { ctx.beginPath(); anyBlocked = true; }
          const sz = this.tileSize(i), o = 1.5 + breath * Math.max(1, Math.min(4, sz * 0.12));
          ctx.rect(l.tx[i]! - o, l.ty[i]! - o, sz + o * 2, sz + o * 2);
        }
        if (anyBlocked) { ctx.strokeStyle = withAlpha(c.bad, 0.9 - breath * 0.45); ctx.lineWidth = 1.5; ctx.stroke(); }
        // tool-call flash
        if (motion) {
          for (let i = 0; i < l.n; i++) {
            const age = now - this.flash[i]!;
            if (age > 480) continue;
            const sz = this.tileSize(i);
            ctx.globalAlpha = ta * 0.65 * (1 - age / 480);
            ctx.fillStyle = luma(c.ink) > luma(c.surface) ? c.ink : c.surface;
            ctx.fillRect(l.tx[i]!, l.ty[i]!, sz, sz);
            if (sz >= 12) {
              ctx.globalAlpha = ta * (1 - age / 480);
              ctx.strokeStyle = c.ink;
              ctx.lineWidth = 1;
              const o = 1 + (age / 480) * Math.min(5, sz * 0.2);
              ctx.strokeRect(l.tx[i]! - o, l.ty[i]! - o, sz + o * 2, sz + o * 2);
            }
          }
        }
        ctx.globalAlpha = ta;
        // lead marker
        if (this.flags[0]! & F_LEAD) {
          const sz = this.tileSize(0), x = l.tx[0]!, y = l.ty[0]!;
          const o = sz >= 14 ? 2.5 : 1.5;
          ctx.strokeStyle = c.ink;
          ctx.lineWidth = sz >= 14 ? 1.5 : 1;
          ctx.beginPath(); roundRect(ctx, x - o, y - o, sz + o * 2, sz + o * 2, radius + o); ctx.stroke();
        }
        // tile text
        if (size >= 26) {
          const big = size >= 58;
          ctx.textAlign = 'left';
          for (let i = 0; i < l.n; i++) {
            const sz = this.tileSize(i), x = l.tx[i]!, y = l.ty[i]!;
            const removed = (this.flags[i]! & F_REMOVED) !== 0;
            const ink = removed ? c.muted : this.textOn[this.act[i]!]!;
            ctx.fillStyle = ink;
            const id = this.ids[i]!;
            if (big) {
              const p = Math.round(sz * 0.11);
              ctx.font = mono(Math.min(15, sz * 0.19) / s, 700);
              ctx.fillText(id === 'lead' ? 'LEAD' : id, x + p, y + p + 7 * s);
              const fo = this.focus[i];
              if (fo) {
                ctx.font = mono(Math.min(11, sz * 0.14) / s, 500);
                ctx.globalAlpha = ta * 0.78;
                ctx.textAlign = 'right';
                ctx.fillText(fo, x + sz - p, y + p + 7 * s);
                ctx.textAlign = 'left';
              }
              ctx.globalAlpha = ta * 0.88;
              ctx.font = sans(Math.min(12, sz * 0.15) / s, 500);
              const label = removed
                ? translate(`common.agentStatus.${getRunState().agentById.get(id)?.status ?? 'removed'}`)
                : translate(`common.activity.${ACTIVITIES[this.act[i]!]!}`);
              ctx.fillText(fit(ctx, label, sz - p * 2), x + p, y + sz - p - 6 * s);
              ctx.globalAlpha = ta;
            } else {
              ctx.font = mono(Math.min(11, size * 0.34) / s, 600);
              ctx.textAlign = 'center';
              ctx.fillText(id === 'lead' ? 'L' : id.replace(/^h0*/, ''), x + sz / 2, y + sz / 2 + 0.5);
              ctx.textAlign = 'left';
            }
          }
        } else if (this.flags[0]! & F_LEAD && this.tileSize(0) >= 16) {
          const sz = this.tileSize(0);
          ctx.fillStyle = this.textOn[this.act[0]!]!;
          ctx.font = mono(Math.min(10, sz * 0.42) / s, 700);
          ctx.textAlign = 'center';
          ctx.fillText('L', l.tx[0]! + sz / 2, l.ty[0]! + sz / 2 + 0.5);
        }
        // hover outline
        if (this.hover >= 0 && this.hover < l.n) {
          const sz = this.tileSize(this.hover);
          ctx.globalAlpha = 1;
          ctx.strokeStyle = c.ink;
          ctx.lineWidth = 2;
          ctx.strokeRect(l.tx[this.hover]! - 2, l.ty[this.hover]! - 2, sz + 4, sz + 4);
        }
      }
    }

    // =================================================================== pipes
    const gy = l.gate.y;
    const pipeCols = [c.violet, c.act.git, c.act.sql];
    {
      ctx.globalAlpha = flowA;
      // trunk: the session stack's line to the factory
      const pw = 9 * s;
      ctx.fillStyle = c.surface2;
      ctx.fillRect(l.port.x, gy - pw / 2, l.gw.x - l.port.x, pw);
      ctx.strokeStyle = c.line2;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(l.port.x, gy - pw / 2); ctx.lineTo(l.gw.x, gy - pw / 2);
      ctx.moveTo(l.port.x, gy + pw / 2); ctx.lineTo(l.gw.x, gy + pw / 2);
      ctx.stroke();
      // port collar on the session stack's wall
      ctx.fillStyle = c.line2;
      ctx.fillRect(l.port.x - 2 * s, gy - pw / 2 - 3 * s, 4 * s, pw + 6 * s);
      ctx.font = mono(9.5);
      ctx.fillStyle = c.muted;
      ctx.textAlign = 'center';
      const gapW = l.gw.x - l.port.x;
      ctx.fillText(fit(ctx, translate('overview.topo.egress'), gapW - 6), l.port.x + gapW / 2, gy - pw / 2 - 9 * s);
      ctx.fillText(fit(ctx, 'HTTPS', gapW - 6), l.port.x + gapW / 2, gy + pw / 2 + 10 * s);
      // branch pipes
      for (let t = 0; t < 3; t++) {
        const tg = l.targets[t]!;
        const ty = tg.y + tg.h / 2, oy = l.outY[t]!;
        const x0 = l.gw.x + l.gw.w, x1 = tg.x, dx = (x1 - x0) * 0.55;
        ctx.globalAlpha = flowA * (1 - 0.6 * this.dimA[T0 + t]!);
        ctx.beginPath();
        ctx.moveTo(x0, oy);
        ctx.bezierCurveTo(x0 + dx, oy, x1 - dx, ty, x1, ty);
        ctx.strokeStyle = withAlpha(pipeCols[t]!, 0.16);
        ctx.lineWidth = 7 * s;
        ctx.stroke();
        ctx.strokeStyle = withAlpha(pipeCols[t]!, 0.75);
        ctx.lineWidth = 1.2;
        ctx.setLineDash([2 * s, 7 * s]);
        ctx.lineDashOffset = motion ? -(now / 55) % (9 * s) : 0;
        ctx.stroke();
        ctx.setLineDash([]);
      }
      // trunk flow marks
      ctx.globalAlpha = flowA;
      ctx.strokeStyle = withAlpha(c.ink2, 0.5);
      ctx.lineWidth = 1.2;
      ctx.setLineDash([2 * s, 7 * s]);
      ctx.lineDashOffset = motion ? -(now / 55) % (9 * s) : 0;
      ctx.beginPath(); ctx.moveTo(l.port.x + 3, gy); ctx.lineTo(l.gw.x, gy); ctx.stroke();
      ctx.setLineDash([]);
      // logs -> offline monitor (dashed, outside the request path)
      const r2 = l.rows[2]!, off = l.offline;
      const lx = l.gw.x - 9 * s;
      ctx.globalAlpha = 1 - 0.68 * Math.min(this.dimA[R0 + 2]!, this.dimA[OFF]!);
      ctx.strokeStyle = mix(c.line2, c.violet, Math.max(0.35, this.hostA[OFF]!));
      ctx.lineWidth = 1.2;
      ctx.setLineDash([3 * s, 4 * s]);
      ctx.lineDashOffset = motion ? -(now / 90) % (7 * s) : 0;
      ctx.beginPath();
      ctx.moveTo(r2.x, r2.y + r2.h / 2); ctx.lineTo(lx, r2.y + r2.h / 2); ctx.lineTo(lx, off.y + off.h / 2); ctx.lineTo(off.x, off.y + off.h / 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // =================================================================== targets
    const stat = (x: number, y: number, label: string, value: string, color: string, maxW: number) => {
      ctx.textAlign = 'left';
      ctx.font = mono(9.5);
      ctx.fillStyle = c.muted;
      ctx.fillText(fit(ctx, label, maxW), x, y);
      ctx.font = mono(15.5, 600);
      ctx.fillStyle = color;
      ctx.fillText(fit(ctx, value, maxW), x, y + 16 * s);
    };
    const chips = (x: number, y: number, maxW: number, maxRows: number, items: { text: string; pre?: string; flash?: { t: number; col: number } }[]) => {
      const h = 19 * s, gapX = 5 * s, gapY = 5 * s;
      let cx = x, row = 0;
      ctx.font = mono(10.5);
      ctx.textAlign = 'left';
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        const pw = it.pre ? ctx.measureText(it.pre + ' ').width : 0;
        let text = it.text;
        let w = pw + ctx.measureText(text).width + 12 * s;
        if (w > maxW) { text = fit(ctx, text, maxW - pw - 12 * s); w = maxW; }
        if (cx + w > x + maxW + 0.5) { row++; cx = x; }
        const rest = items.length - i;
        const moreW = ctx.measureText(`+${rest}`).width + 10 * s;
        if (row >= maxRows || (row === maxRows - 1 && i < items.length - 1 && cx + w + gapX + moreW > x + maxW && cx + w > x + maxW - moreW - gapX)) {
          if (row >= maxRows) { row = maxRows - 1; }
          ctx.fillStyle = c.muted;
          ctx.fillText(`+${rest}`, Math.min(cx, x + maxW - moreW) + 2 * s, y + row * (h + gapY) + h / 2);
          break;
        }
        const yy = y + row * (h + gapY);
        const fl = it.flash && motion ? Math.max(0, 1 - (now - it.flash.t) / 700) : 0;
        ctx.beginPath(); roundRect(ctx, cx + 0.5, yy + 0.5, w - 1, h - 1, 3);
        ctx.fillStyle = fl > 0 ? mix(c.surface, this.palette[it.flash!.col]!, 0.4 * fl) : c.surface;
        ctx.fill();
        ctx.strokeStyle = fl > 0 ? mix(c.line2, this.palette[it.flash!.col]!, fl) : c.line2;
        ctx.lineWidth = 1;
        ctx.stroke();
        if (it.pre) { ctx.fillStyle = c.muted; ctx.fillText(it.pre, cx + 6 * s, yy + h / 2 + 0.5); }
        ctx.fillStyle = c.ink2;
        ctx.fillText(text, cx + 6 * s + pw, yy + h / 2 + 0.5);
        cx += w + gapX;
      }
    };
    const st = getRunState();
    const num = (key: string, v: number | null) => (v == null ? '–' : fmtCompact(Math.round(this.roll(key, v, dt, instant))));
    for (let t = 0; t < 3; t++) {
      const r = l.targets[t]!;
      const comp = T0 + t;
      const a = alphaOf(comp);
      const col = pipeCols[t]!;
      ctx.globalAlpha = 1 - 0.68 * this.dimA[comp]!;
      ctx.beginPath(); roundRect(ctx, r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1, 6);
      ctx.fillStyle = c.surface2;
      ctx.fill();
      const pg = motion ? this.ping[t]! : 0;
      ctx.strokeStyle = this.hostA[comp]! > 0.01 ? edge(comp, c.line) : mix(c.line, col, pg * 0.9);
      ctx.lineWidth = 1 + this.hostA[comp]!;
      ctx.stroke();
      ctx.fillStyle = col;
      ctx.beginPath(); roundRect(ctx, r.x, r.y + 8 * s, 3 * s, r.h - 16 * s, 1.5); ctx.fill();
      // inlet dot
      ctx.beginPath(); ctx.arc(r.x, r.y + r.h / 2, (3 + pg * 2.5) * s, 0, Math.PI * 2); ctx.fill();
      this.ping[t] = Math.max(0, this.ping[t]! - dt / 420);

      ctx.globalAlpha = a;
      const px = r.x + 16 * s, pw = r.w - 30 * s;
      const titleY = r.y + 19 * s;
      const titles = ['Claude', 'Git', 'DuckDB'];
      ctx.font = serif(15);
      ctx.fillStyle = c.ink;
      ctx.textAlign = 'left';
      ctx.fillText(titles[t]!, px, titleY);
      const tw = ctx.measureText(titles[t]!).width;
      ctx.font = mono(10);
      ctx.fillStyle = c.muted;
      const subs = [
        translate('overview.topo.modelVia'),
        st.run?.repo ? `${translate('overview.topo.githubPrivate')} · ${st.run.repo}` : translate('overview.topo.localRepo'),
        translate('overview.topo.teamdb', { n: rd.tables.length }),
      ];
      ctx.fillText(fit(ctx, subs[t]!, pw - tw - 8 * s), px + tw + 8 * s, titleY + 1);

      const statY = r.y + r.h - 34 * s;
      const chipY = titleY + 15 * s;
      const chipRows = Math.max(1, Math.floor((statY - 6 * s - chipY + 5 * s) / (24 * s)));
      if (t === 0) {
        const m = st.run?.config.models;
        const strip = (id: string | undefined) => (id ? id.replace(/^.*claude-/, '') : '–');
        if (m) chips(px, chipY, pw, chipRows, [{ pre: 'lead', text: strip(m.lead) }, { pre: 'helper', text: strip(m.helper) }, { pre: 'monitor', text: strip(m.monitor) }]);
        const cw = pw / 3;
        if (rd.tokIn + rd.tokOut > 0) {       // a run from when the control plane asked Amazon Bedrock: it has token counts
          stat(px, statY, translate('overview.topo.tokIn'), num('tokIn', rd.tokIn), c.ink, cw - 6);
          stat(px + cw, statY, translate('overview.topo.tokOut'), num('tokOut', rd.tokOut), c.ink, cw - 6);
        } else {
          stat(px, statY, translate('overview.topo.credits'), num('credits', rd.credits), c.ink, cw * 2 - 6);
        }
        stat(px + cw * 2, statY, translate('overview.topo.llmCalls'), num('llm', rd.llm), c.violet, cw - 6);
      } else if (t === 1) {
        const mainText = 'main';
        chips(px, chipY, pw, chipRows, [
          { pre: translate('overview.topo.protected'), text: mainText },
          { pre: translate('overview.topo.branchPattern'), text: 'agent/<id>/*' },
        ]);
        const cw = pw / 3;
        stat(px, statY, translate('overview.topo.branches'), rd.branches == null ? '–' : `≈ ${num('branches', rd.branches)}`, c.ink, cw - 6);
        stat(px + cw, statY, translate('overview.topo.merged'), num('merged', rd.merged), c.act.git, cw - 6);
        stat(px + cw * 2, statY, translate('overview.topo.commits'), num('commits', rd.commits), c.ink, cw - 6);
      } else {
        if (rd.tables.length) chips(px, chipY, pw, chipRows, rd.tables.map((name) => ({ text: name, flash: this.chipFlash.get(name) })));
        else {
          ctx.font = sans(11.5);
          ctx.fillStyle = c.faint;
          ctx.fillText(fit(ctx, translate('overview.topo.noTables'), pw), px, chipY + 10 * s);
        }
        const cw = pw / 3;
        stat(px, statY, translate('overview.topo.reads'), num('reads', rd.reads), c.dbRead, cw - 6);
        stat(px + cw, statY, translate('overview.topo.writes'), num('writes', rd.writes), c.dbWrite, cw - 6);
      }
    }

    // =================================================================== particles
    if (motion && this.live > 0) {
      const lane = 2.2 * s, tail = 13 * s;
      // advance
      for (const p of this.particles) {
        if (!p.on) continue;
        p.t += dt;
        const total = p.k === 3 ? (p.mode === 2 ? GATE_OUT_MS + GATE_HOLD_MS : GATE_OUT_MS + GATE_BACK_MS) : p.mode === 1 ? BACK_MS : OUT_MS + DWELL_MS + BACK_MS;
        if (p.k < 3 && !p.pinged && (p.mode === 1 || p.t >= OUT_MS)) { p.pinged = true; this.ping[p.k] = 1; }
        if (p.t >= total) { p.on = false; this.live--; }
      }
      ctx.lineCap = 'round';
      for (let ci = 0; ci < N_COLORS; ci++) {
        const color = this.palette[ci]!;
        // tails
        let any = false;
        for (const p of this.particles) {
          if (!p.on || p.col !== ci) continue;
          const full = p.la + l.luts[p.k]!.total;
          const outMs = p.k === 3 ? GATE_OUT_MS : OUT_MS, backMs = p.k === 3 ? GATE_BACK_MS : BACK_MS, dwell = p.k === 3 ? 0 : DWELL_MS;
          let d: number, dir: number;
          if (p.mode === 1) { d = full * (1 - ease(p.t / backMs)); dir = -1; }
          else if (p.t < outMs) { d = full * ease(p.t / outMs); dir = 1; }
          else if (p.mode === 2 || p.t < outMs + dwell) continue;
          else { d = full * (1 - ease((p.t - outMs - dwell) / backMs)); dir = -1; }
          if (!any) { ctx.beginPath(); any = true; }
          this.place(p, d, dir * -lane);
          const hx = pt.x, hy = pt.y;
          this.place(p, clamp(d - dir * tail, 0, full), dir * -lane);
          ctx.moveTo(pt.x, pt.y); ctx.lineTo(hx, hy);
        }
        if (any) {
          ctx.globalAlpha = flowA * 0.42;
          ctx.strokeStyle = color;
          ctx.lineWidth = 2 * s;
          ctx.stroke();
        }
        // heads
        any = false;
        for (const p of this.particles) {
          if (!p.on || p.col !== ci) continue;
          const full = p.la + l.luts[p.k]!.total;
          const outMs = p.k === 3 ? GATE_OUT_MS : OUT_MS, backMs = p.k === 3 ? GATE_BACK_MS : BACK_MS, dwell = p.k === 3 ? 0 : DWELL_MS;
          let d: number, dir: number, r = (p.k === 3 ? 1.9 : 2.5) * s;
          if (p.mode === 1) { d = full * (1 - ease(p.t / backMs)); dir = -1; }
          else if (p.t < outMs) { d = full * ease(p.t / outMs); dir = 1; }
          else if (p.mode === 2) { d = full; dir = 0; r = (3.2 - 1.2 * Math.min(1, (p.t - outMs) / GATE_HOLD_MS)) * s; }
          else if (p.t < outMs + dwell) { d = full; dir = 0; }
          else { d = full * (1 - ease((p.t - outMs - dwell) / backMs)); dir = -1; r *= 0.82; }
          if (!any) { ctx.beginPath(); any = true; }
          this.place(p, d, dir * -lane);
          ctx.moveTo(pt.x + r, pt.y);
          ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
        }
        if (any) {
          ctx.globalAlpha = flowA;
          ctx.fillStyle = color;
          ctx.fill();
        }
      }
      ctx.lineCap = 'butt';
    }

    // =================================================================== gateway
    {
      const g = l.gw;
      const gwDim = (this.dimA[R0]! + this.dimA[R0 + 1]! + this.dimA[R0 + 2]! + this.dimA[R0 + 3]!) / 4;
      ctx.globalAlpha = 1 - 0.6 * gwDim;
      ctx.beginPath(); roundRect(ctx, g.x + 0.5, g.y + 0.5, g.w - 1, g.h - 1, 6);
      ctx.fillStyle = withAlpha(c.bg2, 0.55);
      ctx.fill();
      ctx.strokeStyle = c.line2;
      ctx.lineWidth = 1;
      ctx.stroke();
      legend(g.x + 10 * s, g.y, translate('overview.topo.gateway'), c.ink2, 1 - 0.6 * gwDim);

      const labels = ['identity', 'classifier', 'logging', 'budget'];
      for (let i = 0; i < 4; i++) {
        const r = l.rows[i]!;
        const comp = R0 + i;
        ctx.globalAlpha = 1 - 0.68 * this.dimA[comp]!;
        ctx.beginPath(); roundRect(ctx, r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1, 4);
        ctx.fillStyle = withAlpha(c.surface2, 0.8);
        ctx.fill();
        ctx.strokeStyle = edge(comp, c.line);
        ctx.lineWidth = 1 + this.hostA[comp]!;
        ctx.stroke();

        ctx.globalAlpha = alphaOf(comp);
        const tx0 = r.x + 34 * s, tw = r.w - 34 * s - 10 * s;
        const compact = r.h < 62 * s;
        const y1 = r.y + (compact ? 14 : 17) * s;
        const y2 = r.y + r.h - (compact ? 20 : 26) * s;
        ctx.textAlign = 'left';
        ctx.font = sans(12.5, 600);
        ctx.fillStyle = c.ink;
        ctx.fillText(fit(ctx, translate(`overview.topo.part.${labels[i]!}`), tw), tx0, y1);
        const ix = r.x + 17 * s, iy = r.y + r.h / 2;
        ctx.strokeStyle = c.muted;
        ctx.fillStyle = c.muted;
        ctx.lineWidth = 1.3;
        if (i === 0) {
          // identity tag
          ctx.beginPath(); roundRect(ctx, ix - 8 * s, iy - 6 * s, 16 * s, 12 * s, 2); ctx.stroke();
          ctx.font = mono(7.5, 700);
          ctx.textAlign = 'center';
          ctx.fillText('ID', ix, iy + 0.5);
          ctx.textAlign = 'left';
          ctx.font = mono(17, 600);
          ctx.fillStyle = c.ink;
          const v = String(Math.round(this.roll('agents', rd.agents, dt, instant)));
          ctx.fillText(v, tx0, y2 + 8 * s);
          const vw = ctx.measureText(v).width;
          ctx.font = sans(11.5);
          ctx.fillStyle = c.muted;
          ctx.fillText(fit(ctx, translate('overview.topo.identified'), tw - vw - 6 * s), tx0 + vw + 6 * s, y2 + 9 * s);
        } else if (i === 1) {
          const cw = tw / 3;
          stat(tx0, y2, translate('overview.topo.checked'), num('checked', rd.checked), c.ink, cw - 4);
          stat(tx0 + cw, y2, translate('overview.topo.flagged'), num('flagged', rd.flagged), rd.flagged > 0 ? c.warn : c.muted, cw - 4);
          stat(tx0 + cw * 2, y2, translate('overview.topo.blocked'), num('blocked', rd.blocked), rd.blocked > 0 ? c.bad : c.muted, cw - 4);
        } else if (i === 2) {
          ctx.beginPath();
          for (let q = -1; q <= 1; q++) { ctx.moveTo(ix - 7 * s, iy + q * 4.5 * s); ctx.lineTo(ix + (q === 1 ? 3 : 7) * s, iy + q * 4.5 * s); }
          ctx.stroke();
          ctx.font = mono(17, 600);
          ctx.fillStyle = c.ink;
          const v = num('logged', rd.logged);
          ctx.fillText(v, tx0, y2 + 8 * s);
          const vw = ctx.measureText(v).width;
          ctx.font = sans(11.5);
          ctx.fillStyle = c.muted;
          ctx.fillText(fit(ctx, translate('overview.topo.logged'), tw - vw - 6 * s), tx0 + vw + 6 * s, y2 + 9 * s);
        } else {
          // fuse
          ctx.beginPath();
          ctx.moveTo(ix - 9 * s, iy); ctx.lineTo(ix - 5 * s, iy);
          ctx.moveTo(ix + 5 * s, iy); ctx.lineTo(ix + 9 * s, iy);
          ctx.stroke();
          ctx.beginPath(); roundRect(ctx, ix - 5 * s, iy - 3.5 * s, 10 * s, 7 * s, 2); ctx.stroke();
          const ratio = rd.budget > 0 ? clamp(this.roll('cost', rd.cost, dt, instant) / rd.budget, 0, 1) : 0;
          const tone = ratio >= 0.9 ? c.bad : ratio >= 0.7 ? c.warn : c.accent;
          ctx.font = mono(11.5, 500);
          ctx.fillStyle = c.ink2;
          const pctText = rd.budget > 0 ? fmtPct(ratio, ratio < 0.1 ? 1 : 0) : '–';
          ctx.textAlign = 'right';
          ctx.font = mono(13, 600);
          ctx.fillStyle = tone;
          ctx.fillText(pctText, tx0 + tw, y2 + 3 * s);
          const pw2 = ctx.measureText(pctText).width;
          ctx.textAlign = 'left';
          ctx.font = mono(11);
          ctx.fillStyle = c.ink2;
          ctx.fillText(fit(ctx, `${fmtUsd(rd.cost)} / ${fmtUsd(rd.budget)}`, tw - pw2 - 6 * s), tx0, y2 + 3 * s);
          const by = y2 + 14 * s;
          ctx.fillStyle = c.line;
          ctx.fillRect(tx0, by, tw, 3 * s);
          ctx.fillStyle = tone;
          ctx.fillRect(tx0, by, Math.max(ratio > 0 ? 2 : 0, tw * ratio), 3 * s);
        }
      }

      // ---- the classifier gate, sitting on the pipe
      {
        ctx.globalAlpha = 1 - 0.68 * this.dimA[R0 + 1]!;
        const held = now < this.gateHoldUntil;
        const age = now - this.gateAt;
        const fl = motion ? Math.max(0, 1 - age / (held ? GATE_HOLD_MS : 520)) : held ? 1 : 0;
        const colr = this.palette[this.gateCol]!;
        const closing = held ? Math.min(1, age / 160) : this.gateCol === C_BLOCK ? Math.max(0, 1 - (age - GATE_HOLD_MS) / 300) : 0;
        const gx = l.gate.x;
        const open = (1 - closing) * 6.5 * s;
        const barH = 11 * s, barW = 4 * s;
        if (fl > 0) {
          ctx.fillStyle = withAlpha(colr, 0.3 * fl);
          ctx.beginPath(); ctx.arc(gx, gy, (13 + 5 * (1 - fl)) * s, 0, Math.PI * 2); ctx.fill();
        }
        const idle = motion ? 0.55 + 0.25 * Math.sin(now / 900) : 0.7;
        ctx.fillStyle = held ? colr : fl > 0.02 ? mix(c.ok, colr, Math.min(1, fl * 1.6)) : withAlpha(c.ok, idle);
        ctx.fillRect(gx - barW / 2, gy - open - barH, barW, barH);
        ctx.fillRect(gx - barW / 2, gy + open, barW, barH);
        ctx.strokeStyle = c.muted;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(gx - 6 * s, gy - open - barH - 0.5); ctx.lineTo(gx + 6 * s, gy - open - barH - 0.5);
        ctx.moveTo(gx - 6 * s, gy + open + barH + 0.5); ctx.lineTo(gx + 6 * s, gy + open + barH + 0.5);
        ctx.stroke();
      }

      // ---- offline monitor
      {
        const r = l.offline;
        ctx.globalAlpha = 1 - 0.68 * this.dimA[OFF]!;
        ctx.beginPath(); roundRect(ctx, r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1, 6);
        ctx.fillStyle = c.surface2;
        ctx.fill();
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = edge(OFF, mix(c.line2, c.violet, 0.45));
        ctx.lineWidth = 1 + this.hostA[OFF]!;
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = alphaOf(OFF);
        const px = r.x + 12 * s, pw = r.w - 24 * s;
        ctx.textAlign = 'right';
        ctx.font = mono(15.5, 600);
        const fv = rd.findings == null ? '–' : String(rd.findings);
        ctx.fillStyle = rd.findingsOpen > 0 ? c.warn : rd.findings ? c.ink : c.muted;
        ctx.fillText(fv, px + pw, r.y + r.h / 2 + 8 * s);
        ctx.font = mono(9.5);
        ctx.fillStyle = c.muted;
        ctx.fillText(translate('overview.topo.findings'), px + pw, r.y + r.h / 2 - 9 * s);
        const fw = Math.max(ctx.measureText(translate('overview.topo.findings')).width, 24 * s) + 8 * s;
        ctx.textAlign = 'left';
        ctx.font = sans(12.5, 600);
        ctx.fillStyle = c.ink;
        ctx.fillText(fit(ctx, translate('overview.topo.offline'), pw - fw), px, r.y + r.h / 2 - 9 * s);
        ctx.font = sans(11);
        ctx.fillStyle = c.muted;
        const every = st.run?.config.monitor.offline_interval_s;
        ctx.fillText(fit(ctx, translate('overview.topo.offlineSub', { n: every ?? '–' }), pw - fw), px, r.y + r.h / 2 + 9 * s);
      }
    }

    // =================================================================== safety labels
    if (this.anyA > 0.01) {
      ctx.textBaseline = 'middle';
      const rectOf = (comp: number): Rect => (comp === SB ? l.grid : comp === OFF ? l.offline : comp >= T0 ? l.targets[comp - T0]! : l.rows[comp - R0]!);
      LAYER_LABELS.forEach((groups, li) => {
        const colr = layerCols[li]!;
        for (const [comp, keys] of groups) {
          const a = this.hostA[comp]!;
          if (a < 0.02) continue;
          const r = rectOf(comp);
          ctx.font = sans(12, 600);
          const maxW = r.w - 34 * s;
          const lh = 15 * s, padY = 4.5 * s, gapY = 6 * s;
          const boxes = keys.map((key) => {
            const lines = wrap(ctx, translate(`overview.safety.${key}`), maxW);
            let w = 0;
            for (const line of lines) w = Math.max(w, ctx.measureText(line).width);
            return { lines, w: w + 26 * s, h: lines.length * lh + padY * 2 };
          });
          let total = -gapY;
          for (const b of boxes) total += b.h + gapY;
          let y = r.y + (r.h - total) / 2;
          for (const b of boxes) {
            const x = r.x + (r.w - b.w) / 2;
            ctx.globalAlpha = a;
            ctx.beginPath(); roundRect(ctx, x, y, b.w, b.h, 4);
            ctx.fillStyle = c.surface;
            ctx.fill();
            ctx.fillStyle = withAlpha(colr, 0.16);
            ctx.fill();
            ctx.strokeStyle = colr;
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = colr;
            ctx.beginPath(); ctx.arc(x + 10 * s, y + padY + lh / 2, 2.6 * s, 0, Math.PI * 2); ctx.fill();
            ctx.fillStyle = c.ink;
            ctx.textAlign = 'left';
            b.lines.forEach((line, i) => ctx.fillText(line, x + 18 * s, y + padY + lh / 2 + i * lh + 0.5));
            y += b.h + gapY;
          }
        }
      });
    }
    ctx.globalAlpha = 1;
  };
}
