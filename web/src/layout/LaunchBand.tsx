// The launch band: what the run is doing while its clock stands still — between an instruction and the team being at
// work (docs/DASHBOARD.md §1.2). It sits under the top bar on every page, live only, and is gone once the team starts.
import { useMemo, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router';
import { DEFAULT_CONTEXT_WINDOW, type Agent, type FactoryEvent, type RunStatus } from '../api/types';
import { ActivityDot } from '../components/Activity';
import { GateChip, MrChip } from '../components/Chips';
import { Spinner } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { toneVar } from '../components/Pill';
import { ProgressBar } from '../components/Progress';
import { RoundBadge } from '../components/RoundBadge';
import type { Tone } from '../components/Stat';
import { Tooltip } from '../components/Tooltip';
import { useT, type TFn } from '../i18n';
import { cx, fmtClock, fmtCompact, fmtInt, fmtSpan, fmtTimer, fmtUsd } from '../lib/format';
import { launchOf, type Launch, type LaunchStep } from '../lib/launch';
import { reviewCounts, reviewCountsText, specReviewMode } from '../lib/specReview';
import { ROUND_PHASE_TONE } from '../lib/rounds';
import { useRoundViews } from '../store/rounds';
import {
  useAgents, useConnection, useCurrentIteration, useEvents, useGates, useMrs, useReviews, useRunId, useRunStatus, useRunStore, useServerNow,
} from '../store/run';
import { openDrawer, useViewT } from '../store/view';
import { runPath } from './nav';
import s from './LaunchBand.module.css';

/** A session sends no heartbeat: all that is heard of the planner is its model and tool calls, and one model call can
 *  take minutes. A planner nobody has heard from for this long is not just thinking. */
const SILENT_MS = 300_000;
const OWN_TIMER_MS = 30_000;
const DOWN: Partial<Record<Agent['status'], true>> = { failed: true, removed: true, stopped: true };

/** The planner's latest command of this round still in the event ring (its `detail` is cleared while it thinks). */
function lastCommand(events: readonly FactoryEvent[], planner: string, since: number): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.ts < since) break;
    if (e.type === 'tool.call' && e.agent === planner && e.data.summary) return String(e.data.summary);
  }
  return null;
}

function stepLabel(t: TFn, key: LaunchStep['key'], n: number, auto: boolean): string {
  if (key === 'draft') return t(n === 1 ? 'shell.launch.step.compile' : 'shell.launch.step.revise');
  if (key === 'approval' && auto) return t('shell.launch.step.approvalAuto');
  return t(`shell.launch.step.${key}`);
}

function Steps({ launch, now, auto, reviewed }: { launch: Launch; now: number; auto: boolean; reviewed: boolean }) {
  const t = useT();
  // the step in progress gets its own timer once that differs from the round's (a later step, or a spec sent back)
  const own = launch.since != null && launch.since - launch.it.created_at >= OWN_TIMER_MS ? launch.since : null;
  return (
    <ol className={s.steps}>
      {launch.steps.filter((st) => reviewed || st.key !== 'review').map((st) => {
        const hint = t(st.key === 'approval' && auto ? 'shell.launch.hint.approvalAuto' : `shell.launch.hint.${st.key}`);
        return (
          <Tooltip key={st.key} placement="bottom" content={<div className={s.tip}>{hint}{st.at != null && <span className={s.tipAt}>{t('shell.launch.hint.doneAt', { t: fmtClock(st.at) })}</span>}</div>}>
            <li className={cx(s.step, s[`step_${st.state}`])} data-step={st.key} data-state={st.state}>
              <i className={cx(s.dot, st.state === 'active' && s.pulse)}>{st.state === 'done' && <Icon name="check" size={9} />}</i>
              <span className={s.stepLabel}>{stepLabel(t, st.key, launch.it.n, auto)}</span>
              {st.state === 'active' && own != null && <span className={s.stepTime}>{fmtTimer(now - own)}</span>}
            </li>
          </Tooltip>
        );
      })}
    </ol>
  );
}

/** The planner at work: what it is doing this second, what it has been doing, and what the round has used so far. */
function Drafting({ launch, now, silent }: { launch: Launch; now: number; silent: boolean }) {
  const t = useT();
  const p = launch.planner;
  const events = useEvents();
  const limit = p?.context_window ?? DEFAULT_CONTEXT_WINDOW;
  const views = useRoundViews();
  const totals = views[views.length - 1]?.totals;
  const since = launch.it.created_at;
  const command = useMemo(() => p?.detail ?? (p ? lastCommand(events, p.id, since) : null), [p, events, since]);
  const sentBack = launch.refused[launch.refused.length - 1];
  // the last refusal came from the adversarial review rather than from the gate: say what it found
  const found = sentBack && launch.reviews.find((r) => r.outcome === 'sent_back' && r.mr === sentBack.id);
  const runId = useRunId();
  if (!p) return <span className={s.text}>{t('shell.launch.working')}</span>;
  const down = DOWN[p.status] === true;
  return (
    <>
      {down
        ? <span className={s.problem}><Icon name="alert" size={13} />{t('shell.launch.down', { status: t(`common.agentStatus.${p.status}`) })}{p.status_reason ? ` — ${p.status_reason}` : ''}</span>
        : <span className={s.activity}><ActivityDot activity={p.activity} label /><span className={s.mono}>{fmtTimer(now - p.activity_since)}</span></span>}
      {p.digest && <span className={cx(s.text, 'truncate')} title={p.digest}>{p.digest}</span>}
      {command
        ? <code className={cx(s.command, 'truncate')} title={command}>{command}</code>
        : !p.digest && <span className={cx(s.text, s.dim)}>{t('shell.launch.firstStep')}</span>}
      {silent && !down && <span className={s.problem}><Icon name="alert" size={13} />{t('shell.launch.silent', { t: fmtSpan(now - p.last_ts) })}</span>}
      <span className={s.meta}>
        {sentBack && (
          <button type="button" className={s.sentBack} title={sentBack.reason ?? undefined} onClick={() => openDrawer('mr', sentBack.id)}>
            {t('shell.launch.refused', { n: launch.refused.length })}
          </button>
        )}
        {found && runId && (
          <Link to={runPath(runId, 'spec')} className={s.sentBack} title={t('shell.launch.reviewFoundHint')} data-action="launch-review">
            {t('shell.launch.reviewFound', { counts: reviewCountsText(t, found.findings) })}
          </Link>
        )}
        {totals && <span>{t('shell.launch.calls', { n: fmtInt(totals.tool_calls) })}</span>}
        {totals && <span>{fmtUsd(totals.cost_usd)}</span>}
        {limit > 0 && (
          <span className={cx(p.context_tokens > limit * 0.85 && s.near)} title={t('shell.launch.contextHint', { n: fmtCompact(limit, 0) })}>
            {t('shell.launch.context', { a: fmtCompact(p.context_tokens), b: fmtCompact(limit, 0) })}
          </span>
        )}
      </span>
    </>
  );
}

function Now({ launch, now, silent, auto }: { launch: Launch; now: number; silent: boolean; auto: boolean }): ReactNode {
  const t = useT();
  const reason = useRunStore((st) => st.run?.status_reason ?? null);
  const advise = useRunStore((st) => specReviewMode(st.run?.config) === 'advise');
  const { it, mr, gate, review } = launch;
  switch (launch.active) {
    case 'sandbox':
      return <span className={s.text}><Spinner size={12} className={s.spin} />{t('shell.launch.sandbox')}</span>;
    case 'draft':
      return <Drafting launch={launch} now={now} silent={silent} />;
    case 'gate':
      return (
        <>
          <span className={s.text}>
            <Spinner size={12} className={s.spin} />
            {t(gate ? 'shell.launch.testing' : 'shell.launch.queued')}
            {mr && <MrChip id={mr.id} size="sm" />}
            {gate && <GateChip id={gate.id} size="sm" />}
          </span>
          <span className={cx(s.text, s.dim, 'truncate')}>{t(it.n === 1 ? 'shell.launch.gateFirst' : 'shell.launch.gateRevision')}</span>
        </>
      );
    case 'review':
      return (
        <>
          <span className={s.text}>
            <Spinner size={12} className={s.spin} />
            {!review ? t('shell.launch.reviewed') : advise ? t('shell.launch.reviewingAdvise') : t('shell.launch.reviewing', { n: review.pass })}
            {mr && <MrChip id={mr.id} size="sm" />}
            {review && <span className={s.mono}>{fmtTimer(now - review.started_at)}</span>}
          </span>
          <span className={cx(s.text, s.dim, 'truncate')}>{t(advise ? 'shell.launch.reviewDoesAdvise' : 'shell.launch.reviewDoes')}</span>
        </>
      );
    case 'approval': {
      const added = it.features_added.length, revised = it.features_revised.length, reopened = it.features_reopened.length;
      // the newest look landed the spec on hold: a blocker is still open, or part of the spec went unreviewed
      const held = launch.reviews[launch.reviews.length - 1];
      const blockers = held?.hold ? reviewCounts(held.findings).blocker : 0;
      return (
        <>
          <span className={cx(s.text, 'truncate')}>
            {it.n === 1
              ? t('shell.launch.landedFirst', { n: added })
              : t('shell.launch.landed', { v: it.spec_version ?? '–', added, revised, reopened })}
          </span>
          {held?.hold ? (
            <span className={s.hold} title={reason ?? undefined} data-hold>
              <Icon name="alert" size={13} />
              {blockers > 0 ? t('shell.launch.holdBlockers', { n: blockers }) : t('shell.launch.holdIncomplete')}
            </span>
          ) : (
            <span className={cx(s.text, launch.phase === 'approval' ? s.ask : s.dim)}>
              {t(launch.phase === 'approval' ? 'shell.launch.needApproval' : auto ? 'shell.launch.autoApproving' : 'shell.launch.settling')}
            </span>
          )}
        </>
      );
    }
    default:
      return (
        <>
          <span className={s.text}><Spinner size={12} className={s.spin} />{t('shell.launch.team', { n: launch.vmsWanted - 1 })}</span>
          <ProgressBar value={launch.vmsUp} max={launch.vmsWanted} tone="blue" height={5} className={s.vmBar} />
          <span className={s.mono}>{t('shell.launch.vms', { a: launch.vmsUp, b: launch.vmsWanted })}</span>
        </>
      );
  }
}

function Band({ status }: { status: RunStatus }) {
  const t = useT();
  const runId = useRunId();
  const it = useCurrentIteration();
  const agents = useAgents();
  const mrs = useMrs();
  const gates = useGates();
  const reviews = useReviews();
  const reviewed = useRunStore((st) => specReviewMode(st.run?.config) !== 'off');
  const teamSize = useRunStore((st) => st.run?.config.team_size ?? 0);
  const auto = useRunStore((st) => st.run?.config.auto_approve_spec ?? false);
  const { conn } = useConnection();
  const now = useServerNow(true);
  const launch = useMemo(() => (it ? launchOf(status, teamSize, it, agents, mrs, gates, reviews) : null), [status, teamSize, it, agents, mrs, gates, reviews]);
  if (!launch || !runId) return null;

  const p = launch.planner;
  const drafting = launch.active === 'draft' && p != null;
  // without a live stream nothing arrives at all: that is the connection's problem (top bar), not the planner's
  const silent = drafting && conn === 'live' && now - p.last_ts > SILENT_MS;
  const tone: Tone = drafting && DOWN[p.status] ? 'bad' : silent ? 'warn' : ROUND_PHASE_TONE[launch.phase];
  const title = launch.active === 'team' || launch.active === 'approval' || launch.active === 'gate' || launch.active === 'review' ? launch.active
    : launch.it.n === 1 ? 'compile' : 'revise';
  return (
    <section className={s.band} style={{ '--tone': toneVar(tone) } as CSSProperties} role="status" aria-label={t(`shell.launch.title.${title}`)} data-launch={launch.active}>
      <div className={s.row}>
        <RoundBadge n={launch.it.n} size="md" variant="solid" />
        <b className={s.title}>{t(`shell.launch.title.${title}`)}</b>
        <Tooltip placement="bottom" content={t('shell.launch.elapsedHint')}>
          <span className={s.elapsed}>{fmtTimer(now - launch.it.created_at)}</span>
        </Tooltip>
        <Steps launch={launch} now={now} auto={auto} reviewed={reviewed} />
        {launch.phase === 'approval' && (
          <Link to={runPath(runId, 'spec')} className={cx('af-btn af-btn--primary af-btn--sm', s.action)} data-action="launch-approve">
            {t('shell.launch.toSpec')}<Icon name="chevronRight" size={12} />
          </Link>
        )}
        {launch.phase === 'spec' && p && (
          <button type="button" className={cx('af-btn af-btn--sm', s.action)} title={t('shell.launch.plannerHint')} onClick={() => openDrawer('agent', p.id)} data-action="launch-planner">
            {t('shell.launch.planner')}<Icon name="chevronRight" size={12} />
          </button>
        )}
      </div>
      <div className={cx(s.row, s.now)}>
        <Now launch={launch} now={now} silent={silent} auto={auto} />
      </div>
    </section>
  );
}

/** Mounted by the shell for every page; renders nothing in replay or outside the launch of a round. */
export function LaunchBand() {
  const status = useRunStatus();
  const viewT = useViewT();
  if (viewT != null || (status !== 'created' && status !== 'spec' && status !== 'awaiting_approval' && status !== 'provisioning')) return null;
  return <Band status={status} />;
}
