// What the swarm shows, independent of drawing: one AgentView per agent (live or at the replay cursor), the berth
// each agent belongs to, and the head-counts of the side panel. The canvas scene and the panel both go through
// viewAgents() so their numbers can never disagree.
import type { Activity, Agent, Feature } from '../../api/types';
import type { TimelineSample } from '../../store/timeline';
import { ACTIVITIES } from '../../theme/colors';

/** Where a dot sits: on a feature, or in one of the four berths on the left. */
export type Place = 'feature' | 'unknown' | 'idle' | 'wait' | 'off';
export const BERTHS = ['unknown', 'idle', 'wait', 'off'] as const;
export type BerthKey = (typeof BERTHS)[number];
export const PLACES: readonly Place[] = ['feature', ...BERTHS];

/** 0 = none, 1 = blocked by the real-time monitor, 2 = removed / failed. */
export type Mark = 0 | 1 | 2;

export interface AgentView {
  id: string;
  role: Agent['role'];
  activity: Activity;
  /** Feature id that exists in the checklist, or null. */
  focus: string | null;
  mark: Mark;
}

const BERTH_OF: Record<Activity, BerthKey> = {
  think: 'unknown', edit: 'unknown', shell: 'unknown', build: 'unknown', git: 'unknown', sql: 'unknown',
  idle: 'idle', wait: 'wait', blocked: 'wait', handoff: 'wait', off: 'off',
};

export function berthOf(activity: Activity): BerthKey {
  return BERTH_OF[activity] ?? 'off';
}
export function placeOf(v: AgentView): Place {
  return v.focus != null ? 'feature' : berthOf(v.activity);
}

/**
 * One view per agent. Live: straight from the run store. Replay (`sample` given): activity and focus come from the
 * timeline sample; an agent the timeline does not know yet counts as not running. Marks in replay can only reflect
 * the `blocked` activity (agent status is not part of the timeline).
 */
export function viewAgents(agents: readonly Agent[], featureById: ReadonlyMap<string, Feature>, sample: TimelineSample | null): AgentView[] {
  const out: AgentView[] = new Array(agents.length);
  if (!sample) {
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i]!;
      const mark: Mark = a.status === 'removed' || a.status === 'failed' ? 2 : a.status === 'blocked' || a.activity === 'blocked' ? 1 : 0;
      out[i] = { id: a.id, role: a.role, activity: a.activity, focus: a.focus != null && featureById.has(a.focus) ? a.focus : null, mark };
    }
    return out;
  }
  const seen = new Set<string>();
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    seen.add(a.id);
    const activity = sample.activityOf(a.id);
    const focus = sample.focusOf(a.id);
    out[i] = { id: a.id, role: a.role, activity, focus: focus != null && featureById.has(focus) ? focus : null, mark: activity === 'blocked' ? 1 : 0 };
  }
  for (const id of sample.agents) {
    if (seen.has(id)) continue;
    const activity = sample.activityOf(id);
    const focus = sample.focusOf(id);
    const role: Agent['role'] = id === 'lead' ? 'lead' : id === 'planner' ? 'planner' : 'helper';
    out.push({ id, role, activity, focus: focus != null && featureById.has(focus) ? focus : null, mark: activity === 'blocked' ? 1 : 0 });
  }
  return out;
}

export interface SwarmStats {
  total: number;
  places: Record<Place, number>;
  activities: Record<Activity, number>;
  /** Agents per feature id (only features with at least one). */
  perFeature: Map<string, number>;
  blocked: number;
  removed: number;
}

export function computeStats(views: readonly AgentView[]): SwarmStats {
  const places: Record<Place, number> = { feature: 0, unknown: 0, idle: 0, wait: 0, off: 0 };
  const activities = {} as Record<Activity, number>;
  for (const a of ACTIVITIES) activities[a] = 0;
  const perFeature = new Map<string, number>();
  let blocked = 0, removed = 0;
  for (const v of views) {
    places[placeOf(v)]++;
    activities[v.activity]++;
    if (v.focus != null) perFeature.set(v.focus, (perFeature.get(v.focus) ?? 0) + 1);
    if (v.mark === 1) blocked++; else if (v.mark === 2) removed++;
  }
  return { total: views.length, places, activities, perFeature, blocked, removed };
}

/** The `n` features with the most agents, busiest first (ties: checklist order). */
export function topFeatures(stats: SwarmStats, n = 5): { id: string; count: number }[] {
  return [...stats.perFeature.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : 1))
    .slice(0, n);
}

/** Passing at replay time `t` (run seconds), from the feature's first-pass time. */
export function passingAt(f: Feature, t: number | null): boolean {
  if (t == null) return f.passing;
  return f.passed_t != null && f.passed_t <= t;
}
