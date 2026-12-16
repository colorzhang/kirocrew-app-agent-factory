// The launch of a round: everything between an instruction and its team being at work. The run clock stands still for
// all of it (docs/DASHBOARD.md §2.1), so nothing else on the dashboard moves — these steps are the progress to show.
import type { Agent, Gate, Iteration, MergeRequest, RunStatus, SpecReview } from '../api/types';
import { roundPhase } from './rounds';

/**
 * instruction  the instruction (round 1: the brief) was sent
 * sandbox      the planner's Kiro Crew session for this round is open (the step keeps its old key)
 * draft        the planner writes the spec (revision) and its acceptance tests
 * gate         the factory validates what the planner submitted
 * review       an independent model reviews the validated spec adversarially; what it finds goes back to the planner
 *              once, then the spec lands on main (the step does not exist for a run with `spec_review: 'off'`: the
 *              band leaves it out)
 * approval     a person approves the spec (skipped over at once when the run auto-approves and the review holds nothing)
 * team         the team's sessions are being opened
 */
export type LaunchStepKey = 'instruction' | 'sandbox' | 'draft' | 'gate' | 'review' | 'approval' | 'team';
export const LAUNCH_STEPS: readonly LaunchStepKey[] = ['instruction', 'sandbox', 'draft', 'gate', 'review', 'approval', 'team'];

export interface LaunchStep {
  key: LaunchStepKey;
  state: 'done' | 'active' | 'todo';
  /** Epoch ms the step was completed, where that is recorded. */
  at: number | null;
}

export interface Launch {
  it: Iteration;
  phase: 'spec' | 'approval' | 'provisioning';
  steps: LaunchStep[];
  active: LaunchStepKey;
  /** Epoch ms the active step began (null: not recorded). */
  since: number | null;
  /** The planner, once its session for this round is open. */
  planner: Agent | null;
  /** This round's spec merge request while it is open or once it has landed, and its gate. */
  mr: MergeRequest | null;
  gate: Gate | null;
  /** Spec merge requests of this round the factory sent back to the planner, oldest first. */
  refused: MergeRequest[];
  /** The adversarial reviews (looks) of this round's spec, oldest first. */
  reviews: SpecReview[];
  /** The look in progress on the open merge request. */
  review: SpecReview | null;
  /** Team sessions open / wanted (the lead and every helper). */
  vmsUp: number;
  vmsWanted: number;
}

/** Merge-request statuses in which the factory still has the planner's submission in hand. */
const OPEN: Partial<Record<MergeRequest['status'], true>> = { queued: true, testing: true, spec_review: true };

/** Where the current round `it` is in its launch; null once the team is at work (or the run is held or over). */
export function launchOf(
  status: RunStatus, teamSize: number, it: Iteration,
  agents: readonly Agent[], mrs: readonly MergeRequest[], gates: readonly Gate[], reviews: readonly SpecReview[],
): Launch | null {
  const phase = roundPhase(status);
  if (phase !== 'spec' && phase !== 'approval' && phase !== 'provisioning') return null;

  // the planner record outlives a round: it is this round's once a session has been opened for it
  const found = agents.find((a) => a.role === 'planner');
  const planner = found && found.vm.started_at != null && found.vm.started_at >= it.created_at ? found : null;
  const mine = mrs.filter((m) => m.agent === 'planner' && m.created_at >= it.created_at).sort((a, b) => a.id - b.id);
  const last = mine[mine.length - 1];
  const mr = last && (OPEN[last.status] || last.status === 'merged') ? last : null;
  const refused = mine.filter((m) => m.status === 'rejected' || m.status === 'conflict');
  const gate = mr ? gates.find((g) => g.kind === 'spec' && g.mrs.includes(mr.id)) ?? null : null;
  const landed = it.spec_at != null || mr?.status === 'merged';
  const looks = reviews.filter((r) => r.iteration === it.n).sort((a, b) => a.id - b.id);
  const open = mr && !landed ? mr : null;
  const review = open ? reviews.find((r) => r.status === 'running' && (r.mr === open.id || r.iteration === it.n)) ?? null : null;
  // a look that has ended on the open merge request: the spec is about to land (or to go back), not back in the gate
  const reviewed = open != null && looks.some((r) => r.mr === open.id);
  const firstLook = looks[0], lastLook = looks[looks.length - 1];

  const active: LaunchStepKey = phase === 'provisioning' ? 'team'
    : phase === 'approval' || landed ? 'approval'
      : review || reviewed ? 'review'
        : mr ? 'gate'
          : planner || mine.length > 0 ? 'draft' : 'sandbox';
  const doneAt: Record<LaunchStepKey, number | null> = {
    instruction: it.created_at, sandbox: planner?.vm.started_at ?? null, draft: mr?.created_at ?? null,
    gate: firstLook ? gate?.finished_at ?? firstLook.started_at : it.spec_at,
    review: firstLook ? it.spec_at : null, approval: null, team: null,
  };
  const since: Record<LaunchStepKey, number | null> = {
    instruction: null, sandbox: it.created_at,
    draft: refused[refused.length - 1]?.updated_at ?? planner?.vm.started_at ?? it.created_at,
    gate: gate?.started_at ?? mr?.created_at ?? null,
    review: review?.started_at ?? lastLook?.finished_at ?? lastLook?.started_at ?? null,
    approval: it.spec_at, team: null,
  };
  const cur = LAUNCH_STEPS.indexOf(active);
  return {
    it, phase, active, since: since[active], planner, mr, gate, refused, reviews: looks, review,
    steps: LAUNCH_STEPS.map((key, i) => ({ key, state: i < cur ? 'done' : i === cur ? 'active' : 'todo', at: i < cur ? doneAt[key] : null })),
    vmsUp: agents.filter((a) => a.role !== 'planner' && a.vm.state === 'RUNNING').length,
    vmsWanted: teamSize + 1,
  };
}
