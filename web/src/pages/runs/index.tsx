import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorMessage, type AuthMe } from '../../api/client';
import type { RunSummary } from '../../api/types';
import { Card } from '../../components/Card';
import { EmptyState, Spinner } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { Pill, RunStatusPill } from '../../components/Pill';
import { Popover } from '../../components/Popover';
import { ProgressBar } from '../../components/Progress';
import { Duration, TimeAgo } from '../../components/Time';
import { Tooltip } from '../../components/Tooltip';
import { useT } from '../../i18n';
import { cx, fmtInt, fmtPct, fmtUsd } from '../../lib/format';
import { factoryMetrics } from '../../lib/metrics';
import { canIterate } from '../../lib/rounds';
import { Brand, LangToggle, ThemeToggle } from '../../layout/Controls';
import { runPath } from '../../layout/nav';
import { isRunLive } from '../../store/run';
import './messages';
import { FactoryMetrics, rate1 } from './FactoryMetrics';
import { NewRunForm } from './NewRunForm';
import s from './runs.module.css';

const POLL_MS = 5000;

/** One of a card's metrics. Hovering its name shows the definition and, when given, the numbers behind the value. */
function Fact({ label, hint, detail, children }: { label: string; hint: string; detail?: string | false; children: ReactNode }) {
  return (
    <div>
      <Tooltip content={detail ? <>{hint}<br />{detail}</> : hint}><dt className={cx('label', s.kpiLabel)}>{label}</dt></Tooltip>
      <dd>{children}</dd>
    </div>
  );
}

function RunCard({ run }: { run: RunSummary }) {
  const t = useT();
  // `elapsed_ms` is null for runs the control plane no longer holds in memory. Wall time is a fair stand-in for real
  // runs (ignores pauses); simulations compress time, so theirs stays unknown.
  const elapsed = run.elapsed_ms ?? (run.kind === 'real' && run.started_at != null && run.ended_at != null ? run.ended_at - run.started_at : null);
  const m = factoryMetrics([run]);           // a list of one: the definitions of the factory metrics above the cards
  const counted = run.metrics.counters != null;
  return (
    <Link to={runPath(run.id)} className={s.run} data-run={run.id}>
      <div className={s.runHead}>
        <h2 className={s.runName}>{run.name}</h2>
        <span className={s.runPills}>
          {run.iterations > 1 && <Pill tone="accent" size="sm"><span className="mono">{t('common.round.count', { n: run.iterations })}</span></Pill>}
          <RunStatusPill status={run.status} />
        </span>
      </div>
      <div className={s.runMeta}>
        <span className="mono">{run.id}</span>
        {run.kind === 'simulation' && <Pill tone="bad" variant="solid" size="sm"><Icon name="flask" size={10} />{t('common.app.sim')}</Pill>}
        {run.repo && <span className="mono truncate">{run.repo}</span>}
      </div>
      <p className={s.brief}>{run.brief}</p>
      <div className={s.progress}>
        <div className={s.progressRow}>
          <span className="label">{t('runs.card.progress')}</span>
          <span className={s.progressNum}><b>{run.features_passed}</b> / {run.features_total}</span>
        </div>
        <ProgressBar value={run.features_passed} max={run.features_total || 1} tone={isRunLive(run.status) ? 'ok' : 'accent2'} height={6} />
      </div>
      <dl className={s.facts}>
        <div><dt className="label">{t('runs.card.cost')}</dt><dd>{fmtUsd(run.cost_usd)}</dd></div>
        <div>
          <dt className="label">{t('runs.card.elapsed')}</dt>
          <dd>{run.started_at == null ? <span className="muted">{t('runs.card.notStarted')}</span> : <Duration ms={elapsed} />}</dd>
        </div>
        <div><dt className="label">{t('runs.card.team')}</dt><dd>{t('runs.card.lead1', { n: run.team_size })}</dd></div>
        <div><dt className="label">{t('runs.card.created')}</dt><dd><TimeAgo ts={run.created_at} /></dd></div>
      </dl>
      <dl className={s.facts}>
        <Fact label={t('runs.card.throughput')} hint={t('runs.metrics.throughputHint')}>
          {m.throughput == null ? '–' : t('common.units.perHour', { n: rate1(m.throughput) })}
        </Fact>
        <Fact label={t('runs.card.perFeature')} hint={t('runs.metrics.perFeatureHint')}>{fmtUsd(m.costPerFeature, { cents: true })}</Fact>
        <Fact
          label={t('runs.card.mergeRate')} hint={t('runs.metrics.mergeRateHint')}
          detail={counted && t('runs.metrics.mergeRateSub', { merged: fmtInt(m.merged), rejected: fmtInt(m.rejected), conflict: fmtInt(m.conflict) })}
        >
          {fmtPct(m.mergeRate)}
        </Fact>
        <Fact
          label={t('runs.card.interventions')} hint={t('runs.metrics.interventionsHint')}
          detail={counted && t('runs.metrics.interventionsSub', { nudges: fmtInt(m.nudges), blocks: fmtInt(m.blocks), disputes: fmtInt(m.disputes) })}
        >
          {m.interventionsPerRun == null ? '–' : t('common.units.times', { n: fmtInt(m.interventionsPerRun) })}
        </Fact>
      </dl>
      {canIterate(run.status) && <p className={s.next}><Icon name="plus" size={11} />{t('runs.card.nextRound')}</p>}
    </Link>
  );
}

const SIM_HELPERS = [8, 32, 64, 300, 1000];
const SIM_SPEEDS = [30, 60, 120, 600];
const SIM_HOURS = [6, 12, 24];

function SimLauncher() {
  const t = useT();
  const navigate = useNavigate();
  const [helpers, setHelpers] = useState(8);
  const [speed, setSpeed] = useState(30);
  const [hours, setHours] = useState(6);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const { id } = await api.startSim({ helpers, speed, hours });
      navigate(runPath(id));
    } catch (e) {
      setError(t('runs.sim.failed', { msg: errorMessage(e) }));
      setBusy(false);
    }
  };
  const select = (value: number, set: (n: number) => void, options: number[], unit?: string) => (
    <select className="af-select" value={value} onChange={(e) => set(Number(e.target.value))} disabled={busy}>
      {options.map((n) => <option key={n} value={n}>{unit ? t(unit, { n }) : n}</option>)}
    </select>
  );
  return (
    <Popover
      align="right" triggerClassName="af-btn" panelClassName={s.simPanel}
      trigger={<><Icon name="flask" size={14} />{t('runs.sim.button')}<Icon name="chevronDown" size={12} /></>}
    >
      {() => (
        <div className={s.sim}>
          <div className={s.simTitle}>{t('runs.sim.title')}</div>
          <p className={s.simNote}>{t('runs.sim.note')}</p>
          <label><span className="label">{t('runs.sim.helpers')}</span>{select(helpers, setHelpers, SIM_HELPERS)}</label>
          <label><span className="label">{t('runs.sim.speed')}</span>{select(speed, setSpeed, SIM_SPEEDS, 'runs.sim.speedUnit')}</label>
          <label><span className="label">{t('runs.sim.hours')}</span>{select(hours, setHours, SIM_HOURS, 'runs.sim.hoursUnit')}</label>
          {error && <div className={s.error} role="alert">{error}</div>}
          <button type="button" className="af-btn af-btn--primary" onClick={start} disabled={busy} data-action="start-sim">
            {busy && <Spinner size={12} />}{t('runs.sim.start')}
          </button>
        </div>
      )}
    </Popover>
  );
}

export default function RunsPage() {
  const t = useT();
  const navigate = useNavigate();
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [me, setMe] = useState<AuthMe | null>(null);

  const load = useCallback((signal?: AbortSignal) => {
    api.runs(signal).then(
      (list) => { setRuns(list); setError(null); },
      (e) => { if (!signal?.aborted) setError(errorMessage(e)); },
    );
  }, []);

  useEffect(() => {
    const ctl = new AbortController();
    load(ctl.signal);
    api.me().then(setMe, () => {});
    const id = window.setInterval(() => { if (!document.hidden) load(ctl.signal); }, POLL_MS);
    return () => { ctl.abort(); clearInterval(id); };
  }, [load]);

  const logout = async () => {
    try { await api.logout(); } finally { navigate('/login'); }
  };

  return (
    <div className={s.page}>
      <header className={s.top}>
        <Brand sub />
        <span className={s.spacer} />
        <LangToggle />
        <ThemeToggle />
        {me?.edge !== 'kirocrew' && (
          <button type="button" className="af-btn af-btn--ghost" onClick={logout}><Icon name="logout" size={14} />{t('common.actions.logout')}</button>
        )}
      </header>
      <main className={s.main}>
        <section className={s.list}>
          <header className={s.listHead}>
            <h1 className={s.title}><span className={s.num}>00</span>{t('runs.title')}</h1>
            <p className={s.sub}>{t('runs.sub')}{runs && runs.length > 0 && <> · {t('runs.count', { n: runs.length })}</>}</p>
            <span className={s.spacer} />
            {me?.dev && <SimLauncher />}
          </header>
          {runs == null && !error && <Card><EmptyState kind="loading" title={t('common.state.loading')} /></Card>}
          {error && runs == null && (
            <Card><EmptyState kind="error" title={t('runs.loadFailed')} hint={error} action={<button type="button" className="af-btn" onClick={() => load()}>{t('common.actions.retry')}</button>} /></Card>
          )}
          {runs?.length === 0 && <Card><EmptyState icon="runs" title={t('runs.empty')} hint={t('runs.emptyHint')} /></Card>}
          {runs && runs.length > 0 && <FactoryMetrics runs={runs} />}
          {runs && runs.length > 0 && <div className={s.grid}>{runs.map((r) => <RunCard key={r.id} run={r} />)}</div>}
        </section>
        <aside className={s.side}>
          <NewRunForm />
        </aside>
      </main>
    </div>
  );
}
