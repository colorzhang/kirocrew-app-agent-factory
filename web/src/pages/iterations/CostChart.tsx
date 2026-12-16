import { useMemo } from 'react';
import { Card } from '../../components/Card';
import { EChart, type EChartOption } from '../../components/EChart';
import { useT } from '../../i18n';
import { fmtSpan, fmtUsd } from '../../lib/format';
import { roundColor } from '../../lib/roundChart';
import { useThemeColors, withAlpha } from '../../theme/colors';
import { escHtml as esc, fmtRate, paramNumber, type RoundsProps } from './model';
import s from './iterations.module.css';

/** 9.4 每轮成本与产出: what each round cost (spec + team) against the features it turned green. */
export function CostChart({ rows, selected, onSelect }: RoundsProps) {
  const t = useT();
  const c = useThemeColors();
  const selectedN = selected.n;

  const option = useMemo<EChartOption>(() => {
    const line = (label: string, value: string, color?: string) =>
      `<div style="display:flex;justify-content:space-between;gap:18px"><span${color ? ` style="color:${color}"` : ''}>${esc(label)}</span><b style="font-family:${c.mono}">${esc(value)}</b></div>`;
    return {
      animation: false,
      grid: { left: 6, right: 6, top: 22, bottom: 4, containLabel: true },
      xAxis: {
        type: 'category', data: rows.map((r) => `R${r.n}`), axisTick: { show: false },
        axisLabel: { fontWeight: 600, color: (_: string, i: number) => roundColor(rows[i]?.n ?? 1, c) },
      },
      yAxis: [
        { type: 'value', min: 0, axisLabel: { formatter: (v: number) => fmtUsd(v, { cents: false }) } },
        { type: 'value', min: 0, minInterval: 1, splitLine: { show: false } },
      ],
      tooltip: {
        trigger: 'axis', axisPointer: { type: 'shadow' },
        formatter: (params: unknown) => {
          const r = rows[paramNumber(params, 'dataIndex') ?? -1];
          if (!r) return '';
          const { v } = r;
          return `<div style="font-family:${c.mono};margin-bottom:3px"><b style="color:${roundColor(r.n, c)}">R${r.n}</b> · ${esc(t(`common.round.phase.${v.phase}`))}</div>`
            + line(t('rounds.cost.spec'), fmtUsd(v.specCost), c.violet)
            + line(t('rounds.cost.dev'), fmtUsd(v.devCost), roundColor(r.n, c))
            + line(t('rounds.cost.total'), fmtUsd(r.cost))
            + `<div style="border-top:1px dashed ${c.line2};margin:3px 0"></div>`
            + line(t('rounds.cost.done'), `${v.done} / ${v.scope}`)
            + line(t('rounds.cost.perFeature'), fmtUsd(r.perFeature))
            + line(t('rounds.cost.perHour'), fmtRate(r.perHour))
            + line(t('rounds.cost.time'), v.durationS > 0 ? fmtSpan(v.durationS * 1000) : '–');
        },
      },
      series: [
        {
          name: t('rounds.cost.spec'), type: 'bar', stack: 'cost', barMaxWidth: 54, data: rows.map((r) => r.v.specCost ?? 0),
          itemStyle: { color: withAlpha(c.violet, 0.4), borderColor: c.violet, borderWidth: 1, borderRadius: 0 },
        },
        {
          name: t('rounds.cost.dev'), type: 'bar', stack: 'cost', barMaxWidth: 54,
          data: rows.map((r) => ({
            value: r.v.devCost,
            itemStyle: { color: roundColor(r.n, c), borderColor: r.n === selectedN ? c.ink : 'transparent', borderWidth: r.n === selectedN ? 1.5 : 0 },
          })),
        },
        {
          name: t('rounds.cost.done'), type: 'line', yAxisIndex: 1, data: rows.map((r) => r.v.done), z: 5,
          symbol: 'circle', symbolSize: 8, lineStyle: { color: c.ink2, width: 1.6, type: 'dashed' },
          itemStyle: { color: c.ink, borderColor: c.surface, borderWidth: 1.5 },
          label: { show: true, position: 'top', color: c.ink, fontFamily: c.mono, fontSize: 11, fontWeight: 600 },
        },
      ],
    };
  }, [rows, selectedN, c, t]);

  return (
    <Card
      span={5} num="9.4" title={t('rounds.cost.title')} className={s.chartCard} bodyClassName={s.chartBody} caption={t('rounds.cost.caption')}
      actions={(
        <span className={s.chartLegend}>
          <span><i className={s.lgSpec} />{t('rounds.cost.spec')}</span>
          <span><i className={s.lgDev} />{t('rounds.cost.dev')}</span>
          <span><i className={s.lgDone} />{t('rounds.cost.done')}</span>
        </span>
      )}
    >
      <EChart option={option} height={300} onEvents={{ click: (p) => { const r = rows[paramNumber(p, 'dataIndex') ?? -1]; if (r) onSelect(r.n); } }} />
    </Card>
  );
}
