// Live state of the run on screen. One run at a time: the shell calls connectRun(runId) / disconnectRun().
//
// Protocol (docs/API.md "运行流"): `snapshot` replaces everything, `patch` merges whole entities by id (tables by
// name; commits prepend; moments append; features_all replaces the checklist), `ev` only drives animation and the
// event feed. State is immutable per slice: a slice gets a new reference only when a patch touched it, so
// components subscribed to one slice do not re-render for unrelated patches.
import { api, ApiError } from '../api/client';
import type {
  Agent, Block, Commit, Counters, Dispute, EventType, FactoryEvent, Feature, Finding, Gate, Iteration, Lens, MergeRequest, Moment,
  Patch, Run, RunStatus, Snapshot, SpecReview, TableStat,
} from '../api/types';
import { createStore, useStore } from '../lib/createStore';
import { useEffect, useState } from 'react';

export type ConnStatus = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'error';

export interface RunState {
  runId: string | null;
  /** idle: nothing connected · connecting: first attempt · live: stream open and in sync · reconnecting: backing off · error: gave up (run not found). */
  conn: ConnStatus;
  error: string | null;
  /** True once the first snapshot of this run has been applied. */
  ready: boolean;
  /** Snapshots applied since connectRun (1 = initial; grows by one per resync). */
  snapshots: number;
  /** server clock − local clock, ms. */
  serverOffset: number;
  /** Local Date.now() when run.elapsed_ms was last refreshed. */
  syncedAt: number;
  lastEventId: number;

  run: Run | null;
  /** Rounds, oldest first; never empty once `ready` (the last one is the current round). */
  iterations: Iteration[];
  counters: Counters;
  features: Feature[];
  featureById: ReadonlyMap<string, Feature>;
  agents: Agent[];
  agentById: ReadonlyMap<string, Agent>;
  tables: TableStat[];
  lens: Lens;
  mrs: MergeRequest[];
  gates: Gate[];
  blocks: Block[];
  findings: Finding[];
  disputes: Dispute[];
  /** Adversarial spec reviews (every look of every round), newest first. */
  reviews: SpecReview[];
  commits: Commit[];
  moments: Moment[];
  /** [feature id, t] in pass order. */
  passed: [string, number][];
  /** Ring of the most recent events (≤ EVENT_RING), oldest first. Refreshed at most every 250 ms. */
  events: FactoryEvent[];
}

export const EVENT_RING = 2000;
const EVENTS_FLUSH_MS = 250;
const BACKOFF_MS = [1000, 2000, 5000];

export const ZERO_COUNTERS: Counters = {
  tool_calls: 0, llm_calls: 0, tokens_in: 0, tokens_out: 0, cache_read: 0, cache_write: 0, cost_usd: 0, credits: 0,
  sql_reads: 0, sql_writes: 0, sql_ddl: 0, git_pushes: 0, git_fetches: 0, commits: 0, loc_added: 0, loc_deleted: 0,
  mrs_opened: 0, mrs_merged: 0, mrs_rejected: 0, mrs_conflict: 0, gates_run: 0, gates_failed: 0,
  monitor_checked: 0, monitor_flagged: 0, monitor_blocked: 0, findings: 0, vm_launched: 0, reminders: 0, nudges: 0, handoffs: 0,
  features_total: 0, features_passed: 0, agents_total: 0, agents_active: 0, vm_running: 0, vm_suspended: 0,
  tasks_total: 0, tasks_done: 0, mrs_queued: 0, blocks_pending: 0, findings_open: 0, disputes_open: 0,
};
const EMPTY_LENS: Lens = { ok: false, updated_at: null, tasks: [], assignments: [], announcements: [], notes: [], landed: [] };
const EMPTY_MAP: ReadonlyMap<string, never> = new Map<string, never>();

function emptyState(runId: string | null, conn: ConnStatus): RunState {
  return {
    runId, conn, error: null, ready: false, snapshots: 0, serverOffset: 0, syncedAt: Date.now(), lastEventId: 0,
    run: null, iterations: [], counters: ZERO_COUNTERS, features: [], featureById: EMPTY_MAP, agents: [], agentById: EMPTY_MAP,
    tables: [], lens: EMPTY_LENS, mrs: [], gates: [], blocks: [], findings: [], disputes: [], reviews: [], commits: [], moments: [],
    passed: [], events: [],
  };
}

export const runStore = createStore<RunState>(emptyState(null, 'idle'));

/** Latest state without React — for canvas loops and event handlers. Never mutate the result. */
export function getRunState(): RunState {
  return runStore.get();
}

// ---------------------------------------------------------------- merging

const byId = <T extends { id: string }>(list: readonly T[]): ReadonlyMap<string, T> => new Map(list.map((x) => [x.id, x]));

/** Replace entities with the same key, keep order; entities not seen before go through `add`. */
function mergeBy<T, K>(cur: T[], incoming: T[] | undefined, key: (x: T) => K, add: (list: T[], fresh: T[]) => T[]): T[] {
  if (!incoming || incoming.length === 0) return cur;
  const inc = new Map<K, T>();
  for (const x of incoming) inc.set(key(x), x);
  const next = cur.map((x) => {
    const k = key(x);
    const r = inc.get(k);
    if (r === undefined) return x;
    inc.delete(k);
    return r;
  });
  return inc.size ? add(next, [...inc.values()]) : next;
}
const append = <T,>(list: T[], fresh: T[]) => list.concat(fresh);
/** Lists the server keeps newest-first by numeric id (mrs, gates, blocks, findings, disputes, reviews). */
const newestFirst = <T extends { id: number }>(list: T[], fresh: T[]) => list.concat(fresh).sort((a, b) => b.id - a.id);

function applySnapshot(s: Snapshot) {
  const prev = runStore.get();
  ring = s.events.slice(-EVENT_RING);
  elapsedFloor = 0;
  runStore.set({
    conn: 'live', error: null, ready: true, snapshots: prev.snapshots + 1,
    serverOffset: s.server_time - Date.now(), syncedAt: Date.now(), lastEventId: s.last_event_id,
    run: s.run, iterations: s.iterations ?? [], counters: s.counters, features: s.features, featureById: byId(s.features),
    agents: s.agents, agentById: byId(s.agents), tables: s.tables, lens: s.lens, mrs: s.mrs, gates: s.gates,
    blocks: s.blocks, findings: s.findings, disputes: s.disputes, reviews: s.reviews ?? [], commits: s.commits, moments: s.moments,
    passed: s.passed, events: ring.slice(),
  });
}

function applyPatch(p: Patch) {
  const cur = runStore.get();
  if (!cur.ready) return; // a patch can only follow a snapshot
  const next: Partial<RunState> = { serverOffset: p.server_time - Date.now(), lastEventId: p.last_event_id };
  if (p.run) { next.run = p.run; next.syncedAt = Date.now(); }
  if (p.iterations) next.iterations = p.iterations;
  if (p.counters) next.counters = p.counters;
  if (p.lens) next.lens = p.lens;

  let features = cur.features;
  if (p.features_all) features = p.features_all;
  if (p.features) features = mergeBy(features, p.features, (f) => f.id, append);
  if (features !== cur.features) {
    next.features = features;
    next.featureById = byId(features);
    // `passed` is not part of Patch: extend it from features that just turned green, and drop the entry of a feature
    // a new round's spec reopened (it counts again when it passes again).
    const reopened = new Set((p.features ?? []).filter((f) => f.passed_t == null).map((f) => f.id));
    const kept = reopened.size && cur.passed.some((x) => reopened.has(x[0])) ? cur.passed.filter((x) => !reopened.has(x[0])) : cur.passed;
    const known = new Set(kept.map((x) => x[0]));
    const fresh = (p.features_all ?? p.features ?? []).filter((f) => f.passing && f.passed_t != null && !known.has(f.id));
    if (p.features_all) {
      next.passed = features.filter((f) => f.passed_t != null).map((f): [string, number] => [f.id, f.passed_t!]).sort((a, b) => a[1] - b[1]);
    } else if (fresh.length) {
      next.passed = kept.concat(fresh.map((f): [string, number] => [f.id, f.passed_t!]).sort((a, b) => a[1] - b[1]));
    } else if (kept !== cur.passed) {
      next.passed = kept;
    }
  }
  if (p.agents?.length) {
    next.agents = mergeBy(cur.agents, p.agents, (a) => a.id, append);
    next.agentById = byId(next.agents);
  }
  if (p.tables_all) next.tables = p.tables_all;
  else if (p.tables?.length) next.tables = mergeBy(cur.tables, p.tables, (t) => t.name, append);
  if (p.mrs?.length) next.mrs = mergeBy(cur.mrs, p.mrs, (m) => m.id, newestFirst);
  if (p.gates?.length) next.gates = mergeBy(cur.gates, p.gates, (g) => g.id, newestFirst);
  if (p.blocks?.length) next.blocks = mergeBy(cur.blocks, p.blocks, (b) => b.id, newestFirst);
  if (p.findings?.length) next.findings = mergeBy(cur.findings, p.findings, (f) => f.id, newestFirst);
  if (p.disputes?.length) next.disputes = mergeBy(cur.disputes, p.disputes, (d) => d.id, newestFirst);
  if (p.reviews?.length) next.reviews = mergeBy(cur.reviews, p.reviews, (r) => r.id, newestFirst);
  if (p.commits?.length) {
    const seen = new Set(cur.commits.map((c) => c.sha));
    const fresh = p.commits.filter((c) => !seen.has(c.sha));
    if (fresh.length) next.commits = fresh.concat(cur.commits);
  }
  if (p.moments?.length) next.moments = cur.moments.concat(p.moments);
  runStore.set(next);
}

// ---------------------------------------------------------------- events

type EventCb = (ev: FactoryEvent) => void;
const anyListeners = new Set<EventCb>();
const typedListeners = new Map<EventType, Set<EventCb>>();
let ring: FactoryEvent[] = [];
let ringDirty = false;
let flushTimer: number | undefined;

function flushEvents() {
  flushTimer = undefined;
  if (!ringDirty) return;
  ringDirty = false;
  if (ring.length > EVENT_RING) ring = ring.slice(-EVENT_RING);
  runStore.set({ events: ring.slice() });
}

function pushEvent(ev: FactoryEvent) {
  ring.push(ev);
  if (ring.length > EVENT_RING + 256) ring = ring.slice(-EVENT_RING);
  ringDirty = true;
  flushTimer ??= window.setTimeout(flushEvents, EVENTS_FLUSH_MS);
  for (const cb of anyListeners) cb(ev);
  const typed = typedListeners.get(ev.type);
  if (typed) for (const cb of typed) cb(ev);
}

/**
 * Subscribe to raw stream events as they arrive (for animation). Returns the unsubscribe function.
 *   onEvent(cb)                         every event
 *   onEvent('sql', cb)                  one type
 *   onEvent(['mr.opened','mr.status'], cb)
 * Callbacks run synchronously per event (up to ~60/s for the sampled types) — keep them cheap and do not setState.
 */
export function onEvent(cb: EventCb): () => void;
export function onEvent(type: EventType | readonly EventType[], cb: EventCb): () => void;
export function onEvent(a: EventCb | EventType | readonly EventType[], b?: EventCb): () => void {
  if (typeof a === 'function') {
    anyListeners.add(a);
    return () => { anyListeners.delete(a); };
  }
  const types = typeof a === 'string' ? [a] : a;
  const cb = b!;
  for (const t of types) {
    let set = typedListeners.get(t);
    if (!set) typedListeners.set(t, (set = new Set()));
    set.add(cb);
  }
  return () => { for (const t of types) typedListeners.get(t)?.delete(cb); };
}

// ---------------------------------------------------------------- connection

let es: EventSource | null = null;
let retryTimer: number | undefined;
let attempt = 0;
let generation = 0;

function closeStream() {
  if (es) { es.close(); es = null; }
  if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined; }
}

function openStream(runId: string) {
  const gen = generation;
  const source = new EventSource(api.runStreamUrl(runId), { withCredentials: true });
  es = source;
  const parse = <T,>(e: Event): T | null => {
    try { return JSON.parse((e as MessageEvent<string>).data) as T; } catch { return null; }
  };
  source.addEventListener('snapshot', (e) => {
    if (gen !== generation) return;
    const s = parse<Snapshot>(e);
    if (!s) return;
    attempt = 0;
    applySnapshot(s);
  });
  source.addEventListener('patch', (e) => {
    if (gen !== generation) return;
    const p = parse<Patch>(e);
    if (p) applyPatch(p);
  });
  source.addEventListener('ev', (e) => {
    if (gen !== generation) return;
    const ev = parse<FactoryEvent>(e);
    if (ev) pushEvent(ev);
  });
  source.onerror = () => {
    if (gen !== generation) return;
    // Take over from EventSource's own retry so the backoff and the status are ours.
    source.close();
    if (es === source) es = null;
    void scheduleReconnect(runId, gen);
  };
}

async function scheduleReconnect(runId: string, gen: number) {
  const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!;
  attempt++;
  runStore.set({ conn: 'reconnecting' });
  // EventSource hides HTTP status codes: ask the snapshot endpoint why the stream failed.
  // 401 -> the client redirects to /login; 404 -> stop for good; anything else -> keep retrying.
  try {
    await api.snapshot(runId);
  } catch (e) {
    if (gen !== generation) return;
    if (e instanceof ApiError && (e.status === 404 || e.status === 401)) {
      runStore.set({ conn: 'error', error: e.message });
      return;
    }
  }
  if (gen !== generation || es) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = undefined;
    if (gen === generation && !es) openStream(runId);
  }, delay);
}

/** Connect the store to a run (no-op when already connected to it). Resets all state when the run changes. */
export function connectRun(runId: string) {
  const cur = runStore.get();
  if (cur.runId === runId && cur.conn !== 'idle' && cur.conn !== 'error') return;
  generation++;
  closeStream();
  attempt = 0;
  ring = [];
  ringDirty = false;
  elapsedFloor = 0;
  runStore.set(emptyState(runId, 'connecting'));
  openStream(runId);
}

export function disconnectRun() {
  generation++;
  closeStream();
  ring = [];
  runStore.set(emptyState(null, 'idle'));
}

/** Drop the stream and open a new one right away; the server answers with a fresh snapshot. */
export function reconnectNow() {
  const { runId } = runStore.get();
  if (!runId) return;
  generation++;
  closeStream();
  attempt = 0;
  runStore.set({ conn: 'reconnecting', error: null });
  openStream(runId);
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    const { conn } = runStore.get();
    if (conn === 'reconnecting') reconnectNow();
  });
  // Handy in the console and for resync testing: __af.reconnect(), __af.run().
  (window as unknown as { __af: unknown }).__af = { run: getRunState, reconnect: reconnectNow, dropStream: () => es?.dispatchEvent(new Event('error')) };
}

// ---------------------------------------------------------------- run clock

const LIVE_STATUSES: ReadonlySet<RunStatus> = new Set(['created', 'spec', 'awaiting_approval', 'provisioning', 'running', 'paused', 'halted']);

/** The run has not reached a terminal status (it may still produce data). */
export function isRunLive(status: RunStatus | undefined | null): boolean {
  return status != null && LIVE_STATUSES.has(status);
}

/** Run-time seconds elapsing per wall-clock second: 1 for real runs, `config.sim_speed` for simulations. */
export function runTimeRate(run: Run | null = runStore.get().run): number {
  return run?.kind === 'simulation' ? run.config.sim_speed ?? 1 : 1;
}

let elapsedFloor = 0;

/**
 * Run time "now" in ms, extrapolated between patches so clocks tick smoothly (the server refreshes
 * run.elapsed_ms about once a second). Monotonic while the run is running.
 */
export function getElapsedMs(): number {
  const s = runStore.get();
  if (!s.run) return 0;
  let ms = s.run.elapsed_ms;
  if (s.run.status === 'running' && s.conn === 'live') {
    const rate = runTimeRate(s.run);
    ms += Math.min(Date.now() - s.syncedAt, 3000) * rate;
    if (ms < elapsedFloor && elapsedFloor - ms < 5000 * rate) ms = elapsedFloor; else elapsedFloor = ms;
  } else {
    elapsedFloor = ms;
  }
  return ms;
}

/** Live run time in seconds (the right-hand end of the timeline). */
export function getLiveT(): number {
  return getElapsedMs() / 1000;
}

/** Epoch ms -> run-time seconds (approximate: ignores pauses that started after `ts`). */
export function tsToT(ts: number): number {
  const run = runStore.get().run;
  if (!run || run.started_at == null) return 0;
  return Math.max(0, ((ts - run.started_at - run.paused_ms) / 1000) * runTimeRate(run));
}

/** Server-clock "now" in epoch ms (compare with entity timestamps instead of Date.now()). */
export function serverNow(): number {
  return Date.now() + runStore.get().serverOffset;
}

// ---------------------------------------------------------------- hooks

/** Generic fine-grained subscription; see lib/createStore.useStore for the selector rule. */
export function useRunStore<T>(selector: (s: RunState) => T): T {
  return useStore(runStore, selector);
}

export const useRun = () => useStore(runStore, (s) => s.run);
export const useIterations = () => useStore(runStore, (s) => s.iterations);
/** The current round (the last one); undefined before the first snapshot. */
export const useCurrentIteration = () => useStore(runStore, (s) => s.iterations[s.iterations.length - 1]);
export const useRunId = () => useStore(runStore, (s) => s.runId);
export const useRunStatus = () => useStore(runStore, (s) => s.run?.status ?? null);
export const useRunReady = () => useStore(runStore, (s) => s.ready);
/** { conn, error } as two primitives. */
export const useConnection = () => {
  const conn = useStore(runStore, (s) => s.conn);
  const error = useStore(runStore, (s) => s.error);
  return { conn, error };
};
export const useCounters = () => useStore(runStore, (s) => s.counters);
/** One counter; re-renders only when that number changes. */
export const useCounter = (key: keyof Counters) => useStore(runStore, (s) => s.counters[key]);
export const useAgents = () => useStore(runStore, (s) => s.agents);
export const useAgent = (id: string | null | undefined) => useStore(runStore, (s) => (id ? s.agentById.get(id) : undefined));
export const useFeatures = () => useStore(runStore, (s) => s.features);
export const useFeature = (id: string | null | undefined) => useStore(runStore, (s) => (id ? s.featureById.get(id) : undefined));
export const useTables = () => useStore(runStore, (s) => s.tables);
export const useLens = () => useStore(runStore, (s) => s.lens);
export const useMrs = () => useStore(runStore, (s) => s.mrs);
export const useGates = () => useStore(runStore, (s) => s.gates);
export const useBlocks = () => useStore(runStore, (s) => s.blocks);
export const useFindings = () => useStore(runStore, (s) => s.findings);
export const useDisputes = () => useStore(runStore, (s) => s.disputes);
/** Adversarial spec reviews of the run, newest first (id descending: a later look, or a later round, has the higher id). */
export const useReviews = () => useStore(runStore, (s) => s.reviews);
export const useCommits = () => useStore(runStore, (s) => s.commits);
export const useMoments = () => useStore(runStore, (s) => s.moments);
export const usePassed = () => useStore(runStore, (s) => s.passed);
/** The event ring, oldest first (≤ 2,000; refreshed at most 4×/s). For per-event animation use onEvent instead. */
export const useEvents = () => useStore(runStore, (s) => s.events);

/** Live run time in seconds, re-rendering every `intervalMs` while the run is running. */
export function useLiveT(intervalMs = 1000): number {
  const run = useRun();
  const [, tick] = useState(0);
  const running = run?.status === 'running';
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => tick((n) => n + 1), intervalMs);
    return () => clearInterval(id);
  }, [running, intervalMs]);
  return getLiveT();
}

/** Server-clock "now" in epoch ms, re-rendering every `intervalMs` while `active` (wall-clock timers; run time is useLiveT). */
export function useServerNow(active: boolean, intervalMs = 1000): number {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => tick((n) => n + 1), intervalMs);
    return () => clearInterval(id);
  }, [active, intervalMs]);
  return serverNow();
}
