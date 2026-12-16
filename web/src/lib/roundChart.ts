// Drawing rounds behind time charts: one look for ECharts (mark areas / lines) and for canvases (bands + labels).
// Both take run-time seconds on the x axis. A run with a single round gets no decoration at all.
import type { Iteration } from '../api/types';
import type { Tone } from '../components/Stat';
import { withAlpha, type ThemeColors } from '../theme/colors';
import { roundBands, roundTone } from './rounds';

const TONE_KEY: Record<Tone, keyof ThemeColors> = {
  ink: 'ink', accent: 'accent', accent2: 'accent2', ok: 'ok', warn: 'warn', bad: 'bad', violet: 'violet', blue: 'blue', pink: 'pink', muted: 'muted',
};

/** Resolved color of a tone for canvases and charts (the CSS-variable flavour is components/Pill `toneVar`). */
export function toneColor(tone: Tone, c: ThemeColors): string {
  return c[TONE_KEY[tone]] as string;
}

/** A round's identity color, resolved for the current theme. */
export function roundColor(n: number, c: ThemeColors): string {
  return toneColor(roundTone(n), c);
}

/**
 * ECharts pieces for a chart whose x axis is run-time seconds: `markArea` (attach to one series) tints each round and
 * labels it "R1 …" along the top; `boundaries` are markLine entries (merge them into a series' markLine data) at the
 * moments a later round began. Both are empty for single-round runs.
 */
export function roundMarks(iterations: readonly Iteration[], endT: number, c: ThemeColors): { markArea: Record<string, unknown>; boundaries: Record<string, unknown>[] } {
  if (iterations.length < 2) return { markArea: { silent: true, data: [] }, boundaries: [] };
  const bands = roundBands(iterations, endT);
  return {
    markArea: {
      silent: true, animation: false,
      label: { position: 'insideTopLeft', distance: 4, fontFamily: c.mono, fontSize: 10.5, fontWeight: 600 },
      data: bands.filter((b) => b.t1 > b.t0).map((b) => [
        { name: `R${b.n}`, xAxis: b.t0, itemStyle: { color: withAlpha(roundColor(b.n, c), b.n % 2 ? 0.05 : 0.1) }, label: { color: roundColor(b.n, c) } },
        { xAxis: b.t1 },
      ]),
    },
    boundaries: bands.slice(1).map((b) => ({
      xAxis: b.t0, lineStyle: { color: roundColor(b.n, c), type: 'dashed', width: 1 }, label: { show: false }, symbol: 'none',
    })),
  };
}

/**
 * Canvas flavour: tinted bands between `top` and `bottom`, a dashed line where each later round began and an "R2"
 * label at the top-left of every band wide enough to hold it. `X` maps run-time seconds to canvas x.
 */
export function drawRoundBands(
  ctx: CanvasRenderingContext2D, iterations: readonly Iteration[], endT: number, X: (t: number) => number,
  top: number, bottom: number, c: ThemeColors, opts: { labels?: boolean; labelY?: number } = {},
) {
  if (iterations.length < 2) return;
  const bands = roundBands(iterations, endT);
  ctx.save();
  ctx.font = `600 10px ${c.mono}`;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  for (const b of bands) {
    const x0 = X(b.t0), x1 = X(b.t1);
    const color = roundColor(b.n, c);
    if (x1 > x0) {
      ctx.fillStyle = withAlpha(color, b.n % 2 ? 0.05 : 0.1);
      ctx.fillRect(x0, top, x1 - x0, bottom - top);
    }
    if (b.n > 1) {
      ctx.strokeStyle = withAlpha(color, 0.8);
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(Math.round(x0) + 0.5, top);
      ctx.lineTo(Math.round(x0) + 0.5, bottom);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (opts.labels !== false && x1 - x0 >= 20) {
      ctx.fillStyle = color;
      ctx.fillText(`R${b.n}`, x0 + 4, opts.labelY ?? top + 2);
    }
  }
  ctx.restore();
}
