import { useEffect, useState } from 'react';
import { DEFAULT_CONTEXT_WINDOW } from '../../api/types';
import { ActivityDot } from '../../components/Activity';
import { FeatureChip } from '../../components/Chips';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { AgentStatusPill, Pill, VmStatePill } from '../../components/Pill';
import { ProgressBar } from '../../components/Progress';
import { Tabs } from '../../components/Tabs';
import { useT } from '../../i18n';
import type { DrawerProps } from '../../layout/DrawerHost';
import { isFramed, openKiroCrewSession, useKiroCrew } from '../../lib/edge';
import { cx, fmtCompact, fmtCredits, fmtInt, fmtRunTime, fmtSpan, fmtUsd, shortModel } from '../../lib/format';
import { isRunLive, runTimeRate, serverNow, useAgent, useRunStatus, useRunStore } from '../../store/run';
import { useSample } from '../../store/timeline';
import { ActivityTab } from './ActivityTab';
import { useAgentStream, useTranscript } from './data';
import './messages';
import { MrsTab, useMrCount } from './MrsTab';
import { Transcript, type LiveResult } from './Transcript';
import s from './agent.module.css';

type TabId = 'chat' | 'activity' | 'mrs';
const LIVE_RESULTS_KEEP = 400;

/** Re-render every `ms` while `on`. */
function useTick(on: boolean, ms = 1000) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = window.setInterval(() => tick((n) => n + 1), ms);
    return () => clearInterval(id);
  }, [on, ms]);
}

function Since({ since, rate, endedAt }: { since: number; rate: number; endedAt: number | null }) {
  const t = useT();
  useTick(endedAt == null);
  return <span className={s.since}>{t('agentDrawer.head.since', { d: fmtSpan(Math.max(0, (endedAt ?? serverNow()) - since) * rate) })}</span>;
}

function Num({ label, value, title, tone }: { label: string; value: string; title?: string; tone?: 'bad' }) {
  return (
    <div className={s.numCell} title={title}>
      <div className={s.numLabel}>{label}</div>
      <div className={cx(s.numValue, tone === 'bad' && s.numBad)}>{value}</div>
    </div>
  );
}

export default function AgentDrawer({ id, runId }: DrawerProps) {
  const t = useT();
  const agent = useAgent(id);
  const sample = useSample();
  const status = useRunStatus();
  const simulated = useRunStore((st) => st.run?.kind === 'simulation');
  const endedAt = useRunStore((st) => st.run?.ended_at ?? null);
  const rate = useRunStore((st) => runTimeRate(st.run));
  const runLive = isRunLive(status);
  const kiroCrew = useKiroCrew();

  const [tab, setTab] = useState<TabId>('chat');
  const [collapsed, setCollapsed] = useState(false);
  const transcript = useTranscript(runId, id);
  const [liveResults] = useState(() => new Map<string, LiveResult>());
  const [liveRev, setLiveRev] = useState(0);
  const mrCount = useMrCount(id);

  const stream = useAgentStream(runId, id, runLive && agent != null, {
    onMsg: transcript.push,
    onEv: (ev) => {
      if (ev.type === 'tool.result' && typeof ev.data.id === 'string') {
        if (liveResults.size >= LIVE_RESULTS_KEEP) liveResults.delete(liveResults.keys().next().value!);
        liveResults.set(ev.data.id, { exit_code: ev.data.exit_code, ms: ev.data.ms, ok: ev.data.ok });
        setLiveRev((n) => n + 1);
      }
    },
  });

  if (!agent) return <EmptyState title={t('agentDrawer.missing', { id })} hint={t('agentDrawer.missingHint')} icon="swarm" />;

  // Replay: activity and position are the cursor's; everything else stays current (and says so).
  const activity = sample ? sample.activityOf(id) : agent.activity;
  const focusId = sample ? sample.focusOf(id) : agent.focus;
  const detail = sample ? null : agent.detail;
  const tk = agent.tokens;
  const tokensIn = tk.in + tk.cache_read + tk.cache_write;
  const contextWindow = agent.context_window ?? DEFAULT_CONTEXT_WINDOW;
  // The agent's Kiro Crew session: the one it is in, or the last one it was in (sessions stay when their agent is done).
  const sessionKey = kiroCrew && !simulated ? agent.vm.id : null;
  const framed = isFramed();

  return (
    <div className={s.root}>
      <header className={s.head}>
        <div className={s.idRow}>
          <Pill size="sm" tone={agent.role === 'lead' ? 'accent' : 'muted'} variant={agent.role === 'lead' ? 'solid' : 'outline'}>{t(`common.role.${agent.role}`)}</Pill>
          <span className={s.model} title={agent.model}>{shortModel(agent.model)}</span>
          <span className={s.spacer} />
          {sample && <Pill size="sm" tone="warn" dot title={t('agentDrawer.replayHint')}>{t('agentDrawer.replay', { t: fmtRunTime(sample.t) })}</Pill>}
          <AgentStatusPill status={agent.status} size="sm" />
          {sessionKey && (
            <button
              type="button" className={s.openSession} disabled={!framed} onClick={() => openKiroCrewSession(sessionKey)}
              title={t(framed ? 'agentDrawer.head.openSessionHint' : 'agentDrawer.head.openSessionUnframed', { key: sessionKey })}
            >
              <Icon name="external" size={12} />{t('agentDrawer.head.openSession')}
            </button>
          )}
          <button type="button" className={s.toggle} onClick={() => setCollapsed((c) => !c)} title={t(collapsed ? 'agentDrawer.expand' : 'agentDrawer.collapse')} aria-expanded={!collapsed}>
            <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={14} />
          </button>
        </div>
        <div className={s.actRow}>
          <ActivityDot activity={activity} label className={s.act} />
          {!sample && <Since since={agent.activity_since} rate={rate} endedAt={endedAt} />}
          <span className={cx(s.detail, !detail && s.dim)} title={detail ?? undefined}>{detail ?? (sample ? t('agentDrawer.replayHint') : t('agentDrawer.head.detailNone'))}</span>
        </div>
        {agent.status_reason && (
          <div className={cx(s.reason, (agent.status === 'blocked' || agent.status === 'removed' || agent.status === 'failed') && s.reasonBad)}>{agent.status_reason}</div>
        )}
        {!collapsed && agent.digest && <div className={s.digest}>{agent.digest}</div>}

        {!collapsed && (
          <dl className={s.facts}>
            <dt>{t('agentDrawer.head.focus')}</dt>
            <dd>
              {focusId
                ? <><FeatureChip id={focusId} showTitle size="sm" />{!sample && agent.focus_source && <span className={s.dim}>{t(`agentDrawer.head.source.${agent.focus_source}`)}</span>}</>
                : <span className={s.dim}>{t('agentDrawer.head.noFocus')}</span>}
            </dd>
            <dt>{t('agentDrawer.head.branch')}</dt>
            <dd>{agent.branch ? <span className={s.mono} title={agent.branch}>{agent.branch}</span> : <span className={s.dim}>{t('agentDrawer.head.noBranch')}</span>}</dd>
            <dt>{t('agentDrawer.head.vm')}</dt>
            <dd>
              <VmStatePill state={agent.vm.state} size="sm" />
              {agent.vm.id && <span className={s.mono} title={agent.vm.id}>{agent.vm.id}</span>}
              <span className={s.dim}>{t('agentDrawer.head.opened', { n: agent.vm.launches })}</span>
            </dd>
            <dt>{t('agentDrawer.head.context')}</dt>
            <dd>
              <span className={s.gauge} title={t('agentDrawer.head.contextHint', { limit: fmtInt(contextWindow) })}>
                <ProgressBar value={agent.context_tokens} max={contextWindow} height={6} tone="violet" warnAt={0.8} badAt={0.95} />
                <span className={s.gaugeText}>{t('agentDrawer.head.contextValue', { used: fmtCompact(agent.context_tokens), limit: fmtCompact(contextWindow) })}</span>
              </span>
            </dd>
            <dt>{t('agentDrawer.head.sessionNo')}</dt>
            <dd><span className={s.mono}>{t('agentDrawer.head.sessionValue', { n: agent.session_no, turns: fmtInt(agent.turns) })}</span></dd>
          </dl>
        )}

        {!collapsed && (
          <div className={s.nums}>
            <Num label={t('agentDrawer.num.tools')} value={fmtCompact(agent.tool_calls)} />
            <Num label={t('agentDrawer.num.llm')} value={fmtCompact(agent.llm_calls)} />
            <Num label={t('agentDrawer.num.tokensIn')} value={fmtCompact(tokensIn)} title={t('agentDrawer.num.tokensInHint', { in: fmtInt(tk.in), cr: fmtInt(tk.cache_read), cw: fmtInt(tk.cache_write) })} />
            <Num label={t('agentDrawer.num.tokensOut')} value={fmtCompact(tk.out)} />
            <Num label={t('agentDrawer.num.cost')} value={fmtUsd(agent.cost_usd)} />
            <Num label={t('agentDrawer.num.credits')} value={fmtCredits(agent.credits)} title={t('agentDrawer.num.creditsHint')} />
            <Num label={t('agentDrawer.num.sql')} value={`${fmtCompact(agent.sql_reads)}/${fmtCompact(agent.sql_writes)}`} />
            <Num label={t('agentDrawer.num.pushes')} value={fmtInt(agent.pushes)} />
            <Num label={t('agentDrawer.num.mrs')} value={`${agent.mrs_merged}/${agent.mrs_opened}`} />
            <Num label={t('agentDrawer.num.flags')} value={fmtInt(agent.flags)} tone={agent.flags > 0 ? 'bad' : undefined} />
          </div>
        )}
      </header>

      <Tabs<TabId>
        className={s.tabs} value={tab} onChange={setTab}
        tabs={[
          { id: 'chat', label: t('agentDrawer.tabs.chat') },
          { id: 'activity', label: t('agentDrawer.tabs.activity') },
          { id: 'mrs', label: t('agentDrawer.tabs.mrs'), badge: mrCount || undefined },
        ]}
      />
      <div className={s.tabBody}>
        {tab === 'chat' && (
          <>
            <Transcript
              agentId={id} state={transcript} loadOlder={transcript.loadOlder} retry={transcript.retry}
              liveResults={liveResults} liveRev={liveRev} simulated={simulated} runLive={runLive} stream={stream}
              activity={agent.activity} detail={agent.detail}
            />
            {transcript.items.length > 0 && <p className={cx(s.caption, s.captionBar)} title={t('agentDrawer.chat.caption')}>{t('agentDrawer.chat.caption')}</p>}
          </>
        )}
        {tab === 'activity' && <ActivityTab agent={agent} />}
        {tab === 'mrs' && <MrsTab agentId={id} />}
      </div>
    </div>
  );
}
