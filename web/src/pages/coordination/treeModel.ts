// Shape and numbers of the task tree: lens.tasks arranged as product → features that have tasks → tasks by `parent`.
import type { Feature, Task } from '../../api/types';
import { tsToT } from '../../store/run';

export interface TreeShape {
  key: string;
  kind: 'root' | 'feature' | 'task';
  /** Feature id / task id ('' for the root and the "no feature" group). */
  id: string;
  /** Index into the tasks array (tasks only). */
  index: number;
  children: TreeShape[];
}

export interface TreeStats {
  written: number;
  claimed: number;
  done: number;
  /** Levels below the product: 1 = features only, 2 = tasks, 3 = subtasks … */
  depth: number;
  /** Tasks completed in each hour of run time. */
  perHour: number[];
}

export interface TaskTimes {
  /** Run-time seconds, NaN when the team's table has no timestamp. */
  created: Float64Array;
  done: Float64Array;
}

const timesCache = new WeakMap<readonly Task[], TaskTimes>();

/** created_at / done_at of every task as run time (memoised per tasks array). */
export function taskTimes(tasks: readonly Task[]): TaskTimes {
  let t = timesCache.get(tasks);
  if (!t) {
    t = { created: new Float64Array(tasks.length), done: new Float64Array(tasks.length) };
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i]!;
      t.created[i] = task.created_at == null ? NaN : tsToT(task.created_at);
      t.done[i] = task.done_at == null ? NaN : tsToT(task.done_at);
    }
    timesCache.set(tasks, t);
  }
  return t;
}

/** Was task `i` already written down at `cutoff` (null = now)? Tasks without a timestamp always count. */
export function visibleAt(times: TaskTimes, i: number, cutoff: number | null): boolean {
  return cutoff == null || !(times.created[i]! > cutoff);
}

/**
 * Status of a task at `cutoff`. Only completion has a timestamp, so a task that is done later than the cursor is
 * shown as claimed (it has an owner) or open; everything else keeps its current status.
 */
export function statusAt(task: Task, doneT: number, cutoff: number | null): Task['status'] {
  if (cutoff == null || task.status !== 'done' || !(doneT > cutoff)) return task.status;
  return task.owner ? 'claimed' : 'open';
}

export const UNFILED = '∅';

/** Number of tasks written down at `cutoff` — a cheap change detector for the canvas loop. */
export function visibleCount(tasks: readonly Task[], cutoff: number | null): number {
  if (cutoff == null) return tasks.length;
  const times = taskTimes(tasks);
  let n = 0;
  for (let i = 0; i < tasks.length; i++) if (visibleAt(times, i, cutoff)) n++;
  return n;
}

export function buildTree(tasks: readonly Task[], featureById: ReadonlyMap<string, Feature>, cutoff: number | null, hours: number): { root: TreeShape; stats: TreeStats } {
  const times = taskTimes(tasks);
  const root: TreeShape = { key: 'root', kind: 'root', id: '', index: -1, children: [] };
  const nodes = new Map<string, TreeShape>();
  const featureNodes = new Map<string, TreeShape>();
  const stats: TreeStats = { written: 0, claimed: 0, done: 0, depth: 0, perHour: new Array<number>(Math.max(1, hours)).fill(0) };

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i]!;
    if (task.status === 'dropped' || !visibleAt(times, i, cutoff) || nodes.has(task.id)) continue;
    nodes.set(task.id, { key: `t:${task.id}`, kind: 'task', id: task.id, index: i, children: [] });
    stats.written++;
    const status = statusAt(task, times.done[i]!, cutoff);
    if (status === 'claimed') stats.claimed++;
    else if (status === 'done') {
      stats.done++;
      const h = Math.floor(times.done[i]! / 3600);
      if (h >= 0 && h < stats.perHour.length) stats.perHour[h]!++;
    }
  }

  const featureNode = (id: string): TreeShape => {
    let n = featureNodes.get(id);
    if (!n) featureNodes.set(id, (n = { key: `f:${id}`, kind: 'feature', id: id === UNFILED ? '' : id, index: -1, children: [] }));
    return n;
  };
  for (const node of nodes.values()) {
    const task = tasks[node.index]!;
    let parent = task.parent != null && task.parent !== task.id ? nodes.get(task.parent) : undefined;
    // A parent chain that loops back on itself would never reach the root: hang such a task on its feature.
    for (let up = parent, hops = 0; up; up = tasks[up.index]!.parent != null ? nodes.get(tasks[up.index]!.parent!) : undefined) {
      if (up === node || ++hops > 64) { parent = undefined; break; }
    }
    (parent ?? featureNode(task.feature ?? UNFILED)).children.push(node);
  }
  // Features in checklist order; the "no feature" group last.
  root.children = [...featureNodes.values()].sort((a, b) => (featureById.get(a.id)?.ord ?? 1e9) - (featureById.get(b.id)?.ord ?? 1e9) || a.id.localeCompare(b.id));

  const depthOf = (n: TreeShape, d: number): number => n.children.reduce((m, c) => Math.max(m, depthOf(c, d + 1)), d);
  stats.depth = depthOf(root, 0);
  return { root, stats };
}
