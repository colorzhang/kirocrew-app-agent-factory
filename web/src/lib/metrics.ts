// Factory metrics (工厂指标): the definitions every view of a rate shares, and what a list of runs comes to.
//
// A rate is always a sum divided by a sum — over one round, one run or many runs — never an average of per-run rates:
// a run of three features must not weigh as much as one of sixty.
import type { RunSummary } from '../api/types';
import { canIterate } from './rounds';

/** a ÷ b; null while there is nothing to divide by. */
export function ratio(a: number, b: number): number | null {
  return b > 0 ? a / b : null;
}

/** A count per hour of team run time; null until the team has worked a minute. */
export function perHour(count: number, seconds: number): number | null {
  return seconds >= 60 ? count / (seconds / 3600) : null;
}

/** What a list of runs comes to (docs/DASHBOARD.md §3.9). A list of one run: that run's own metrics. */
export interface FactoryMetrics {
  runs: number;
  /** Runs that have not ended. */
  active: number;
  ended: number;
  /** … of which ended with the whole checklist green. */
  completed: number;
  successRate: number | null;              // completed ÷ ended
  featuresPassed: number;
  throughput: number | null;               // features passing per hour of team run time
  roundsCompleted: number;
  cycleMs: number | null;                  // mean wall-clock time of a round that ended green, from its instruction
  leadMs: number | null;                   // mean time of a merge request from opened to merged
  mergesPerHour: number | null;            // merge requests merged per hour of team run time
  merged: number;
  rejected: number;
  conflict: number;
  mergeRate: number | null;                // merged ÷ (merged + rejected + conflict)
  cost: number;
  costPerFeature: number | null;
  nudges: number;                          // messages a person sent a lead
  blocks: number;                          // tool calls the real-time monitor refused: a person reviews each
  disputes: number;                        // disputes agents opened: a person rules on each
  interventionsPerRun: number | null;      // (nudges + blocks + disputes) ÷ runs that have counters
  checked: number;
  flagged: number;
  findings: number;
  flagRate: number | null;                 // flagged ÷ checked tool calls
}

export function factoryMetrics(runs: readonly RunSummary[]): FactoryMetrics {
  let active = 0, completed = 0, featuresPassed = 0, elapsedMs = 0, cost = 0;
  let roundsCompleted = 0, cycleMs = 0, leadMrs = 0, leadMs = 0;
  let counted = 0, merged = 0, rejected = 0, conflict = 0, nudges = 0, blocks = 0, disputes = 0, checked = 0, flagged = 0, findings = 0;
  for (const run of runs) {
    if (!canIterate(run.status)) active++;                 // only a run that has ended can take another instruction
    else if (run.status === 'completed') completed++;
    featuresPassed += run.features_passed;
    elapsedMs += run.elapsed_ms;
    cost += run.cost_usd;
    const m = run.metrics;
    roundsCompleted += m.cycle.rounds;
    cycleMs += m.cycle.total_ms;
    leadMrs += m.lead.mrs;
    leadMs += m.lead.total_ms;
    const c = m.counters;
    if (!c) continue;                                      // its team has not started: nothing is counted yet
    counted++;
    merged += c.mrs_merged;
    rejected += c.mrs_rejected;
    conflict += c.mrs_conflict;
    nudges += c.nudges;
    blocks += c.monitor_blocked;
    disputes += m.disputes;
    checked += c.monitor_checked;
    flagged += c.monitor_flagged;
    findings += c.findings;
  }
  const ended = runs.length - active;
  const seconds = elapsedMs / 1000;
  return {
    runs: runs.length, active, ended, completed, successRate: ratio(completed, ended),
    featuresPassed, throughput: perHour(featuresPassed, seconds),
    roundsCompleted, cycleMs: ratio(cycleMs, roundsCompleted), leadMs: ratio(leadMs, leadMrs), mergesPerHour: perHour(merged, seconds),
    merged, rejected, conflict, mergeRate: ratio(merged, merged + rejected + conflict),
    cost, costPerFeature: ratio(cost, featuresPassed),
    nudges, blocks, disputes, interventionsPerRun: ratio(nudges + blocks + disputes, counted),
    checked, flagged, findings, flagRate: ratio(flagged, checked),
  };
}
