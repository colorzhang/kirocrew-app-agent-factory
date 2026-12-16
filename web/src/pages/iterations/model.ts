// 迭代页的共用数据：每一轮一行（RoundView 加上本页反复用到的派生量），以及整次运行的合计。
import type { CumulativeKey, Feature } from '../../api/types';
import { fmtClock, fmtDateTime } from '../../lib/format';
import { perHour, ratio } from '../../lib/metrics';
import { CUMULATIVE_KEYS, type RoundTotals, type RoundView } from '../../lib/rounds';

/** One round as every card of this page shows it. */
export interface RoundRow {
  v: RoundView;
  n: number;
  /** What the round's spec did to the checklist. */
  added: number;
  revised: number;
  reopened: number;
  /** Failing features earlier rounds left behind (part of this round's scope). */
  carried: number;
  /** Spec version the round landed (the run's current one for the last round of runs that predate rounds). */
  specV: number | null;
  cost: number;
  /** Model cost per feature the round turned green; null while it has none. */
  perFeature: number | null;
  /** Features turned green per hour of team run time; null until the team has worked a minute. */
  perHour: number | null;
}

/** Props shared by the cards: rounds oldest first (replay-aware), the selected one and how to select another. */
export interface RoundsProps {
  rows: RoundRow[];
  selected: RoundRow;
  onSelect: (n: number) => void;
  /** The page shows the state at the replay cursor. */
  replay: boolean;
}

/** Feature ids by the round that added them, in checklist order (the fallback for rounds without `features_added`). */
export function ownFeatureIds(features: readonly Feature[]): Map<number, string[]> {
  const by = new Map<number, string[]>();
  for (const f of features) {
    const list = by.get(f.iteration);
    if (list) list.push(f.id); else by.set(f.iteration, [f.id]);
  }
  return by;
}

export function buildRows(views: readonly RoundView[], features: readonly Feature[], runSpecVersion: number | null): RoundRow[] {
  const own = ownFeatureIds(features);
  return views.map((v) => {
    const it = v.it;
    const added = it.features_added.length || (own.get(v.n)?.length ?? 0);
    const reopened = it.features_reopened.length;
    const cost = v.totals.cost_usd;
    return {
      v, n: v.n, added, revised: it.features_revised.length, reopened,
      carried: Math.max(0, v.scope - added - reopened),
      specV: it.spec_version ?? (v.current && runSpecVersion ? runSpecVersion : null),
      cost, perFeature: ratio(cost, v.done), perHour: perHour(v.done, v.durationS),
    };
  });
}

/** The whole run: sums of the rounds (cumulative counters), the checklist as it stands at the last one. */
export interface RunTotals {
  rounds: number;
  added: number;
  revised: number;
  reopened: number;
  passed: number;
  total: number;
  durationS: number;
  /** Null when no round recorded a spec phase. */
  specMs: number | null;
  specCost: number | null;
  cost: number;
  totals: RoundTotals;
  specV: number | null;
  perFeature: number | null;
  perHour: number | null;
}

export function sumRows(rows: readonly RoundRow[]): RunTotals {
  const totals = {} as RoundTotals;
  for (const k of CUMULATIVE_KEYS) totals[k] = 0;
  let added = 0, revised = 0, reopened = 0, durationS = 0, cost = 0;
  let specMs: number | null = null, specCost: number | null = null, specV: number | null = null;
  for (const r of rows) {
    added += r.added;
    revised += r.revised;
    reopened += r.reopened;
    durationS += r.v.durationS;
    cost += r.cost;
    if (r.v.specMs != null) specMs = (specMs ?? 0) + r.v.specMs;
    if (r.v.specCost != null) specCost = (specCost ?? 0) + r.v.specCost;
    if (r.specV != null) specV = r.specV;
    for (const k of CUMULATIVE_KEYS) totals[k] += r.v.totals[k];
  }
  const last = rows[rows.length - 1];
  const passed = last?.v.featuresPassed ?? 0;
  return {
    rounds: rows.length, added, revised, reopened, passed, total: last?.v.featuresTotal ?? 0, durationS, specMs, specCost, cost, totals, specV,
    perFeature: ratio(cost, passed), perHour: perHour(passed, durationS),
  };
}

/** A round total for display (replay interpolates counters, so they can be fractional). */
export function total(v: RoundView, key: CumulativeKey): number {
  return Math.round(v.totals[key]);
}

/** "4.2" · "12" — a rate with one decimal while it is small. */
export function fmtRate(n: number | null | undefined): string {
  return n == null || !Number.isFinite(n) ? '–' : n >= 10 ? n.toFixed(0) : n.toFixed(1);
}

/** Epoch ms -> local "11-13 14:03:27" (the exact time behind an axis label). */
export function fmtExact(ts: number | null | undefined): string {
  return ts == null ? '–' : `${fmtDateTime(ts).slice(0, 5)} ${fmtClock(ts)}`;
}

/** Escape text that goes into an ECharts tooltip (they are HTML strings). */
export function escHtml(text: string): string {
  return text.replace(/[&<>]/g, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'));
}

/** A numeric field of an ECharts event / tooltip param (the first one of an axis tooltip's list); null when absent. */
export function paramNumber(params: unknown, key: 'dataIndex' | 'axisValue'): number | null {
  const first: unknown = Array.isArray(params) ? params[0] : params;
  if (first == null || typeof first !== 'object') return null;
  const value = Number(Reflect.get(first, key));
  return Number.isFinite(value) ? value : null;
}
