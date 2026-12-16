import { useMemo } from 'react';
import { Card } from '../../components/Card';
import { EmptyState } from '../../components/EmptyState';
import { Page } from '../../components/Page';
import { Pill } from '../../components/Pill';
import { useT } from '../../i18n';
import { fmtRunTime } from '../../lib/format';
import { pageMeta } from '../../layout/nav';
import { isRunLive, useAgents, useCounter, useFeatures, useRunStatus, useRunStore } from '../../store/run';
import { useSample } from '../../store/timeline';
import { useViewT } from '../../store/view';
import './messages';
import { computeStats, viewAgents } from './model';
import { SidePanel } from './SidePanel';
import { SwarmCanvas } from './SwarmCanvas';
import s from './swarm.module.css';

const meta = pageMeta('swarm');

export default function SwarmPage() {
  const t = useT();
  const agents = useAgents();
  const features = useFeatures();
  const featureById = useRunStore((st) => st.featureById);
  const simulated = useRunStore((st) => st.run?.kind === 'simulation');
  const status = useRunStatus();
  const livePassed = useCounter('features_passed');
  const viewT = useViewT();
  const sample = useSample();

  // The sample object changes with every cursor move; the head-counts only change with the sample they come from.
  const codes = sample?.activityCodes, focusRow = sample?.focusRow;
  const stats = useMemo(
    () => computeStats(viewAgents(agents, featureById, sample)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agents, featureById, codes, focusRow],
  );
  const sources = useMemo(() => {
    let lens = 0, heuristic = 0;
    for (const a of agents) if (a.focus_source === 'lens') lens++; else if (a.focus_source === 'heuristic') heuristic++;
    return { lens, heuristic, none: agents.length - lens - heuristic };
  }, [agents]);

  const replayT = sample ? sample.t : null;
  const mode = viewT != null
    ? <Pill tone="warn" dot>{t('swarm.mode.replay', { t: fmtRunTime(replayT ?? viewT) })}</Pill>
    : isRunLive(status)
      ? <Pill tone="ok" dot pulse={status === 'running'}>{t('swarm.mode.live')}</Pill>
      : <Pill tone="muted">{t('swarm.mode.ended')}</Pill>;

  return (
    <Page num={meta.num} title={t(meta.labelKey)} sub={t('swarm.sub')} actions={mode} grid={false}>
      <div className={s.layout}>
        <Card
          className={s.stageCard} bodyClassName={s.stage} flush fill
          caption={<>{sample ? t('swarm.captionReplay') : t('swarm.caption', sources)}{simulated && <> <b className={s.sim}>{t('swarm.captionSim')}</b></>}</>}
        >
          {agents.length === 0 && features.length === 0
            ? <EmptyState title={t('swarm.empty.agents')} hint={t('swarm.empty.agentsHint')} icon="swarm" />
            : <SwarmCanvas />}
        </Card>
        <div className={s.side}>
          <SidePanel stats={stats} passed={sample ? sample.passedCount : livePassed} total={features.length} replayT={replayT} />
        </div>
      </div>
    </Page>
  );
}
