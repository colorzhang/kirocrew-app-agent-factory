// Per-link state of the read/write flow: which agent touched which table, how often, and how recently.
// Everything lives in flat typed arrays indexed by `agent * T + table`, so 1,000 agents × a dozen tables stays cheap.
import type { Agent, FactoryEvent, TableStat } from '../../api/types';

export interface Particle {
  /** Agent index, table index, direction. */
  a: number;
  k: number;
  write: boolean;
  /** performance.now() at launch. */
  t0: number;
}

export interface FlowModel {
  runId: string | null;
  /** Lead first, then helpers in id order. */
  agentIds: string[];
  agentIdx: Map<string, number>;
  /** Number of leading entries of `agentIds` that are leads (0 or 1). */
  leads: number;
  tableNames: string[];
  tableIdx: Map<string, number>;
  A: number;
  T: number;
  /** sql events seen by this page, per link. */
  obsW: Float32Array;
  obsR: Float32Array;
  /** Decaying intensity per link (1 = an event just happened), half-life HALF_LIFE_MS. */
  pulseW: Float32Array;
  pulseR: Float32Array;
  tablePulseW: Float32Array;
  tablePulseR: Float32Array;
  agentPulseW: Float32Array;
  agentPulseR: Float32Array;
  particles: Particle[];
  lastEventId: number;
  lastDecayAt: number;
  /** True while any pulse is above the visibility floor. */
  hot: boolean;
  /** Bumped whenever an observed count changes / the agent or table set changes. */
  obsVersion: number;
  shapeVersion: number;
  agentsRef: readonly Agent[] | null;
  tablesRef: readonly TableStat[] | null;
}

export const HALF_LIFE_MS = 2000;
export const PARTICLE_MS = 700;
const MAX_PARTICLES = 260;
const PULSE_CAP = 1.6;
const FLOOR = 0.02;

function emptyModel(runId: string | null): FlowModel {
  const z = new Float32Array(0);
  return {
    runId, agentIds: [], agentIdx: new Map(), leads: 0, tableNames: [], tableIdx: new Map(), A: 0, T: 0,
    obsW: z, obsR: z, pulseW: z, pulseR: z, tablePulseW: z, tablePulseR: z, agentPulseW: z, agentPulseR: z,
    particles: [], lastEventId: 0, lastDecayAt: 0, hot: false, obsVersion: 0, shapeVersion: 0, agentsRef: null, tablesRef: null,
  };
}

let current: FlowModel = emptyModel(null);

/** The model of `runId`; observed counts survive leaving and re-entering the page, and reset when the run changes. */
export function flowModel(runId: string | null): FlowModel {
  if (current.runId !== runId) current = emptyModel(runId);
  return current;
}

const byId = new Intl.Collator(undefined, { numeric: true });

/** Agents that can reach the team database, lead first. */
export function flowAgents(agents: readonly Agent[]): Agent[] {
  const leads: Agent[] = [], helpers: Agent[] = [];
  for (const a of agents) {
    if (a.role === 'lead') leads.push(a);
    else if (a.role === 'helper') helpers.push(a);
  }
  helpers.sort((x, y) => byId.compare(x.id, y.id));
  return leads.concat(helpers);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function remap(old: Float32Array, oldA: number, oldT: number, aMap: Int32Array, kMap: Int32Array, A: number, T: number): Float32Array {
  const out = new Float32Array(A * T);
  for (let a = 0; a < oldA; a++) {
    const na = aMap[a]!;
    if (na < 0) continue;
    for (let k = 0; k < oldT; k++) {
      const nk = kMap[k]!;
      if (nk >= 0) out[na * T + nk] = old[a * oldT + k]!;
    }
  }
  return out;
}

/**
 * Bring the matrices in line with the current agents / tables (cheap when nothing changed: two reference checks).
 * Returns true when the shape changed — cached geometry must be rebuilt then.
 */
export function syncShape(m: FlowModel, agents: readonly Agent[], tables: readonly TableStat[]): boolean {
  if (m.agentsRef === agents && m.tablesRef === tables) return false;
  m.agentsRef = agents;
  m.tablesRef = tables;
  const ordered = flowAgents(agents);
  const ids = ordered.map((a) => a.id);
  const names = tables.map((t) => t.name);
  if (sameList(ids, m.agentIds) && sameList(names, m.tableNames)) return false;

  const agentIdx = new Map(ids.map((id, i) => [id, i]));
  const tableIdx = new Map(names.map((n, i) => [n, i]));
  const aMap = Int32Array.from(m.agentIds, (id) => agentIdx.get(id) ?? -1);
  const kMap = Int32Array.from(m.tableNames, (n) => tableIdx.get(n) ?? -1);
  const A = ids.length, T = names.length;
  const vec = (old: Float32Array, map: Int32Array, n: number) => {
    const out = new Float32Array(n);
    for (let i = 0; i < old.length; i++) if (map[i]! >= 0) out[map[i]!] = old[i]!;
    return out;
  };
  m.obsW = remap(m.obsW, m.A, m.T, aMap, kMap, A, T);
  m.obsR = remap(m.obsR, m.A, m.T, aMap, kMap, A, T);
  m.pulseW = remap(m.pulseW, m.A, m.T, aMap, kMap, A, T);
  m.pulseR = remap(m.pulseR, m.A, m.T, aMap, kMap, A, T);
  m.tablePulseW = vec(m.tablePulseW, kMap, T);
  m.tablePulseR = vec(m.tablePulseR, kMap, T);
  m.agentPulseW = vec(m.agentPulseW, aMap, A);
  m.agentPulseR = vec(m.agentPulseR, aMap, A);
  m.particles = [];
  m.agentIds = ids;
  m.agentIdx = agentIdx;
  m.tableNames = names;
  m.tableIdx = tableIdx;
  m.leads = ordered.reduce((n, a) => n + (a.role === 'lead' ? 1 : 0), 0);
  m.A = A;
  m.T = T;
  m.shapeVersion++;
  m.obsVersion++;
  return true;
}

/**
 * Account one `sql` event: count it on its links and light them. `ageMs` > 0 replays an event from the ring
 * (already partly decayed); `animate` adds a travelling particle.
 */
export function ingestSql(m: FlowModel, ev: FactoryEvent, now: number, ageMs = 0, animate = true): void {
  if (ev.id <= m.lastEventId) return;
  m.lastEventId = ev.id;
  const a = ev.agent == null ? undefined : m.agentIdx.get(ev.agent);
  const tables: unknown = ev.data?.tables;
  if (a === undefined || !Array.isArray(tables)) return;
  const write = ev.data.kind !== 'read'; // DDL counts as a write, like the ledger does
  const strength = ageMs > 0 ? Math.pow(0.5, ageMs / HALF_LIFE_MS) : 1;
  const lit = strength > FLOOR;
  const obs = write ? m.obsW : m.obsR;
  const pulse = write ? m.pulseW : m.pulseR;
  for (const name of tables) {
    const k = m.tableIdx.get(String(name));
    if (k === undefined) continue;
    const link = a * m.T + k;
    obs[link]! += 1;
    if (!lit) continue;
    pulse[link] = Math.min(PULSE_CAP, pulse[link]! + strength);
    if (write) {
      m.tablePulseW[k] = Math.max(m.tablePulseW[k]!, strength);
      m.agentPulseW[a] = Math.max(m.agentPulseW[a]!, strength);
    } else {
      m.tablePulseR[k] = Math.max(m.tablePulseR[k]!, strength);
      m.agentPulseR[a] = Math.max(m.agentPulseR[a]!, strength);
    }
    m.hot = true;
    if (animate && ageMs === 0) {
      if (m.particles.length >= MAX_PARTICLES) m.particles.shift();
      m.particles.push({ a, k, write, t0: now });
    }
  }
  m.obsVersion++;
}

function scale(arr: Float32Array, f: number): boolean {
  let any = false;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i]!;
    if (v === 0) continue;
    const n = v * f;
    if (n < FLOOR) arr[i] = 0;
    else { arr[i] = n; any = true; }
  }
  return any;
}

/** Decay every pulse by the wall-clock time since the last call (so a paused canvas resumes in the right state). */
export function decay(m: FlowModel, now: number): void {
  const dt = m.lastDecayAt ? now - m.lastDecayAt : 0;
  m.lastDecayAt = now;
  if (m.particles.length) {
    let drop = 0;
    while (drop < m.particles.length && now - m.particles[drop]!.t0 > PARTICLE_MS) drop++;
    if (drop) m.particles.splice(0, drop);
  }
  if (!m.hot || dt <= 0) return;
  const f = Math.pow(0.5, dt / HALF_LIFE_MS);
  let any = scale(m.pulseW, f);
  any = scale(m.pulseR, f) || any;
  any = scale(m.tablePulseW, f) || any;
  any = scale(m.tablePulseR, f) || any;
  any = scale(m.agentPulseW, f) || any;
  any = scale(m.agentPulseR, f) || any;
  m.hot = any;
}

/**
 * Resting weight of every link. The ledger gives exact cumulative counts per table for the lead and for the helpers
 * as a group; a single helper's share is only known for the events this page saw. So: lead links are exact; a helper
 * link = its observed events + the unobserved remainder of the table's helper total, spread by that helper's share
 * of all SQL calls. Sums per table always equal the exact totals. Returns the largest link weight.
 */
export function estimateLinks(
  m: FlowModel, agents: readonly (Agent | undefined)[], totals: { wl: ArrayLike<number>; wh: ArrayLike<number>; rl: ArrayLike<number>; rh: ArrayLike<number> },
  useObserved: boolean, outW: Float32Array, outR: Float32Array,
): number {
  const { A, T, leads } = m;
  const { wl, wh, rl, rh } = totals;
  const nH = A - leads;
  let sumW = 0, sumR = 0;
  for (let a = leads; a < A; a++) {
    sumW += agents[a]?.sql_writes ?? 0;
    sumR += agents[a]?.sql_reads ?? 0;
  }
  let max = 0;
  for (let k = 0; k < T; k++) {
    let seenW = 0, seenR = 0;
    if (useObserved) {
      for (let a = leads; a < A; a++) {
        seenW += m.obsW[a * T + k]!;
        seenR += m.obsR[a * T + k]!;
      }
    }
    const restW = Math.max(0, (wh[k] ?? 0) - seenW), restR = Math.max(0, (rh[k] ?? 0) - seenR);
    for (let a = 0; a < A; a++) {
      const link = a * T + k;
      let w: number, r: number;
      if (a < leads) {
        w = (wl[k] ?? 0) / leads;
        r = (rl[k] ?? 0) / leads;
      } else {
        const shareW = sumW > 0 ? (agents[a]?.sql_writes ?? 0) / sumW : 1 / nH;
        const shareR = sumR > 0 ? (agents[a]?.sql_reads ?? 0) / sumR : 1 / nH;
        w = (useObserved ? m.obsW[link]! : 0) + restW * shareW;
        r = (useObserved ? m.obsR[link]! : 0) + restR * shareR;
      }
      outW[link] = w;
      outR[link] = r;
      if (w > max) max = w;
      if (r > max) max = r;
    }
  }
  return max;
}
