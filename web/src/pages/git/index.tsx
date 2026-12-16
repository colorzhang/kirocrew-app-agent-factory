import { Card } from '../../components/Card';
import { Page } from '../../components/Page';
import { Pill } from '../../components/Pill';
import { useT } from '../../i18n';
import { fmtRunTime } from '../../lib/format';
import { pageMeta } from '../../layout/nav';
import { useAgents, useRunId, useRunStore } from '../../store/run';
import { CommitRiver, riverHeight } from './CommitRiver';
import './messages';
import { useGitView, usePushHistory } from './model';
import { GateHistory, HeaderStrip, LocChart, MergesChart, MrTable, useGitInfo, useMainHead } from './panels';
import { Pipeline } from './Pipeline';
import s from './git.module.css';

const meta = pageMeta('git');
const MR_KEEP = 300;

export default function GitPage() {
  const t = useT();
  const runId = useRunId();
  const view = useGitView();
  const git = useGitInfo(runId);
  const mainHead = useMainHead(view, git);
  const pushStatus = usePushHistory(runId);
  const laneCount = useRunStore((st) => st.agents.length);
  const agents = useAgents();
  const multiRound = useRunStore((st) => st.iterations.length > 1);
  const roundsNote = multiRound ? t('git.roundsNote') : '';
  const replay = view.replayT != null ? <Pill tone="accent" dot>{t('git.replay', { t: fmtRunTime(view.replayT) })}</Pill> : null;

  return (
    <Page num={meta.num} title={t(meta.labelKey)} sub={t('git.sub')} actions={replay}>
      <Card span={12} caption={t('git.head.caption')}>
        <HeaderStrip view={view} git={git} mainHead={mainHead} />
      </Card>

      <Card span={12} num="4.1" title={t('git.pipe.title')} actions={replay} caption={t('git.pipe.caption')}>
        <Pipeline view={view} mainHead={mainHead} />
      </Card>

      <Card
        span={12} num="4.2" title={t('git.river.title')} flush caption={t('git.river.caption') + roundsNote}
        actions={(
          <div className={s.legend}>
            {pushStatus === 'loading' && <span className={s.dim}>{t('git.river.loading')}</span>}
            {pushStatus === 'error' && <span className={s.warn}>{t('git.river.historyFail')}</span>}
            <span><i className={s.lgMerge} />{t('git.river.merge')}</span>
            <span><i className={s.lgPush} />{t('git.river.push')}</span>
            <span><i className={s.lgArc} data-k="merged" />{t('git.river.mergedArc')}</span>
            <span><i className={s.lgArc} data-k="rejected" />{t('git.river.rejectedArc')}</span>
            <span><i className={s.lgArc} data-k="open" />{t('git.river.openArc')}</span>
            <span className={s.dim}>{t('git.river.lanes', { n: agents.filter((a) => a.role !== 'planner').length })}</span>
          </div>
        )}
      >
        <CommitRiver height={riverHeight(laneCount)} />
      </Card>

      <Card span={8} num="4.3" title={t('git.mrs.title')} flush actions={replay} caption={t('git.mrs.caption', { n: MR_KEEP })}>
        <MrTable view={view} />
      </Card>
      <Card span={4} num="4.4" title={t('git.gates.title')} flush actions={replay} caption={t('git.gates.caption')}>
        <GateHistory gates={view.gates} />
      </Card>

      <Card span={6} num="4.5" title={t('git.charts.loc')} caption={t('git.charts.locCaption') + roundsNote}>
        <LocChart replayT={view.replayT} />
      </Card>
      <Card span={6} num="4.6" title={t('git.charts.merges')} actions={replay} caption={t('git.charts.mergesCaption')}>
        <MergesChart view={view} />
      </Card>
    </Page>
  );
}
