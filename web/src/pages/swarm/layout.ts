// Deterministic geometry of the swarm canvas: berths on the left, one plate per feature category filling the rest,
// features on a grid inside their plate, and the ring slots agents take around a feature. Pure functions of the
// canvas size, the checklist (ids + categories, in checklist order) and the team size — no randomness, so the
// picture is the same after every reload and resize only rescales it.
import type { Feature } from '../../api/types';
import { BERTHS, type BerthKey } from './model';

export interface Plate {
  name: string;
  x: number; y: number; w: number; h: number;
  /** Indices into SwarmLayout.nodes. */
  nodes: number[];
}

export interface FeatureNode {
  id: string;
  plate: number;
  x: number; y: number;
  /** Radius of the feature circle. */
  r: number;
  /** Half of the free cell around the node: agent rings should stay inside it. */
  reach: number;
  /** Draw the id inside the circle (it fits) or under it; `label` false = too dense, id on hover only. */
  labelInside: boolean;
  label: boolean;
}

export interface Berth {
  key: BerthKey;
  x: number; y: number; w: number; h: number;
  /** Top-left of the dot grid, its column count and pitch. */
  ox: number; oy: number; cols: number; cell: number;
}

export interface SwarmLayout {
  width: number; height: number;
  berths: Berth[];
  plates: Plate[];
  nodes: FeatureNode[];
  nodeIndex: Map<string, number>;
  /** Base radius of an agent dot and centre-to-centre pitch on a ring. */
  dotR: number;
  pitch: number;
  /** Area right of the berths (for the "no checklist yet" overlay). */
  field: { x: number; y: number; w: number; h: number };
}

const PAD = 14;
const GAP = 10;
export const PLATE_HEAD = 26;
const PLATE_PAD = 8;
export const UNCATEGORISED = '';

function ringDotRadius(n: number): number {
  if (n <= 12) return 6.5;
  if (n <= 40) return 5.2;
  if (n <= 100) return 4.2;
  if (n <= 300) return 3.1;
  if (n <= 600) return 2.6;
  return 2.25;
}

/** Best grid for `n` items in a w×h box: the column count that gives the largest square cell. */
function bestGrid(n: number, w: number, h: number): { cols: number; rows: number; cw: number; ch: number; side: number } {
  let best = { cols: 1, rows: n, cw: w, ch: h / Math.max(1, n), side: 0 };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const cw = w / cols, ch = h / rows;
    const side = Math.min(cw, ch);
    if (side > best.side + 0.01) best = { cols, rows, cw, ch, side };
  }
  return best;
}

/** Split `weights` into `rows` consecutive runs with sums as even as possible (greedy on the running target). */
function splitRows(weights: number[], rows: number): number[][] {
  const total = weights.reduce((a, b) => a + b, 0);
  const out: number[][] = [];
  let i = 0, acc = 0;
  for (let r = 0; r < rows; r++) {
    const target = (total * (r + 1)) / rows;
    const row: number[] = [];
    const mustLeave = rows - r - 1; // keep at least one item for each remaining row
    while (i < weights.length - mustLeave) {
      const w = weights[i]!;
      // take the item if that lands closer to the target than stopping here (always take the first)
      if (row.length > 0 && Math.abs(acc + w - target) > Math.abs(acc - target)) break;
      row.push(i);
      acc += w;
      i++;
    }
    out.push(row);
  }
  while (i < weights.length) out[out.length - 1]!.push(i++);
  return out.filter((r) => r.length > 0);
}

export function buildLayout(width: number, height: number, features: readonly Feature[], agentCount: number): SwarmLayout {
  const n = Math.max(1, agentCount);

  // ---- berths: a column on the left, four equal plates, each able to hold the whole team
  const bw = Math.min(n <= 400 ? 216 : 256, Math.max(120, width * 0.24));
  const bh = (height - PAD * 2 - GAP * (BERTHS.length - 1)) / BERTHS.length;
  const gw = bw - PLATE_PAD * 2, gh = Math.max(10, bh - PLATE_HEAD - PLATE_PAD - 4);
  let cell = Math.min(24, Math.sqrt((gw * gh) / n));
  let cols = Math.max(1, Math.floor(gw / cell));
  while (cell > 2 && Math.ceil(n / cols) * cell > gh) {
    cell *= 0.96;
    cols = Math.max(1, Math.floor(gw / cell));
  }
  const dotR = Math.max(1.4, Math.min(ringDotRadius(n), cell * 0.4));
  const berths: Berth[] = BERTHS.map((key, i) => {
    const y = PAD + i * (bh + GAP);
    return { key, x: PAD, y, w: bw, h: bh, ox: PAD + PLATE_PAD + (gw - cols * cell) / 2, oy: y + PLATE_HEAD + 4, cols, cell };
  });

  // ---- category plates: rows of plates, area proportional to the number of features in each
  const field = { x: PAD + bw + GAP + 4, y: PAD, w: Math.max(40, width - (PAD + bw + GAP + 4) - PAD), h: height - PAD * 2 };
  const cats: { name: string; items: number[] }[] = [];
  const catIndex = new Map<string, number>();
  features.forEach((f, i) => {
    const name = f.category || UNCATEGORISED;
    let ci = catIndex.get(name);
    if (ci === undefined) {
      ci = cats.length;
      catIndex.set(name, ci);
      cats.push({ name, items: [] });
    }
    cats[ci]!.items.push(i);
  });

  const weights = cats.map((c) => c.items.length);
  const inner = (w: number, h: number) => ({ w: Math.max(8, w - PLATE_PAD * 2), h: Math.max(8, h - PLATE_HEAD - PLATE_PAD) });
  let bestRows: { rows: number[][]; score: number } | null = null;
  for (let r = 1; r <= Math.min(cats.length, 8); r++) {
    const rows = splitRows(weights, r);
    const total = weights.reduce((a, b) => a + b, 0);
    const availH = field.h - GAP * (rows.length - 1);
    let minSide = Infinity, sum = 0;
    for (const row of rows) {
      const rowW = row.reduce((a, ci) => a + weights[ci]!, 0);
      const h = (availH * rowW) / total;
      const availW = field.w - GAP * (row.length - 1);
      for (const ci of row) {
        const box = inner((availW * weights[ci]!) / rowW, h);
        const side = bestGrid(weights[ci]!, box.w, box.h).side;
        minSide = Math.min(minSide, side);
        sum += side;
      }
    }
    const score = minSide + (sum / cats.length) * 0.25;
    if (!bestRows || score > bestRows.score + 0.01) bestRows = { rows, score };
  }

  const plates: Plate[] = [];
  const nodes: FeatureNode[] = new Array(features.length);
  let minSide = Infinity;
  if (bestRows) {
    const total = weights.reduce((a, b) => a + b, 0);
    const availH = field.h - GAP * (bestRows.rows.length - 1);
    let y = field.y;
    for (const row of bestRows.rows) {
      const rowW = row.reduce((a, ci) => a + weights[ci]!, 0);
      const h = (availH * rowW) / total;
      const availW = field.w - GAP * (row.length - 1);
      let x = field.x;
      for (const ci of row) {
        const cat = cats[ci]!;
        const w = (availW * weights[ci]!) / rowW;
        const box = inner(w, h);
        const grid = bestGrid(cat.items.length, box.w, box.h);
        const plate: Plate = { name: cat.name, x, y, w, h, nodes: [] };
        const pi = plates.length;
        plates.push(plate);
        const side = grid.side;
        minSide = Math.min(minSide, side);
        cat.items.forEach((fi, k) => {
          const rowI = Math.floor(k / grid.cols), colI = k % grid.cols;
          // centre an incomplete last row
          const inRow = rowI === grid.rows - 1 ? cat.items.length - rowI * grid.cols : grid.cols;
          const offset = ((grid.cols - inRow) * grid.cw) / 2;
          nodes[fi] = {
            id: features[fi]!.id, plate: pi,
            x: x + PLATE_PAD + offset + (colI + 0.5) * grid.cw,
            y: y + PLATE_HEAD + (rowI + 0.5) * grid.ch,
            r: 0, reach: side / 2 - 1, labelInside: false, label: side >= 40,
          };
          plate.nodes.push(fi);
        });
        x += w + GAP;
      }
      y += h + GAP;
    }
  }

  // one circle size for the whole checklist (set by the tightest plate), so rows of different height still read as one grid
  const r = Math.max(3, Math.min(21, minSide * 0.16));
  const nodeIndex = new Map<string, number>();
  nodes.forEach((nd, i) => {
    nd.r = r;
    nd.labelInside = r >= 11.5 && nd.id.length <= 4;
    nd.label ||= nd.labelInside;
    nodeIndex.set(nd.id, i);
  });
  return { width, height, berths, plates, nodes, nodeIndex, dotR, pitch: dotR * 2 + Math.max(1.4, dotR * 0.55), field };
}

/**
 * Ring slots around a feature for `count` agents, written into `out` as dx,dy pairs relative to the node centre.
 * Rings fill from the inside; the agents of each ring are spread evenly around it, odd rings rotated by half a
 * step. When the rings would leave the node's cell they are tightened (down to 40 %) instead. Returns the scale
 * applied to pitch and dot radius.
 */
export function ringSlots(count: number, node: FeatureNode, dotR: number, pitch: number, out: Float32Array): number {
  if (count <= 0) return 1;
  let scale = 1;
  for (;;) {
    const sp = pitch * scale;
    const r0 = node.r + dotR * scale + 5;
    let left = count, k = 0;
    while (left > 0) {
      left -= Math.max(1, Math.floor((2 * Math.PI * (r0 + k * sp)) / sp));
      k++;
    }
    if (r0 + (k - 1) * sp + dotR * scale <= node.reach || scale <= 0.4) break;
    scale -= 0.075;
  }
  const sp = pitch * scale;
  const r0 = node.r + dotR * scale + 5;
  let placed = 0, k = 0;
  while (placed < count) {
    const rad = r0 + k * sp;
    const cap = Math.max(1, Math.floor((2 * Math.PI * rad) / sp));
    const m = Math.min(cap, count - placed);
    const phase = -Math.PI / 2 + (k % 2 ? Math.PI / m : 0);
    for (let j = 0; j < m; j++) {
      const a = phase + (2 * Math.PI * j) / m;
      out[(placed + j) * 2] = Math.cos(a) * rad;
      out[(placed + j) * 2 + 1] = Math.sin(a) * rad;
    }
    placed += m;
    k++;
  }
  return scale;
}
