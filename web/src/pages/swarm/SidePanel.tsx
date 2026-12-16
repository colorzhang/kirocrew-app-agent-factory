import { useMemo } from 'react';
import { ActivityLegend } from '../../components/Activity';
import { Card } from '../../components/Card';
import { FeatureChip } from '../../components/Chips';
import { EmptyState } from '../../components/EmptyState';
import { NumberTween } from '../../components/NumberTween';
import { ProgressBar } from '../../components/Progress';
import { useT } from '../../i18n';
import { fmtPct, fmtRunTime } from '../../lib/format';
import { PLACES, topFeatures, type Place, type SwarmStats } from './model';
import s from './swarm.module.css';

const PLACE_COLOR: Record<Place, string> = {
  feature: 'var(--accent)', unknown: 'var(--violet)', idle: 'var(--act-idle)', wait: 'var(--act-wait)', off: 'var(--act-off)',
};

export interface SidePanelProps {
  stats: SwarmStats;
  passed: number;
  total: number;
  /** Replay cursor in run seconds, null = live. */
  replayT: number | null;
}

/** Right-hand panel: where the agents are, what they are doing, checklist progress, the busiest features. */
export function SidePanel({ stats, passed, total, replayT }: SidePanelProps) {
  const t = useT();
  const top = useMemo(() => topFeatures(stats, 5), [stats]);
  const topMax = top[0]?.count ?? 1;
  const n = Math.max(1, stats.total);
  return (
    <Card
      className={s.panel} bodyClassName={s.panelBody} flush
      caption={replayT == null ? t('swarm.panel.caption') : t('swarm.panel.captionReplay', { t: fmtRunTime(replayT) })}
    >
      <section className={s.sec}>
        <header className={s.secHead}>
          <span className="label">{t('swarm.panel.where')}</span>
          <span className={s.secNote}>{t('swarm.panel.agents', { n: stats.total })}</span>
        </header>
        <ProgressBar
          value={0} max={n} height={8}
          parts={PLACES.map((p) => ({ value: stats.places[p], color: PLACE_COLOR[p], title: t(`swarm.panel.place.${p}`) }))}
        />
        <ul className={s.places}>
          {PLACES.map((p) => (
            <li key={p} className={s.place}>
              <i className={s.swatch} style={{ background: PLACE_COLOR[p] }} />
              <span className={s.placeName}>{t(`swarm.panel.place.${p}`)}</span>
              <span className={s.placePct}>{fmtPct(stats.places[p] / n)}</span>
              <NumberTween className={s.placeNum} value={stats.places[p]} />
            </li>
          ))}
        </ul>
      </section>

      <section className={s.sec}>
        <header className={s.secHead}><span className="label">{t('swarm.panel.activity')}</span></header>
        <ActivityLegend className={s.legend} counts={stats.activities} bars layout="column" />
        <ul className={s.marks} aria-label={t('swarm.panel.marks')}>
          <li><i className={s.mkLead} />{t('swarm.panel.markLead')}</li>
          <li><i className={s.mkBlocked} />{t('swarm.panel.markBlocked')}{stats.blocked > 0 && <b>{stats.blocked}</b>}</li>
          <li><i className={s.mkRemoved} />{t('swarm.panel.markRemoved')}{stats.removed > 0 && <b>{stats.removed}</b>}</li>
          <li><i className={s.mkPass} />{t('swarm.panel.markPassing')}</li>
          <li><i className={s.mkFail} />{t('swarm.panel.markFailing')}</li>
        </ul>
      </section>

      <section className={s.sec}>
        <header className={s.secHead}>
          <span className="label">{t('swarm.panel.features')}</span>
          <span className={s.secNote}>{total > 0 ? fmtPct(passed / total) : '–'}</span>
        </header>
        <div className={s.passRow}>
          <NumberTween className={s.passNum} value={passed} />
          <span className={s.passTotal}>/ {total}</span>
        </div>
        <ProgressBar value={passed} max={Math.max(1, total)} height={8} segments={total > 0 && total <= 80 ? total : undefined} />
      </section>

      <section className={s.sec}>
        <header className={s.secHead}><span className="label">{t('swarm.panel.top')}</span></header>
        {top.length === 0 ? (
          <EmptyState compact title={t('swarm.empty.top')} />
        ) : (
          <ol className={s.top}>
            {top.map((f) => (
              <li key={f.id} className={s.topRow}>
                <FeatureChip id={f.id} showTitle size="sm" className={s.topChip} />
                <span className={s.topBar}><i style={{ width: `${(f.count / topMax) * 100}%` }} /></span>
                <span className={s.topNum}>{f.count}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </Card>
  );
}
