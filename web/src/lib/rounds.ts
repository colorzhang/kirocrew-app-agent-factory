// Rounds (迭代轮次): pure helpers shared by every view that shows more than one round of a run.
//
// A run is a sequence of rounds (api/types.ts `Iteration`). Each records the cumulative counters when it began
// (`base`), so what a round added is the next round's base — or, for the current round, the live counters — minus
// its own. On the run-time axis a round is [t0, t1]; the clock stands still between rounds.
import type { Counters, CumulativeKey, Iteration, RunStatus } from '../api/types';
import type { Tone } from '../components/Stat';

export const CUMULATIVE_KEYS: readonly CumulativeKey[] = [
  'tool_calls', 'llm_calls', 'tokens_in', 'tokens_out', 'cache_read', 'cache_write', 'cost_usd',
  'sql_reads', 'sql_writes', 'sql_ddl', 'git_pushes', 'git_fetches', 'commits', 'loc_added', 'loc_deleted',
  'mrs_opened', 'mrs_merged', 'mrs_rejected', 'mrs_conflict', 'gates_run', 'gates_failed',
  'monitor_checked', 'monitor_flagged', 'monitor_blocked', 'findings', 'vm_launched', 'reminders', 'nudges', 'handoffs',
];

export type RoundTotals = Record<CumulativeKey, number>;

/** The phase a round is in, for coloring and labels. */
export type RoundPhase = 'spec' | 'approval' | 'provisioning' | 'dev' | 'held' | 'done' | 'ended' | 'failed';

export function roundPhase(status: RunStatus): RoundPhase {
  switch (status) {
    case 'created': case 'spec': return 'spec';
    case 'awaiting_approval': return 'approval';
    case 'provisioning': return 'provisioning';
    case 'running': return 'dev';
    case 'paused': case 'halted': return 'held';
    case 'completed': return 'done';
    case 'stopped': return 'ended';
    default: return 'failed';                // failed, budget_exhausted, time_exhausted
  }
}

export const ROUND_PHASE_TONE: Record<RoundPhase, Tone> = {
  spec: 'violet', approval: 'accent', provisioning: 'blue', dev: 'ok', held: 'warn', done: 'accent2', ended: 'muted', failed: 'bad',
};

/** Identity color of a round (R1, R2 …): the same everywhere a round is drawn. Cycles after seven. */
const ROUND_TONES: readonly Tone[] = ['accent', 'accent2', 'violet', 'ok', 'blue', 'pink', 'warn'];
export function roundTone(n: number): Tone {
  return ROUND_TONES[(Math.max(1, n) - 1) % ROUND_TONES.length]!;
}

/** Everything a view needs to show one round: the record plus what is derived from its neighbours and the present. */
export interface RoundView {
  it: Iteration;
  n: number;
  /** The last round of the run (whether or not the run is still going). */
  current: boolean;
  /** Current and not finished: its numbers are still moving. */
  live: boolean;
  phase: RoundPhase;
  /** Run-time span of the team's work; t1 is "now" for a live round. */
  t0: number;
  t1: number;
  durationS: number;
  /** What the round added to every cumulative counter. */
  totals: RoundTotals;
  /** Checklist size and passing count at the end of the round (live for the current one). */
  featuresTotal: number;
  featuresPassed: number;
  /** Features this round had to turn green (added + reopened + whatever earlier rounds left failing) and how many it did. */
  scope: number;
  done: number;
  /** Model cost split: the spec phase (null when not recorded) and the rest. */
  specCost: number | null;
  devCost: number;
  /** Wall-clock ms from the instruction to the spec landing (null until it lands). */
  specMs: number | null;
}

export interface RoundInputs {
  /** Live counters, or the timeline sample at the replay cursor (missing keys count as unchanged). */
  counters: Partial<Counters>;
  /** Run time "now" in seconds (live clock or replay cursor). */
  t: number;
  /** Live checklist size, and the passing count at `t`. */
  featuresTotal: number;
  featuresPassed: number;
  /** `t` is the replay cursor: rounds that began later are left out and the round under the cursor is shown at work. */
  replay?: boolean;
}

/** Round views, oldest first: every round live, the rounds that had begun by the cursor in replay. */
export function roundViews(iterations: readonly Iteration[], now: RoundInputs): RoundView[] {
  const shown = now.replay ? iterations.filter((it, i) => i === 0 || it.t0 <= now.t) : iterations;
  const hidden = iterations[shown.length];                 // replay: the first round after the cursor
  return shown.map((it, i) => {
    const next = shown[i + 1];
    const last = next === undefined;
    const atWork = last && !!now.replay && (hidden !== undefined || it.t1 == null || now.t < it.t1);
    const totals = {} as RoundTotals;
    for (const k of CUMULATIVE_KEYS) {
      const base = it.base[k] ?? 0;
      totals[k] = Math.max(0, ((next ? next.base[k] : now.counters[k]) ?? base) - base);
    }
    const t1 = next ? next.t0 : it.t1 != null && !atWork ? it.t1 : Math.max(it.t0, now.t);
    const featuresTotal = (next ?? hidden)?.features_before ?? now.featuresTotal;
    const featuresPassed = next ? next.passed_before : now.featuresPassed;
    const greenAtStart = Math.max(0, it.passed_before - it.features_reopened.length);
    const specCost = it.spec_cost_usd;
    return {
      it, n: it.n, current: last && hidden === undefined, live: atWork || (last && it.t1 == null),
      phase: atWork ? 'dev' : roundPhase(it.status),
      t0: it.t0, t1, durationS: Math.max(0, t1 - it.t0), totals, featuresTotal, featuresPassed,
      scope: Math.max(0, featuresTotal - greenAtStart), done: Math.max(0, featuresPassed - greenAtStart),
      specCost, devCost: Math.max(0, totals.cost_usd - (specCost ?? 0)),
      specMs: it.spec_at != null ? Math.max(0, it.spec_at - it.created_at) : null,
    };
  });
}

/** The round the run was in at run time `t` (the later one on a boundary). Undefined only when there are none. */
export function roundAt(iterations: readonly Iteration[], t: number): Iteration | undefined {
  let hit = iterations[0];
  for (const it of iterations) if (it.t0 <= t) hit = it;
  return hit;
}

/** The round a wall-clock timestamp falls in (a merge request, a commit, an event). */
export function roundOfTs(iterations: readonly Iteration[], ts: number): number {
  let n = iterations[0]?.n ?? 1;
  for (const it of iterations) if (it.created_at <= ts) n = it.n;
  return n;
}

export interface RoundBand { n: number; t0: number; t1: number }

/** Run-time spans of the rounds up to `endT`, for bands behind time charts. Rounds that have not started work have no width. */
export function roundBands(iterations: readonly Iteration[], endT: number): RoundBand[] {
  return iterations.map((it, i) => {
    const next = iterations[i + 1];
    return { n: it.n, t0: it.t0, t1: Math.max(it.t0, next ? next.t0 : it.t1 ?? endT) };
  });
}

/** Checklist size over run time as [t, size] steps: it grows when a round's spec lands (at the round's t0). */
export function scopeSteps(iterations: readonly Iteration[], featuresTotal: number): [number, number][] {
  return iterations.map((it, i): [number, number] => [it.t0, iterations[i + 1]?.features_before ?? featuresTotal]);
}

/** A run that has ended can take another instruction. */
export function canIterate(status: RunStatus | null | undefined): boolean {
  return status === 'completed' || status === 'stopped' || status === 'failed' || status === 'budget_exhausted' || status === 'time_exhausted';
}
