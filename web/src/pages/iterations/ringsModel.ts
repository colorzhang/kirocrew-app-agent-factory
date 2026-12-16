// 迭代年轮：数据模型（每一圈有哪些格子、哪些是绿的）和 canvas 渲染器。
//
// The rings change rarely and animate little, so the renderer paints them once into an offscreen layer (on resize, theme,
// data or selection change) and each frame only blits that layer and draws what moves: breathing cells, the sweep on
// the round at work, the travelling dash of a round whose spec is being compiled, and the hover outline.
import type { Feature, Iteration } from '../../api/types';
import type { StageFrame } from '../../components/CanvasStage';
import { translate } from '../../i18n';
import { clamp } from '../../lib/format';
import { roundColor, toneColor } from '../../lib/roundChart';
import { roundAt, ROUND_PHASE_TONE, type RoundPhase } from '../../lib/rounds';
import { withAlpha, type ThemeColors } from '../../theme/colors';
import { ownFeatureIds, type RoundRow } from './model';

export interface RingCell {
  id: string;
  /** Undefined when the checklist no longer has the feature. */
  feature: Feature | undefined;
  /** added = this round's spec added it · reopened = this round's spec rewrote its tests and it has to turn green again. */
  kind: 'added' | 'reopened';
  /** Green for this ring: passing (at the cursor), or it had passed before a later round reopened it. */
  green: boolean;
  /** The round whose color fills the cell (the one in which it turned green; the ring's own when that is not on record). */
  greenRound: number;
  /** The first later round that reopened it — it was green before that, but its first pass time is gone. */
  reopenedLater: number | null;
  /** Agents are on it right now (live only, cells that are not green yet). */
  working: boolean;
}

export interface Ring {
  n: number;
  row: RoundRow;
  cells: RingCell[];
  phase: RoundPhase;
  live: boolean;
}

export interface RingsData {
  /** Innermost first (R1 …). */
  rings: Ring[];
  /** Feature id -> the rounds (shown ones) that reopened it, ascending. */
  reopenedIn: ReadonlyMap<string, number[]>;
  /** The whole checklist at the last shown round. */
  passed: number;
  total: number;
}

export function buildRings(
  rows: readonly RoundRow[], features: readonly Feature[], featureById: ReadonlyMap<string, Feature>,
  iterations: readonly Iteration[], viewT: number | null,
): RingsData {
  const order = new Map<string, number>();
  features.forEach((f, i) => order.set(f.id, i));
  const inOrder = (ids: readonly string[]) => [...ids].sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9));
  const own = ownFeatureIds(features);
  const reopenedIn = new Map<string, number[]>();
  for (const r of rows) {
    for (const id of r.v.it.features_reopened) {
      const list = reopenedIn.get(id);
      if (list) list.push(r.n); else reopenedIn.set(id, [r.n]);
    }
  }
  const rings = rows.map((row): Ring => {
    const it = row.v.it;
    const cell = (id: string, kind: RingCell['kind']): RingCell => {
      const feature = featureById.get(id);
      const reopenedLater = reopenedIn.get(id)?.find((m) => m > row.n) ?? null;
      const passedT = feature?.passed_t ?? null;
      const passing = !!feature && feature.passing && (viewT == null || passedT == null || passedT <= viewT);
      const green = reopenedLater != null || passing;
      return {
        id, feature, kind, green, reopenedLater,
        greenRound: reopenedLater != null || passedT == null ? row.n : Math.max(row.n, roundAt(iterations, passedT)?.n ?? row.n),
        working: !green && viewT == null && !!feature && feature.workers.length > 0,
      };
    };
    const added = it.features_added.length ? inOrder(it.features_added) : own.get(row.n) ?? [];
    return {
      n: row.n, row, phase: row.v.phase, live: row.v.live,
      cells: [...added.map((id) => cell(id, 'added')), ...inOrder(it.features_reopened).map((id) => cell(id, 'reopened'))],
    };
  });
  const last = rows[rows.length - 1];
  return { rings, reopenedIn, passed: last?.v.featuresPassed ?? 0, total: last?.v.featuresTotal ?? 0 };
}

// ---------------------------------------------------------------- renderer

const TAU = Math.PI * 2;
const HALF_PI = Math.PI / 2;
/** Room kept free on either side of the rings for the legend and the round keys (DOM overlays). */
const SIDE = 118;
const SWEEP_STEPS = 18;
const SWEEP_STEP = 0.05;
const SWEEP_PERIOD_MS = 7000;
const BREATH_MS = 1600;

/** One ring's geometry. Angles are clockwise from 12 o'clock; the label sits in a gap of `gapA` centred there. */
interface Geom {
  r0: number; r1: number; rm: number; th: number;
  gapA: number;
  /** Angle of one cell, and the half gap left on each of its sides (0 when cells are too narrow for gaps). */
  span: number; pad: number;
  font: number;
}

export interface RingHit {
  /** Index into `rings`, and the round number. */
  ring: number;
  n: number;
  /** Cell index, -1 when the pointer is on the ring but not on a cell. */
  cell: number;
}

function sector(ctx: CanvasRenderingContext2D, cx: number, cy: number, r0: number, r1: number, a0: number, a1: number) {
  ctx.moveTo(cx + r1 * Math.cos(a0), cy + r1 * Math.sin(a0));
  ctx.arc(cx, cy, r1, a0, a1);
  ctx.arc(cx, cy, r0, a1, a0, true);
  ctx.closePath();
}

export class RingsRenderer {
  hover: RingHit | null = null;
  private data: RingsData | null = null;
  private selected = 0;
  private lang = '';
  private geom: Geom[] = [];
  private cx = 0;
  private cy = 0;
  private hole = 0;
  private gap = 4;
  private layer: HTMLCanvasElement | null = null;
  private stale = true;
  private sweep: string[] = [];
  /** Per ring: indices of the cells that breathe. */
  private working: number[][] = [];

  setData(data: RingsData) {
    if (data === this.data) return;
    this.data = data;
    this.stale = true;
  }

  setSelected(n: number) {
    if (n === this.selected) return;
    this.selected = n;
    this.stale = true;
  }

  /** The centre carries translated text: repaint when the language changes. */
  setLang(lang: string) {
    if (lang === this.lang) return;
    this.lang = lang;
    this.stale = true;
  }

  // ---- geometry

  private layout(width: number, height: number) {
    const rings = this.data?.rings ?? [];
    const n = rings.length;
    const outer = Math.max(48, Math.min(height / 2 - 14, width / 2 - SIDE));
    const gap = n > 12 ? 1.5 : n > 5 ? 3 : 4;
    const holeMin = Math.max(44, outer * (n > 8 ? 0.3 : 0.36));
    // Few rounds: thick rings hugging the outside, a large centre. Many: thinner rings, the centre shrinks to its minimum.
    const th = clamp((outer - holeMin - (n - 1) * gap) / Math.max(1, n), 3, Math.max(14, outer * 0.17));
    this.cx = Math.round(width / 2);
    this.cy = Math.round(height / 2);
    this.gap = gap;
    this.geom = rings.map((ring, i) => {
      const r1 = outer - (n - 1 - i) * (th + gap);
      const r0 = r1 - th;
      const rm = (r0 + r1) / 2;
      const font = clamp(th - 3, 7, 11);
      const gapA = Math.min(1.2, (`R${ring.n}`.length * font * 0.62 + 10) / rm);
      const span = (TAU - gapA) / Math.max(1, ring.cells.length);
      const arc = span * rm;
      return { r0, r1, rm, th, gapA, span, font, pad: arc >= 3 ? Math.min(0.8, arc * 0.2) / rm : 0 };
    });
    this.hole = Math.max(20, (this.geom[0]?.r0 ?? outer) - 10);
    this.working = rings.map((ring) => {
      const list: number[] = [];
      ring.cells.forEach((cell, i) => { if (cell.working) list.push(i); });
      return list;
    });
  }

  /** Canvas angles of cells `i0 … i1` of a ring (one cell when i1 is omitted). */
  private cellPath(ctx: CanvasRenderingContext2D, g: Geom, i0: number, i1 = i0, inset = true) {
    const pad = inset ? g.pad : 0;
    const a0 = g.gapA / 2 + i0 * g.span + pad - HALF_PI;
    const a1 = g.gapA / 2 + (i1 + 1) * g.span - pad - HALF_PI;
    sector(ctx, this.cx, this.cy, g.r0, g.r1, a0, a1);
  }

  /** What is under canvas point (x, y): a cell, a ring (its label gap or a ring without cells), or nothing. */
  hit(x: number, y: number): RingHit | null {
    const rings = this.data?.rings;
    if (!rings) return null;
    const dx = x - this.cx, dy = y - this.cy;
    const r = Math.hypot(dx, dy);
    const slack = this.gap / 2;
    for (let i = 0; i < this.geom.length; i++) {
      const g = this.geom[i]!;
      if (r < g.r0 - slack || r > g.r1 + slack) continue;
      const ring = rings[i];
      if (!ring) return null;
      let a = Math.atan2(dx, -dy);
      if (a < 0) a += TAU;
      if (ring.cells.length === 0 || a < g.gapA / 2 || a > TAU - g.gapA / 2) return { ring: i, n: ring.n, cell: -1 };
      return { ring: i, n: ring.n, cell: clamp(Math.floor((a - g.gapA / 2) / g.span), 0, ring.cells.length - 1) };
    }
    return null;
  }

  /** Canvas point a tooltip for `hit` should hang from (the outer middle of the cell). */
  anchor(hit: RingHit): { x: number; y: number } | null {
    const g = this.geom[hit.ring];
    if (!g || hit.cell < 0) return null;
    const a = g.gapA / 2 + (hit.cell + 0.5) * g.span;
    return { x: this.cx + g.r1 * Math.sin(a), y: this.cy - g.r1 * Math.cos(a) };
  }

  // ---- static layer

  private paintLayer(f: StageFrame) {
    const { width, height, dpr, colors: c } = f;
    const layer = this.layer ?? (this.layer = document.createElement('canvas'));
    const w = Math.max(1, Math.round(width * dpr)), h = Math.max(1, Math.round(height * dpr));
    if (layer.width !== w || layer.height !== h) { layer.width = w; layer.height = h; }
    const ctx = layer.getContext('2d');
    const data = this.data;
    if (!ctx || !data) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    this.sweep = Array.from({ length: SWEEP_STEPS }, (_, k) => withAlpha(c.ink, 0.3 * Math.pow(1 - k / SWEEP_STEPS, 1.5)));
    data.rings.forEach((ring, i) => {
      const g = this.geom[i];
      if (g) this.paintRing(ctx, ring, g, c);
    });
    this.paintCentre(ctx, data, c);
  }

  private paintRing(ctx: CanvasRenderingContext2D, ring: Ring, g: Geom, c: ThemeColors) {
    const { cx, cy } = this;
    const rc = roundColor(ring.n, c);
    const selected = ring.n === this.selected;
    const a0 = g.gapA / 2 - HALF_PI, a1 = TAU - g.gapA / 2 - HALF_PI;
    const cells = ring.cells;

    if (cells.length === 0) {
      // Features not known (yet): a faint band keeps the ring's place.
      ctx.beginPath();
      sector(ctx, cx, cy, g.r0, g.r1, a0, a1);
      ctx.fillStyle = withAlpha(rc, 0.06);
      ctx.fill();
    } else {
      // Batch by fill: one path per color. Without gaps, neighbours of the same fill merge into one sector (no seams).
      const green = new Map<number, [number, number][]>();
      const pending: [number, number][] = [];
      let i = 0;
      while (i < cells.length) {
        const first = cells[i]!;
        let j = i;
        if (g.pad === 0) {
          while (j + 1 < cells.length && cells[j + 1]!.green === first.green && (!first.green || cells[j + 1]!.greenRound === first.greenRound)) j++;
        }
        if (first.green) {
          const runs = green.get(first.greenRound);
          if (runs) runs.push([i, j]); else green.set(first.greenRound, [[i, j]]);
        } else {
          pending.push([i, j]);
        }
        i = j + 1;
      }
      if (pending.length) {
        ctx.beginPath();
        for (const [p, q] of pending) this.cellPath(ctx, g, p, q);
        ctx.fillStyle = withAlpha(rc, 0.09);
        ctx.fill();
        if (g.pad > 0) {
          ctx.strokeStyle = withAlpha(rc, 0.5);
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
      for (const [round, runs] of green) {
        ctx.beginPath();
        for (const [p, q] of runs) this.cellPath(ctx, g, p, q);
        ctx.fillStyle = roundColor(round, c);
        ctx.fill();
      }
      // Reopened cells: a notch on the outer edge, plus a small ring inside the cell when there is room for one.
      const arc = g.span * g.rm;
      const roomy = arc >= 9 && g.th >= 11;
      const notch = Math.max(2, Math.min(4, this.gap - 0.5));
      cells.forEach((cell, k) => {
        if (cell.kind !== 'reopened') return;
        const a = g.gapA / 2 + (k + 0.5) * g.span;
        const sin = Math.sin(a), cos = -Math.cos(a);
        ctx.strokeStyle = c.ink;
        ctx.lineWidth = clamp(arc * 0.5, 1, 2);
        ctx.beginPath();
        ctx.moveTo(cx + (g.r1 + 0.5) * sin, cy + (g.r1 + 0.5) * cos);
        ctx.lineTo(cx + (g.r1 + notch) * sin, cy + (g.r1 + notch) * cos);
        ctx.stroke();
        if (roomy) {
          ctx.strokeStyle = cell.green ? c.surface : rc;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(cx + g.rm * sin, cy + g.rm * cos, Math.min(3, g.th * 0.2), 0, TAU);
          ctx.stroke();
        }
      });
    }

    // Outline: faint for every ring, stronger and a touch outside the band for the selected one.
    const off = selected ? 1.2 : 0;
    ctx.strokeStyle = withAlpha(rc, selected ? 0.95 : 0.24);
    ctx.lineWidth = selected ? 1.6 : 1;
    ctx.beginPath();
    ctx.arc(cx, cy, g.r1 + off, a0, a1);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(1, g.r0 - off), a0, a1);
    ctx.stroke();

    ctx.font = `${selected ? 700 : 600} ${g.font}px ${c.mono}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = selected ? rc : withAlpha(rc, 0.82);
    ctx.fillText(`R${ring.n}`, cx, cy - g.rm + 0.5);
  }

  private paintCentre(ctx: CanvasRenderingContext2D, data: RingsData, c: ThemeColors) {
    const { cx, cy, hole } = this;
    // The whole checklist as a thin arc around the centre.
    const ra = hole + 4;
    ctx.lineWidth = 2;
    ctx.strokeStyle = c.line;
    ctx.beginPath();
    ctx.arc(cx, cy, ra, 0, TAU);
    ctx.stroke();
    if (data.total > 0 && data.passed > 0) {
      ctx.strokeStyle = c.ink2;
      ctx.beginPath();
      ctx.arc(cx, cy, ra, -HALF_PI, -HALF_PI + TAU * clamp(data.passed / data.total, 0, 1));
      ctx.stroke();
    }

    const ring = data.rings.find((r) => r.n === this.selected) ?? data.rings[data.rings.length - 1];
    if (!ring) return;
    const v = ring.row.v;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    const big = clamp(hole * 0.42, 16, 72);
    ctx.font = `700 ${big}px ${c.mono}`;
    ctx.strokeStyle = roundColor(ring.n, c);
    ctx.lineWidth = clamp(big / 34, 1, 1.8);
    ctx.strokeText(`R${ring.n}`, cx, cy - hole * 0.3);

    ctx.font = `600 ${clamp(hole * 0.085, 9.5, 13)}px ${c.sans}`;
    ctx.fillStyle = toneColor(ROUND_PHASE_TONE[v.phase], c);
    ctx.fillText(translate(`common.round.phase.${v.phase}`), cx, cy + hole * 0.03);

    ctx.font = `600 ${clamp(hole * 0.2, 12, 30)}px ${c.mono}`;
    ctx.fillStyle = c.ink;
    ctx.fillText(`${v.done} / ${v.scope}`, cx, cy + hole * 0.27);

    if (hole >= 56) {
      ctx.font = `${clamp(hole * 0.075, 9.5, 11)}px ${c.mono}`;
      ctx.fillStyle = c.muted;
      ctx.fillText(translate('rounds.rings.total', { passed: data.passed, total: data.total }), cx, cy + hole * 0.52);
    }
  }

  // ---- frame

  draw(f: StageFrame) {
    const { ctx, width, height, colors: c, now } = f;
    const data = this.data;
    if (!data || data.rings.length === 0) return;
    if (f.resized || f.themeChanged || this.stale || !this.layer) {
      this.layout(width, height);
      this.paintLayer(f);
      this.stale = false;
    }
    if (this.layer) ctx.drawImage(this.layer, 0, 0, width, height);
    const { cx, cy } = this;

    // Cells someone is working on breathe (a steady tint under reduced motion).
    const breath = f.reducedMotion ? 0.5 : 0.5 + 0.5 * Math.sin((now / BREATH_MS) * TAU);
    this.working.forEach((list, i) => {
      const g = this.geom[i], ring = data.rings[i];
      if (!g || !ring || list.length === 0) return;
      ctx.beginPath();
      for (const k of list) this.cellPath(ctx, g, k);
      ctx.fillStyle = withAlpha(roundColor(ring.n, c), 0.12 + 0.42 * breath);
      ctx.fill();
    });

    const last = data.rings.length - 1;
    const cur = data.rings[last], g = this.geom[last];
    if (cur && g && cur.live) {
      if (cur.phase === 'dev' && !f.reducedMotion) {
        // The round at work: a soft highlight sweeping along its ring.
        const head = ((now / SWEEP_PERIOD_MS) * TAU) % TAU;
        ctx.lineWidth = g.th;
        ctx.lineCap = 'butt';
        for (let k = 0; k < SWEEP_STEPS; k++) {
          const t1 = head - k * SWEEP_STEP, t0 = t1 - SWEEP_STEP;
          const mid = (((t0 + t1) / 2) % TAU + TAU) % TAU;
          if (mid < g.gapA / 2 || mid > TAU - g.gapA / 2) continue;
          ctx.strokeStyle = this.sweep[k] ?? c.ink;
          ctx.beginPath();
          ctx.arc(cx, cy, g.rm, t0 - HALF_PI, t1 - HALF_PI + 0.002);
          ctx.stroke();
        }
      } else if (cur.phase === 'spec' || cur.phase === 'approval' || cur.phase === 'provisioning') {
        // Not at work yet: a dashed ring in the phase's tone. The dashes travel only while the spec is being compiled.
        ctx.strokeStyle = toneColor(ROUND_PHASE_TONE[cur.phase], c);
        ctx.lineWidth = 1.5;
        ctx.setLineDash([7, 6]);
        ctx.lineDashOffset = cur.phase === 'spec' && !f.reducedMotion ? -((now / 40) % 13) : 0;
        ctx.beginPath();
        ctx.arc(cx, cy, cur.cells.length ? g.r1 + 3 : g.rm, g.gapA / 2 - HALF_PI, TAU - g.gapA / 2 - HALF_PI);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.lineDashOffset = 0;
      }
    }

    const h = this.hover;
    const hg = h ? this.geom[h.ring] : undefined, hr = h ? data.rings[h.ring] : undefined;
    if (h && hg && hr) {
      if (h.cell >= 0 && h.cell < hr.cells.length) {
        ctx.beginPath();
        this.cellPath(ctx, hg, h.cell, h.cell, false);
        ctx.strokeStyle = c.ink;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      } else {
        ctx.strokeStyle = withAlpha(roundColor(hr.n, c), 0.9);
        ctx.lineWidth = 1.2;
        const a0 = hg.gapA / 2 - HALF_PI, a1 = TAU - hg.gapA / 2 - HALF_PI;
        ctx.beginPath();
        ctx.arc(cx, cy, hg.r1 + 1.2, a0, a1);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(1, hg.r0 - 1.2), a0, a1);
        ctx.stroke();
      }
    }
  }
}
