// Rolling throughput: how much a counter moved over the last few minutes of run time. The timeline only has one
// sample per minute and is refreshed once a minute, so live rates come from counters recorded here as patches arrive.
import { useEffect, useState } from 'react';
import type { Counters, TimelineSeries } from '../../api/types';
import { getLiveT, getRunState, useCounters } from '../../store/run';
import { getTimeline, sampleAt } from '../../store/timeline';
import { useViewT } from '../../store/view';

export type RateKey = TimelineSeries & keyof Counters | 'commits' | 'gates_run';

interface Snap { t: number; c: Counters }
const KEEP_S = 1200;
let hist: Snap[] = [];
let histRun: string | null = null;

function record(c: Counters) {
  const st = getRunState();
  if (histRun !== st.runId) { hist = []; histRun = st.runId; }
  const t = getLiveT();
  const last = hist[hist.length - 1];
  if (last && t < last.t) hist = [];
  hist.push({ t, c });
  while (hist.length > 2 && hist[0]!.t < t - KEEP_S) hist.shift();
}

const inTimeline = (key: RateKey): key is TimelineSeries & keyof Counters => key !== 'commits' && key !== 'gates_run';

/**
 * Items per hour of run time for `key` over the `win` seconds before `viewT` (replay) or before now (live).
 * Live: recorded counters, falling back to the timeline for the part of the window before this page was opened.
 */
export function ratePerHour(key: RateKey, viewT: number | null, win = 300): number {
  if (viewT != null) {
    const k: TimelineSeries = inTimeline(key) ? key : 'mrs_merged';   // commits / gates are not sampled: merged MRs stand in
    const a = sampleAt(Math.max(0, viewT - win)), b = sampleAt(viewT);
    if (!a || !b || b.t <= a.t) return 0;
    return (Math.max(0, b.series[k] - a.series[k]) / (b.t - a.t)) * 3600;
  }
  const now = getLiveT();
  const cur = getRunState().counters[key];
  let base: Snap | undefined;
  for (const h of hist) { if (h.t <= now - win) base = h; else break; }
  if (base) return (Math.max(0, cur - base.c[key]) / Math.max(1, now - base.t)) * 3600;
  // not enough history yet: the timeline covers the rest of the window (merged MRs stand in for commits / gates)
  const tl = getTimeline();
  const k: TimelineSeries & keyof Counters = inTimeline(key) ? key : 'mrs_merged';
  if (tl && tl.t.length) {
    const a = sampleAt(Math.max(0, now - win), tl);
    if (a && now - a.t >= 30) return (Math.max(0, getRunState().counters[k] - a.series[k]) / (now - a.t)) * 3600;
  }
  const first = hist[0];
  if (!first || now - first.t < 5) return 0;
  return (Math.max(0, cur - first.c[key]) / (now - first.t)) * 3600;
}

/** Mount once per page: records counters as they change. */
export function usePulseRecorder() {
  const counters = useCounters();
  useEffect(() => { record(counters); }, [counters]);
}

/** Rates (per hour of run time, last 5 minutes) for the given keys, refreshed every `everyMs`. */
export function useRates<K extends RateKey>(keys: readonly K[], everyMs = 1500): Record<K, number> {
  const viewT = useViewT();
  const compute = () => Object.fromEntries(keys.map((k) => [k, ratePerHour(k, viewT)])) as Record<K, number>;
  const [rates, setRates] = useState(compute);
  useEffect(() => {
    setRates(compute());
    if (viewT != null) return;
    const id = window.setInterval(() => setRates(compute()), everyMs);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewT, everyMs]);
  return rates;
}

/** Features that first passed in the hour of run time before `t`. */
export function passedInLastHour(passed: readonly [string, number][], t: number): number {
  let n = 0;
  for (const p of passed) if (p[1] <= t && p[1] > t - 3600) n++;
  return n;
}
