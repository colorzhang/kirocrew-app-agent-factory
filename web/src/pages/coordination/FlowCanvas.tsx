// Read/write flow (DASHBOARD.md §3.3.1): agents on top write down into the team's tables (red), tables are read
// down into the agents below (green). One canvas, drawn every frame from the run store — React never re-renders per frame.
import { useEffect, useMemo, useState } from 'react';
import { ACTIVITY_CODES, type Activity, type Agent, type TableStat, type Timeline } from '../../api/types';
import { CanvasStage, type StageFrame } from '../../components/CanvasStage';
import { EmptyState } from '../../components/EmptyState';
import { FloatingTip } from '../../components/Tooltip';
import { translate, useT } from '../../i18n';
import { clamp, fmtCompact, fmtInt } from '../../lib/format';
import { getRunState, onEvent, serverNow, tsToT, useRunId, useRunStore } from '../../store/run';
import { getTimeline, sampleAt } from '../../store/timeline';
import { getViewT, openDrawer } from '../../store/view';
import { ACTIVITIES, type ThemeColors } from '../../theme/colors';
import { decay, estimateLinks, flowModel, ingestSql, PARTICLE_MS, syncShape, type FlowModel } from './flowModel';
import s from './coordination.module.css';

export const FLOW_HEIGHT = 420;

const PAD_X = 20;
const LEAD_SIZE = 30;
const TABLE_H = 112;
const STRIP_H = 26;
const BAND_GAP = 70;      // vertical room for the curves between an agent row and the tables
const REGION_H = 52;      // height available to the helper grid
const FAN_PAD = 12;
const LEVELS = 5;
const HOT_LEVELS = 4;
const PULSE_LEVELS = 6;
const BUILD_BUDGET = 450;    // curves rasterised into the resting layer per frame (long translucent curves are not free)
const BUILD_SLICE = 128;     // agents handled per step, so a frame can stop in the middle of a table
const REBUILD_MS = 2500;

const ACT_INDEX: Record<Activity, number> = Object.fromEntries(ACTIVITIES.map((a, i) => [a, i])) as Record<Activity, number>;
const OFF = ACT_INDEX.off;

interface Geo {
  W: number; H: number; A: number; T: number; leads: number;
  /** Helper ids fit next to their squares. */
  labels: boolean;
  /** Square centre x, top y in the writers row, top y in the readers row, size; fan position 0..1. */
  ax: Float32Array; topY: Float32Array; botY: Float32Array; sz: Float32Array; u: Float32Array;
  tx: Float32Array; tw: number; ty: number; th: number;
  helpersX: number;
  topEdge: number; botEdge: number;
}

export type FlowHit = { kind: 'agent'; index: number; id: string; x: number; y: number } | { kind: 'table'; index: number; name: string; x: number; y: number };

interface Build { key: string; next: number; offset: number; units: number; replay: boolean; max: number }

function helperPitch(p: number): number {
  return p >= 16 ? p - 4 : p >= 9 ? p - 2 : p - 1;
}

function layout(W: number, H: number, m: FlowModel): Geo {
  const { A, T, leads } = m;
  const th = TABLE_H;
  const ty = Math.round((H - th) / 2);
  const topEdge = ty - BAND_GAP, botEdge = ty + th + BAND_GAP;
  const ax = new Float32Array(A), topY = new Float32Array(A), botY = new Float32Array(A), sz = new Float32Array(A), u = new Float32Array(A);

  for (let a = 0; a < leads; a++) {
    ax[a] = PAD_X + LEAD_SIZE / 2 + a * (LEAD_SIZE + 8);
    sz[a] = LEAD_SIZE;
    topY[a] = topEdge - LEAD_SIZE;
    botY[a] = botEdge;
  }
  const helpersX = PAD_X + (leads ? leads * (LEAD_SIZE + 8) + 26 : 0);
  const areaW = Math.max(40, W - PAD_X - helpersX);
  const nH = A - leads;
  let labels = false;
  if (nH > 0) {
    // Fewest rows that give the largest square: few helpers spread out in one row, a thousand pack into a grid.
    let best = { rows: 1, cols: nH, size: 0, px: areaW / nH };
    for (let rows = 1; rows <= 24; rows++) {
      const cols = Math.ceil(nH / rows);
      const px = areaW / cols, py = REGION_H / rows;
      const size = Math.min(24, helperPitch(px), rows === 1 ? 24 : helperPitch(py));
      if (size > best.size + 0.01) best = { rows, cols, size, px };
      if (py < 4) break;
    }
    const size = Math.max(2, Math.floor(best.size * 2) / 2);
    const py = best.rows === 1 ? size : REGION_H / best.rows;
    labels = best.rows === 1 && best.px >= 30;
    for (let i = 0; i < nH; i++) {
      const a = leads + i;
      const col = i % best.cols, row = Math.floor(i / best.cols);
      ax[a] = helpersX + best.px * (col + 0.5);
      sz[a] = size;
      topY[a] = topEdge - size - (best.rows - 1 - row) * py;
      botY[a] = botEdge + row * py;
    }
  }
  let lo = Infinity, hi = -Infinity;
  for (let a = 0; a < A; a++) { lo = Math.min(lo, ax[a]!); hi = Math.max(hi, ax[a]!); }
  for (let a = 0; a < A; a++) u[a] = hi > lo ? (ax[a]! - lo) / (hi - lo) : 0.5;

  const tx = new Float32Array(T);
  const slot = T > 0 ? (W - PAD_X * 2) / T : 0;
  const tw = clamp(slot - 16, 60, 300);
  for (let k = 0; k < T; k++) tx[k] = Math.round(PAD_X + slot * k + (slot - tw) / 2);
  return { W, H, A, T, leads, labels, ax, topY, botY, sz, u, tx, tw: Math.round(tw), ty, th, helpersX, topEdge, botEdge };
}

const fitCache = new Map<string, string>();
/** Truncate `text` with an ellipsis to `maxW` px in the context's current font (memoised: measureText is slow). */
function fit(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  const key = `${ctx.font}|${Math.round(maxW)}|${text}`;
  const hit = fitCache.get(key);
  if (hit !== undefined) return hit;
  let out = text;
  if (ctx.measureText(text).width > maxW) {
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(text.slice(0, mid) + '…').width <= maxW) lo = mid; else hi = mid - 1;
    }
    out = lo > 0 ? text.slice(0, lo) + '…' : '';
  }
  if (fitCache.size > 3000) fitCache.clear();
  fitCache.set(key, out);
  return out;
}

const widthCache = new Map<string, number>();
/** Width of `text` in the context's current font, memoised (labels and counters repeat every frame). */
function textWidth(ctx: CanvasRenderingContext2D, text: string): number {
  const key = `${ctx.font}|${text}`;
  let w = widthCache.get(key);
  if (w === undefined) {
    w = ctx.measureText(text).width;
    if (widthCache.size > 3000) widthCache.clear();
    widthCache.set(key, w);
  }
  return w;
}

class FlowRenderer {
  m: FlowModel = flowModel(null);
  geo: Geo | null = null;
  private geoKey = '';
  private front: HTMLCanvasElement | null = null;
  private back: HTMLCanvasElement | null = null;
  private frontKey = '';
  private build: Build | null = null;
  private lastBuildAt = 0;
  private countsW = new Float32Array(0);
  private countsR = new Float32Array(0);
  private hotW = new Float32Array(0);
  private hotR = new Float32Array(0);
  private lvl = new Int8Array(0);
  private act = new Uint8Array(0);
  private agentRefs: (Agent | undefined)[] = [];
  private agentRefsSrc: unknown = null;
  private agentRefsShape = -1;
  private tablesSrc: unknown = null;
  private tablesVersion = 0;
  private totals = { wl: new Float64Array(0), wh: new Float64Array(0), rl: new Float64Array(0), rh: new Float64Array(0) };
  private notYet = new Uint8Array(0);
  private stripW = new Float32Array(0);
  private stripR = new Float32Array(0);
  private mapTl: Timeline | null = null;
  private mapShape = -1;
  private tlTable = new Int32Array(0);
  private tlAgent = new Int32Array(0);
  private activeIdx = new Int32Array(0);
  private activeLvl = new Uint8Array(0);
  hover: FlowHit | null = null;

  private resize(A: number, T: number) {
    const n = A * T;
    if (this.countsW.length !== n) {
      this.countsW = new Float32Array(n);
      this.countsR = new Float32Array(n);
      this.hotW = new Float32Array(n);
      this.hotR = new Float32Array(n);
      this.activeIdx = new Int32Array(n * 2);
      this.activeLvl = new Uint8Array(n * 2);
    }
    if (this.lvl.length !== A) { this.lvl = new Int8Array(A); this.act = new Uint8Array(A); }
    if (this.notYet.length !== T) {
      this.totals = { wl: new Float64Array(T), wh: new Float64Array(T), rl: new Float64Array(T), rh: new Float64Array(T) };
      this.notYet = new Uint8Array(T);
      this.stripW = new Float32Array(T);
      this.stripR = new Float32Array(T);
    }
  }

  private curve(ctx: CanvasRenderingContext2D, g: Geo, a: number, k: number, write: boolean) {
    const fx = g.tx[k]! + FAN_PAD + g.u[a]! * (g.tw - FAN_PAD * 2);
    const x = g.ax[a]!;
    if (write) {
      const y0 = g.topY[a]! + g.sz[a]! + 1, y1 = g.ty;
      const d = (y1 - y0) * 0.55;
      ctx.moveTo(x, y0);
      ctx.bezierCurveTo(x, y0 + d, fx, y1 - d, fx, y1);
    } else {
      const y0 = g.ty + g.th, y1 = g.botY[a]! - 1;
      const d = (y1 - y0) * 0.55;
      ctx.moveTo(fx, y0);
      ctx.bezierCurveTo(fx, y0 + d, x, y1 - d, x, y1);
    }
  }

  /** Point at parameter t of the same curve (for particles). */
  private point(g: Geo, a: number, k: number, write: boolean, t: number, out: { x: number; y: number }) {
    const fx = g.tx[k]! + FAN_PAD + g.u[a]! * (g.tw - FAN_PAD * 2);
    const x = g.ax[a]!;
    let x0: number, y0: number, x1: number, y1: number;
    if (write) { x0 = x; y0 = g.topY[a]! + g.sz[a]! + 1; x1 = fx; y1 = g.ty; }
    else { x0 = fx; y0 = g.ty + g.th; x1 = x; y1 = g.botY[a]! - 1; }
    const d = (y1 - y0) * 0.55, mt = 1 - t;
    const b0 = mt * mt * mt, b1 = 3 * mt * mt * t, b2 = 3 * mt * t * t, b3 = t * t * t;
    out.x = (b0 + b1) * x0 + (b2 + b3) * x1;
    out.y = b0 * y0 + b1 * (y0 + d) + b2 * (y1 - d) + b3 * y1;
  }

  private helperBase(): number {
    return clamp(1.6 / Math.sqrt(Math.max(1, this.m.A - this.m.leads)), 0.04, 0.42);
  }

  /**
   * Rasterise agents [from, to) of one (table, direction) unit of the resting layer: log-scaled cumulative links,
   * plus the replay interval. Returns the number of curves drawn.
   */
  private buildSlice(ctx: CanvasRenderingContext2D, g: Geo, c: ThemeColors, unit: number, from: number, to: number, b: Build): number {
    const { T, leads } = this.m;
    const k = unit >> 1, write = (unit & 1) === 0;
    const lvl = this.lvl;
    const hBase = this.helperBase();
    let drawn = 0;
    ctx.strokeStyle = write ? c.dbWrite : c.dbRead;
    // One path per (lead | helper, level): bucket = group * levels + level.
    const pass = (levels: number, alphaOf: (lead: boolean, q: number) => number) => {
      for (let bucket = 0; bucket < levels * 2; bucket++) {
        let any = false;
        for (let a = from; a < to; a++) {
          if (lvl[a] !== bucket) continue;
          if (!any) { ctx.beginPath(); any = true; }
          this.curve(ctx, g, a, k, write);
          drawn++;
        }
        if (any) {
          ctx.globalAlpha = alphaOf(bucket < levels, ((bucket % levels) + 1) / levels);
          ctx.stroke();
        }
      }
    };

    const counts = write ? this.countsW : this.countsR;
    const norm = Math.log1p(Math.max(1, b.max));
    for (let a = from; a < to; a++) {
      const v = counts[a * T + k]!;
      lvl[a] = v < 0.5 ? -1 : (a < leads ? 0 : LEVELS) + Math.min(LEVELS - 1, Math.floor((Math.log1p(v) / norm) * LEVELS));
    }
    ctx.lineWidth = 1;
    pass(LEVELS, (lead, q) => (lead ? 0.42 : hBase) * (0.25 + 0.75 * q));

    if (b.replay) {
      const hot = write ? this.hotW : this.hotR;
      for (let a = from; a < to; a++) {
        const v = hot[a * T + k]!;
        lvl[a] = v <= 0 ? -1 : (a < leads ? 0 : HOT_LEVELS) + Math.min(HOT_LEVELS - 1, Math.floor(v * HOT_LEVELS));
      }
      const hotBase = clamp(hBase * 2.6, 0.1, 0.9);
      ctx.lineWidth = 1.25;
      pass(HOT_LEVELS, (lead, q) => (lead ? 0.25 + 0.7 * q : hotBase * (0.3 + 0.7 * q)));
    }
    ctx.globalAlpha = 1;
    return drawn;
  }

  private ensureLayers(f: StageFrame) {
    const w = Math.max(1, Math.round(f.width * f.dpr)), h = Math.max(1, Math.round(f.height * f.dpr));
    for (const key of ['front', 'back'] as const) {
      let cv = this[key];
      if (!cv) cv = this[key] = document.createElement('canvas');
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    }
  }

  draw(f: StageFrame) {
    const { ctx, colors: c, now } = f;
    const st = getRunState();
    const m = (this.m = flowModel(st.runId));
    const shapeChanged = syncShape(m, st.agents, st.tables);
    decay(m, now);
    const { A, T, leads } = m;
    this.resize(A, T);

    const geoKey = `${m.shapeVersion}|${f.width}|${f.height}|${f.dpr}`;
    const layoutChanged = shapeChanged || geoKey !== this.geoKey || f.themeChanged || !this.geo;
    if (geoKey !== this.geoKey || !this.geo) {
      this.geo = layout(f.width, f.height, m);
      this.geoKey = geoKey;
    }
    const g = this.geo;

    if (this.agentRefsSrc !== st.agents || this.agentRefsShape !== m.shapeVersion) {
      this.agentRefsSrc = st.agents;
      this.agentRefsShape = m.shapeVersion;
      this.agentRefs = m.agentIds.map((id) => st.agentById.get(id));
    }
    if (this.tablesSrc !== st.tables) { this.tablesSrc = st.tables; this.tablesVersion++; }

    // ---- what moment are we showing?
    const viewT = getViewT();
    const sample = viewT == null ? null : sampleAt(viewT);
    const tl = sample ? getTimeline() : null;
    const replay = sample != null && tl != null;
    const { wl, wh, rl, rh } = this.totals;
    const act = this.act;
    if (replay) {
      if (this.mapTl !== tl || this.mapShape !== m.shapeVersion) {
        this.mapTl = tl;
        this.mapShape = m.shapeVersion;
        this.tlTable = Int32Array.from(m.tableNames, (n) => tl.tables.names.indexOf(n));
        const idx = new Map(tl.agents.map((id, i) => [id, i]));
        this.tlAgent = Int32Array.from(m.agentIds, (id) => idx.get(id) ?? -1);
      }
      for (let k = 0; k < T; k++) {
        const i = this.tlTable[k]!;
        wl[k] = i < 0 ? 0 : sample.tables.writes_lead[i] ?? 0;
        wh[k] = i < 0 ? 0 : sample.tables.writes_helpers[i] ?? 0;
        rl[k] = i < 0 ? 0 : sample.tables.reads_lead[i] ?? 0;
        rh[k] = i < 0 ? 0 : sample.tables.reads_helpers[i] ?? 0;
        const created = st.tables[k]?.created_at;
        this.notYet[k] = wl[k]! + wh[k]! + rl[k]! + rh[k]! < 0.5 && created != null && tsToT(created) > sample.t ? 1 : 0;
      }
      const codes = sample.activityCodes;
      for (let a = 0; a < A; a++) {
        const i = this.tlAgent[a]!;
        act[a] = i < 0 ? OFF : ACT_INDEX[ACTIVITY_CODES[codes[i] ?? 'o'] ?? 'off'];
      }
    } else {
      for (let k = 0; k < T; k++) {
        const tb = st.tables[k];
        wl[k] = tb?.writes.lead ?? 0;
        wh[k] = tb?.writes.helpers ?? 0;
        rl[k] = tb?.reads.lead ?? 0;
        rh[k] = tb?.reads.helpers ?? 0;
        this.notYet[k] = 0;
      }
      for (let a = 0; a < A; a++) act[a] = ACT_INDEX[this.agentRefs[a]?.activity ?? 'off'];
    }

    // ---- resting layer (cumulative links; in replay also the interval's activity), built off-screen in slices
    this.ensureLayers(f);
    const front = this.front!, back = this.back!;
    if (layoutChanged) {
      this.build = null;
      this.frontKey = '';
      front.getContext('2d')!.clearRect(0, 0, front.width, front.height);
    }
    let j0 = 0, j1 = 0;
    if (replay) {
      j1 = sample.i1;
      j0 = sample.i0;
      if (j0 === j1 && j0 > 0) j0 = j1 - 1;
    }
    const want = replay ? `R|${j0}|${j1}|${sample.nearest}|${tl.t.length}` : `L|${m.obsVersion}|${this.tablesVersion}`;
    if (!this.build && want !== this.frontKey && A > 0 && T > 0) {
      const modeChanged = this.frontKey === '' || this.frontKey[0] !== want[0];
      // A thousand agents × a dozen tables is tens of thousands of curves: rebuild that less often.
      if (replay || modeChanged || now - this.lastBuildAt > Math.max(REBUILD_MS, A * T * 0.6)) {
        this.lastBuildAt = now;
        let max: number;
        if (replay) {
          max = estimateLinks(m, this.agentRefs, this.totals, false, this.countsW, this.countsR);
          this.fillReplayHot(tl, j0, j1, sample.activityCodes);
        } else {
          max = estimateLinks(m, this.agentRefs, this.totals, true, this.countsW, this.countsR);
        }
        const bctx = back.getContext('2d')!;
        bctx.setTransform(f.dpr, 0, 0, f.dpr, 0, 0);
        bctx.clearRect(0, 0, f.width, f.height);
        this.build = { key: want, next: 0, offset: 0, units: T * 2, replay, max };
      }
    }
    if (this.build) {
      const b = this.build;
      const bctx = back.getContext('2d')!;
      bctx.setTransform(f.dpr, 0, 0, f.dpr, 0, 0);
      let budget = BUILD_BUDGET;
      while (b.next < b.units && budget > 0) {
        const to = Math.min(A, b.offset + BUILD_SLICE);
        budget -= this.buildSlice(bctx, g, c, b.next, b.offset, to, b) + 4;
        if (to >= A) { b.next++; b.offset = 0; } else b.offset = to;
      }
      if (b.next >= b.units) {
        this.front = back;
        this.back = front;
        this.frontKey = b.key;
        this.build = null;
      }
    }
    if (!replay) { this.stripW.set(m.tablePulseW); this.stripR.set(m.tablePulseR); }
    ctx.drawImage(this.front!, 0, 0, f.width, f.height);

    // ---- hovered agent: its own links, readable
    const hover = this.hover;
    if (hover?.kind === 'agent' && hover.index < A) {
      const a = hover.index;
      for (let dir = 0; dir < 2; dir++) {
        const counts = dir === 0 ? this.countsW : this.countsR;
        ctx.beginPath();
        let any = false;
        for (let k = 0; k < T; k++) {
          if (counts[a * T + k]! < 0.5) continue;
          this.curve(ctx, g, a, k, dir === 0);
          any = true;
        }
        if (any) {
          ctx.strokeStyle = dir === 0 ? c.dbWrite : c.dbRead;
          ctx.globalAlpha = 0.85;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
    }

    // ---- live pulses and particles
    if (!replay && m.hot) {
      for (let dir = 0; dir < 2; dir++) {
        const pulse = dir === 0 ? m.pulseW : m.pulseR;
        const idx = this.activeIdx, lv = this.activeLvl;
        let n = 0;
        for (let i = 0; i < pulse.length; i++) {
          const p = pulse[i]!;
          if (p <= 0) continue;
          idx[n] = i;
          lv[n++] = Math.min(PULSE_LEVELS - 1, Math.floor(Math.min(1, p) * PULSE_LEVELS));
        }
        if (!n) continue;
        ctx.strokeStyle = dir === 0 ? c.dbWrite : c.dbRead;
        for (let level = 0; level < PULSE_LEVELS; level++) {
          let any = false;
          for (let j = 0; j < n; j++) {
            if (lv[j] !== level) continue;
            if (!any) { ctx.beginPath(); any = true; }
            const link = idx[j]!;
            this.curve(ctx, g, (link / T) | 0, link % T, dir === 0);
          }
          if (any) {
            const q = (level + 1) / PULSE_LEVELS;
            ctx.globalAlpha = 0.12 + 0.83 * q;
            ctx.lineWidth = 1 + 0.9 * q;
            ctx.stroke();
          }
        }
      }
      ctx.globalAlpha = 1;
      if (!f.reducedMotion && m.particles.length) {
        const pt = { x: 0, y: 0 };
        for (let dir = 0; dir < 2; dir++) {
          ctx.beginPath();
          for (const p of m.particles) {
            if (p.write !== (dir === 0) || p.a >= A || p.k >= T) continue;
            const t = (now - p.t0) / PARTICLE_MS;
            if (t < 0 || t > 1) continue;
            this.point(g, p.a, p.k, p.write, t * t * (3 - 2 * t), pt);
            const r = p.a < leads ? 2.6 : 2;
            ctx.moveTo(pt.x + r, pt.y);
            ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
          }
          ctx.fillStyle = dir === 0 ? c.dbWrite : c.dbRead;
          ctx.fill();
        }
      }
    }

    this.drawTables(f, g, st.tables);
    this.drawAgents(f, g, replay);
    this.drawLabels(f, g);
  }

  /** Replay: light every link of a table by how many reads / writes it gained between the two samples around the cursor. */
  private fillReplayHot(tl: Timeline, j0: number, j1: number, codes: string) {
    const { A, T, leads } = this.m;
    const d = (rows: number[][], i: number) => (i < 0 ? 0 : Math.max(0, (rows[j1]?.[i] ?? 0) - (rows[j0]?.[i] ?? 0)));
    const dwl = new Float32Array(T), dwh = new Float32Array(T), drl = new Float32Array(T), drh = new Float32Array(T);
    let max = 1;
    for (let k = 0; k < T; k++) {
      const i = this.tlTable[k]!;
      dwl[k] = d(tl.tables.writes_lead, i);
      dwh[k] = d(tl.tables.writes_helpers, i);
      drl[k] = d(tl.tables.reads_lead, i);
      drh[k] = d(tl.tables.reads_helpers, i);
      max = Math.max(max, dwl[k]!, dwh[k]!, drl[k]!, drh[k]!);
    }
    const norm = Math.log1p(max);
    const q = (v: number) => (v <= 0 ? 0 : 0.2 + (0.8 * Math.log1p(v)) / norm);
    for (let k = 0; k < T; k++) {
      const wL = q(dwl[k]!), wH = q(dwh[k]!), rL = q(drl[k]!), rH = q(drh[k]!);
      this.stripW[k] = Math.max(wL, wH);
      this.stripR[k] = Math.max(rL, rH);
      for (let a = 0; a < A; a++) {
        const link = a * T + k;
        if (a < leads) { this.hotW[link] = wL; this.hotR[link] = rL; continue; }
        const i = this.tlAgent[a]!;
        const on = i >= 0 && (codes[i] ?? 'o') !== 'o';
        this.hotW[link] = on ? wH : 0;
        this.hotR[link] = on ? rH : 0;
      }
    }
  }

  private drawTables(f: StageFrame, g: Geo, tables: readonly TableStat[]) {
    const { ctx, colors: c } = f;
    const { wl, wh, rl, rh } = this.totals;
    const w = g.tw, h = g.th, y = g.ty;
    const wide = w >= 190, num = w >= 130 ? fmtInt : fmtCompact;
    const lWrite = translate('coordination.flow.writes'), lRead = translate('coordination.flow.reads');
    const lLead = translate('coordination.flow.leadShort'), lHelpers = translate('coordination.flow.helpersShort');
    ctx.textBaseline = 'alphabetic';
    for (let k = 0; k < g.T; k++) {
      const tb = tables[k];
      if (!tb) continue;
      const x = g.tx[k]!;
      const dim = this.notYet[k] === 1;
      const hovered = this.hover?.kind === 'table' && this.hover.index === k;
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, 6);
      ctx.fillStyle = c.surface2;
      ctx.fill();
      if (dim) ctx.globalAlpha = 0.4;

      // write strip (top: writes arrive from above) and read strip (bottom: reads leave downwards)
      for (let dir = 0; dir < 2; dir++) {
        const write = dir === 0;
        const color = write ? c.dbWrite : c.dbRead;
        const sy = write ? y : y + h - STRIP_H;
        const lead = write ? wl[k]! : rl[k]!, helpers = write ? wh[k]! : rh[k]!;
        const total = lead + helpers;
        const p = Math.min(1, (write ? this.stripW[k] : this.stripR[k]) ?? 0);
        ctx.save();
        ctx.globalAlpha = (dim ? 0.4 : 1) * (0.1 + 0.34 * p);
        ctx.beginPath();
        ctx.roundRect(x, sy, w, STRIP_H, write ? [6, 6, 0, 0] : [0, 0, 6, 6]);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.restore();
        // lead / helpers split along the inner edge of the strip
        const by = write ? sy + STRIP_H - 2 : sy;
        if (total > 0) {
          const lw = Math.round((w * lead) / total);
          ctx.fillStyle = color;
          ctx.fillRect(x, by, lw, 2);
          ctx.save();
          ctx.globalAlpha *= 0.38;
          ctx.fillRect(x + lw, by, w - lw, 2);
          ctx.restore();
        }
        const ty = sy + (write ? 16 : 18);
        ctx.fillStyle = color;
        ctx.textAlign = 'left';
        ctx.font = `600 11px ${c.sans}`;
        const label = write ? lWrite : lRead;
        ctx.fillText(label, x + 10, ty);
        const lx = x + 10 + textWidth(ctx, label) + 6;
        ctx.font = `600 12.5px ${c.mono}`;
        const totalText = num(total);
        ctx.fillText(totalText, lx, ty);
        if (wide) {
          const used = lx + textWidth(ctx, totalText) - x;
          ctx.font = `10.5px ${c.mono}`;
          ctx.fillStyle = c.muted;
          ctx.textAlign = 'right';
          const split = `${lLead} ${fmtCompact(lead)} · ${lHelpers} ${fmtCompact(helpers)}`;
          if (textWidth(ctx, split) < w - used - 18) ctx.fillText(split, x + w - 10, ty);
        }
      }

      // body
      const bodyY = y + STRIP_H;
      ctx.textAlign = 'right';
      ctx.font = `10.5px ${c.mono}`;
      ctx.fillStyle = c.muted;
      const rowsText = tb.rows == null ? '' : translate('coordination.flow.rows', { n: w >= 150 ? fmtInt(tb.rows) : fmtCompact(tb.rows) });
      const rowsW = rowsText && w >= 110 ? textWidth(ctx, rowsText) + 8 : 0;
      if (rowsW) ctx.fillText(rowsText, x + w - 10, bodyY + 24);
      ctx.textAlign = 'left';
      ctx.font = `600 13.5px ${c.mono}`;
      ctx.fillStyle = c.ink;
      ctx.fillText(fit(ctx, tb.name, w - 20 - rowsW), x + 10, bodyY + 24);
      ctx.font = `12px ${c.sans}`;
      ctx.fillStyle = tb.purpose && !dim ? c.ink2 : c.muted;
      const purpose = dim ? translate('coordination.flow.notYet') : tb.purpose ?? translate('coordination.flow.noPurpose');
      ctx.fillText(fit(ctx, purpose, w - 20), x + 10, bodyY + 44);

      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, 6);
      ctx.strokeStyle = hovered ? c.ink2 : c.line2;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  private drawAgents(f: StageFrame, g: Geo, replay: boolean) {
    const { ctx, colors: c } = f;
    const { A, leads } = g;
    const act = this.act;
    // squares, one path per activity color
    for (let i = 0; i < ACTIVITIES.length; i++) {
      let any = false;
      for (let a = 0; a < A; a++) {
        if (act[a] !== i) continue;
        if (!any) { ctx.beginPath(); any = true; }
        const sz = g.sz[a]!, x = g.ax[a]! - sz / 2;
        ctx.rect(x, g.topY[a]!, sz, sz);
        ctx.rect(x, g.botY[a]!, sz, sz);
      }
      if (any) {
        ctx.fillStyle = c.act[ACTIVITIES[i]!];
        ctx.fill();
      }
    }
    // the lead is set apart: an accent frame around its square
    ctx.strokeStyle = c.accent;
    ctx.lineWidth = 1.5;
    for (let a = 0; a < leads; a++) {
      const sz = g.sz[a]!, x = g.ax[a]! - sz / 2;
      ctx.strokeRect(x - 3, g.topY[a]! - 3, sz + 6, sz + 6);
      ctx.strokeRect(x - 3, g.botY[a]! - 3, sz + 6, sz + 6);
    }
    // who is writing / reading right now
    if (!replay && this.m.hot) {
      const m = this.m;
      for (let dir = 0; dir < 2; dir++) {
        const pulse = dir === 0 ? m.agentPulseW : m.agentPulseR;
        const ys = dir === 0 ? g.topY : g.botY;
        ctx.strokeStyle = dir === 0 ? c.dbWrite : c.dbRead;
        for (let a = 0; a < A; a++) {
          const p = pulse[a]!;
          if (p < 0.06) continue;
          const sz = g.sz[a]!, pad = sz >= 12 ? 2 : 1;
          ctx.globalAlpha = Math.min(1, p);
          ctx.lineWidth = sz >= 12 ? 2 : 1;
          ctx.strokeRect(g.ax[a]! - sz / 2 - pad, ys[a]! - pad, sz + pad * 2, sz + pad * 2);
        }
      }
      ctx.globalAlpha = 1;
    }
    const hover = this.hover;
    if (hover?.kind === 'agent' && hover.index < A) {
      const a = hover.index, sz = g.sz[a]!;
      ctx.strokeStyle = c.ink;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(g.ax[a]! - sz / 2 - 2, g.topY[a]! - 2, sz + 4, sz + 4);
      ctx.strokeRect(g.ax[a]! - sz / 2 - 2, g.botY[a]! - 2, sz + 4, sz + 4);
    }
  }

  private drawLabels(f: StageFrame, g: Geo) {
    const { ctx, colors: c } = f;
    const m = this.m;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.font = `11px ${c.mono}`;
    ctx.fillStyle = c.muted;
    const nH = g.A - g.leads;
    const helpers = nH > 0 ? translate('coordination.flow.helpers', { n: fmtInt(nH) }) : '';
    ctx.fillText(translate('coordination.flow.writers').toUpperCase(), PAD_X, 16);
    ctx.fillText(translate('coordination.flow.readers').toUpperCase(), PAD_X, g.H - 9);
    if (helpers) {
      ctx.textAlign = 'right';
      ctx.fillText(helpers, g.W - PAD_X, 16);
      ctx.fillText(helpers, g.W - PAD_X, g.H - 9);
    }
    ctx.textAlign = 'center';
    if (g.leads) {
      ctx.font = `600 10.5px ${c.mono}`;
      ctx.fillStyle = c.accent;
      const lead = translate('coordination.flow.lead');
      for (let a = 0; a < g.leads; a++) {
        ctx.fillText(lead, g.ax[a]!, g.topY[a]! - 9);
        ctx.fillText(lead, g.ax[a]!, g.botY[a]! + g.sz[a]! + 17);
      }
      // divider between the lead and the helpers
      const dx = g.helpersX - 13;
      ctx.strokeStyle = c.line;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(dx + 0.5, g.topEdge - 46);
      ctx.lineTo(dx + 0.5, g.topEdge + 2);
      ctx.moveTo(dx + 0.5, g.botEdge - 2);
      ctx.lineTo(dx + 0.5, g.botEdge + 46);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (g.labels) {
      ctx.font = `10px ${c.mono}`;
      ctx.fillStyle = c.muted;
      for (let a = g.leads; a < g.A; a++) {
        const id = m.agentIds[a] ?? '';
        ctx.fillText(id, g.ax[a]!, g.topY[a]! - 6);
        ctx.fillText(id, g.ax[a]!, g.botY[a]! + g.sz[a]! + 13);
      }
    }
    ctx.textAlign = 'left';
  }

  hit(x: number, y: number): FlowHit | null {
    const g = this.geo;
    if (!g) return null;
    if (y >= g.ty && y <= g.ty + g.th) {
      for (let k = 0; k < g.T; k++) {
        if (x >= g.tx[k]! && x <= g.tx[k]! + g.tw) return { kind: 'table', index: k, name: this.m.tableNames[k] ?? '', x: g.tx[k]! + g.tw / 2, y: g.ty };
      }
      return null;
    }
    const top = y < g.ty;
    const ys = top ? g.topY : g.botY;
    let best = -1, bestD = Infinity;
    for (let a = 0; a < g.A; a++) {
      const half = Math.max(g.sz[a]! / 2, 4) + 1;
      const cx = g.ax[a]!, cy = ys[a]! + g.sz[a]! / 2;
      const dx = Math.abs(x - cx), dy = Math.abs(y - cy);
      if (dx > half || dy > half) continue;
      const d = dx + dy;
      if (d < bestD) { bestD = d; best = a; }
    }
    if (best < 0) return null;
    return { kind: 'agent', index: best, id: this.m.agentIds[best] ?? '', x: g.ax[best]!, y: top ? g.topY[best]! : g.botY[best]! };
  }
}

interface Tip { hit: FlowHit; x: number; y: number }

function AgentTip({ id }: { id: string }) {
  const t = useT();
  const st = getRunState();
  const agent = st.agentById.get(id);
  const viewT = getViewT();
  const sample = viewT == null ? null : sampleAt(viewT);
  const activity = sample ? sample.activityOf(id) : agent?.activity ?? 'off';
  return (
    <div className={s.tip}>
      <div className={s.tipHead}>
        <i className={s.tipDot} style={{ background: `var(--act-${activity})` }} />
        <b className="mono">{id}</b>
        <span className="muted">{t(`common.activity.${activity}`)}</span>
      </div>
      {!sample && agent && (
        <div className={s.tipRow}>
          <span className={s.w}>{t('coordination.flow.tipWrites', { n: fmtInt(agent.sql_writes) })}</span>
          <span className={s.r}>{t('coordination.flow.tipReads', { n: fmtInt(agent.sql_reads) })}</span>
        </div>
      )}
      <div className={s.tipHint}>{t('coordination.flow.tipOpen')}</div>
    </div>
  );
}

function TableTip({ name }: { name: string }) {
  const t = useT();
  const tb = getRunState().tables.find((x) => x.name === name);
  if (!tb) return null;
  return (
    <div className={s.tip}>
      <div className={s.tipHead}>
        <b className="mono">{tb.name}</b>
        {tb.rows != null && <span className="muted">{t('coordination.flow.rows', { n: fmtInt(tb.rows) })}</span>}
      </div>
      <div className={s.tipBody}>{tb.purpose ?? t('coordination.flow.noPurpose')}</div>
    </div>
  );
}

/** The canvas itself plus its hover tooltip and the "no tables yet" overlay. */
export function FlowCanvas() {
  const t = useT();
  const runId = useRunId();
  const noTables = useRunStore((st) => st.tables.length === 0);
  const renderer = useMemo(() => new FlowRenderer(), []);
  const [tip, setTip] = useState<Tip | null>(null);

  // Live events: seed from the ring (events of the last few seconds are still glowing), then follow the stream.
  useEffect(() => {
    const st = getRunState();
    const m = flowModel(runId);
    syncShape(m, st.agents, st.tables);
    const now = performance.now(), wall = serverNow();
    for (const ev of st.events) if (ev.type === 'sql') ingestSql(m, ev, now, Math.max(1, wall - ev.ts), false);
    return onEvent('sql', (ev) => {
      const cur = getRunState();
      const model = flowModel(cur.runId);
      syncShape(model, cur.agents, cur.tables);
      ingestSql(model, ev, performance.now());
    });
  }, [runId]);

  const move = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const hit = renderer.hit(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
    const prev = renderer.hover;
    if (hit?.kind === prev?.kind && hit?.index === prev?.index) return;
    renderer.hover = hit;
    e.currentTarget.style.cursor = hit?.kind === 'agent' ? 'pointer' : 'default';
    if (!hit) { setTip(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    setTip({ hit, x: r.left + hit.x, y: r.top + hit.y });
  };
  const leave = () => {
    renderer.hover = null;
    setTip(null);
  };
  const click = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const hit = renderer.hit(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
    if (hit?.kind === 'agent') openDrawer('agent', hit.id);
  };

  return (
    <div className={s.flowWrap}>
      <CanvasStage
        draw={(f) => renderer.draw(f)} height={FLOW_HEIGHT}
        onPointerMove={move} onPointerLeave={leave} onClick={click}
        role="img" aria-label={t('coordination.flow.title')}
      />
      {noTables && (
        <div className={s.flowEmpty}>
          <EmptyState compact title={t('coordination.flow.empty')} hint={t('coordination.flow.emptyHint')} />
        </div>
      )}
      <FloatingTip x={tip?.x ?? null} y={tip?.y ?? null}>
        {tip ? (tip.hit.kind === 'agent' ? <AgentTip id={tip.hit.id} /> : <TableTip name={tip.hit.name} />) : null}
      </FloatingTip>
    </div>
  );
}
