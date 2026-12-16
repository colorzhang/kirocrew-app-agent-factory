import { useMemo } from 'react';
import { Card } from '../../components/Card';
import { EChart, type EChartOption } from '../../components/EChart';
import { EmptyState } from '../../components/EmptyState';
import { useT } from '../../i18n';
import { fmtRunTime } from '../../lib/format';
import { roundColor, roundMarks } from '../../lib/roundChart';
import { roundAt, scopeSteps } from '../../lib/rounds';
import { useCounter, useIterations, useLiveT, usePassed, useRun } from '../../store/run';
import { useViewT } from '../../store/view';
import { useThemeColors, withAlpha } from '../../theme/colors';
import { escHtml as esc, paramNumber } from './model';
import s from './iterations.module.css';

/** Value of a `[t, value]` step list at run time `x` (0 before the first step). */
function stepAt(steps: readonly [number, number][], x: number): number {
  let value = 0;
  for (const [t, v] of steps) if (t <= x) value = v;
  return value;
}

/** 9.3 范围与完成: the checklist grows when a round's spec lands; the passed line climbs towards it. */
export function ScopeChart() {
  const t = useT();
  const run = useRun();
  const iterations = useIterations();
  const passed = usePassed();
  const total = useCounter('features_total');
  const liveT = useLiveT(run?.kind === 'simulation' ? 1000 : 5000);
  const viewT = useViewT();
  const c = useThemeColors();
  // re-layout the axis only every few seconds of wall time, not on every tick
  const endT = Math.max(60, Math.ceil(liveT / 30) * 30);

  const option = useMemo<EChartOption>(() => {
    const scope = scopeSteps(iterations, total);
    const passedSteps = passed.map((p): [number, number] => [p[1], 0]).sort((a, b) => a[0] - b[0]);
    passedSteps.forEach((p, i) => { p[1] = i + 1; });
    const end = Math.max(endT, passedSteps[passedSteps.length - 1]?.[0] ?? 0);
    // Both lines on one set of x values, as explicit stairs, so the gap between them can be stacked on the passed line.
    const xs = [...new Set([0, end, ...scope.map((p) => p[0]), ...passedSteps.map((p) => p[0])])].filter((x) => x <= end).sort((a, b) => a - b);
    const passedLine: [number, number][] = [], gapLine: [number, number][] = [];
    let p = 0, sc = 0;
    xs.forEach((x, i) => {
      const p1 = stepAt(passedSteps, x), sc1 = stepAt(scope, x);
      if (i > 0 && (p1 !== p || sc1 !== sc)) {
        passedLine.push([x, p]);
        gapLine.push([x, Math.max(0, sc - p)]);
      }
      p = p1;
      sc = sc1;
      passedLine.push([x, p]);
      gapLine.push([x, Math.max(0, sc - p)]);
    });
    const multi = iterations.length > 1;
    // Where the checklist grew, and by how much (labels only when there is more than one round to tell apart).
    const grew = scope
      .map(([x, size], i) => ({ n: iterations[i]?.n ?? i + 1, x, size, added: size - (scope[i - 1]?.[1] ?? 0) }))
      .filter((g) => multi && g.added > 0);
    const marks = roundMarks(iterations, end, c);
    const lines: Record<string, unknown>[] = [...marks.boundaries];
    if (viewT != null) lines.push({ xAxis: viewT, lineStyle: { color: c.accent2, type: 'solid', width: 1.5 }, label: { formatter: t('rounds.replayAt', { t: fmtRunTime(viewT) }), position: 'insideEndTop', color: c.accent2 } });
    const hours = end >= 2 * 3600;
    const tick = [60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400].find((step) => end / step <= 8) ?? 86400;
    return {
      animation: false,
      grid: { left: 6, right: 16, top: 18, bottom: 4, containLabel: true },
      xAxis: {
        type: 'value', min: 0, max: end, interval: tick, splitLine: { show: false },
        axisLabel: { formatter: (v: number) => (hours ? `${Math.round((v / 3600) * 10) / 10}h` : `${Math.round(v / 60)}m`), hideOverlap: true, showMaxLabel: false },
        axisPointer: { snap: false, label: { show: false } },
      },
      // headroom on multi-round runs: the "+N" marks sit above the checklist line, below the round labels along the top
      yAxis: { type: 'value', min: 0, max: Math.ceil(Math.max(total, passedSteps.length, 1) * (multi ? 1.14 : 1)), minInterval: 1 },
      tooltip: {
        trigger: 'axis',
        formatter: (params: unknown) => {
          const x = paramNumber(params, 'axisValue') ?? 0;
          const round = roundAt(iterations, x);
          const n = stepAt(passedSteps, x), size = stepAt(scope, x);
          const mark = round && multi ? ` · <span style="color:${roundColor(round.n, c)}">R${round.n}</span>` : '';
          return `<div style="font-family:${c.mono}"><b>${fmtRunTime(x)}</b>${mark}</div>`
            + `<div>${esc(t('rounds.scope.readout', { n, total: size }))}</div>`
            + `<div style="color:${c.muted}">${esc(t('rounds.scope.left', { n: Math.max(0, size - n) }))}</div>`;
        },
      },
      series: [
        {
          name: t('rounds.scope.passed'), type: 'line', stack: 'scope', data: passedLine, symbol: 'none', z: 3,
          lineStyle: { color: c.accent, width: 2 }, areaStyle: { color: withAlpha(c.accent, 0.14) },
          markLine: { silent: true, symbol: 'none', animation: false, data: lines },
          markArea: marks.markArea,
        },
        {
          name: t('rounds.scope.size'), type: 'line', stack: 'scope', data: gapLine, symbol: 'none', z: 2,
          lineStyle: { color: c.ink2, width: 1.6 }, areaStyle: { color: withAlpha(c.muted, 0.16) },
        },
        {
          type: 'scatter', silent: true, z: 4, symbol: 'circle', symbolSize: 7,
          data: grew.map((g) => ({
            value: [g.x, g.size], itemStyle: { color: roundColor(g.n, c), borderColor: c.surface, borderWidth: 1 },
            label: { show: true, formatter: `+${g.added}`, position: [9, -15], color: roundColor(g.n, c), fontFamily: c.mono, fontSize: 11, fontWeight: 600 },
          })),
        },
      ],
    };
  }, [iterations, passed, total, viewT, endT, c, t]);

  return (
    <Card
      span={7} num="9.3" title={t('rounds.scope.title')} className={s.chartCard} bodyClassName={s.chartBody} caption={t('rounds.scope.caption')}
      actions={(
        <span className={s.chartLegend}>
          <span><i className={s.lgLineScope} />{t('rounds.scope.size')}</span>
          <span><i className={s.lgLinePassed} />{t('rounds.scope.passed')}</span>
          <span><i className={s.lgGap} />{t('rounds.scope.gap')}</span>
        </span>
      )}
    >
      {total > 0 || passed.length > 0
        ? <EChart option={option} height={300} />
        : <EmptyState compact title={t('rounds.scope.empty')} hint={t('rounds.scope.emptyHint')} />}
    </Card>
  );
}
