import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, LineChart, PieChart, ScatterChart } from 'echarts/charts';
import {
  DatasetComponent, DataZoomComponent, GridComponent, LegendComponent, MarkAreaComponent, MarkLineComponent, MarkPointComponent,
  TitleComponent, TooltipComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsCoreOption, EChartsType } from 'echarts/core';
import { useTheme } from '../store/view';
import { themeColors, withAlpha, type ThemeColors } from '../theme/colors';

echarts.use([
  LineChart, BarChart, PieChart, ScatterChart, GridComponent, TooltipComponent, LegendComponent, DatasetComponent,
  MarkLineComponent, MarkPointComponent, MarkAreaComponent, DataZoomComponent, TitleComponent, CanvasRenderer,
]);

export type EChartOption = EChartsCoreOption;

/** The ECharts theme object derived from the CSS variables (exported for charts that need the palette). */
export function buildEChartTheme(c: ThemeColors): Record<string, unknown> {
  const axis = {
    axisLine: { lineStyle: { color: c.line2 } },
    axisTick: { lineStyle: { color: c.line2 } },
    axisLabel: { color: c.muted, fontFamily: c.mono, fontSize: 11 },
    splitLine: { lineStyle: { color: c.line, type: 'dashed' } },
    nameTextStyle: { color: c.muted, fontSize: 11 },
  };
  return {
    color: [c.accent, c.accent2, c.violet, c.ok, c.blue, c.pink, c.warn, c.bad, c.muted],
    backgroundColor: 'transparent',
    textStyle: { fontFamily: c.sans, color: c.ink2 },
    title: { textStyle: { color: c.ink, fontFamily: c.serif, fontSize: 14 }, subtextStyle: { color: c.muted } },
    grid: { left: 8, right: 12, top: 28, bottom: 8, containLabel: true },
    legend: { textStyle: { color: c.ink2, fontSize: 12 }, inactiveColor: c.faint, itemWidth: 12, itemHeight: 8, icon: 'roundRect', top: 0, right: 0 },
    tooltip: {
      backgroundColor: c.surface2, borderColor: c.line2, borderWidth: 1, padding: [6, 10],
      textStyle: { color: c.ink, fontSize: 12.5 },
      axisPointer: { lineStyle: { color: c.muted, type: 'dashed' }, crossStyle: { color: c.muted }, shadowStyle: { color: withAlpha(c.muted, 0.12) } },
      extraCssText: 'box-shadow:none;border-radius:6px;',
    },
    categoryAxis: { ...axis, splitLine: { show: false } },
    valueAxis: { ...axis, axisLine: { show: false } },
    timeAxis: axis,
    logAxis: axis,
    line: { symbol: 'none', lineStyle: { width: 1.6 }, smooth: false },
    bar: { itemStyle: { borderRadius: [2, 2, 0, 0] } },
    pie: { itemStyle: { borderColor: c.surface, borderWidth: 2 }, label: { color: c.ink2 } },
    markLine: { lineStyle: { color: c.muted }, label: { color: c.muted, fontSize: 11 } },
    dataZoom: { borderColor: c.line, textStyle: { color: c.muted }, fillerColor: withAlpha(c.accent, 0.12), handleStyle: { color: c.accent } },
  };
}

export interface EChartProps {
  /** Any ECharts option. Colors not set explicitly come from the theme; for explicit colors read useThemeColors(). */
  option: EChartOption;
  /** CSS height; width fills the parent. Default 260. */
  height?: number | string;
  /** Replace instead of merge on option change (use when series come and go). Default false. */
  notMerge?: boolean;
  /** ECharts event handlers, e.g. { click: (params) => … }. */
  onEvents?: Record<string, (params: unknown) => void>;
  /** Access to the instance (dispatchAction, etc.). Called with null on dispose. */
  onChart?: (chart: EChartsType | null) => void;
  className?: string;
}

/**
 * Thin ECharts wrapper: themed from CSS variables, re-themed when the theme switches, resized with its container.
 * Bundled chart types: line, bar, pie, scatter (+ grid, tooltip, legend, dataset, markLine/Point/Area, dataZoom, title).
 */
export function EChart({ option, height = 260, notMerge = false, onEvents, onChart, className }: EChartProps) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<EChartsType | null>(null);
  const theme = useTheme();
  const latest = useRef({ option, onEvents, onChart });
  latest.current = { option, onEvents, onChart };

  useEffect(() => {
    const node = el.current;
    if (!node) return;
    const inst = echarts.init(node, buildEChartTheme(themeColors()), { renderer: 'canvas' });
    chart.current = inst;
    inst.setOption(latest.current.option);
    // Route through the ref so handlers can change without re-binding.
    const bound = new Set<string>();
    for (const name of Object.keys(latest.current.onEvents ?? {})) {
      bound.add(name);
      inst.on(name, (p) => latest.current.onEvents?.[name]?.(p));
    }
    latest.current.onChart?.(inst);
    const ro = new ResizeObserver(() => inst.resize());
    ro.observe(node);
    return () => {
      ro.disconnect();
      latest.current.onChart?.(null);
      inst.dispose();
      chart.current = null;
    };
  }, [theme]);

  useEffect(() => {
    chart.current?.setOption(option, notMerge);
  }, [option, notMerge]);

  return <div ref={el} className={className} style={{ width: '100%', height }} />;
}
