import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../../api/client';
import { ACTIVITY_CODES, type Activity, type Agent, type Counters, type Timeline } from '../../api/types';
import { activityVar } from '../../components/Activity';
import { Card } from '../../components/Card';
import { AgentChip } from '../../components/Chips';
import { DataTable, type Column } from '../../components/DataTable';
import { EChart, type EChartOption } from '../../components/EChart';
import { EmptyState } from '../../components/EmptyState';
import { Page } from '../../components/Page';
import { AgentStatusPill, Pill, toneVar } from '../../components/Pill';
import { ProgressBar, RingProgress } from '../../components/Progress';
import { RoundBadge } from '../../components/RoundBadge';
import { Stat } from '../../components/Stat';
import { Tooltip } from '../../components/Tooltip';
import { useT } from '../../i18n';
import { pageMeta } from '../../layout/nav';
import { clamp, cx, fmtCompact, fmtCreditRate, fmtCredits, fmtHours, fmtInt, fmtPct, fmtRunTime, fmtSpan, fmtUsd, shortModel } from '../../lib/format';
import { roundTone, type RoundView } from '../../lib/rounds';
import { useRoundViews } from '../../store/rounds';
import { getLiveT, getRunState, isRunLive, useCounters, useIterations, useLiveT, usePassed, useRun, useRunId } from '../../store/run';
import { sampleAt, useSample, useTimeline } from '../../store/timeline';
import { openDrawer, useDrawer, useViewT } from '../../store/view';
import { useThemeColors, withAlpha } from '../../theme/colors';
import { axisEnd, fmtHm, linkChart, roundCursor, timeAxis, timeTooltip } from './charts';
import './messages';
import s from './econ.module.css';

const meta = pageMeta('economics');
const BURN_WINDOW_S = 1800;

// ---------------------------------------------------------------- data

interface Coarse { t: number; counters: Counters; agents: Agent[] }
const readCoarse = (): Coarse => {
  const st = getRunState();
  return { t: getLiveT(), counters: st.counters, agents: st.agents };
};
/** Live values refreshed every few seconds — charts and the 1,000-row table should not re-render every patch. */
function useCoarse(ms = 5000): Coarse {
  const runId = useRunId();
  const [snap, setSnap] = useState(readCoarse);
  useEffect(() => {
    setSnap(readCoarse());
    const id = window.setInterval(() => { if (!document.hidden) setSnap(readCoarse()); }, ms);
    return () => clearInterval(id);
  }, [runId, ms]);
  return snap;
}

interface Series { t: number[]; cost: number[]; tokIn: number[]; tokOut: number[]; cacheRead: number[]; end: number }

/** Timeline columns with the live counters appended as the last point, so charts end where the top bar is. */
function buildSeries(tl: Timeline | null, live: Coarse): Series {
  const t = tl ? [...tl.t] : [];
  const col = (k: 'cost_usd' | 'tokens_in' | 'tokens_out' | 'cache_read') => (tl ? [...(tl.series[k] ?? [])] : []);
  const out: Series = { t, cost: col('cost_usd'), tokIn: col('tokens_in'), tokOut: col('tokens_out'), cacheRead: col('cache_read'), end: 0 };
  if (t.length === 0) {
    t.push(0); out.cost.push(0); out.tokIn.push(0); out.tokOut.push(0); out.cacheRead.push(0);
  }
  const last = t[t.length - 1]!;
  if (live.t > last + 1) {
    const c = live.counters;
    t.push(live.t);
    out.cost.push(Math.max(c.cost_usd, out.cost[out.cost.length - 1] ?? 0));
    out.tokIn.push(c.tokens_in); out.tokOut.push(c.tokens_out); out.cacheRead.push(c.cache_read);
  }
  out.end = axisEnd(t[t.length - 1]!);
  return out;
}

const zip = (t: number[], v: number[]): [number, number][] => t.map((x, i) => [x, v[i] ?? 0]);

const ACT_ORDER: readonly Activity[] = ['think', 'edit', 'shell', 'build', 'git', 'sql', 'handoff', 'idle', 'wait', 'blocked', 'off'];

/** Head-count per activity per timeline sample: counts[activityIndex][sampleIndex]. */
function countActivities(tl: Timeline): number[][] {
  const slot = new Int8Array(128).fill(ACT_ORDER.length - 1);
  for (const [code, act] of Object.entries(ACTIVITY_CODES)) slot[code.charCodeAt(0)] = ACT_ORDER.indexOf(act);
  const counts = ACT_ORDER.map(() => new Array<number>(tl.activity.length).fill(0));
  for (let i = 0; i < tl.activity.length; i++) {
    const row = tl.activity[i]!;
    for (let j = 0; j < row.length; j++) counts[slot[row.charCodeAt(j) & 127]!]![i]!++;
  }
  return counts;
}

// ---------------------------------------------------------------- page

export default function EconomicsPage() {
  const t = useT();
  const viewT = useViewT();
  const tl = useTimeline();
  const coarse = useCoarse();
  const series = useMemo(() => buildSeries(tl, coarse), [tl, coarse]);
  // Kiro Crew meters credits and counts no tokens: only a run from when the control plane asked Amazon Bedrock has any
  const tokens = coarse.counters.tokens_in + coarse.counters.tokens_out > 0;
  return (
    <Page
      num={meta.num} title={t(meta.labelKey)} sub={t('econ.sub')}
      actions={viewT != null && (
        <Tooltip content={t('econ.replayHint')}>
          <span><Pill tone="accent2" dot><span className="mono">{t('econ.replay', { t: fmtRunTime(viewT) })}</span></Pill></span>
        </Tooltip>
      )}
    >
      <BudgetCard />
      <RoundsCard />
      <CostCard series={series} />
      <ByAgentCard coarse={coarse} wide={!tokens} />
      {tokens && <TokensCard series={series} />}
      <TimeSpentCard end={series.end} />
      <ThroughputCard end={series.end} />
      <AgentTableCard coarse={coarse} />
    </Page>
  );
}

/** "Now" for the headline numbers: the replay cursor's sample, or the live counters. */
function useNow() {
  const counters = useCounters();
  const sample = useSample();
  const viewT = useViewT();
  const liveT = useLiveT(1000);
  const replay = viewT != null && sample != null;
  return {
    replay,
    t: replay ? viewT : liveT,
    cost: replay ? sample.series.cost_usd : counters.cost_usd,
    tokIn: replay ? sample.series.tokens_in : counters.tokens_in,
    tokOut: replay ? sample.series.tokens_out : counters.tokens_out,
    cacheRead: replay ? sample.series.cache_read : counters.cache_read,
    cacheWrite: replay ? null : counters.cache_write,
    credits: replay ? null : counters.credits,   // not a timeline series
    toolCalls: replay ? sample.series.tool_calls : counters.tool_calls,
    passed: replay ? sample.passedCount : counters.features_passed,
  };
}

/** Caption of a run-time chart: with more than one round it also says what the bands are. */
function useChartCaption(key: string): string {
  const t = useT();
  const multi = useIterations().length > 1;
  return multi ? t(key) + t('econ.roundsNote') : t(key);
}

// ---------------------------------------------------------------- budget

function BudgetCard() {
  const t = useT();
  const run = useRun();
  const now = useNow();
  const tl = useTimeline();
  const rounds = useRoundViews();
  const round = rounds.length > 1 ? rounds[rounds.length - 1] : undefined;
  const budget = run?.config.budget_usd ?? 0;
  const maxS = (run?.config.max_hours ?? 0) * 3600;
  const live = now.replay || isRunLive(run?.status);

  const fromT = Math.max(0, now.t - BURN_WINDOW_S);
  const fromCost = fromT <= 0 ? 0 : sampleAt(fromT, tl)?.series.cost_usd ?? 0;
  const span = now.t - fromT;
  const burn = span > 30 ? Math.max(0, ((now.cost - fromCost) / span) * 3600) : null;
  const projected = burn == null || !live ? null : now.cost + (burn * Math.max(0, maxS - now.t)) / 3600;
  const leftUsd = budget - now.cost;
  const exhaustIn = burn != null && burn > 0 && live ? (leftUsd / burn) * 3600 : null;   // seconds from now
  const exhaustT = exhaustIn == null ? null : now.t + exhaustIn;
  const exhaustsInTime = exhaustT != null && maxS > 0 && exhaustT < maxS;
  const hours = t('common.units.h', { n: fmtHours(run?.config.max_hours ?? 0) });
  // what one Kiro credit counts as in the budget: the rate behind the agents' share of the cost
  const [creditUsd, setCreditUsd] = useState<number | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    api.system(ctl.signal).then((sys) => setCreditUsd(sys.sessions.credit_usd), () => {});
    return () => ctl.abort();
  }, []);
  const rate = creditUsd == null ? t('econ.budget.rateUnknown') : fmtCreditRate(creditUsd);

  return (
    <Card span={4} title={t('econ.budget.title')} num="7.1" caption={t('econ.budget.caption') + t('econ.budget.creditsCaption', { rate })} bodyClassName={s.budget}>
      <div>
        <Stat
          size="xl" label={t('econ.budget.spent')} value={now.cost} format={(n) => fmtUsd(n, { cents: n < 1000 })}
          suffix={t('econ.budget.of', { budget: fmtUsd(budget) })}
        />
        <ProgressBar value={now.cost} max={budget} warnAt={0.7} badAt={0.9} height={10} className={s.bar} />
        <div className={s.barNote}>
          <span>{t('econ.budget.used', { pct: fmtPct(budget > 0 ? now.cost / budget : null, 1) })}</span>
          <span>{t('econ.budget.left', { usd: fmtUsd(Math.max(0, leftUsd)) })}</span>
        </div>
        {round && (
          <div className={s.roundNote} title={t('econ.budget.roundHint')}>
            <RoundBadge n={round.n} />
            <span>{t('econ.budget.round', { spent: fmtUsd(round.totals.cost_usd, { cents: true }), budget: fmtUsd(round.it.budget_usd) })}</span>
            <ProgressBar value={round.totals.cost_usd} max={round.it.budget_usd} tone={roundTone(round.n)} warnAt={0.7} badAt={0.9} height={4} className={s.roundBar} />
            <span>{fmtPct(round.it.budget_usd > 0 ? round.totals.cost_usd / round.it.budget_usd : null)}</span>
          </div>
        )}
      </div>
      <div className={s.budgetGrid}>
        <Stat
          label={t('econ.budget.burn')} value={burn} format={(n) => fmtUsd(n, { cents: true })} suffix={t('econ.budget.perHour')}
          sub={burn == null ? t('econ.budget.noBurn') : t('econ.budget.burnSub', { min: Math.max(1, Math.round(span / 60)) })}
        />
        <Stat
          label={t('econ.budget.projected')} value={projected} format={(n) => fmtUsd(n)}
          tone={projected != null && projected > budget ? 'bad' : 'ink'}
          sub={projected == null ? (live ? t('econ.budget.noBurn') : t('econ.budget.ended'))
            : projected > budget ? t('econ.budget.over', { usd: fmtUsd(projected - budget) }) : `${t('econ.budget.projectedSub', { h: hours })} · ${t('econ.budget.within')}`}
        />
        <Stat
          label={t('econ.budget.exhaust')}
          value={leftUsd <= 0 ? t('econ.budget.exhausted') : exhaustsInTime ? fmtRunTime(exhaustT) : live && burn != null ? t('econ.budget.never') : '–'}
          tone={leftUsd <= 0 || exhaustsInTime ? 'bad' : 'ok'} size={exhaustsInTime || leftUsd <= 0 ? 'md' : 'sm'}
          sub={exhaustsInTime && exhaustIn != null ? t('econ.budget.exhaustSub', { span: fmtSpan(exhaustIn * 1000) }) : live && burn != null ? t('econ.budget.neverSub') : undefined}
        />
        <div>
          <Stat label={t('econ.budget.time')} value={fmtHm(now.t)} suffix={t('econ.budget.timeOf', { h: hours })} />
          <ProgressBar value={now.t} max={maxS} tone="accent2" warnAt={0.8} badAt={0.95} height={6} className={s.bar} />
        </div>
        <Stat
          className={s.credits} size="sm" label={t('econ.budget.credits')} value={now.credits} format={fmtCredits}
          sub={now.replay ? t('econ.budget.creditsReplay') : creditUsd == null ? undefined : t('econ.budget.creditRate', { usd: rate })}
        />
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- cost by round

function RoundsCard() {
  const t = useT();
  const rounds = useRoundViews();
  const total = rounds.reduce((n, r) => n + r.totals.cost_usd, 0);
  const usd = (n: number | null) => fmtUsd(n, { cents: true });
  const money = (header: string, key: string, get: (r: RoundView) => number | null, width = 96): Column<RoundView> => ({
    key, header, width, align: 'right', mono: true, sortValue: get, render: (r) => usd(get(r)),
  });
  const columns: Column<RoundView>[] = [
    { key: 'n', header: t('econ.rounds.round'), width: 58, sortValue: (r) => r.n, render: (r) => <RoundBadge n={r.n} pulse={r.live} title={t('common.round.label', { n: r.n })} /> },
    { key: 'brief', header: t('common.round.instruction'), truncate: true, render: (r) => <span title={r.it.brief}>{r.it.brief}</span> },
    money(t('econ.rounds.spec'), 'spec', (r) => r.specCost),
    money(t('econ.rounds.team'), 'team', (r) => r.devCost),
    {
      key: 'total', header: t('econ.rounds.total'), width: 100, align: 'right', mono: true, sortValue: (r) => r.totals.cost_usd,
      render: (r) => <b className={s.roundTotal}>{usd(r.totals.cost_usd)}</b>,
    },
    {
      key: 'share', header: t('econ.rounds.share'), width: 150, align: 'right', mono: true, sortValue: (r) => r.totals.cost_usd,
      render: (r) => (
        <span className={s.costCell}>
          <span className={s.costBar}><i style={{ width: `${total > 0 ? (r.totals.cost_usd / total) * 100 : 0}%`, background: toneVar(roundTone(r.n)) }} /></span>
          {fmtPct(total > 0 ? r.totals.cost_usd / total : null, 1)}
        </span>
      ),
    },
    {
      key: 'per', header: <span title={t('econ.rounds.perHint')}>{t('econ.rounds.per')}</span>, width: 124, align: 'right', mono: true,
      sortValue: (r) => (r.done > 0 ? r.totals.cost_usd / r.done : null),
      render: (r) => (
        <span title={t('econ.rounds.done', { done: r.done, scope: r.scope })}>
          {r.done > 0 ? usd(r.totals.cost_usd / r.done) : <span className="muted">–</span>}
          <span className="muted"> · {r.done}</span>
        </span>
      ),
    },
    {
      key: 'budget', header: t('econ.rounds.budget'), width: 150, align: 'right', mono: true,
      sortValue: (r) => (r.it.budget_usd > 0 ? r.totals.cost_usd / r.it.budget_usd : null),
      render: (r) => (r.it.budget_usd > 0 ? (
        <span className={s.costCell} title={t('econ.budget.round', { spent: usd(r.totals.cost_usd), budget: fmtUsd(r.it.budget_usd) })}>
          <ProgressBar value={r.totals.cost_usd} max={r.it.budget_usd} tone={roundTone(r.n)} warnAt={0.7} badAt={0.9} height={4} className={s.roundBar} />
          {fmtPct(r.totals.cost_usd / r.it.budget_usd)}
        </span>
      ) : <span className="muted">–</span>),
    },
  ];
  return (
    <Card span={8} title={t('econ.rounds.title')} num="7.2" caption={t('econ.rounds.caption')} flush>
      <div className={s.roundsHead}>
        {rounds.length > 1 ? (
          <>
            <div className={s.roundsHeadRow}>
              <span className="label">{t('econ.rounds.split')}</span>
              <span className={s.roundsSum}>{t('common.round.count', { n: rounds.length })} · {usd(total)}</span>
            </div>
            <ProgressBar
              className={s.bar} value={total} max={total} height={10}
              parts={rounds.map((r) => ({ value: r.totals.cost_usd, color: toneVar(roundTone(r.n)), title: `R${r.n} · ${usd(r.totals.cost_usd)}` }))}
            />
          </>
        ) : <span className={s.roundsHint}>{t('econ.rounds.single')}</span>}
      </div>
      <DataTable columns={columns} rows={rounds} rowKey={(r) => r.n} dense maxHeight={300} empty={t('econ.rounds.none')} />
    </Card>
  );
}

// ---------------------------------------------------------------- cost over time

function NoTimeline() {
  const t = useT();
  return <EmptyState compact title={t('econ.empty.timeline')} hint={t('econ.empty.timelineHint')} />;
}

function CostCard({ series }: { series: Series }) {
  const t = useT();
  const c = useThemeColors();
  const viewT = useViewT();
  const budget = useRun()?.config.budget_usd ?? 0;
  const iterations = useIterations();
  const caption = useChartCaption('econ.cost.caption');
  const option = useMemo<EChartOption>(() => {
    const rate: [number, number][] = [];
    const W = 5;
    for (let i = 1; i < series.t.length; i++) {
      const j = Math.max(0, i - W);
      const dt = series.t[i]! - series.t[j]!;
      if (dt > 0) rate.push([series.t[i]!, Math.max(0, ((series.cost[i]! - series.cost[j]!) / dt) * 3600)]);
    }
    const top = series.cost[series.cost.length - 1] ?? 0;
    const budgetLine = budget > 0 && budget <= top * 1.6
      ? [{ yAxis: budget, lineStyle: { color: c.bad, type: 'dashed' }, label: { formatter: `${t('econ.cost.budgetLine')} ${fmtUsd(budget)}`, color: c.bad, position: 'insideEndTop' } }]
      : [];
    return {
      grid: { left: 8, right: 8, top: 34, bottom: 4, containLabel: true },
      legend: { data: [t('econ.cost.total'), t('econ.cost.rate')] },
      tooltip: timeTooltip((v, name) => (name === t('econ.cost.rate') ? `${fmtUsd(v, { cents: true })}/h` : fmtUsd(v, { cents: true }))),
      xAxis: timeAxis(series.end),
      yAxis: [
        { type: 'value', axisLabel: { formatter: (v: number) => fmtUsd(v, { cents: false }) } },
        { type: 'value', splitLine: { show: false }, axisLabel: { formatter: (v: number) => `${fmtUsd(v, { cents: false })}/h`, color: c.accent2 } },
      ],
      series: [
        {
          name: t('econ.cost.total'), type: 'line', data: zip(series.t, series.cost), color: c.accent, lineStyle: { width: 2 },
          areaStyle: { color: withAlpha(c.accent, 0.16) }, ...roundCursor(iterations, series.end, viewT, c, t('econ.cursor'), budgetLine), animation: false,
        },
        { name: t('econ.cost.rate'), type: 'line', yAxisIndex: 1, data: rate, color: c.accent2, lineStyle: { width: 1.2 }, smooth: 0.3, animation: false },
      ],
    };
  }, [series, iterations, c, viewT, budget, t]);
  return (
    <Card span={12} title={t('econ.cost.title')} num="7.3" caption={caption}>
      {series.t.length < 2 ? <NoTimeline /> : <EChart option={option} height={300} onChart={linkChart} />}
    </Card>
  );
}

// ---------------------------------------------------------------- cost by agent

const TOP_AGENTS = 32;

function ByAgentCard({ coarse, wide }: { coarse: Coarse; wide: boolean }) {
  const t = useT();
  const c = useThemeColors();
  const { agents } = coarse;
  const total = coarse.counters.cost_usd;
  const ranked = useMemo(() => [...agents].sort((a, b) => b.cost_usd - a.cost_usd), [agents]);
  const top = ranked.slice(0, TOP_AGENTS);
  const lead = agents.filter((a) => a.role === 'lead').reduce((n, a) => n + a.cost_usd, 0);
  const helpers = agents.filter((a) => a.role === 'helper');
  const helperSum = helpers.reduce((n, a) => n + a.cost_usd, 0);
  const share = (v: number) => t('econ.byAgent.share', { pct: fmtPct(total > 0 ? v / total : null) });

  const option = useMemo<EChartOption>(() => ({
    grid: { left: 8, right: 8, top: 14, bottom: 4, containLabel: true },
    tooltip: {
      trigger: 'axis', axisPointer: { type: 'shadow' },
      formatter: (raw: unknown) => {
        const p = (raw as { name: string; value: number }[])[0];
        return p ? `<span style="font-family:var(--mono)">${p.name}</span> &nbsp;<b style="font-family:var(--mono)">${fmtUsd(p.value, { cents: true })}</b>` : '';
      },
    },
    xAxis: { type: 'category', data: top.map((a) => a.id), axisLabel: { interval: 0, rotate: top.length > 14 ? 50 : 0, fontSize: top.length > 20 ? 9.5 : 11 } },
    yAxis: { type: 'value', axisLabel: { formatter: (v: number) => fmtUsd(v, { cents: v < 10 && v > 0 }) } },
    series: [{
      type: 'bar', barMaxWidth: 34, animationDuration: 300,
      data: top.map((a) => ({ value: +a.cost_usd.toFixed(4), itemStyle: { color: a.role === 'lead' ? c.accent : a.role === 'helper' ? c.accent2 : c.violet } })),
    }],
  }), [top, c]);

  return (
    <Card
      span={wide ? 12 : 7} title={t('econ.byAgent.title')} num="7.4" caption={t('econ.byAgent.caption')}
      actions={ranked.length > TOP_AGENTS && <span>{t('econ.byAgent.showing', { n: TOP_AGENTS, total: fmtInt(ranked.length) })}</span>}
    >
      {ranked.length === 0 || (ranked[0]?.cost_usd ?? 0) <= 0 ? <EmptyState compact title={t('econ.byAgent.none')} /> : (
        <>
          <div className={s.roleRow}>
            <Stat size="sm" tone="accent" label={t('econ.byAgent.lead')} value={lead} format={(n) => fmtUsd(n, { cents: true })} sub={share(lead)} />
            <Stat size="sm" tone="accent2" label={`${t('econ.byAgent.helpers')} · ${helpers.length}`} value={helperSum} format={(n) => fmtUsd(n, { cents: true })} sub={share(helperSum)} />
            <Stat size="sm" label={t('econ.byAgent.avgHelper')} value={helpers.length ? helperSum / helpers.length : null} format={(n) => fmtUsd(n, { cents: true })} />
            <Stat
              size="sm" label={t('econ.byAgent.top')} value={ranked[0]!.cost_usd} format={(n) => fmtUsd(n, { cents: true })}
              sub={<AgentChip id={ranked[0]!.id} size="sm" />}
            />
          </div>
          <EChart
            option={option} height={236} notMerge
            onEvents={{ click: (p) => { if (p && typeof p === 'object' && 'name' in p && typeof p.name === 'string') openDrawer('agent', p.name); } }}
          />
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- tokens

function TokensCard({ series }: { series: Series }) {
  const t = useT();
  const c = useThemeColors();
  const now = useNow();
  const viewT = useViewT();
  const iterations = useIterations();
  const caption = useChartCaption('econ.tokens.caption');
  const parts = [
    { key: 'input', value: now.tokIn, color: 'var(--blue)' },
    { key: 'cacheWrite', value: now.cacheWrite, color: 'var(--violet)' },
    { key: 'cacheRead', value: now.cacheRead, color: 'var(--accent-2)' },
    { key: 'output', value: now.tokOut, color: 'var(--accent)' },
  ] as const;
  const sum = parts.reduce((n, p) => n + (p.value ?? 0), 0);
  const inputSide = now.tokIn + now.cacheRead + (now.cacheWrite ?? 0);
  const hit = inputSide > 0 ? now.cacheRead / inputSide : null;

  const option = useMemo<EChartOption>(() => {
    const pos = (v: number[]): [number, number | null][] => series.t.map((x, i) => [x, (v[i] ?? 0) > 0 ? v[i]! : null]);
    return {
      grid: { left: 8, right: 8, top: 30, bottom: 4, containLabel: true },
      legend: {},
      tooltip: timeTooltip((v) => fmtCompact(v)),
      xAxis: timeAxis(series.end),
      yAxis: { type: 'log', axisLabel: { formatter: (v: number) => fmtCompact(v, 0) } },
      series: [
        { name: t('econ.tokens.cacheRead'), type: 'line', data: pos(series.cacheRead), color: c.accent2, ...roundCursor(iterations, series.end, viewT, c, t('econ.cursor')), animation: false },
        { name: t('econ.tokens.output'), type: 'line', data: pos(series.tokOut), color: c.accent, animation: false },
        { name: t('econ.tokens.input'), type: 'line', data: pos(series.tokIn), color: c.blue, animation: false },
      ],
    };
  }, [series, iterations, c, viewT, t]);

  return (
    <Card span={5} title={t('econ.tokens.title')} num="7.5" caption={caption}>
      {sum <= 0 ? <EmptyState compact title={t('econ.tokens.none')} /> : (
        <>
          <div className={s.tokens}>
            <div className={s.tokenTiles}>
              {parts.map((p) => (
                <div key={p.key} className={s.tokenTile}>
                  <div className="label"><i style={{ background: p.color }} />{t(`econ.tokens.${p.key}`)}</div>
                  <div className={s.tokenValue}>{p.value == null ? '–' : fmtCompact(p.value)}</div>
                  <div className={s.tokenShare}>{p.value == null ? ' ' : fmtPct(p.value / sum, p.value / sum < 0.1 ? 1 : 0)}</div>
                </div>
              ))}
              <ProgressBar
                className={s.tokenBar} value={sum} max={sum} height={8}
                parts={parts.map((p) => ({ value: p.value ?? 0, color: p.color, title: t(`econ.tokens.${p.key}`) }))}
              />
            </div>
            <Tooltip content={now.replay ? t('econ.tokens.hitApprox') : t('econ.tokens.hitHint')}>
              <div className={s.hit}>
                <RingProgress value={hit ?? 0} size={92} stroke={9} tone="accent2">
                  <span className={s.hitValue}>{now.replay ? '≈' : ''}{fmtPct(hit, 1)}</span>
                </RingProgress>
                <span className="label">{t('econ.tokens.hit')}</span>
              </div>
            </Tooltip>
          </div>
          <div className={cx('label', s.chartLabel)}>{t('econ.tokens.overTime')}</div>
          {series.t.length < 2 ? <NoTimeline /> : <EChart option={option} height={176} onChart={linkChart} />}
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- where the time goes

function TimeSpentCard({ end }: { end: number }) {
  const t = useT();
  const c = useThemeColors();
  const tl = useTimeline();
  const viewT = useViewT();
  const iterations = useIterations();
  const caption = useChartCaption('econ.time.caption');
  const sample = useSample();
  const counts = useMemo(() => (tl && tl.activity.length > 0 ? countActivities(tl) : null), [tl]);
  const upTo = tl ? (sample ? sample.nearest : tl.activity.length - 1) : -1;
  const shares = useMemo(() => {
    if (!counts) return null;
    const sums = counts.map((row) => { let n = 0; for (let i = 0; i <= upTo && i < row.length; i++) n += row[i]!; return n; });
    const all = sums.reduce((a, b) => a + b, 0);
    return all > 0 ? sums.map((n) => n / all) : null;
  }, [counts, upTo]);

  const area = useMemo<EChartOption>(() => ({
    grid: { left: 8, right: 8, top: 22, bottom: 4, containLabel: true },
    tooltip: timeTooltip((v) => fmtInt(v), { total: t('econ.time.agents'), skipZero: true }),
    xAxis: timeAxis(end),
    yAxis: { type: 'value', minInterval: 1, max: tl?.agents.length || undefined },
    series: ACT_ORDER.map((a, k) => ({
      name: t(`common.activity.${a}`), type: 'line', stack: 'act', step: 'end' as const, color: c.act[a],
      lineStyle: { width: 0 }, areaStyle: { opacity: a === 'off' || a === 'wait' ? 0.55 : 0.9 }, emphasis: { disabled: true }, animation: false,
      data: tl && counts ? zip(tl.t, counts[k]!) : [],
      ...(k === 0 ? roundCursor(iterations, end, viewT, c, t('econ.cursor')) : {}),
    })),
  }), [tl, counts, iterations, c, viewT, end, t]);

  const bar = useMemo<EChartOption>(() => ({
    grid: { left: 0, right: 0, top: 0, bottom: 0, containLabel: false },
    tooltip: { trigger: 'item', formatter: (p: unknown) => { const q = p as { seriesName: string; value: number; marker: string }; return `${q.marker}${q.seriesName} <b style="font-family:var(--mono)">${q.value.toFixed(1)}%</b>`; } },
    xAxis: { type: 'value', min: 0, max: 100, show: false },
    yAxis: { type: 'category', data: [''], show: false },
    series: ACT_ORDER.map((a, k) => {
      const pct = (shares?.[k] ?? 0) * 100;
      return {
        name: t(`common.activity.${a}`), type: 'bar', stack: 'share', color: c.act[a], barWidth: '100%', animation: false,
        itemStyle: { borderRadius: 0, borderColor: c.surface, borderWidth: 1 },
        label: { show: pct >= 4.5, formatter: `${pct.toFixed(0)}%`, color: a === 'off' || a === 'wait' ? c.ink : c.onAccent, fontFamily: c.mono, fontSize: 11, fontWeight: 600 },
        data: [+pct.toFixed(2)],
      };
    }),
  }), [shares, c, t]);

  return (
    <Card span={7} title={t('econ.time.title')} num="7.6" caption={caption}>
      {!counts || !shares ? <EmptyState compact title={t('econ.time.none')} hint={t('econ.empty.timelineHint')} /> : (
        <>
          <EChart option={area} height={250} onChart={linkChart} />
          <div className={s.shareHead}>
            <span className="label">{t('econ.time.share')}</span>
            {viewT != null && <span className="label">{t('econ.time.shareUntil', { t: fmtRunTime(viewT) })}</span>}
          </div>
          <EChart option={bar} height={30} />
          <ul className={s.shareLegend}>
            {ACT_ORDER.map((a, k) => (
              <li key={a} title={t(`common.activityHint.${a}`)}>
                <i style={{ background: activityVar(a) }} />
                <span>{t(`common.activity.${a}`)}</span>
                <b>{fmtPct(shares[k], (shares[k] ?? 0) < 0.1 ? 1 : 0)}</b>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- throughput

function ThroughputCard({ end }: { end: number }) {
  const t = useT();
  const c = useThemeColors();
  const passedAll = usePassed();
  const viewT = useViewT();
  const iterations = useIterations();
  const caption = useChartCaption('econ.throughput.caption');
  const now = useNow();
  const bucket = end >= 3 * 3600 ? 3600 : 900;
  const passed = useMemo(() => (viewT == null ? passedAll : passedAll.filter((p) => p[1] <= viewT)), [passedAll, viewT]);
  const n = Math.max(now.passed, 0);
  // The chart's right-hand end moves with the coarse tick (not every second) so the option is not rebuilt per second.
  const nowT = viewT ?? end;

  const option = useMemo<EChartOption>(() => {
    const buckets = new Array<number>(Math.max(1, Math.ceil(end / bucket))).fill(0);
    for (const p of passed) buckets[clamp(Math.floor(p[1] / bucket), 0, buckets.length - 1)]!++;
    const cum: [number, number][] = [[0, 0]];
    passed.forEach((p, i) => cum.push([p[1], i + 1]));
    cum.push([Math.max(nowT, cum[cum.length - 1]![0]), passed.length]);
    const barName = t(bucket === 3600 ? 'econ.throughput.perBucketHour' : 'econ.throughput.perBucketQuarter');
    return {
      grid: { left: 8, right: 8, top: 34, bottom: 4, containLabel: true },
      legend: { data: [barName, t('econ.throughput.cumulative')] },
      tooltip: timeTooltip((v) => fmtInt(v)),
      xAxis: timeAxis(end),
      yAxis: [
        { type: 'value', minInterval: 1 },
        { type: 'value', minInterval: 1, splitLine: { show: false }, axisLabel: { color: c.ok } },
      ],
      series: [
        {
          name: barName, type: 'bar', color: withAlpha(c.accent, 0.85), barWidth: '72%', animation: false,
          data: buckets.map((v, i) => [(i + 0.5) * bucket, v]), ...roundCursor(iterations, end, viewT, c, t('econ.cursor')),
        },
        { name: t('econ.throughput.cumulative'), type: 'line', yAxisIndex: 1, step: 'end', data: cum, color: c.ok, lineStyle: { width: 2 }, animation: false },
      ],
    };
  }, [passed, end, bucket, iterations, c, viewT, nowT, t]);

  return (
    <Card span={5} title={t('econ.throughput.title')} num="7.7" caption={caption}>
      <div className={s.thrStats}>
        <Stat size="sm" label={t('econ.throughput.passed')} value={n} tone="ok" />
        <Stat size="sm" label={t('econ.throughput.rate')} value={now.t > 60 ? n / (now.t / 3600) : null} format={(v) => v.toFixed(1)} suffix={t('econ.throughput.perHour')} />
        <Stat size="sm" label={t('econ.throughput.costPer')} value={n > 0 ? now.cost / n : null} format={(v) => fmtUsd(v, { cents: true })} />
        <Stat size="sm" label={t('econ.throughput.toolsPer')} value={n > 0 ? now.toolCalls / n : null} format={(v) => fmtInt(v)} />
      </div>
      {passed.length === 0
        ? <EmptyState compact title={t('econ.throughput.none')} />
        : <EChart option={option} height={282} onChart={linkChart} />}
    </Card>
  );
}

// ---------------------------------------------------------------- per-agent table

const tokenSum = (a: Agent) => a.tokens.in + a.tokens.out + a.tokens.cache_read + a.tokens.cache_write;

function AgentTableCard({ coarse }: { coarse: Coarse }) {
  const t = useT();
  const drawer = useDrawer();
  const total = coarse.counters.cost_usd;
  const maxCost = useMemo(() => coarse.agents.reduce((m, a) => Math.max(m, a.cost_usd), 0), [coarse.agents]);
  const num = (header: ReactNode, key: string, get: (a: Agent) => number, fmt: (n: number) => string = fmtInt, width = 104): Column<Agent> => ({
    key, header, width, align: 'right', mono: true, sortValue: get, render: (a) => fmt(get(a)),
  });
  const columns: Column<Agent>[] = [
    { key: 'id', header: t('econ.table.agent'), width: 110, sortValue: (a) => a.id, render: (a) => <AgentChip id={a.id} size="sm" inert /> },
    { key: 'role', header: t('econ.table.role'), width: 84, sortValue: (a) => a.role, render: (a) => <span className={cx('mono', a.role === 'lead' && s.lead)}>{a.role}</span> },
    { key: 'model', header: t('econ.table.model'), mono: true, truncate: true, sortValue: (a) => a.model, render: (a) => shortModel(a.model) },
    { key: 'status', header: t('econ.table.status'), width: 110, sortValue: (a) => a.status, render: (a) => <AgentStatusPill status={a.status} size="sm" /> },
    num(t('econ.table.tools'), 'tools', (a) => a.tool_calls),
    num(t('econ.table.llm'), 'llm', (a) => a.llm_calls),
    num(<span title={t('econ.table.tokensHint')}>{t('econ.table.tokens')}</span>, 'tokens', tokenSum, (n) => fmtCompact(n)),
    num(t('econ.table.out'), 'out', (a) => a.tokens.out, (n) => fmtCompact(n), 112),
    num(t('econ.table.sessions'), 'sessions', (a) => a.session_no, fmtInt, 88),
    {
      key: 'mrs', header: t('econ.table.mrs'), width: 112, align: 'right', mono: true, sortValue: (a) => a.mrs_merged,
      render: (a) => <><b className={s.merged}>{a.mrs_merged}</b><span className="muted"> / {a.mrs_opened}</span></>,
    },
    {
      key: 'flags', header: t('econ.table.flags'), width: 76, align: 'right', mono: true, sortValue: (a) => a.flags,
      render: (a) => (a.flags > 0 ? <span className={s.flags}>{a.flags}</span> : <span className="muted">0</span>),
    },
    num(t('econ.table.credits'), 'credits', (a) => a.credits, fmtCredits, 96),
    {
      key: 'cost', header: t('econ.table.cost'), width: 190, align: 'right', mono: true, sortValue: (a) => a.cost_usd,
      render: (a) => (
        <span className={s.costCell}>
          <span className={s.costBar}><i style={{ width: `${maxCost > 0 ? (a.cost_usd / maxCost) * 100 : 0}%`, background: a.role === 'lead' ? 'var(--accent)' : 'var(--accent-2)' }} /></span>
          {fmtUsd(a.cost_usd, { cents: true })}
        </span>
      ),
    },
    num(t('econ.table.share'), 'share', (a) => (total > 0 ? a.cost_usd / total : 0), (n) => fmtPct(n, 1), 80),
  ];
  return (
    <Card span={12} title={t('econ.table.title')} num="7.8" caption={t('econ.table.caption')} flush>
      <DataTable
        columns={columns} rows={coarse.agents} rowKey={(a) => a.id} dense maxHeight={460}
        initialSort={{ key: 'cost', dir: 'desc' }} onRowClick={(a) => openDrawer('agent', a.id)}
        selectedKey={drawer?.kind === 'agent' ? drawer.id : null} empty={t('econ.table.none')}
      />
    </Card>
  );
}
