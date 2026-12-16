import { useEffect, useMemo, useState } from 'react';
import { api, type GitInfo } from '../../api/client';
import type { Gate, MergeRequest } from '../../api/types';
import { AgentChip, FeatureChip, GateChip, MrChip } from '../../components/Chips';
import { DataTable, type Column } from '../../components/DataTable';
import { EChart, type EChartOption } from '../../components/EChart';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { GateStatusPill, MrStatusPill, Pill } from '../../components/Pill';
import { RoundBadge } from '../../components/RoundBadge';
import { Stat } from '../../components/Stat';
import { Tabs } from '../../components/Tabs';
import { TimeAgo } from '../../components/Time';
import { Tooltip } from '../../components/Tooltip';
import { translateOr, useT } from '../../i18n';
import { cx, fmtCompact, fmtHms, fmtInt, fmtRunTime, fmtSpan } from '../../lib/format';
import { roundMarks } from '../../lib/roundChart';
import { roundOfTs } from '../../lib/rounds';
import { getLiveT, isRunLive, tsToT, useAgents, useCommits, useCounters, useIterations, useRun } from '../../store/run';
import { useSample, useTimeline } from '../../store/timeline';
import { openDrawer, useDrawer } from '../../store/view';
import { useThemeColors, withAlpha } from '../../theme/colors';
import { isOpenMr, runMs, type GitView } from './model';
import { StorageDialog } from './Storage';
import s from './git.module.css';

/** The end of a long path: the part that says which repository it is. */
const tailOf = (path: string, max = 42) => (path.length > max ? `…${path.slice(1 - max)}` : path);

/** GET /git when the orchestrator is up (real runs); null otherwise — the page then derives what it can from the store. */
export function useGitInfo(runId: string | null): GitInfo | null {
  const [info, setInfo] = useState<GitInfo | null>(null);
  useEffect(() => {
    if (!runId) return;
    setInfo(null);
    const ctl = new AbortController();
    let timer: number | undefined;
    const load = () => api.git(runId, ctl.signal).then(
      (g) => { setInfo(g); timer = window.setTimeout(load, 15_000); },
      () => { /* not available for this run (orchestrator stopped): keep the derived values */ },
    );
    load();
    return () => { ctl.abort(); clearTimeout(timer); };
  }, [runId]);
  return info;
}

/** Tip of main: the newest commit in the stream, else the Git endpoint, else the newest merge (all at the replay cursor). */
export function useMainHead(view: GitView, git: GitInfo | null): string | null {
  const commits = useCommits();
  return useMemo(() => {
    if (view.replayT == null) {
      // the stream is fresher than the polled Git endpoint
      if (commits[0]) return commits[0].sha;
      if (git?.main) return git.main;
    } else {
      const c = commits.find((x) => tsToT(x.ts) <= view.replayT!);
      if (c) return c.sha;
    }
    let best: MergeRequest | null = null;
    for (const m of view.mrs) if (m.status === 'merged' && m.merged_sha && (!best || m.updated_at > best.updated_at)) best = m;
    return best?.merged_sha ?? null;
  }, [view, git, commits]);
}

export function HeaderStrip({ view, git, mainHead }: { view: GitView; git: GitInfo | null; mainHead: string | null }) {
  const t = useT();
  const run = useRun();
  const counters = useCounters();
  const sample = useSample();
  const agents = useAgents();
  const commits = useCommits();
  const replay = view.replayT != null;
  const [storing, setStoring] = useState(false);

  const derived = useMemo(() => {
    const branches = new Set<string>();
    let open = 0, conflict = 0;
    for (const m of view.mrs) {
      branches.add(m.branch);
      if (isOpenMr(m.status)) open++;
      else if (m.status === 'conflict') conflict++;
    }
    if (!replay) for (const a of agents) if (a.branch) branches.add(a.branch);
    return { branches: branches.size, open, conflict };
  }, [view.mrs, agents, replay]);

  const n = sample
    ? {
      merged: sample.series.mrs_merged, rejected: sample.series.mrs_rejected, added: sample.series.loc_added, deleted: sample.series.loc_deleted,
      pushes: sample.series.git_pushes, conflict: derived.conflict,
      commits: commits.length > 0 && commits.length >= counters.commits ? commits.filter((c) => tsToT(c.ts) <= sample.t).length : null,
    }
    : {
      merged: counters.mrs_merged, rejected: counters.mrs_rejected, added: counters.loc_added, deleted: counters.loc_deleted,
      pushes: counters.git_pushes, conflict: counters.mrs_conflict, commits: counters.commits,
    };
  const branchCount = !replay && git ? git.branches.length : derived.branches;
  const pub = run?.publish;
  const path = git?.path ?? null;

  return (
    <div className={s.head}>
      <div className={s.repo}>
        <div className={s.repoRow}>
          <Icon name="git" size={18} className={s.repoIcon} />
          {run?.repo_url
            ? (
              <a className={s.repoLink} href={run.repo_url} target="_blank" rel="noreferrer" title={run.repo ?? run.repo_url}>
                <span className="truncate">{run.repo ?? run.repo_url}</span><Icon name="external" size={12} />
              </a>
            )
            : <span className={s.repoLocal}>{t('git.head.local')}</span>}
          {/* a simulation has no repository to keep anywhere */}
          {run?.kind === 'real' && (
            <button type="button" className="af-btn af-btn--ghost af-btn--sm" onClick={() => setStoring(true)} data-action="repo-storage">
              {t('git.store.open')}
            </button>
          )}
        </div>
        {run?.repo_url ? (
          <div className={s.repoRow}>
            <span className="label">{t('git.head.publish')}</span>
            <Tooltip content={pub?.error ? pub.error : t('git.head.pubHint')}>
              <span>
                {!pub ? <Pill tone="muted" dot>{t('git.head.pubNever')}</Pill>
                  : pub.ok ? <Pill tone="ok" dot>{t('git.head.pubOk')}</Pill>
                    : <Pill tone="bad" variant="solid" dot>{t('git.head.pubFail')}</Pill>}
              </span>
            </Tooltip>
            {pub && <span className={s.pubMeta}><TimeAgo ts={pub.ts} />{pub.refs != null && <> · {t('git.head.pubRefs', { n: pub.refs })}</>}</span>}
          </div>
        ) : (
          <div className={s.repoRow}>
            {path
              ? <span className={cx(s.repoPath, 'truncate')} title={path}>{tailOf(path)}</span>
              : <span className={s.pubMeta}>{t('git.head.localHint')}</span>}
          </div>
        )}
        {pub && !pub.ok && pub.error && <div className={cx(s.pubError, 'truncate')} title={pub.error}>{pub.error}</div>}
        <StorageDialog open={storing} path={path} onClose={() => setStoring(false)} />
      </div>
      <div className={s.mainHead}>
        <span className="label">{t('git.head.main')}</span>
        <span className={s.sha}><i className={s.shaDot} />{mainHead ? mainHead.slice(0, 12) : <span className="muted">{t('git.head.noMain')}</span>}</span>
      </div>
      <div className={s.stats}>
        <Tooltip content={!replay && git ? t('git.head.branchesGit') : t('git.head.branchesHint')}>
          <div><Stat size="sm" label={t('git.head.branches')} value={branchCount} /></div>
        </Tooltip>
        <Stat size="sm" label={t('git.head.open')} value={derived.open} tone="blue" />
        <Stat size="sm" label={t('git.head.merged')} value={n.merged} tone="ok" />
        <Stat size="sm" label={t('git.head.rejected')} value={n.rejected} tone="bad" />
        <Stat size="sm" label={t('git.head.conflicts')} value={n.conflict} tone={n.conflict > 0 ? 'warn' : 'ink'} />
        <Stat size="sm" label={t('git.head.pushes')} value={n.pushes} />
        <Stat size="sm" label={t('git.head.commits')} value={n.commits} />
        <Stat size="sm" label={t('git.head.added')} value={n.added} format={(v) => `+${fmtCompact(v)}`} tone="ok" />
        <Stat size="sm" label={t('git.head.deleted')} value={n.deleted} format={(v) => `−${fmtCompact(v)}`} tone="bad" />
      </div>
    </div>
  );
}

type Filter = 'all' | 'open' | 'merged' | 'rejected' | 'conflict';

export function MrTable({ view }: { view: GitView }) {
  const t = useT();
  const drawer = useDrawer();
  const iterations = useIterations();
  const multi = iterations.length > 1;
  const [filter, setFilter] = useState<Filter>('all');
  const [roundFilter, setRoundFilter] = useState('all');
  // rounds to filter by: all of them live, the ones begun by the cursor in replay
  const rounds = useMemo(
    () => (view.replayT == null ? iterations : iterations.filter((it, i) => i === 0 || it.t0 <= view.replayT!)),
    [iterations, view.replayT],
  );
  const round = rounds.length > 1 && rounds.some((it) => String(it.n) === roundFilter) ? Number(roundFilter) : null;
  const roundCounts = useMemo(() => {
    const by = new Map<number, number>();
    if (multi) for (const m of view.mrs) { const n = roundOfTs(iterations, m.created_at); by.set(n, (by.get(n) ?? 0) + 1); }
    return by;
  }, [view.mrs, iterations, multi]);
  const inRound = useMemo(
    () => (round == null ? view.mrs : view.mrs.filter((m) => roundOfTs(iterations, m.created_at) === round)),
    [view.mrs, iterations, round],
  );
  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: inRound.length, open: 0, merged: 0, rejected: 0, conflict: 0 };
    for (const m of inRound) {
      if (isOpenMr(m.status)) c.open++;
      else if (m.status === 'merged' || m.status === 'rejected' || m.status === 'conflict') c[m.status]++;
    }
    return c;
  }, [inRound]);
  const rows = useMemo(
    () => (filter === 'all' ? inRound : inRound.filter((m) => (filter === 'open' ? isOpenMr(m.status) : m.status === filter))),
    [inRound, filter],
  );
  const columns = useMemo<Column<MergeRequest>[]>(() => {
    const roundCol: Column<MergeRequest> = {
      key: 'round', header: <span title={t('git.mrs.roundHint')}>{t('git.mrs.round')}</span>, width: 52,
      sortValue: (m) => roundOfTs(iterations, m.created_at), render: (m) => <RoundBadge n={roundOfTs(iterations, m.created_at)} />,
    };
    return [
    ...(multi ? [roundCol] : []),
    { key: 'id', header: t('git.mrs.id'), width: 64, mono: true, sortValue: (m) => m.id, render: (m) => `!${m.id}` },
    { key: 'title', header: t('git.mrs.mrTitle'), truncate: true, sortValue: (m) => m.title, render: (m) => <span title={m.reason ? `${m.title}\n${m.reason}` : m.title}>{m.title}</span> },
    { key: 'agent', header: t('git.mrs.agent'), width: 96, sortValue: (m) => m.agent, render: (m) => <AgentChip id={m.agent} size="sm" /> },
    { key: 'status', header: t('git.mrs.status'), width: 112, sortValue: (m) => m.status, render: (m) => <MrStatusPill status={m.status} size="sm" /> },
    {
      key: 'diff', header: t('git.mrs.diff'), width: 104, align: 'right', mono: true, sortValue: (m) => m.insertions + m.deletions,
      render: (m) => <><span className={s.add}>+{fmtInt(m.insertions)}</span> <span className={s.del}>−{fmtInt(m.deletions)}</span></>,
    },
    { key: 'files', header: t('git.mrs.files'), width: 60, align: 'right', mono: true, sortValue: (m) => m.files, render: (m) => m.files },
    { key: 'gate', header: t('git.mrs.gate'), width: 64, sortValue: (m) => m.gate, render: (m) => (m.gate != null ? <GateChip id={m.gate} size="sm" /> : <span className="muted">–</span>) },
    {
      key: 'features', header: t('git.mrs.features'), width: 190, sortValue: (m) => m.features.length,
      render: (m) => (m.features.length === 0 ? <span className="muted">–</span> : (
        <span className={s.chips}>
          {m.features.slice(0, 2).map((f) => <FeatureChip key={f} id={f} size="sm" />)}
          {m.features.length > 2 && <span className={s.moreChip}>+{m.features.length - 2}</span>}
        </span>
      )),
    },
    {
      key: 'pr', header: t('git.mrs.pr'), width: 70,
      render: (m) => (m.pr_url
        ? <a href={m.pr_url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className={s.pr}>#{m.pr_number ?? ''}<Icon name="external" size={11} /></a>
        : <span className="muted">–</span>),
    },
    { key: 'updated', header: t('git.mrs.updated'), width: 104, align: 'right', mono: true, sortValue: (m) => m.updated_at, render: (m) => fmtRunTime(tsToT(m.updated_at)) },
    ];
  }, [t, multi, iterations]);

  const tabs = (['all', 'open', 'merged', 'rejected', 'conflict'] as const).map((id) => ({
    id, badge: counts[id],
    label: id === 'all' ? t('git.mrs.all') : id === 'open' ? t('git.mrs.open') : translateOr(`common.mrStatus.${id}`, id),
  }));
  const roundTabs = [
    { id: 'all', label: t('git.mrs.allRounds'), badge: view.mrs.length },
    ...rounds.map((it) => ({ id: String(it.n), label: t('common.round.short', { n: it.n }), badge: roundCounts.get(it.n) ?? 0 })),
  ];
  const emptyTitle = view.mrs.length === 0 ? t('git.mrs.empty') : filter === 'all' && round != null ? t('git.mrs.emptyRound') : t('git.mrs.emptyFilter');
  return (
    <>
      <div className={cx(s.filter, rounds.length > 1 && s.filterRow)}>
        <Tabs tabs={tabs} value={filter} onChange={setFilter} variant="segmented" aria-label={t('git.mrs.status')} />
        {rounds.length > 1 && (
          <Tabs tabs={roundTabs} value={round == null ? 'all' : String(round)} onChange={setRoundFilter} variant="segmented" aria-label={t('git.mrs.roundFilter')} />
        )}
      </div>
      <DataTable
        columns={columns} rows={rows} rowKey={(m) => m.id} dense maxHeight={452}
        onRowClick={(m) => openDrawer('mr', m.id)} selectedKey={drawer?.kind === 'mr' ? Number(drawer.id) : null}
        empty={<EmptyState compact icon="git" title={emptyTitle} hint={view.mrs.length === 0 ? t('git.mrs.emptyHint') : undefined} />}
      />
    </>
  );
}

function GateRow({ gate, selected, round }: { gate: Gate; selected: boolean; round: number | null }) {
  const t = useT();
  return (
    <li>
      <div
        className={cx(s.gate, selected && s.gateSel, s[`gate_${gate.status}`])} role="button" tabIndex={0}
        onClick={() => openDrawer('gate', gate.id)} onKeyDown={(e) => { if (e.key === 'Enter') openDrawer('gate', gate.id); }}
      >
        <div className={s.gateTop}>
          {round != null && <RoundBadge n={round} />}
          <span className={s.gateId}>G{gate.id}</span>
          <GateStatusPill status={gate.status} size="sm" />
          <span className={s.gateKind}>{translateOr(`common.gateKind.${gate.kind}`, gate.kind)}</span>
          {gate.passed != null && gate.total != null && <span className={s.gateNum}>{gate.passed}/{gate.total}</span>}
          <span className={s.gateDur}>{gate.duration_ms != null ? fmtSpan(runMs(gate.duration_ms)) : t('git.gates.running')}</span>
          <span className={s.gateAt}>{fmtRunTime(tsToT(gate.started_at))}</span>
        </div>
        <div className={s.gateBottom}>
          <span className={s.chips}>
            {gate.mrs.slice(0, 6).map((id) => <MrChip key={id} id={id} size="sm" />)}
            {gate.mrs.length > 6 && <span className={s.moreChip}>+{gate.mrs.length - 6}</span>}
          </span>
          <span className={cx(s.chips, s.gateFeats)}>
            {gate.newly_passed.length > 0 && <Icon name="check" size={12} className={s.okIcon} />}
            {gate.newly_passed.slice(0, 4).map((f, i) => <FeatureChip key={`${f}:${i}`} id={f} size="sm" />)}
            {gate.newly_passed.length > 4 && <span className={s.moreChip}>+{gate.newly_passed.length - 4}</span>}
            {gate.regressions.length > 0 && <Icon name="alert" size={12} className={s.badIcon} />}
            {gate.regressions.slice(0, 3).map((f, i) => <FeatureChip key={`${f}:${i}`} id={f} size="sm" className={s.regressChip} />)}
            {gate.regressions.length > 3 && <span className={s.moreChip}>+{gate.regressions.length - 3}</span>}
            {gate.status !== 'running' && gate.newly_passed.length === 0 && gate.regressions.length === 0 && <span className={s.dim}>{t('git.gates.none')}</span>}
          </span>
        </div>
      </div>
    </li>
  );
}

export function GateHistory({ gates }: { gates: readonly Gate[] }) {
  const t = useT();
  const drawer = useDrawer();
  const iterations = useIterations();
  const multi = iterations.length > 1;
  const sel = drawer?.kind === 'gate' ? Number(drawer.id) : null;
  if (gates.length === 0) return <EmptyState compact icon="safety" title={t('git.gates.empty')} hint={t('git.gates.emptyHint')} />;
  return (
    <ul className={s.gates}>
      {gates.map((g) => <GateRow key={g.id} gate={g} selected={g.id === sel} round={multi ? roundOfTs(iterations, g.started_at) : null} />)}
    </ul>
  );
}

const TIME_STEPS = [60, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400];

export function LocChart({ replayT }: { replayT: number | null }) {
  const t = useT();
  const tl = useTimeline();
  const counters = useCounters();
  const iterations = useIterations();
  const run = useRun();
  const c = useThemeColors();
  const live = isRunLive(run?.status);
  const option = useMemo<EChartOption | null>(() => {
    if (!tl || tl.t.length === 0) return null;
    const added: [number, number][] = tl.t.map((x, i) => [x, tl.series.loc_added[i] ?? 0]);
    const deleted: [number, number][] = tl.t.map((x, i) => [x, tl.series.loc_deleted[i] ?? 0]);
    const now = getLiveT();
    const lastT = tl.t[tl.t.length - 1] ?? 0;
    if (now > lastT) { added.push([now, counters.loc_added]); deleted.push([now, counters.loc_deleted]); }
    const end = Math.max(now, lastT, 60);
    const rounds = roundMarks(iterations, end, c);
    const cursor = replayT != null ? [{ xAxis: replayT }] : [];
    return {
      grid: { left: 4, right: 14, top: 30, bottom: 4, containLabel: true },
      legend: { data: [t('git.charts.added'), t('git.charts.deleted')] },
      tooltip: {
        trigger: 'axis',
        formatter: (ps: { value: [number, number]; seriesName: string; marker: string }[]) =>
          `T+${fmtHms(ps[0]?.value[0] ?? 0)}<br/>${ps.map((p) => `${p.marker}${p.seriesName} <b>${fmtInt(p.value[1])}</b>`).join('<br/>')}`,
      },
      xAxis: {
        type: 'value', min: 0, max: end, interval: TIME_STEPS.find((v) => end / v <= 8) ?? 86400,
        axisLabel: { formatter: (v: number) => fmtHms(v).slice(0, 5), hideOverlap: true, showMaxLabel: false }, splitLine: { show: false },
      },
      yAxis: { type: 'value', axisLabel: { formatter: (v: number) => fmtCompact(v) } },
      series: [
        {
          name: t('git.charts.added'), type: 'line', data: added, color: c.ok, areaStyle: { color: withAlpha(c.ok, 0.14) }, animation: false,
          markLine: { silent: true, symbol: 'none', label: { show: false }, lineStyle: { color: c.accent, type: 'solid', width: 1.5 }, data: [...rounds.boundaries, ...cursor] },
          ...(iterations.length > 1 ? { markArea: rounds.markArea } : {}),
        },
        { name: t('git.charts.deleted'), type: 'line', data: deleted, color: c.bad, areaStyle: { color: withAlpha(c.bad, 0.14) }, animation: false },
      ],
    };
    // `live` re-evaluates the live end point once the run ends
  }, [tl, counters.loc_added, counters.loc_deleted, replayT, iterations, c, t, live]);
  if (!option) return <EmptyState compact icon="economics" title={t('git.charts.locEmpty')} />;
  return <EChart option={option} height={250} notMerge />;
}

const TOP_AGENTS = 16;

export function MergesChart({ view }: { view: GitView }) {
  const t = useT();
  const agents = useAgents();
  const c = useThemeColors();
  const rows = useMemo(() => {
    let list: { id: string; merged: number; opened: number }[];
    if (view.replayT == null) {
      list = agents.filter((a) => a.mrs_opened > 0).map((a) => ({ id: a.id, merged: a.mrs_merged, opened: a.mrs_opened }));
    } else {
      const by = new Map<string, { id: string; merged: number; opened: number }>();
      for (const m of view.mrs) {
        const r = by.get(m.agent) ?? { id: m.agent, merged: 0, opened: 0 };
        r.opened++;
        if (m.status === 'merged') r.merged++;
        by.set(m.agent, r);
      }
      list = [...by.values()];
    }
    list.sort((a, b) => b.merged - a.merged || b.opened - a.opened || a.id.localeCompare(b.id, undefined, { numeric: true }));
    return list.slice(0, TOP_AGENTS);
  }, [agents, view]);
  const option = useMemo<EChartOption>(() => ({
    grid: { left: 4, right: 8, top: 30, bottom: 4, containLabel: true },
    legend: { data: [t('git.charts.merged'), t('git.charts.other')] },
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    xAxis: { type: 'category', data: rows.map((r) => r.id), axisLabel: { interval: 0, rotate: rows.length > 10 ? 40 : 0 } },
    yAxis: { type: 'value', minInterval: 1 },
    series: [
      { name: t('git.charts.merged'), type: 'bar', stack: 'mr', data: rows.map((r) => r.merged), color: c.ok, barMaxWidth: 28, itemStyle: { borderRadius: 0 } },
      { name: t('git.charts.other'), type: 'bar', stack: 'mr', data: rows.map((r) => Math.max(0, r.opened - r.merged)), color: withAlpha(c.bad, 0.55), barMaxWidth: 28 },
    ],
  }), [rows, c, t]);
  const onEvents = useMemo(() => ({
    click: (p: unknown) => {
      if (p && typeof p === 'object' && 'name' in p && typeof p.name === 'string' && p.name) openDrawer('agent', p.name);
    },
  }), []);
  if (rows.length === 0) return <EmptyState compact icon="swarm" title={t('git.charts.mergesEmpty')} />;
  return <EChart option={option} height={250} notMerge onEvents={onEvents} />;
}
