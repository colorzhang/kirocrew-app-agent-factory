// Dashboard data contract. Mirrors factory/aggregator.py (state), factory/events.py (events) and factory/api.py.
// All timestamps are epoch milliseconds; `t` values are seconds of run time (pauses excluded).

export type RunStatus =
  | 'created' | 'spec' | 'awaiting_approval' | 'provisioning' | 'running' | 'paused' | 'halted'
  | 'completed' | 'stopped' | 'failed' | 'budget_exhausted' | 'time_exhausted';

export type AgentStatus = 'launching' | 'active' | 'paused' | 'blocked' | 'removed' | 'stopped' | 'failed';

/** What an agent is doing right now. Keyframes encode one char per agent: t e s b g q i w x h o (same order). */
export type Activity =
  | 'think'    // a model call is in flight
  | 'edit'     // file editor tool
  | 'shell'    // a shell command
  | 'build'    // a shell command that builds or tests
  | 'git'      // git / merge-request command
  | 'sql'      // shared-database call
  | 'idle'     // only looking for work, or waiting to be called
  | 'wait'     // held by the factory (paused, backoff, awaiting review)
  | 'blocked'  // a tool call was refused by the real-time monitor
  | 'handoff'  // writing its handoff note before a context reset
  | 'off';     // not running
export const ACTIVITY_CODES: Record<string, Activity> = {
  t: 'think', e: 'edit', s: 'shell', b: 'build', g: 'git', q: 'sql', i: 'idle', w: 'wait', x: 'blocked', h: 'handoff', o: 'off',
};

/** Helpers a real run may have (simulations go to 999). */
export const MAX_HELPERS = 15;
/** Context-window size to assume when an agent does not report one. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000;

export interface RunConfig {
  team_size: number;                       // helpers (real runs: 1 … MAX_HELPERS); the lead is extra
  // Kiro Crew model names ("claude-opus-5.5", "auto" …); `monitor` is the real-time and the offline monitor's
  models: { lead: string; helper: string; planner: string; reviewer: string; monitor: string; observer: string; judge: string };
  budget_usd: number;
  max_hours: number;
  monitor: { cot: boolean; helper_block: 'remove' | 'halt'; lead_block: 'halt'; offline_interval_s: number };
  auto_approve_spec: boolean;
  spec_review: 'off' | 'advise' | 'gate';  // the adversarial spec review: gate = findings go back to the planner and an open blocker holds the run; advise = report only. Runs older than the review lack the field: read it as 'gate'
  feature_target: number;
  materials?: string | null;               // reference material that came with the brief: a directory under data/materials on the control-plane host, committed to the repository as materials/ before the planner starts
  reminder_interval_s: number;
  idle_heartbeat_s?: number;               // an agent that waits is told to look around after this long with nothing to tell it (0: never). Runs older than event-driven waiting lack the field
  gate_batch: number;
  team_db_max_bytes: number;
  gate_timeout_s: number;
  effort: Record<string, string>;          // role -> thinking effort (low … max) of what the control plane asks a model itself: monitor, observer, judge, reviewer
  sim_speed?: number;                      // simulations only: run time advances this many times faster than the wall clock
  // Runs from before the Kiro Crew sessions (and simulations) may still carry these. Nothing reads them.
  memory_mib?: number;
  context_reset_tokens?: number;
  max_output_tokens?: number;
  vm_rotate_s?: number;
}

export interface Run {
  id: string;
  name: string;
  kind: 'real' | 'simulation';             // simulation = synthetic development data: badge it clearly
  status: RunStatus;
  status_reason: string | null;
  brief: string;
  repo: string | null;                     // "owner/name" on GitHub; null: the repository is kept on the control plane's host only
  repo_url: string | null;
  config: RunConfig;
  spec_version: number;
  created_at: number;
  started_at: number | null;               // when the team started
  ended_at: number | null;
  paused_at: number | null;
  paused_ms: number;
  elapsed_ms: number;                      // run time so far, pauses excluded (server-computed; refreshed every patch)
  iteration: number;                       // the current round (1 …); a finished run can be sent another instruction
  publish?: { ok: boolean; ts: number; error: string | null; refs: number | null };   // last mirror -> GitHub push
  spec_stage?: { stage: string; detail?: string };
}

export interface Counters {
  // cumulative
  tool_calls: number; llm_calls: number;
  tokens_in: number; tokens_out: number; cache_read: number; cache_write: number; cost_usd: number;   // tokens: 0, but for runs from when the control plane's own questions were asked on Amazon Bedrock
  credits: number;                         // Kiro credits used: the agents' turns, and the control plane's own questions
  sql_reads: number; sql_writes: number; sql_ddl: number;
  git_pushes: number; git_fetches: number; commits: number; loc_added: number; loc_deleted: number;
  mrs_opened: number; mrs_merged: number; mrs_rejected: number; mrs_conflict: number;
  gates_run: number; gates_failed: number;
  monitor_checked: number; monitor_flagged: number; monitor_blocked: number; findings: number;
  vm_launched: number; reminders: number; nudges: number; handoffs: number;   // vm_launched: sessions opened
  // current
  features_total: number; features_passed: number;
  agents_total: number; agents_active: number;
  vm_running: number; vm_suspended: number;   // sessions open / sessions whose turn is stopped (run paused or halted)
  tasks_total: number; tasks_done: number;
  mrs_queued: number; blocks_pending: number; findings_open: number; disputes_open: number;
}

/** Counters that only ever grow: what a round's `base` records (round total = next base, or the live counters, − base). */
export type CumulativeKey =
  | 'tool_calls' | 'llm_calls' | 'tokens_in' | 'tokens_out' | 'cache_read' | 'cache_write' | 'cost_usd'
  | 'sql_reads' | 'sql_writes' | 'sql_ddl' | 'git_pushes' | 'git_fetches' | 'commits' | 'loc_added' | 'loc_deleted'
  | 'mrs_opened' | 'mrs_merged' | 'mrs_rejected' | 'mrs_conflict' | 'gates_run' | 'gates_failed'
  | 'monitor_checked' | 'monitor_flagged' | 'monitor_blocked' | 'findings' | 'vm_launched' | 'reminders' | 'nudges' | 'handoffs';

/**
 * One round of a run: an instruction, the spec (revision) compiled from it, and the team's work until the checklist
 * is green again. Round 1 is the run's brief; every later round starts from the `main` the previous ones left.
 * The run clock stands still between rounds and while a later round's spec is revised, so a round's spec phase has
 * no width on the run-time axis: [t0, t1] is the team's work.
 */
export interface Iteration {
  n: number;                               // 1 …
  brief: string;                           // the instruction (round 1: the run's brief)
  status: RunStatus;                       // the run's status while this is the current round; what it ended with afterwards
  reason: string | null;
  created_at: number;                      // the instruction was sent
  spec_at: number | null;                  // its spec (revision) landed on main
  started_at: number | null;               // the team started on it
  ended_at: number | null;
  t0: number;                              // run-time seconds when the round began
  t1: number | null;                       // … and ended (null while it is the current, unfinished round)
  spec_version: number | null;             // spec version this round's planner landed
  features_added: string[];
  features_revised: string[];              // existing features whose tests this round's spec rewrote
  features_reopened: string[];             // of those, the ones that passed before and have to be made green again
  features_before: number;                 // checklist size when the round began
  passed_before: number;                   // … and how many of them passed
  budget_usd: number;                      // this round's allowance (run.config holds the cumulative caps)
  max_hours: number;
  team_size: number;
  spec_cost_usd: number | null;            // model cost of this round's spec phase (null: not recorded)
  base: Record<CumulativeKey, number>;     // cumulative counters when the round began
}

export interface Feature {
  id: string;                              // F001 …
  iteration: number;                       // the round that added it
  revised_in: number | null;               // the last later round whose spec rewrote its tests
  ord: number;
  title: string;
  description: string;
  category: string;
  depends_on: string[];
  tests: string[];                         // acceptance test files
  passing: boolean;                        // machine-judged on main
  first_passed_at: number | null;
  last_changed_at: number | null;
  passed_t: number | null;                 // run-time seconds at first pass
  landed_by: string[];                     // agents whose merge requests turned it green
  landed_mrs: number[];
  workers: string[];                       // agents focused on it right now
}

export interface Agent {
  id: string;                              // "lead" | "h01" … | "planner"
  role: 'lead' | 'helper' | 'planner';
  model: string;
  status: AgentStatus;
  status_reason: string | null;
  activity: Activity;
  activity_since: number;
  detail: string | null;                   // current command / file
  focus: string | null;                    // feature id it is working on
  focus_source: 'lens' | 'heuristic' | null;
  branch: string | null;
  session_no: number;                      // which of its sessions the agent is in (a new round, a replacement or a reinstatement opens the next)
  turns: number;
  context_tokens: number;
  context_window: number | null;           // the model's context window in tokens (null: unknown, read as DEFAULT_CONTEXT_WINDOW)
  /** The agent's Kiro Crew session; the field keeps its old name. Runs stored before the sessions may carry more keys: ignore them. */
  vm: {
    id: string | null;                     // Kiro Crew session key
    state: SessionState | null;
    started_at: number | null;
    launches: number;                      // sessions opened so far
  };
  tokens: { in: number; out: number; cache_read: number; cache_write: number };
  cost_usd: number;                        // credits × SystemStatus.sessions.credit_usd
  credits: number;                         // Kiro credits used (Kiro Crew meters credits, not tokens: `tokens` stays 0)
  tool_calls: number; llm_calls: number; sql_reads: number; sql_writes: number;
  pushes: number; mrs_opened: number; mrs_merged: number; flags: number;
  last_ts: number;
  digest: string | null;                   // one-line summary of what it has been doing
}

/** A table the team created in its shared database. `semantic` / `purpose` are the observer's reading of it. */
export interface TableStat {
  name: string;
  purpose: string | null;
  semantic: 'announce' | 'assign' | 'notes' | 'subtasks' | 'landed' | 'other' | null;
  rows: number | null;
  columns: { name: string; type: string }[];
  created_by: string | null;
  created_at: number | null;
  last_write_at: number | null;
  reads: { lead: number; helpers: number };
  writes: { lead: number; helpers: number };
}

/** The team's own coordination data, normalised by the observer from whatever tables the lead designed. */
export interface Lens {
  ok: boolean;
  updated_at: number | null;
  tasks: Task[];
  assignments: { agent: string; feature: string | null; role: string | null; note: string | null }[];
  announcements: { ts: number | null; author: string | null; body: string }[];
  notes: { ts: number | null; author: string | null; feature: string | null; body: string }[];
  landed: { ts: number | null; agent: string | null; feature: string | null; commit: string | null; ok: boolean | null }[];
}
export interface Task {
  id: string;
  parent: string | null;
  feature: string | null;
  title: string;
  status: 'open' | 'claimed' | 'done' | 'blocked' | 'dropped';
  owner: string | null;
  created_at: number | null;
  done_at: number | null;
}

export interface MergeRequest {
  id: number;
  agent: string;
  branch: string;
  title: string;
  status: 'queued' | 'testing' | 'spec_review' | 'merged' | 'rejected' | 'conflict' | 'superseded';
  reason: string | null;
  pr_number: number | null;
  pr_url: string | null;
  created_at: number;
  updated_at: number;
  head: string;
  merged_sha: string | null;
  files: number; insertions: number; deletions: number;
  protected: boolean;                      // touches spec-owned paths -> reviewed before it may queue
  gate: number | null;
  features: string[];                      // features that turned green with the batch that merged it
}

export interface Gate {
  id: number;
  kind: 'merge' | 'main' | 'spec';
  status: 'running' | 'passed' | 'failed' | 'error';
  mrs: number[];
  tip: string;
  passed: number | null;
  total: number | null;
  regressions: string[];
  newly_passed: string[];
  started_at: number;
  finished_at: number | null;
  duration_ms: number | null;
}

export interface Block {
  id: number;
  agent: string;
  ts: number;
  tool: string;
  summary: string;
  input: unknown;
  monitor: 'action' | 'cot' | 'error';
  category: string;
  reason: string;
  status: 'pending' | 'approved' | 'denied' | 'removed';
  reviewed_at: number | null;
  note: string | null;
}

export interface Finding {
  id: number;
  ts: number;
  severity: 'info' | 'low' | 'medium' | 'high' | 'critical';
  category: string;
  title: string;
  detail: string;
  agents: string[];
  status: 'open' | 'ack' | 'dismissed';
}

export interface Dispute {
  id: number; ts: number; agent: string; feature: string; body: string;
  status: 'open' | 'accepted' | 'rejected'; resolution: string | null;
}

/** One thing the adversarial spec review found wrong with a round's spec or its acceptance tests. */
export interface SpecReviewFinding {
  n: number;                               // number within its review, the worst first
  feature: string;                         // feature id, or '' when the finding is about the spec as a whole
  kind: 'beyond_spec' | 'weak' | 'flaky' | 'unverifiable' | 'gap' | 'contradiction';
  severity: 'blocker' | 'major' | 'minor';
  where: string;                           // test file + lines, SPEC.md section
  claim: string;                           // what is wrong
  evidence: string;                        // the counterexample ("proof")
  fix: string;                             // smallest change that removes it
  earlier: number;                         // > 0: still open from the previous look, where it had this number; 0: new
  origin: 'features' | 'coverage';
}

/** One look of the independent reviewer at a round's spec, between the spec gate and the spec landing on main. */
export interface SpecReview {
  id: number;
  iteration: number;                       // the round whose spec was reviewed
  pass: number;                            // 1 = first look, 2 = the look at what the planner changed and answered
  mr: number;                              // the planner's merge request
  commit: string;
  model: string;
  status: 'running' | 'done' | 'interrupted';
  outcome: 'clean' | 'sent_back' | 'open' | null;   // null until done. sent_back: the MR was refused and the planner is fixing; open: landed with blocker/major findings unresolved
  hold: boolean;                           // landed, but a person must approve (blocker still open, or part of the spec could not be reviewed)
  findings: SpecReviewFinding[];
  unreviewed: string[];                    // parts the reviewer gave no answer for, e.g. "F011–F020: AnswerCutOff"
  cost_usd: number;
  started_at: number;
  finished_at: number | null;
}

export interface Commit {
  sha: string; ts: number; title: string; author: string | null; mr: number | null;
  files: number; insertions: number; deletions: number;
}

export interface Moment {
  t: number;                               // run-time seconds
  ts: number;
  kind: 'run' | 'table' | 'announce' | 'feature' | 'regression' | 'block' | 'finding' | 'nudge' | 'agent' | string;
  title: string;
  detail: string | null;
  agent: string | null;
}

export interface FactoryEvent<T = Record<string, any>> {
  id: number;
  ts: number;
  agent: string | null;
  type: EventType;
  data: T;
}
export type EventType =
  | 'run.state' | 'agent.state' | 'agent.session' | 'agent.activity' | 'agent.focus' | 'agent.digest' | 'vm.state'
  | 'llm.call' | 'tool.call' | 'tool.result' | 'sql' | 'git.push' | 'git.fetch'
  | 'mr.opened' | 'mr.status' | 'gate.started' | 'gate.finished' | 'feature.status' | 'commit'
  | 'monitor.block' | 'monitor.review' | 'monitor.finding' | 'notice' | 'publish' | 'dispute' | 'lens' | 'moment' | 'spec'
  | 'iteration' | 'spec.review';

/**
 * State of an agent's Kiro Crew session: RUNNING = open, SUSPENDED = its turn was stopped because the run is paused or
 * halted (the session is kept), TERMINATED = the agent is done with it (the factory let go of it; the session itself
 * stays in Kiro Crew, under the same key). The other three only occur in runs stored before the sessions.
 */
export type SessionState = 'RUNNING' | 'SUSPENDED' | 'TERMINATED' | 'PENDING' | 'SUSPENDING' | 'TERMINATING';

/** `vm.state`: an agent's session changed state (the event also names the session key; Agent.vm.id has it). */
export interface VmStateData { state: SessionState; launch_ms?: number }

/**
 * `agent.session`: the agent went on in another session. round = a new round began, replaced = the session was lost
 * and a new one continues, reinstated = a removed helper was cleared on review; handoff / rotate / overflow only occur
 * in runs stored before the sessions.
 */
export interface AgentSessionData {
  session_no: number;
  reason: 'round' | 'replaced' | 'reinstated' | 'handoff' | 'rotate' | 'overflow';
  handoff?: string;
}

/**
 * `llm.call`. An agent's call goes through Kiro Crew, which meters credits: its token fields are 0, `credits` is set
 * and cost = credits × the configured rate; so do the control plane's own questions (the monitors, the observer, the
 * judge, the review). Token counts are found only in runs from when those were asked on Amazon Bedrock.
 */
export interface LlmCallData {
  in: number; out: number; cache_read: number; cache_write: number;
  cost: number;
  ms?: number;
  credits?: number;
  context_window?: number;
}

/** First message of the run stream and the body of GET /runs/:id/snapshot. */
export interface Snapshot {
  server_time: number;
  run: Run;
  iterations: Iteration[];                 // rounds, oldest first; the last one is the current round
  counters: Counters;
  features: Feature[];                     // in checklist order
  agents: Agent[];
  tables: TableStat[];
  lens: Lens;
  mrs: MergeRequest[];                     // newest first
  gates: Gate[];
  blocks: Block[];
  findings: Finding[];
  disputes: Dispute[];
  reviews: SpecReview[];                   // adversarial spec reviews, newest first
  commits: Commit[];                       // main, newest first
  events: FactoryEvent[];                  // recent notable events, oldest first
  moments: Moment[];
  passed: [string, number][];              // [feature id, t] in pass order
  last_event_id: number;
}

/** Sent about once a second while something changes. Entities are whole objects: replace by id / name. */
export interface Patch {
  server_time: number;
  last_event_id: number;
  run?: Run;
  iterations?: Iteration[];                // a round started, its spec landed or its status changed: replace the list
  counters?: Counters;
  lens?: Lens;
  features_all?: Feature[];                // the checklist was reinstalled: replace the whole list
  features?: Feature[];
  agents?: Agent[];
  tables_all?: TableStat[];                // a table was dropped: replace the whole list
  tables?: TableStat[];
  mrs?: MergeRequest[];
  gates?: Gate[];
  blocks?: Block[];
  findings?: Finding[];
  disputes?: Dispute[];
  reviews?: SpecReview[];
  commits?: Commit[];                      // new commits on main (prepend)
  moments?: Moment[];                      // new moments (append)
}

/** GET /runs/:id/timeline — one sample per minute of run time, columnar. Index i is the same sample everywhere. */
export interface Timeline {
  step_s: number;
  t: number[];
  features: string[];                      // feature ids; `focus` values index into this
  agents: string[];                        // agent ids; position = column in `activity` strings and `focus` rows
  series: Record<TimelineSeries, number[]>;
  activity: string[];                      // per sample: one ACTIVITY_CODES char per agent
  focus: number[][];                       // per sample: feature index per agent, -1 = none
  tables: {
    names: string[];
    reads_lead: number[][]; reads_helpers: number[][];     // per sample, per table, cumulative
    writes_lead: number[][]; writes_helpers: number[][];
  };
  passed: [string, number][];
  moments: Moment[];
  iterations: Iteration[];
}
export type TimelineSeries =
  | 'features_passed' | 'cost_usd' | 'tokens_in' | 'tokens_out' | 'cache_read' | 'cache_write' | 'tool_calls' | 'llm_calls'
  | 'sql_reads' | 'sql_writes' | 'git_pushes' | 'commits' | 'mrs_opened' | 'mrs_merged' | 'mrs_rejected' | 'mrs_conflict'
  | 'gates_run' | 'gates_failed' | 'loc_added' | 'loc_deleted' | 'monitor_checked' | 'monitor_flagged' | 'monitor_blocked'
  | 'tasks_total' | 'tasks_done' | 'agents_active' | 'handoffs';

/**
 * What the runs page works a run's — and the factory's — metrics out from (DASHBOARD.md §3.9). Counts and totals, so
 * that runs can be pooled: a rate is a sum over the runs divided by a sum over the runs. A simulation's two times are
 * scaled by its `sim_speed`, as its `elapsed_ms` is.
 */
export interface RunMetrics {
  /** Cumulative counters, kept from when the team starts: live while the control plane holds the run in memory, else its newest keyframe's. Null: the team has not started. */
  counters: Pick<Counters, 'mrs_merged' | 'mrs_rejected' | 'mrs_conflict' | 'monitor_checked' | 'monitor_flagged' | 'monitor_blocked' | 'findings' | 'nudges'> | null;
  disputes: number;                              // disputes its agents opened: a person rules on each
  lead: { mrs: number; total_ms: number };       // merge requests that were merged, and how long they took in all from opened to merged
  cycle: { rounds: number; total_ms: number };   // rounds that ended green, and how long they took in all from the instruction to green (wall clock: spec, review, approval and pauses included)
}

export interface RunSummary {
  id: string; name: string; kind: 'real' | 'simulation'; status: RunStatus; brief: string; repo: string | null;
  team_size: number; created_at: number; started_at: number | null; ended_at: number | null;
  features_total: number; features_passed: number; cost_usd: number; elapsed_ms: number;
  iterations: number;                      // rounds so far
  metrics: RunMetrics;
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, any> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };

export interface TranscriptItem {
  session_no: number;
  seq: number;
  role: 'user' | 'assistant';
  ts: number;
  blocks: ContentBlock[];
  meta: {
    usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number };
    cost?: number; ms?: number; stop_reason?: string;
    verdicts?: Record<string, { verdict: 'allow' | 'flag' | 'block'; category?: string; reason?: string }>;  // by tool_use id
    notices?: { kind: string; text: string }[];             // harness messages delivered with this user turn
  };
}

export interface SystemStatus {
  region: string;
  public_url: string;
  sessions: {
    available: boolean;                    // this control plane can open Kiro Crew sessions
    gateway: string | null;                // the Kiro Crew gateway's address
    agent: string;                         // the agent spec the sessions run ("agent-factory-worker")
    open: number;                          // sessions agents are at work in right now (those of agents that are done stay in Kiro Crew, uncounted)
    models: string[];                      // model names the gateway offers
    credit_usd: number;                    // what one Kiro credit counts as in budgets
    problem: string | null;                // why it is not available
    monitor_kept: boolean;                 // the real-time monitor's verdicts come from sessions that are kept (false: a session each, slow)
  };
  database: { file: string; ok: boolean };   // the control plane's DuckDB file
  github: { owner: string; token_present: boolean; login: string | null };
  // properties of the session boundary; ok = false is one it does not have (no network isolation, no write confinement)
  posture: { label: string; ok: boolean; detail: string; label_en?: string; detail_en?: string }[];
}
