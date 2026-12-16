import { useEffect, useRef } from 'react';
import { useTheme } from '../store/view';
import { themeColors, withAlpha, type ThemeColors } from '../theme/colors';

type ColorKey = { [K in keyof ThemeColors]: ThemeColors[K] extends string ? K : never }[keyof ThemeColors];

export interface SparklineProps {
  data: readonly number[];
  /** CSS px. Width defaults to 100% of the parent. */
  width?: number;
  height?: number;
  /** A ThemeColors key ('accent', 'ok', 'blue' …). Default 'accent'. */
  color?: ColorKey;
  /** Fill under the line. */
  fill?: boolean;
  /** Step chart (counters that jump) instead of a polyline. */
  step?: boolean;
  /** Fixed y range; default = data extent (min pinned to 0 when all values are ≥ 0). */
  min?: number;
  max?: number;
  /** Dot on the last point. */
  dot?: boolean;
  className?: string;
}

/** Tiny canvas line / step chart with no axes. Redraws on data, size and theme changes. */
export function Sparkline({ data, width, height = 28, color = 'accent', fill = true, step, min, max, dot = true, className }: SparklineProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const theme = useTheme();

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const draw = () => {
      const w = canvas.clientWidth, h = canvas.clientHeight;
      if (!w || !h) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const n = data.length;
      const c = themeColors();
      const stroke = c[color];
      if (n < 2) {
        ctx.strokeStyle = c.line2;
        ctx.setLineDash([2, 3]);
        ctx.beginPath(); ctx.moveTo(0, h - 1.5); ctx.lineTo(w, h - 1.5); ctx.stroke();
        return;
      }
      let lo = min ?? Infinity, hi = max ?? -Infinity;
      if (min == null || max == null) {
        for (const v of data) { if (min == null && v < lo) lo = v; if (max == null && v > hi) hi = v; }
        if (min == null && lo > 0) lo = 0;
      }
      if (hi <= lo) hi = lo + 1;
      const pad = 2;
      const x = (i: number) => (i / (n - 1)) * (w - pad * 2) + pad;
      const y = (v: number) => h - pad - ((v - lo) / (hi - lo)) * (h - pad * 2);
      ctx.beginPath();
      ctx.moveTo(x(0), y(data[0]!));
      for (let i = 1; i < n; i++) {
        if (step) ctx.lineTo(x(i), y(data[i - 1]!));
        ctx.lineTo(x(i), y(data[i]!));
      }
      ctx.lineWidth = 1.5;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = stroke;
      ctx.stroke();
      if (fill) {
        ctx.lineTo(x(n - 1), h);
        ctx.lineTo(x(0), h);
        ctx.closePath();
        ctx.fillStyle = withAlpha(stroke, 0.14);
        ctx.fill();
      }
      if (dot) {
        ctx.beginPath();
        ctx.arc(x(n - 1), y(data[n - 1]!), 2.2, 0, Math.PI * 2);
        ctx.fillStyle = stroke;
        ctx.fill();
      }
    };
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [data, color, fill, step, min, max, dot, theme]);

  return <canvas ref={ref} className={className} style={{ width: width ?? '100%', height, display: 'block' }} aria-hidden />;
}
