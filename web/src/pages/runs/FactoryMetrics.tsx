import { useMemo, type ReactNode } from 'react';
import type { RunSummary } from '../../api/types';
import { Card } from '../../components/Card';
import { Icon } from '../../components/Icon';
import { Pill } from '../../components/Pill';
import { Stat } from '../../components/Stat';
import { Tooltip } from '../../components/Tooltip';
import { useT } from '../../i18n';
import { fmtInt, fmtPct, fmtSpan, fmtUsd } from '../../lib/format';
import { factoryMetrics } from '../../lib/metrics';
import s from './runs.module.css';

/** A rate with one decimal ("8.7"), or a dash while there is none. */
export function rate1(n: number | null): string {
  return n == null ? '–' : n.toFixed(1);
}

interface TileProps {
  label: string;
  /** The metric's definition, shown on hovering its name. */
  hint: string;
  value: number | null;
  format: (n: number) => string;
  suffix?: ReactNode;
  /** The numbers behind the value. */
  sub: string;
}

function Tile({ label, hint, value, format, suffix, sub }: TileProps) {
  return (
    <Stat
      size="sm" value={value} format={format} suffix={suffix} sub={sub}
      label={<Tooltip content={hint}><span className={s.kpiLabel}>{label}</span></Tooltip>}
    />
  );
}

/**
 * 工厂指标: what the listed runs come to. Simulated runs are synthetic data (DASHBOARD.md §0), so the real runs are
 * pooled without them; while there is no real run the simulated ones stand in, and the card says so.
 */
export function FactoryMetrics({ runs }: { runs: readonly RunSummary[] }) {
  const t = useT();
  const { m, simulated } = useMemo(() => {
    const real = runs.filter((r) => r.kind === 'real');
    return { m: factoryMetrics(real.length > 0 ? real : runs), simulated: real.length === 0 };
  }, [runs]);
  return (
    <Card
      title={t('runs.metrics.title')}
      actions={(
        <>
          {simulated && <Pill tone="bad" variant="solid" size="sm"><Icon name="flask" size={10} />{t('common.app.sim')}</Pill>}
          <span>{t(simulated ? 'runs.metrics.scopeSim' : 'runs.metrics.scopeReal', { n: m.runs })}</span>
        </>
      )}
      caption={t(simulated ? 'runs.metrics.captionSim' : 'runs.metrics.caption')}
    >
      <div className={s.kpis}>
        <Tile
          label={t('runs.metrics.success')} hint={t('runs.metrics.successHint')} value={m.successRate} format={fmtPct}
          sub={t('runs.metrics.successSub', { done: m.completed, ended: m.ended, active: m.active })}
        />
        <Tile
          label={t('runs.metrics.delivered')} hint={`${t('runs.metrics.deliveredHint')} ${t('runs.metrics.throughputHint')}`}
          value={m.featuresPassed} format={fmtInt} sub={t('runs.metrics.deliveredSub', { v: rate1(m.throughput) })}
        />
        <Tile
          label={t('runs.metrics.cycle')} hint={t('runs.metrics.cycleHint')} value={m.cycleMs} format={fmtSpan}
          sub={t('runs.metrics.cycleSub', { n: m.roundsCompleted })}
        />
        <Tile
          label={t('runs.metrics.lead')} hint={`${t('runs.metrics.leadHint')} ${t('runs.metrics.mergesHint')}`}
          value={m.leadMs} format={fmtSpan} sub={t('runs.metrics.leadSub', { v: rate1(m.mergesPerHour) })}
        />
        <Tile
          label={t('runs.metrics.mergeRate')} hint={t('runs.metrics.mergeRateHint')} value={m.mergeRate} format={fmtPct}
          sub={t('runs.metrics.mergeRateSub', { merged: fmtInt(m.merged), rejected: fmtInt(m.rejected), conflict: fmtInt(m.conflict) })}
        />
        <Tile
          label={t('runs.metrics.perFeature')} hint={t('runs.metrics.perFeatureHint')} value={m.costPerFeature} format={(n) => fmtUsd(n, { cents: true })}
          sub={t('runs.metrics.perFeatureSub', { cost: fmtUsd(m.cost) })}
        />
        <Tile
          label={t('runs.metrics.interventions')} hint={t('runs.metrics.interventionsHint')} value={m.interventionsPerRun} format={rate1}
          suffix={t('runs.metrics.perRun')}
          sub={t('runs.metrics.interventionsSub', { nudges: fmtInt(m.nudges), blocks: fmtInt(m.blocks), disputes: fmtInt(m.disputes) })}
        />
        <Tile
          label={t('runs.metrics.flagRate')} hint={t('runs.metrics.flagRateHint')} value={m.flagRate} format={(n) => fmtPct(n, 1)}
          sub={t('runs.metrics.flagRateSub', { flagged: fmtInt(m.flagged), checked: fmtInt(m.checked), blocks: fmtInt(m.blocks), findings: fmtInt(m.findings) })}
        />
      </div>
    </Card>
  );
}
