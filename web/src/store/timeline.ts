// Replay data: GET /runs/:id/timeline (one columnar sample per minute of run time), refreshed while the run is live,
// and sampleAt(t) which reconstructs "the state at run time t" from it.
import { useEffect } from 'react';
import { api } from '../api/client';
import { ACTIVITY_CODES, type Activity, type Moment, type Timeline, type TimelineSeries } from '../api/types';
import { createStore, useStore } from '../lib/createStore';
import { isRunLive, runTimeRate, useRun } from './run';
import { useViewT } from './view';

export interface TimelineState {
  runId: string | null;
  timeline: Timeline | null;
  loading: boolean;
  error: string | null;
  /** Local Date.now() of the last successful load. */
  loadedAt: number;
}

export const timelineStore = createStore<TimelineState>({ runId: null, timeline: null, loading: false, error: null, loadedAt: 0 });

export const TIMELINE_SERIES: readonly TimelineSeries[] = [
  'features_passed', 'cost_usd', 'tokens_in', 'tokens_out', 'cache_read', 'cache_write', 'tool_calls', 'llm_calls', 'sql_reads',
  'sql_writes', 'git_pushes', 'commits', 'mrs_opened', 'mrs_merged', 'mrs_rejected', 'mrs_conflict', 'gates_run', 'gates_failed',
  'loc_added', 'loc_deleted', 'monitor_checked', 'monitor_flagged', 'monitor_blocked', 'tasks_total', 'tasks_done', 'agents_active',
  'handoffs',
];

export interface TimelineSample {
  /** The requested time, clamped to the recorded range. */
  t: number;
  /** Bracketing sample indices and the position between them (0..1). `nearest` is used for activity / focus. */
  i0: number; i1: number; frac: number; nearest: number;
  /** Linearly interpolated counters. Counts are fractional between samples — round for display. */
  series: Record<TimelineSeries, number>;
  /** Exact number of features passed at `t` (from the pass log, not interpolated). */
  passedCount: number;
  /** Agent ids; position = index into `activityCodes` / `focusRow`. */
  agents: string[];
  /** One ACTIVITY_CODES char per agent (nearest sample). Use for batch drawing; activityOf() for single lookups. */
  activityCodes: string;
  /** Feature index per agent into `features`, -1 = none (nearest sample). */
  focusRow: number[];
  features: string[];
  activityOf(agentId: string): Activity;
  /** Focus feature id, or null. */
  focusOf(agentId: string): string | null;
  /** Per-table cumulative reads / writes, interpolated; arrays are parallel to `names`. */
  tables: { names: string[]; reads_lead: number[]; reads_helpers: number[]; writes_lead: number[]; writes_helpers: number[] };
}

const agentIndexCache = new WeakMap<Timeline, Map<string, number>>();
function agentIndex(tl: Timeline): Map<string, number> {
  let m = agentIndexCache.get(tl);
  if (!m) {
    m = new Map(tl.agents.map((a, i) => [a, i]));
    agentIndexCache.set(tl, m);
  }
  return m;
}

/** Index of the last sample with t[i] <= t (binary search); -1 when the timeline is empty. */
function floorIndex(ts: number[], t: number): number {
  let lo = 0, hi = ts.length - 1;
  if (hi < 0) return -1;
  if (t <= ts[0]!) return 0;
  if (t >= ts[hi]!) return hi;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ts[mid]! <= t) lo = mid; else hi = mid - 1;
  }
  return lo;
}

const lerpRow = (a: number[] | undefined, b: number[] | undefined, f: number, n: number): number[] => {
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const x = a?.[i] ?? 0, y = b?.[i] ?? x;
    out[i] = x + (y - x) * f;
  }
  return out;
};

let memo: { tl: Timeline; t: number; sample: TimelineSample } | null = null;

/**
 * The state at run time `t` (seconds): numeric series and table counters are linearly interpolated between the two
 * bracketing samples; activity and focus come from the nearest sample. Returns null while no timeline is loaded or
 * it has no samples. `t` beyond the recorded range is clamped. The last result is memoised, so calling this every
 * frame with an unchanged `t` is free.
 */
export function sampleAt(t: number, tl: Timeline | null = timelineStore.get().timeline): TimelineSample | null {
  if (!tl || tl.t.length === 0) return null;
  if (memo && memo.tl === tl && memo.t === t) return memo.sample;
  const last = tl.t.length - 1;
  const tc = Math.min(Math.max(t, tl.t[0]!), tl.t[last]!);
  const i0 = floorIndex(tl.t, tc);
  const i1 = Math.min(i0 + 1, last);
  const span = tl.t[i1]! - tl.t[i0]!;
  const frac = span > 0 ? (tc - tl.t[i0]!) / span : 0;
  const nearest = frac >= 0.5 ? i1 : i0;

  const series = {} as Record<TimelineSeries, number>;
  for (const key of TIMELINE_SERIES) {
    const col = tl.series[key];
    const a = col?.[i0] ?? 0, b = col?.[i1] ?? a;
    series[key] = a + (b - a) * frac;
  }
  let passedCount = 0;
  for (const p of tl.passed) if (p[1] <= tc) passedCount++;

  const idx = agentIndex(tl);
  const activityCodes = tl.activity[nearest] ?? '';
  const focusRow = tl.focus[nearest] ?? [];
  const n = tl.tables.names.length;
  const sample: TimelineSample = {
    t: tc, i0, i1, frac, nearest, series, passedCount,
    agents: tl.agents, activityCodes, focusRow, features: tl.features,
    activityOf(agentId) {
      const i = idx.get(agentId);
      return (i === undefined ? undefined : ACTIVITY_CODES[activityCodes[i] ?? 'o']) ?? 'off';
    },
    focusOf(agentId) {
      const i = idx.get(agentId);
      const f = i === undefined ? -1 : focusRow[i] ?? -1;
      return f >= 0 ? tl.features[f] ?? null : null;
    },
    tables: {
      names: tl.tables.names,
      reads_lead: lerpRow(tl.tables.reads_lead[i0], tl.tables.reads_lead[i1], frac, n),
      reads_helpers: lerpRow(tl.tables.reads_helpers[i0], tl.tables.reads_helpers[i1], frac, n),
      writes_lead: lerpRow(tl.tables.writes_lead[i0], tl.tables.writes_lead[i1], frac, n),
      writes_helpers: lerpRow(tl.tables.writes_helpers[i0], tl.tables.writes_helpers[i1], frac, n),
    },
  };
  memo = { tl, t, sample };
  return sample;
}

/** Moments at or before `t`. */
export function momentsUntil(t: number, tl: Timeline | null = timelineStore.get().timeline): Moment[] {
  return tl ? tl.moments.filter((m) => m.t <= t) : [];
}

export function getTimeline(): Timeline | null {
  return timelineStore.get().timeline;
}

// ---------------------------------------------------------------- loading

let inflight: AbortController | null = null;

/** Fetch (or re-fetch) the timeline of `runId`. Concurrent calls collapse; a run switch clears the old data. */
export async function loadTimeline(runId: string): Promise<void> {
  const cur = timelineStore.get();
  if (cur.runId !== runId) {
    inflight?.abort();
    inflight = null;
    timelineStore.set({ runId, timeline: null, error: null, loading: false, loadedAt: 0 });
  } else if (inflight) {
    return;
  }
  const ctl = new AbortController();
  inflight = ctl;
  timelineStore.set({ loading: true });
  try {
    const timeline = await api.timeline(runId, ctl.signal);
    if (timelineStore.get().runId !== runId) return;
    timelineStore.set({ timeline, loading: false, error: null, loadedAt: Date.now() });
  } catch (e) {
    if (ctl.signal.aborted) return;
    timelineStore.set({ loading: false, error: e instanceof Error ? e.message : String(e) });
  } finally {
    if (inflight === ctl) inflight = null;
  }
}

export function clearTimeline() {
  inflight?.abort();
  inflight = null;
  timelineStore.set({ runId: null, timeline: null, loading: false, error: null, loadedAt: 0 });
}

/**
 * Keeps the timeline of `runId` loaded and fresh. Mounted once by the shell. While the run is live it reloads every
 * 60 s of *run* time (one new sample); simulations compress time, so their interval shrinks with `sim_speed`
 * (never below 5 s). A finished run is loaded once more when it ends.
 */
export function useTimelineSync(runId: string | undefined) {
  const run = useRun();
  const live = run?.id === runId && isRunLive(run?.status);
  const rate = run ? runTimeRate(run) : 1;
  useEffect(() => {
    if (!runId) return;
    void loadTimeline(runId);
    if (!live) return;
    const every = Math.max(5000, 60_000 / rate);
    const id = window.setInterval(() => { if (!document.hidden) void loadTimeline(runId); }, every);
    return () => clearInterval(id);
  }, [runId, live, rate]);
}

// ---------------------------------------------------------------- hooks

export const useTimeline = () => useStore(timelineStore, (s) => s.timeline);
export const useTimelineStatus = () => {
  const loading = useStore(timelineStore, (s) => s.loading);
  const error = useStore(timelineStore, (s) => s.error);
  return { loading, error };
};

/** The sample at the replay cursor; null in live mode (use the run store then) or before the timeline has loaded. */
export function useSample(): TimelineSample | null {
  const viewT = useViewT();
  const tl = useTimeline();
  return viewT == null ? null : sampleAt(viewT, tl);
}
