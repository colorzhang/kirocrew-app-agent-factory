import { useMemo } from 'react';
import type { Moment } from '../../api/types';
import { Card } from '../../components/Card';
import { EChart, type EChartOption } from '../../components/EChart';
import { EmptyState } from '../../components/EmptyState';
import { useT } from '../../i18n';
import { fmtRunTime } from '../../lib/format';
import { roundMarks } from '../../lib/roundChart';
import { roundAt, scopeSteps } from '../../lib/rounds';
import { useCounter, useIterations, useLiveT, useMoments, usePassed, useRun } from '../../store/run';
import { useViewT } from '../../store/view';
import { useThemeColors, withAlpha, type ThemeColors } from '../../theme/colors';
import { passedInLastHour } from './pulse';
import s from './overview.module.css';

function momentColor(kind: string, c: ThemeColors): string {
  switch (kind) {
    case 'feature': return c.ok;
    case 'announce': case 'iteration': return c.accent;
    case 'table': return c.blue;
    case 'block': case 'regression': return c.bad;
    case 'finding': return c.violet;
    case 'nudge': return c.pink;
    case 'agent': return c.accent2;
    default: return c.muted;
  }
}

const esc = (text: string) => text.replace(/[&<>]/g, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'));

function countAt(passed: readonly [string, number][], t: number): number {
  let n = 0;
  for (const p of passed) if (p[1] <= t) n++;
  return n;
}

export function BurnUp() {
  const t = useT();
  const run = useRun();
  const sim = run?.kind === 'simulation';
  const liveT = useLiveT(sim ? 1000 : 5000);
  const passed = usePassed();
  const moments = useMoments();
  const iterations = useIterations();
  const total = useCounter('features_total');
  const viewT = useViewT();
  const c = useThemeColors();
  const T = viewT ?? liveT;
  const lastHour = passedInLastHour(passed, T);
  // re-layout the axis only every few seconds of wall time, not on every tick
  const endT = Math.max(60, Math.ceil(liveT / 30) * 30);

  const option = useMemo<EChartOption>(() => {
    const line: [number, number][] = [[0, 0]];
    passed.forEach((p, i) => line.push([p[1], i + 1]));
    line.push([Math.max(endT, passed[passed.length - 1]?.[1] ?? 0), passed.length]);
    const marks = moments.slice(-120).map((m: Moment) => ({
      value: [m.t, countAt(passed, m.t)], itemStyle: { color: momentColor(m.kind, c), borderColor: c.surface, borderWidth: 1 },
    }));
    const hours = endT >= 2 * 3600;
    const tick = [60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400].find((step) => endT / step <= 8) ?? 86400;
    const rounds = roundMarks(iterations, endT, c);
    const markLines: Record<string, unknown>[] = [...rounds.boundaries];
    // checklist size over time: it grows when a later round's spec lands. The last step carries the label; with one
    // round that is the whole line, flat at `total`.
    const steps = total > 0 ? scopeSteps(iterations, total).map(([x, n], i): [number, number] => [i === 0 ? 0 : Math.min(x, endT), n]) : [];
    const lastStep = steps[steps.length - 1];
    const scopeLine = lastStep
      ? [[
          { coord: lastStep, lineStyle: { color: c.line2, type: 'dashed' }, label: { formatter: t('overview.burn.target', { n: lastStep[1] }), position: 'insideEndTop', color: c.muted } },
          { coord: [endT, lastStep[1]] },
        ]]
      : [];
    if (viewT != null) markLines.push({ xAxis: viewT, lineStyle: { color: c.accent2, type: 'solid', width: 1.5 }, label: { formatter: t('overview.replayAt', { t: fmtRunTime(viewT) }), position: 'insideEndTop', color: c.accent2 } });
    return {
      animation: false,
      grid: { left: 6, right: 16, top: 16, bottom: 4, containLabel: true },
      xAxis: {
        type: 'value', min: 0, max: endT, interval: tick, splitLine: { show: false },
        axisLabel: { formatter: (v: number) => (hours ? `${Math.round((v / 3600) * 10) / 10}h` : `${Math.round(v / 60)}m`), hideOverlap: true, showMaxLabel: false },
        axisPointer: { snap: false, label: { show: false } },
      },
      yAxis: { type: 'value', min: 0, max: Math.max(total, passed.length, 1), minInterval: 1 },
      tooltip: {
        trigger: 'axis',
        formatter: (params: unknown) => {
          const first = (Array.isArray(params) ? params[0] : params) as { axisValue?: number } | undefined;
          const x = Number(first?.axisValue ?? 0);
          const near = moments.filter((m) => Math.abs(m.t - x) <= endT / 50).slice(-4);
          const rows = near.map((m) => `<div style="color:${momentColor(m.kind, c)};max-width:320px;white-space:normal">◆ <span style="color:${c.ink2}">${esc(m.title)}${m.detail ? ` — ${esc(m.detail.slice(0, 80))}` : ''}</span></div>`).join('');
          const round = iterations.length > 1 ? roundAt(iterations, x) : undefined;
          return `<div style="font-family:${c.mono}"><b>${fmtRunTime(x)}</b>${round ? ` · R${round.n}` : ''} · ${esc(t('overview.burn.readout', { n: countAt(passed, x), total: total || '–' }))}</div>${rows}`;
        },
      },
      series: [
        {
          type: 'line', step: 'end', data: line, symbol: 'none', z: 2,
          lineStyle: { color: c.accent, width: 2 }, areaStyle: { color: withAlpha(c.accent, 0.12) },
          markLine: { silent: true, symbol: 'none', animation: false, data: markLines },
          markArea: rounds.markArea,
        },
        { type: 'scatter', data: marks, symbol: 'diamond', symbolSize: 9, z: 3, silent: true },
        {
          type: 'line', step: 'end', data: steps, symbol: 'none', z: 1, silent: true,
          lineStyle: { color: c.line2, type: 'dashed', width: 1 },
          markLine: { silent: true, symbol: 'none', animation: false, data: scopeLine },
        },
      ],
    };
  }, [passed, moments, iterations, total, viewT, endT, c, t]);

  const started = (run?.started_at ?? null) != null;
  return (
    <Card
      title={t('overview.burn.title')} num="5" fill className={s.rowCard}
      actions={<span className={lastHour > 0 ? s.up : undefined}>{t('overview.lastHour', { n: lastHour })}</span>}
      caption={t('overview.burn.caption')}
    >
      {started
        ? <EChart option={option} height="100%" className={s.burnChart} />
        : <EmptyState compact title={t('overview.burn.empty')} hint={t('overview.burn.emptyHint')} />}
    </Card>
  );
}
