// Data helpers for the sessions page: vm.state history (events API + live ring), session state at a replay time, system status.
import { useEffect, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { Agent, FactoryEvent, SessionState, SystemStatus, VmStateData } from '../../api/types';
import { getRunState, onEvent, tsToT } from '../../store/run';

export type VmState = SessionState;

export interface VmEvent {
  id: number;
  ts: number;
  state: VmState;
}

export interface VmHistory {
  runId: string | null;
  /** Per agent, sorted by time. */
  byAgent: Map<string, VmEvent[]>;
  ids: Set<number>;
  version: number;
  status: 'loading' | 'ok' | 'error';
}

/** Module-level vm.state history of the connected run (read it inside canvas loops). */
export const vmHistory: VmHistory = { runId: null, byAgent: new Map(), ids: new Set(), version: 0, status: 'loading' };

function add(ev: FactoryEvent) {
  const { state } = ev.data as Partial<VmStateData>;
  if (ev.type !== 'vm.state' || !ev.agent || vmHistory.ids.has(ev.id) || typeof state !== 'string') return;
  vmHistory.ids.add(ev.id);
  let list = vmHistory.byAgent.get(ev.agent);
  if (!list) vmHistory.byAgent.set(ev.agent, (list = []));
  const item: VmEvent = { id: ev.id, ts: ev.ts, state };
  let i = list.length;
  while (i > 0 && list[i - 1]!.id > item.id) i--;
  list.splice(i, 0, item);
  vmHistory.version++;
}

const PAGE = 5000;
const MAX_PAGES = 6;

/**
 * Keeps the vm.state history filled: event ring + one paged pass over /events?types=vm.state + live events.
 * Returns the load status and a version that changes (coalesced) when history grows, for React consumers.
 */
export function useVmHistory(runId: string | null): { status: VmHistory['status']; version: number } {
  const [snap, setSnap] = useState({ status: vmHistory.runId === runId ? vmHistory.status : 'loading' as VmHistory['status'], version: vmHistory.version });
  useEffect(() => {
    if (!runId) return;
    if (vmHistory.runId !== runId) {
      vmHistory.runId = runId;
      vmHistory.byAgent = new Map();
      vmHistory.ids = new Set();
      vmHistory.status = 'loading';
      vmHistory.version++;
    }
    let timer: number | undefined;
    const publish = () => { timer = undefined; setSnap({ status: vmHistory.status, version: vmHistory.version }); };
    for (const ev of getRunState().events) add(ev);
    const off = onEvent('vm.state', (ev) => { add(ev); timer ??= window.setTimeout(publish, 300); });
    const ctl = new AbortController();
    (async () => {
      let after = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        const evs = await api.events(runId, { types: ['vm.state'], limit: PAGE, after }, ctl.signal);
        for (const ev of evs) add(ev);
        const last = evs[evs.length - 1];
        if (evs.length < PAGE || !last) break;
        after = last.id;
      }
    })().then(
      () => { if (!ctl.signal.aborted) { vmHistory.status = 'ok'; publish(); } },
      () => { if (!ctl.signal.aborted) { vmHistory.status = 'error'; publish(); } },
    );
    return () => { off(); ctl.abort(); clearTimeout(timer); };
  }, [runId]);
  return snap;
}

export interface VmView {
  state: Agent['vm']['state'];
  /** Epoch ms the session it is in was opened. */
  startedAt: number | null;
  launches: number;
}

const isDown = (s: VmState | null) => s == null || s === 'TERMINATED';

/** The session of `agent` as it stood at run time `T` (seconds), rebuilt from vm.state events. */
export function vmAt(agent: Agent, T: number): VmView {
  const evs = vmHistory.byAgent.get(agent.id);
  if (!evs || evs.length === 0) {
    // no history for this agent: all we know is when its current session was opened
    const started = agent.vm.started_at != null && tsToT(agent.vm.started_at) <= T;
    return { state: started ? 'RUNNING' : null, startedAt: started ? agent.vm.started_at : null, launches: started ? 1 : 0 };
  }
  let state: VmState | null = null, startedAt: number | null = null, launches = 0;
  for (const e of evs) {
    if (tsToT(e.ts) > T) break;
    if (isDown(state) && !isDown(e.state)) { launches++; startedAt = e.ts; }
    state = e.state;
  }
  return { state, startedAt, launches };
}

export interface Segment { t0: number; t1: number; state: VmState; launch: boolean }

/** State bands of one agent's sessions over run time, up to `endT`. */
export function segmentsOf(agent: Agent, endT: number): Segment[] {
  const evs = vmHistory.byAgent.get(agent.id);
  const out: Segment[] = [];
  if (!evs || evs.length === 0) {
    if (agent.vm.started_at != null && agent.vm.state) out.push({ t0: tsToT(agent.vm.started_at), t1: endT, state: agent.vm.state, launch: true });
    return out;
  }
  let prev: VmState | null = null;
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]!;
    const next = evs[i + 1];
    out.push({ t0: tsToT(e.ts), t1: next ? tsToT(next.ts) : endT, state: e.state, launch: isDown(prev) && !isDown(e.state) });
    prev = e.state;
  }
  return out;
}

/** Lead first, then natural id order; planners without a session are left out. */
export function vmAgents(agents: readonly Agent[]): Agent[] {
  return agents
    .filter((a) => a.role !== 'planner' || a.vm.id != null)
    .sort((a, b) => (a.role === 'lead' ? -1 : b.role === 'lead' ? 1 : a.id.localeCompare(b.id, undefined, { numeric: true })));
}

export type SystemLoad = { state: 'loading' } | { state: 'ok'; data: SystemStatus } | { state: 'error'; message: string };

/** GET /api/system, refreshed every 30 s. Keeps the last good value across a failed refresh. */
export function useSystem(): SystemLoad {
  const [load, setLoad] = useState<SystemLoad>({ state: 'loading' });
  useEffect(() => {
    const ctl = new AbortController();
    const fetchIt = () => api.system(ctl.signal).then(
      (data) => setLoad({ state: 'ok', data }),
      (e) => { if (!ctl.signal.aborted) setLoad((cur) => (cur.state === 'ok' ? cur : { state: 'error', message: errorMessage(e) })); },
    );
    fetchIt();
    const id = window.setInterval(() => { if (!document.hidden) fetchIt(); }, 30_000);
    return () => { ctl.abort(); clearInterval(id); };
  }, []);
  return load;
}
