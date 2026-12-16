// Data helpers for the code page: push history (events API + live ring) and the replay reconstruction of
// merge-request / gate state at a given run time.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api/client';
import type { FactoryEvent, Gate, MergeRequest } from '../../api/types';
import { getRunState, onEvent, runTimeRate, tsToT, useGates, useMrs } from '../../store/run';
import { useViewT } from '../../store/view';

export interface Push {
  id: number;
  ts: number;
  agent: string;
  ref: string;
  commits: number;
  files: number;
  insertions: number;
  deletions: number;
  forced: boolean;
}

export interface PushHistory {
  runId: string | null;
  /** Unordered; consumers sort / bucket as needed. */
  pushes: Push[];
  ids: Set<number>;
  /** Bumped whenever `pushes` grows. */
  version: number;
  status: 'loading' | 'ok' | 'error';
}

/** Module-level push history of the connected run (read it inside the canvas loop). */
export const pushHistory: PushHistory = { runId: null, pushes: [], ids: new Set(), version: 0, status: 'loading' };
const history = pushHistory;

function add(ev: FactoryEvent) {
  if (ev.type !== 'git.push' || !ev.agent || history.ids.has(ev.id)) return;
  const d = ev.data;
  history.ids.add(ev.id);
  history.pushes.push({
    id: ev.id, ts: ev.ts, agent: ev.agent, ref: String(d.ref ?? ''), commits: Number(d.commits ?? 0), files: Number(d.files ?? 0),
    insertions: Number(d.insertions ?? 0), deletions: Number(d.deletions ?? 0), forced: Boolean(d.forced),
  });
  history.version++;
}

const PAGE = 5000;
const MAX_PAGES = 6;

/**
 * Keeps the push history of this run filled: seeds from the event ring, pages through /events?types=git.push once,
 * then follows live `git.push` events. Returns the load status (the data itself is read from `pushHistory`).
 */
export function usePushHistory(runId: string | null): PushHistory['status'] {
  const [status, setStatus] = useState<PushHistory['status']>(history.runId === runId ? history.status : 'loading');
  useEffect(() => {
    if (!runId) return;
    if (history.runId !== runId) {
      history.runId = runId;
      history.pushes = [];
      history.ids = new Set();
      history.version++;
      history.status = 'loading';
    }
    for (const ev of getRunState().events) add(ev);
    const off = onEvent('git.push', add);
    const ctl = new AbortController();
    (async () => {
      let after = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        const evs = await api.events(runId, { types: ['git.push'], limit: PAGE, after }, ctl.signal);
        for (const ev of evs) add(ev);
        const last = evs[evs.length - 1];
        if (evs.length < PAGE || !last) break;
        after = last.id;
      }
    })().then(
      () => { if (!ctl.signal.aborted) { history.status = 'ok'; setStatus('ok'); } },
      () => { if (!ctl.signal.aborted) { history.status = 'error'; setStatus('error'); } },
    );
    return () => { off(); ctl.abort(); };
  }, [runId]);
  return status;
}

/** Still on its way to main (queued, in the gate, or awaiting spec review). */
export function isOpenMr(status: MergeRequest['status']): boolean {
  return status === 'queued' || status === 'testing' || status === 'spec_review';
}

/** Merge requests as they stood at run time `T` (seconds), rebuilt from created / gate / updated timestamps. */
export function mrsAt(mrs: readonly MergeRequest[], gates: readonly Gate[], T: number): MergeRequest[] {
  const gateOf = new Map<number, Gate>();
  // gates are newest first: walk oldest -> newest so the latest gate started before T wins
  for (let i = gates.length - 1; i >= 0; i--) {
    const g = gates[i]!;
    if (tsToT(g.started_at) > T) continue;
    for (const id of g.mrs) gateOf.set(id, g);
  }
  const out: MergeRequest[] = [];
  for (const m of mrs) {
    if (tsToT(m.created_at) > T) continue;
    if (!isOpenMr(m.status) && tsToT(m.updated_at) <= T) { out.push(m); continue; }
    const g = gateOf.get(m.id);
    const testing = g != null && (g.finished_at == null || tsToT(g.finished_at) > T || m.gate === g.id);
    out.push({
      ...m, status: testing ? 'testing' : 'queued', reason: null, merged_sha: null, features: [], gate: testing ? g.id : null,
      updated_at: testing ? g.started_at : m.created_at,
    });
  }
  return out;
}

/** Gates as they stood at run time `T`: later ones dropped, unfinished ones shown as running. */
export function gatesAt(gates: readonly Gate[], T: number): Gate[] {
  const out: Gate[] = [];
  for (const g of gates) {
    if (tsToT(g.started_at) > T) continue;
    if (g.finished_at != null && tsToT(g.finished_at) <= T) out.push(g);
    else out.push({ ...g, status: 'running', passed: null, total: null, regressions: [], newly_passed: [], finished_at: null, duration_ms: null });
  }
  return out;
}

export interface GitView {
  /** null = live */
  replayT: number | null;
  mrs: readonly MergeRequest[];
  gates: readonly Gate[];
}

/** Live merge requests and gates, or their reconstruction at the replay cursor. */
export function useGitView(): GitView {
  const mrs = useMrs();
  const gates = useGates();
  const viewT = useViewT();
  return useMemo(
    () => (viewT == null ? { replayT: null, mrs, gates } : { replayT: viewT, mrs: mrsAt(mrs, gates, viewT), gates: gatesAt(gates, viewT) }),
    [mrs, gates, viewT],
  );
}

/** A server-side duration in wall ms -> run-time ms (simulations compress time; real runs are 1:1). */
export function runMs(ms: number): number {
  return ms * runTimeRate();
}
