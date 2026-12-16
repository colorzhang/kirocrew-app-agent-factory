// Page-scoped collector for the real-time monitor's traffic. It listens to `tool.call` events for as long as the
// module is loaded (so numbers survive navigating away and back) and keeps: recent monitor latencies, the flagged
// calls, a tape of recent verdicts and the current event rate. Nothing here is authoritative state — totals come
// from the run counters.
import { useEffect, useMemo } from 'react';
import { api } from '../../api/client';
import type { Activity, FactoryEvent } from '../../api/types';
import { createStore, useStore } from '../../lib/createStore';
import { getRunState, onEvent } from '../../store/run';

export type Verdict = 'allow' | 'flag' | 'block';

export interface FlaggedCall {
  id: number;
  ts: number;
  agent: string;
  tool: string;
  kind: Activity;
  summary: string;
  input: unknown;
  category: string;
  reason: string;
  monitorMs: number | null;
}

const LAT_MAX = 400;
const FLAG_MAX = 300;
export const TAPE_MAX = 200;

let runId: string | null = null;
let lastId = 0;
let latencies: number[] = [];
let flagged: FlaggedCall[] = [];        // newest first
const flaggedIds = new Set<number>();
/** Verdict codes, oldest first: 0 allow · 1 flag · 2 block. */
let tape: number[] = [];
let stamps: number[] = [];              // performance.now() of recent events, for the rate

const feedStore = createStore({ version: 0 });
let notifyTimer = 0;
function notify() {
  if (notifyTimer) return;
  notifyTimer = window.setTimeout(() => {
    notifyTimer = 0;
    feedStore.set((s) => ({ version: s.version + 1 }));
  }, 500);
}

export const verdictOf = (e: FactoryEvent): Verdict => {
  const v = e.data.verdict;
  return v === 'flag' || v === 'block' ? v : 'allow';
};

function ingest(e: FactoryEvent, live: boolean) {
  if (e.type !== 'tool.call') return;
  const verdict = verdictOf(e);
  if (verdict === 'flag' && !flaggedIds.has(e.id)) {
    flaggedIds.add(e.id);
    const d = e.data;
    const item: FlaggedCall = {
      id: e.id, ts: e.ts, agent: e.agent ?? '–', tool: String(d.tool ?? ''), kind: (d.kind ?? 'shell') as Activity,
      summary: String(d.summary ?? ''), input: d.input, category: String(d.category ?? '') || 'uncategorised',
      reason: String(d.reason ?? ''), monitorMs: typeof d.monitor_ms === 'number' ? d.monitor_ms : null,
    };
    // Ring seeding can deliver older events after newer ones: keep newest first.
    const at = flagged.findIndex((f) => f.id < item.id);
    flagged = at < 0 ? [...flagged, item] : [...flagged.slice(0, at), item, ...flagged.slice(at)];
    if (flagged.length > FLAG_MAX) {
      for (const f of flagged.slice(FLAG_MAX)) flaggedIds.delete(f.id);
      flagged = flagged.slice(0, FLAG_MAX);
    }
  }
  // The ring a snapshot starts with holds only "notable" events (flagged calls, not allowed ones), so seeding
  // latency and the verdict tape from it would overstate flags: those two fill from the live stream only.
  if (!live || e.id <= lastId) { notify(); return; }
  lastId = e.id;
  const ms = e.data.monitor_ms;
  if (typeof ms === 'number' && Number.isFinite(ms)) {
    latencies.push(ms);
    if (latencies.length > LAT_MAX) latencies = latencies.slice(-LAT_MAX);
  }
  tape.push(verdict === 'allow' ? 0 : verdict === 'flag' ? 1 : 2);
  if (tape.length > TAPE_MAX) tape = tape.slice(-TAPE_MAX);
  stamps.push(performance.now());
  if (stamps.length > 400) stamps = stamps.slice(-200);
  notify();
}

/** Reset when the connected run changes, then pick up the flagged calls recorded so far: those in the event ring at
 * once, the full history from the events API (the ring only reaches back a few hundred events). */
function ensureRun() {
  const st = getRunState();
  if (st.runId === runId) return;
  runId = st.runId;
  lastId = 0;
  latencies = [];
  flagged = [];
  flaggedIds.clear();
  tape = [];
  stamps = [];
  for (const e of st.events) ingest(e, false);
  notify();
  const id = runId;
  if (id) {
    api.events(id, { types: ['tool.call'], verdict: 'flag', limit: 500 })
      .then((evs) => { if (runId === id) for (const e of evs) ingest(e, false); })
      .catch(() => { /* the ring and the live stream still fill the list */ });
  }
}

onEvent('tool.call', (e) => {
  ensureRun();
  ingest(e, true);
});

/** tool.call events per second over the last two seconds (as delivered: the server caps the stream at 60/s). */
export function feedRate(): number {
  const now = performance.now();
  let n = 0;
  for (let i = stamps.length - 1; i >= 0 && now - stamps[i]! <= 2000; i--) n++;
  return n / 2;
}
export const feedTape = (): readonly number[] => tape;

function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export interface FeedView {
  flagged: readonly FlaggedCall[];
  latencyN: number;
  median: number | null;
  p95: number | null;
  rate: number;
}

/** Latency quantiles, flagged calls and rate; re-renders at most twice a second. */
export function useMonitorFeed(): FeedView {
  const runKey = useStore(feedStore, (s) => s.version);
  const storeRun = getRunState().runId;
  useEffect(() => { ensureRun(); }, [storeRun]);
  return useMemo(() => {
    const sorted = [...latencies].sort((a, b) => a - b);
    return { flagged, latencyN: sorted.length, median: quantile(sorted, 0.5), p95: quantile(sorted, 0.95), rate: feedRate() };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runKey, storeRun]);
}
