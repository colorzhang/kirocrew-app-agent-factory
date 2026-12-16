// Chart plumbing shared by the economics charts: one run-time x-axis, one tooltip, the replay cursor, and
// linked axis pointers (hovering one chart shows the same moment on the others).
import { connect } from 'echarts/core';
import type { EChartsType } from 'echarts/core';
import type { Iteration } from '../../api/types';
import { fmtRunTime } from '../../lib/format';
import { roundMarks } from '../../lib/roundChart';
import type { ThemeColors } from '../../theme/colors';

const GROUP = 'af-econ';
connect(GROUP);
export function linkChart(chart: EChartsType | null) {
  if (chart) chart.group = GROUP;
}

/** Tick spacing in seconds for an axis that ends at `xMax`. */
function tickStep(xMax: number): number {
  const h = xMax / 3600;
  if (h <= 1) return 600;
  if (h <= 3) return 1800;
  if (h <= 8) return 3600;
  if (h <= 16) return 7200;
  if (h <= 48) return 6 * 3600;
  return 24 * 3600;
}

/** "1:30" (h:mm of run time). */
export function fmtHm(seconds: number): string {
  const m = Math.round(seconds / 60);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}

/** Right-hand end shared by every time chart: the latest data point, with a floor so an empty run still has an axis. */
export function axisEnd(lastT: number): number {
  return Math.max(600, lastT);
}

export function timeAxis(xMax: number) {
  return {
    type: 'value' as const, min: 0, max: xMax, interval: tickStep(xMax),
    axisLabel: { formatter: (v: number) => fmtHm(v), hideOverlap: true },
    splitLine: { show: false },
    axisPointer: { label: { formatter: (p: { value: number }) => fmtRunTime(p.value) } },
  };
}

interface TipParam { seriesName: string; marker: string; value: [number, number | null] | number; axisValue: number }

/** Axis tooltip: "T+hh:mm:ss" header, one row per series. `fmt` formats a value (optionally per series name). */
export function timeTooltip(fmt: (v: number, series: string) => string, opts: { total?: string; skipZero?: boolean } = {}) {
  return {
    trigger: 'axis' as const,
    formatter: (raw: unknown) => {
      const params = raw as TipParam[];
      if (!params.length) return '';
      const first = params[0]!;
      const x = Array.isArray(first.value) ? first.value[0] : first.axisValue;
      let sum = 0;
      const rows = params.map((p) => {
        const v = Array.isArray(p.value) ? p.value[1] : p.value;
        if (v == null || (opts.skipZero && v === 0)) return '';
        sum += v;
        return `<div style="display:flex;justify-content:space-between;gap:18px"><span>${p.marker}${p.seriesName}</span><b style="font-family:var(--mono)">${fmt(v, p.seriesName)}</b></div>`;
      }).join('');
      const total = opts.total ? `<div style="display:flex;justify-content:space-between;gap:18px;border-top:1px dashed var(--line-2);margin-top:3px;padding-top:3px"><span>${opts.total}</span><b style="font-family:var(--mono)">${fmt(sum, '')}</b></div>` : '';
      return `<div style="font-family:var(--mono);color:var(--muted);margin-bottom:3px">${fmtRunTime(x)}</div>${rows}${total}`;
    },
  };
}

/** Vertical replay cursor as a markLine (attach to the first series). An empty `data` clears it in merge mode. */
export function cursorLine(viewT: number | null, c: ThemeColors, label: string, extra: unknown[] = []) {
  const data: unknown[] = [...extra];
  if (viewT != null) {
    data.push({
      xAxis: viewT, lineStyle: { color: c.accent2, type: 'solid', width: 1.5 },
      // ECharts rotates markLine labels along a vertical line; a dot at the top end marks the cursor instead.
      label: { show: false }, symbol: ['circle', 'none'], symbolSize: 7, name: label,
    });
  }
  return { symbol: 'none', silent: true, animation: false, data };
}

/**
 * Marks for the first series of a run-time chart (spread it into the series): the replay cursor plus, for runs with
 * more than one round, a tinted band per round and a dashed line where each later round began. `extra` are further
 * markLine entries (a budget line). A single-round run gets exactly the cursor line and an empty mark area.
 */
export function roundCursor(iterations: readonly Iteration[], end: number, viewT: number | null, c: ThemeColors, label: string, extra: unknown[] = []) {
  const { markArea, boundaries } = roundMarks(iterations, end, c);
  return { markLine: cursorLine(viewT, c, label, [...extra, ...boundaries]), markArea };
}
