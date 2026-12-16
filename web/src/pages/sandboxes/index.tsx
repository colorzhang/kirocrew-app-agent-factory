import { useMemo } from 'react';
import { ActivityLegend } from '../../components/Activity';
import { Card } from '../../components/Card';
import { Page } from '../../components/Page';
import { Pill } from '../../components/Pill';
import { useT } from '../../i18n';
import { fmtRunTime } from '../../lib/format';
import { pageMeta } from '../../layout/nav';
import { useCounters, useRunId } from '../../store/run';
import { useViewT } from '../../store/view';
import { Lifecycle, lifecycleHeight, type VmCounts } from './Lifecycle';
import './messages';
import { useSystem, useVmHistory, vmAt } from './model';
import { Isolation, KiroCrew } from './SystemPanels';
import { useVmAgents, VmGrid } from './VmGrid';
import s from './sandboxes.module.css';

const meta = pageMeta('sandboxes');

export default function SandboxesPage() {
  const t = useT();
  const runId = useRunId();
  const agents = useVmAgents();
  const counters = useCounters();
  const viewT = useViewT();
  const history = useVmHistory(runId);
  const system = useSystem();
  const replayKey = viewT == null ? null : Math.round(viewT);

  const counts = useMemo<VmCounts>(() => {
    if (replayKey == null) {
      return {
        running: counters.vm_running, suspended: counters.vm_suspended, launched: counters.vm_launched,
        terminated: agents.reduce((n, a) => n + (a.vm.state === 'TERMINATED' ? 1 : 0), 0),
      };
    }
    const c: VmCounts = { running: 0, suspended: 0, terminated: 0, launched: 0 };
    for (const a of agents) {
      const vm = vmAt(a, replayKey);
      c.launched += vm.launches;
      if (vm.state === 'RUNNING') c.running++;
      else if (vm.state === 'SUSPENDED' || vm.state === 'SUSPENDING') c.suspended++;
      else if (vm.state === 'TERMINATED') c.terminated++;
    }
    return c;
    // history.version: replay counts follow newly loaded vm.state events
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, counters.vm_running, counters.vm_suspended, counters.vm_launched, replayKey, history.version]);

  const replay = viewT != null ? <Pill tone="accent" dot>{t('sandboxes.replay', { t: fmtRunTime(viewT) })}</Pill> : null;
  const hasVms = agents.some((a) => a.vm.started_at != null || a.vm.state != null);
  return (
    <Page num={meta.num} title={t(meta.labelKey)} sub={t('sandboxes.sub')} actions={replay}>
      <Card
        span={12} num="5.1" title={t('sandboxes.grid.title')}
        actions={<div className={s.gridActions}>{replay}<span className={s.stateLegend}><i data-k="run" />RUNNING<i data-k="susp" />SUSPENDED<i data-k="term" />TERMINATED</span><ActivityLegend activities={['think', 'edit', 'shell', 'build', 'git', 'sql', 'idle', 'blocked']} /></div>}
        caption={<>{t(viewT != null ? 'sandboxes.grid.captionReplay' : 'sandboxes.grid.caption')}{agents.length > 60 && <> {t('sandboxes.grid.compact')}</>}</>}
      >
        <VmGrid agents={agents} historyVersion={history.version} />
      </Card>

      <Card
        span={8} num="5.2" title={t('sandboxes.life.title')} caption={t('sandboxes.life.caption')}
        actions={(
          <>
            {replay}
            {history.status === 'loading' && <span>{t('sandboxes.life.loading')}</span>}
            {history.status === 'error' && <span className={s.warnText}>{t('sandboxes.life.historyFail')}</span>}
            <span>{t('sandboxes.life.lanes', { n: agents.length })}</span>
          </>
        )}
      >
        <Lifecycle counts={counts} height={lifecycleHeight(agents.length)} hasVms={hasVms} />
      </Card>
      <Card span={4} num="5.3" title={t('sandboxes.kiro.title')} caption={t('sandboxes.kiro.caption')}>
        <KiroCrew system={system} />
      </Card>

      <Card span={12} num="5.4" title={t('sandboxes.iso.title')} caption={t('sandboxes.iso.caption')}>
        <Isolation system={system} />
      </Card>
    </Page>
  );
}
