import { useCallback, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { api, errorMessage } from '../api/client';
import type { RunSummary } from '../api/types';
import { Confirm } from '../components/Confirm';
import { Spinner } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { IterateDialog } from '../components/IterateDialog';
import { NumberTween } from '../components/NumberTween';
import { Pill, RUN_STATUS_TONE, RunStatusPill, toneVar } from '../components/Pill';
import { MenuItem, MenuSeparator, Popover } from '../components/Popover';
import { ProgressBar } from '../components/Progress';
import { RoundBadge } from '../components/RoundBadge';
import { Tooltip } from '../components/Tooltip';
import { useT } from '../i18n';
import { useKiroCrew } from '../lib/edge';
import { cx, fmtHours, fmtInt, fmtRunTime, fmtUsd } from '../lib/format';
import { canIterate, roundAt, roundPhase, ROUND_PHASE_TONE } from '../lib/rounds';
import { isRunLive, useConnection, useCounter, useIterations, useLiveT, useRun } from '../store/run';
import { useSample } from '../store/timeline';
import { useViewT } from '../store/view';
import { Brand, LangToggle, ThemeToggle } from './Controls';
import { PAGES, runPath, type PageId } from './nav';
import s from './TopBar.module.css';

type ControlAction = 'approve' | 'pause' | 'resume' | 'stop';

const INSTRUCTION_CLIP = 300;

/** The round on screen: the current one live, the one under the cursor in replay. */
function useShownRound() {
  const iterations = useIterations();
  const viewT = useViewT();
  const last = iterations[iterations.length - 1];
  const it = viewT != null ? roundAt(iterations, viewT) : last;
  return { it, last, viewT, multi: iterations.length > 1, total: iterations.length };
}

function currentPage(pathname: string): PageId {
  const seg = pathname.split('/')[3];
  return PAGES.find((p) => p.id === seg)?.id ?? 'overview';
}

function RunPicker() {
  const t = useT();
  const run = useRun();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    setError(null);
    api.runs().then(setRuns, (e) => setError(errorMessage(e)));
  }, []);
  return (
    <Popover
      onOpen={load} triggerClassName={s.picker} triggerTitle={t('shell.top.pickRun')} panelClassName={s.pickerPanel}
      trigger={<>
        <span className={s.pickerLabel}>{t('shell.top.run')}</span>
        <span className={cx(s.pickerName, 'truncate')}>{run?.name ?? '…'}</span>
        <Icon name="chevronDown" size={12} />
      </>}
    >
      {(close) => (
        <>
          <div className={s.pickerList}>
            {runs == null && !error && <div className={s.pickerNote}><Spinner size={12} /> {t('shell.top.runsLoading')}</div>}
            {error && <div className={cx(s.pickerNote, s.bad)}>{error}</div>}
            {runs?.length === 0 && <div className={s.pickerNote}>{t('shell.top.noRuns')}</div>}
            {runs?.map((r) => (
              <button
                key={r.id} type="button" role="menuitem" className={cx(s.pickerItem, r.id === run?.id && s.current)}
                onClick={() => { close(); navigate(runPath(r.id, currentPage(pathname))); }}
              >
                <i className={s.statusDot} style={{ background: toneVar(RUN_STATUS_TONE[r.status] ?? 'muted') }} />
                <span className={s.pickerItemMain}>
                  <span className="truncate">{r.name}</span>
                  <span className={s.pickerItemId}>{r.id}{r.kind === 'simulation' ? ` · ${t('common.app.sim')}` : ''}</span>
                </span>
                <span className={s.pickerItemNum}>{r.features_passed}/{r.features_total}</span>
              </button>
            ))}
          </div>
          <MenuSeparator />
          <MenuItem icon={<Icon name="runs" size={14} />} onClick={() => { close(); navigate('/runs'); }}>{t('shell.top.allRuns')}</MenuItem>
        </>
      )}
    </Popover>
  );
}

function RunMenu({ onIterate }: { onIterate: () => void }) {
  const t = useT();
  const run = useRun();
  const navigate = useNavigate();
  const [action, setAction] = useState<ControlAction | null>(null);
  const kiro = useKiroCrew();      // Kiro Crew signs the person in: nothing to sign out of here
  if (!run) return null;
  const st = run.status;
  const live = isRunLive(st);
  const sim = run.kind === 'simulation';
  const note = sim ? <p className={s.simNote}>{t('shell.control.simNote')}</p> : null;
  const exec = async (reason: string) => {
    if (action === 'approve') await api.approve(run.id);
    else if (action === 'pause') await api.pause(run.id, reason || undefined);
    else if (action === 'resume') await api.resume(run.id);
    else if (action === 'stop') await api.stop(run.id, reason || undefined);
  };
  const logout = async () => {
    try { await api.logout(); } finally { navigate('/login'); }
  };
  const reasonInput = { label: t('shell.control.reason'), placeholder: t('shell.control.reasonPlaceholder') };
  return (
    <>
      <Popover
        triggerClassName={s.menuBtn} triggerTitle={t('shell.top.menu')} aria-label={t('shell.top.menu')}
        trigger={<Icon name="more" />}
      >
        {(close) => {
          const pick = (a: ControlAction) => () => { close(); setAction(a); };
          return (
            <>
              {st === 'awaiting_approval' && <MenuItem icon={<Icon name="check" size={14} />} onClick={pick('approve')}>{t('shell.control.approve')}</MenuItem>}
              <MenuItem icon={<Icon name="plus" size={14} />} onClick={() => { close(); onIterate(); }} disabled={!canIterate(st)}>{t('common.round.send')}</MenuItem>
              <MenuItem icon={<Icon name="pause" size={14} />} onClick={pick('pause')} disabled={st !== 'running'}>{t('shell.control.pause')}</MenuItem>
              <MenuItem icon={<Icon name="play" size={14} />} onClick={pick('resume')} disabled={st !== 'paused' && st !== 'halted'}>{t('shell.control.resume')}</MenuItem>
              <MenuItem icon={<Icon name="stop" size={14} />} onClick={pick('stop')} disabled={!live} danger>{t('shell.control.stop')}</MenuItem>
              {!kiro && <MenuSeparator />}
              {!kiro && <MenuItem icon={<Icon name="logout" size={14} />} onClick={() => { close(); void logout(); }}>{t('common.actions.logout')}</MenuItem>}
            </>
          );
        }}
      </Popover>
      <Confirm
        open={action === 'approve'} title={t('shell.control.approveTitle')}
        body={<>{t('shell.control.approveBody', { n: run.config.team_size })}{note}</>}
        confirmLabel={t('common.actions.approve')} onConfirm={exec} onClose={() => setAction(null)}
      />
      <Confirm
        open={action === 'pause'} title={t('shell.control.pauseTitle')} body={<>{t('shell.control.pauseBody')}{note}</>}
        confirmLabel={t('common.actions.pause')} input={reasonInput} onConfirm={exec} onClose={() => setAction(null)}
      />
      <Confirm
        open={action === 'resume'} title={t('shell.control.resumeTitle')} body={<>{t('shell.control.resumeBody')}{note}</>}
        confirmLabel={t('common.actions.resume')} onConfirm={exec} onClose={() => setAction(null)}
      />
      <Confirm
        open={action === 'stop'} danger title={t('shell.control.stopTitle')} body={<>{t('shell.control.stopBody')}{note}</>}
        confirmLabel={t('shell.control.stop')} input={reasonInput} onConfirm={exec} onClose={() => setAction(null)}
      />
    </>
  );
}

/** T+ clock. Its own component so the once-a-second tick re-renders nothing else. */
function Clock() {
  const t = useT();
  const run = useRun();
  const viewT = useViewT();
  const liveT = useLiveT(run?.kind === 'simulation' ? 250 : 1000);
  const max = run?.config.max_hours;
  const { it, multi } = useShownRound();
  const tip = !max ? null
    : multi && it ? t('shell.top.maxHoursRound', { n: fmtHours(max), r: it.n, m: fmtHours(it.max_hours) })
      : t('shell.top.maxHours', { n: fmtHours(max) });
  return (
    <Tooltip content={tip} placement="bottom">
      <div className={cx(s.clock, viewT != null && s.replaying)}>
        <span className={s.clockNow}>{fmtRunTime(viewT ?? liveT)}</span>
        {max != null && <span className={s.clockMax}>/ {fmtHours(max)}h</span>}
      </div>
    </Tooltip>
  );
}

function Acceptance() {
  const t = useT();
  const liveTotal = useCounter('features_total');
  const livePassed = useCounter('features_passed');
  const sample = useSample();
  const iterations = useIterations();
  const passed = sample ? sample.passedCount : livePassed;
  // in replay the checklist is as long as it was then: what the first round after the cursor found
  const total = (sample && iterations.find((it) => it.t0 > sample.t)?.features_before) || liveTotal;
  return (
    <div className={s.meter}>
      <span className={s.meterLabel}>{t('shell.top.acceptance')}</span>
      <span className={s.meterValue}><NumberTween value={passed} /><span className={s.meterMax}> / {fmtInt(total)}</span></span>
      <ProgressBar value={passed} max={total || 1} tone="ok" segments={total > 0 && total <= 24 ? total : 0} height={5} className={s.meterBar} />
    </div>
  );
}

const usd0 = (n: number) => fmtUsd(n);

function Cost() {
  const t = useT();
  const run = useRun();
  const liveCost = useCounter('cost_usd');
  const sample = useSample();
  const cost = sample ? sample.series.cost_usd : liveCost;
  const budget = run?.config.budget_usd ?? 0;
  const { it, multi } = useShownRound();
  const title = multi && it
    ? t('shell.top.budgetRound', { total: fmtUsd(budget, { cents: false }), r: it.n, n: fmtUsd(it.budget_usd, { cents: false }) })
    : `${t('shell.top.cost')} / ${t('shell.top.budget')}`;
  return (
    <div className={s.meter} title={title}>
      <span className={s.meterLabel}>{t('shell.top.cost')}</span>
      <span className={s.meterValue}><NumberTween value={cost} format={usd0} /><span className={s.meterMax}> / {fmtUsd(budget, { cents: false })}</span></span>
      <ProgressBar value={cost} max={budget || 1} tone="accent" warnAt={0.75} badAt={0.92} height={5} className={s.meterBar} />
    </div>
  );
}

/** Which round the bar is showing, and — once the run has ended — the way into the next one. */
function Round({ onIterate }: { onIterate: () => void }) {
  const t = useT();
  const run = useRun();
  const { it, last, viewT, multi, total } = useShownRound();
  if (!run || !it) return null;
  // In replay a round the cursor is inside was at work then, whatever it ended with; a zero-width spec phase keeps its status.
  const atWork = viewT != null && (it !== last || (it.t1 != null && viewT < it.t1));
  const phase = atWork ? 'dev' : roundPhase(it.status);
  const brief = it.brief.trim();
  const next = (last?.n ?? it.n) + 1;
  const hint = t('common.round.sendHint', { n: next });
  return (
    <>
      <Tooltip
        placement="bottom"
        content={(
          <div className={s.roundTip}>
            <div className={s.roundTipHead}>
              <b>{multi ? t('common.round.of', { n: it.n, total }) : t('common.round.label', { n: it.n })}</b>
              <span style={{ color: toneVar(ROUND_PHASE_TONE[phase]) }}>{t(`common.round.phase.${phase}`)}</span>
            </div>
            <span className={s.roundTipLabel}>{t(it.n === 1 ? 'common.round.brief' : 'common.round.instruction')}</span>
            {brief && <p className={s.roundTipText}>{brief.length > INSTRUCTION_CLIP ? `${brief.slice(0, INSTRUCTION_CLIP)}…` : brief}</p>}
          </div>
        )}
      >
        <span className={cx(s.round, viewT != null && s.roundReplay)} tabIndex={0} data-round={it.n} aria-label={t('common.round.label', { n: it.n })}>
          <RoundBadge n={it.n} size="md" />
          <span className={s.roundLabel}>{t('common.round.label', { n: it.n })}</span>
        </span>
      </Tooltip>
      {viewT == null && canIterate(run.status) && (
        <button type="button" className={cx('af-btn af-btn--primary', s.iterate)} onClick={onIterate} title={hint} aria-label={hint} data-action="open-iterate">
          <Icon name="plus" size={14} />
          <span className={s.iterateLabel}>{t('common.round.sendShort')}</span>
        </button>
      )}
    </>
  );
}

function PendingAlert() {
  const t = useT();
  const pending = useCounter('blocks_pending');
  const run = useRun();
  if (!pending || !run) return null;
  return (
    <Link to={runPath(run.id, 'safety')} className={s.alert} title={t('shell.top.pendingHint', { n: pending })}>
      <Icon name="alert" size={14} />
      {t('shell.top.pending', { n: pending })}
    </Link>
  );
}

function LiveIndicator() {
  const t = useT();
  const { conn } = useConnection();
  const run = useRun();
  const viewT = useViewT();
  let cls = s.live, label = t('shell.top.live'), hint = t('shell.top.liveHint'), pulse = true;
  if (viewT != null) { cls = s.replay; label = t('shell.top.replay'); hint = t('shell.top.replayHint'); pulse = false; }
  else if (conn === 'reconnecting') { cls = s.warn; label = t('shell.top.reconnecting'); hint = ''; }
  else if (conn === 'connecting') { cls = s.warn; label = t('shell.top.connecting'); hint = ''; }
  else if (conn === 'error' || conn === 'idle') { cls = s.off; label = t('shell.top.offline'); hint = ''; pulse = false; }
  else if (run && !isRunLive(run.status)) { cls = s.ended; label = t('shell.top.ended'); hint = t('shell.top.endedHint'); pulse = false; }
  return (
    <Tooltip content={hint || null} placement="bottom">
      <span className={cx(s.indicator, cls)} data-conn={conn}>
        <i className={cx(s.indicatorDot, pulse && s.pulse)} />
        {label}
      </span>
    </Tooltip>
  );
}

export function TopBar() {
  const t = useT();
  const run = useRun();
  const [iterating, setIterating] = useState(false);
  const openIterate = useCallback(() => setIterating(true), []);
  const closeIterate = useCallback(() => setIterating(false), []);
  return (
    <header className={s.bar}>
      <Brand />
      <span className={s.divider} />
      <RunPicker />
      <RunMenu onIterate={openIterate} />
      {run && (
        <>
          <span title={run.status_reason ?? run.spec_stage?.detail ?? run.spec_stage?.stage ?? undefined}>
            <RunStatusPill status={run.status} />
          </span>
          <Round onIterate={openIterate} />
          {run.kind === 'simulation' && (
            <Tooltip content={t('common.app.simHint')} placement="bottom">
              <span className={s.sim}><Pill tone="bad" variant="solid"><Icon name="flask" size={12} />{t('common.app.sim')}</Pill></span>
            </Tooltip>
          )}
          <span className={s.divider} />
          <Clock />
          <span className={s.divider} />
          <Acceptance />
          <span className={s.divider} />
          <Cost />
          <PendingAlert />
        </>
      )}
      <span className={s.spacer} />
      <LiveIndicator />
      <LangToggle />
      <ThemeToggle />
      <IterateDialog open={iterating} onClose={closeIterate} />
    </header>
  );
}
