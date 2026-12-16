// Announcements, notes board and assignments (DASHBOARD.md §3.3.4) — the team's own words, as read by the observer.
import { memo, useMemo, useRef, useState } from 'react';
import type { Activity, Feature, Lens } from '../../api/types';
import { activityVar } from '../../components/Activity';
import { AgentChip, FeatureChip } from '../../components/Chips';
import { EmptyState } from '../../components/EmptyState';
import { Tabs } from '../../components/Tabs';
import { Duration, TimeAgo } from '../../components/Time';
import { useT, type TFn } from '../../i18n';
import { cx } from '../../lib/format';
import { tsToT, useAgents, useFeatures, useLens, useRunStore } from '../../store/run';
import { useSample } from '../../store/timeline';
import { openDrawer, useViewT } from '../../store/view';
import { flowAgents } from './flowModel';
import s from './coordination.module.css';

export const NOTES_SHOWN = 60;
const MATRIX_MAX_AGENTS = 32;
const MATRIX_MAX_FEATURES = 100;
const GROUP_CHIPS = 12;

/** Entries written no later than the replay cursor (entries without a timestamp always count), newest first. */
function untilCursor<T extends { ts: number | null }>(items: readonly T[], viewT: number | null): T[] {
  const kept = viewT == null ? items.slice() : items.filter((x) => x.ts == null || tsToT(x.ts) <= viewT);
  return kept.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
}

/**
 * The observer re-sends the whole lens every time it re-reads the team's tables, so every list is a new array even
 * when nothing in it changed. Keep the previous array while `key` (a cheap content signature) is the same, so the
 * memoised panels below do not re-render a thousand chips for nothing.
 */
function useStableBy<T>(value: T, key: string): T {
  const ref = useRef({ key, value });
  if (ref.current.key !== key) ref.current = { key, value };
  return ref.current.value;
}

function Stamp({ ts, replay }: { ts: number | null; replay: boolean }) {
  if (ts == null) return null;
  return (
    <span className={s.stamp}>
      <Duration seconds={tsToT(ts)} />
      {!replay && <TimeAgo ts={ts} className={s.stampAgo} />}
    </span>
  );
}

export function useAnnouncements(): { items: Lens['announcements']; hasAny: boolean } {
  const lens = useLens();
  const viewT = useViewT();
  const list = useStableBy(lens.announcements, lens.announcements.map((a) => `${a.ts}|${a.author}|${a.body.length}`).join(';'));
  return useMemo(() => ({ items: untilCursor(list, viewT), hasAny: list.length > 0 }), [list, viewT]);
}

export const Announcements = memo(function Announcements({ items, hasAny, lensOk }: { items: Lens['announcements']; hasAny: boolean; lensOk: boolean }) {
  const t = useT();
  const replay = useViewT() != null;
  if (items.length === 0) {
    const kind = hasAny ? 'emptyReplay' : lensOk ? 'empty' : 'emptyLens';
    return <EmptyState compact title={t(`coordination.announce.${kind}`)} hint={t(`coordination.announce.${kind}Hint`)} />;
  }
  return (
    <ol className={s.annList}>
      {items.map((a, i) => (
        <li key={`${a.ts}-${i}`} className={cx(s.ann, i === 0 && s.annLatest)}>
          <blockquote className={s.annBody}>{a.body}</blockquote>
          <footer className={s.annFoot}>
            {a.author ? <AgentChip id={a.author} size="sm" /> : <span className="muted">{t('coordination.announce.unknownAuthor')}</span>}
            <Stamp ts={a.ts} replay={replay} />
          </footer>
        </li>
      ))}
    </ol>
  );
});

export function useNotes(): { shown: Lens['notes']; total: number; hasAny: boolean } {
  const lens = useLens();
  const viewT = useViewT();
  const list = useStableBy(lens.notes, lens.notes.map((n) => `${n.ts}|${n.author}|${n.feature}|${n.body.length}`).join(';'));
  return useMemo(() => {
    const all = untilCursor(list, viewT);
    return { shown: all.slice(0, NOTES_SHOWN), total: all.length, hasAny: list.length > 0 };
  }, [list, viewT]);
}

export const Notes = memo(function Notes({ items, hasAny, lensOk }: { items: Lens['notes']; hasAny: boolean; lensOk: boolean }) {
  const t = useT();
  const replay = useViewT() != null;
  if (items.length === 0) {
    const kind = hasAny ? 'emptyReplay' : lensOk ? 'empty' : 'emptyLens';
    return <EmptyState compact title={t(`coordination.notes.${kind}`)} hint={t(`coordination.notes.${kind}Hint`)} />;
  }
  return (
    <ol className={s.noteList}>
      {items.map((n, i) => (
        <li key={`${n.ts}-${n.author}-${i}`} className={s.note}>
          <div className={s.noteHead}>
            {n.author && <AgentChip id={n.author} size="sm" />}
            {n.feature && <FeatureChip id={n.feature} size="sm" />}
            <Stamp ts={n.ts} replay={replay} />
          </div>
          <p className={s.noteBody}>{n.body}</p>
        </li>
      ))}
    </ol>
  );
});

// ---------------------------------------------------------------- assignments

type Assignment = Lens['assignments'][number];

interface AssignData {
  /** agent → feature → assignment */
  byAgent: Map<string, Map<string, Assignment>>;
  byFeature: Map<string, Assignment[]>;
  unassigned: Assignment[];
  /** Number of assignment rows, distinct agents, distinct features. */
  count: number;
  agents: number;
  features: number;
}

function indexAssignments(list: readonly Assignment[]): AssignData {
  const byAgent = new Map<string, Map<string, Assignment>>();
  const byFeature = new Map<string, Assignment[]>();
  const unassigned: Assignment[] = [];
  for (const a of list) {
    if (!a.feature) { unassigned.push(a); if (!byAgent.has(a.agent)) byAgent.set(a.agent, new Map()); continue; }
    let row = byAgent.get(a.agent);
    if (!row) byAgent.set(a.agent, (row = new Map()));
    row.set(a.feature, a);
    let col = byFeature.get(a.feature);
    if (!col) byFeature.set(a.feature, (col = []));
    col.push(a);
  }
  return { byAgent, byFeature, unassigned, count: list.length, agents: byAgent.size, features: byFeature.size };
}

function categories(features: readonly Feature[]): { name: string; features: Feature[] }[] {
  const out: { name: string; features: Feature[] }[] = [];
  const at = new Map<string, number>();
  for (const f of features) {
    let i = at.get(f.category);
    if (i === undefined) { i = out.length; at.set(f.category, i); out.push({ name: f.category, features: [] }); }
    out[i]!.features.push(f);
  }
  return out;
}

function assignTip(a: Assignment | undefined, focus: boolean, t: TFn): string | null {
  const parts: string[] = [];
  if (a?.role) parts.push(`${t('coordination.assign.tipRole')}: ${a.role}`);
  if (a?.note) parts.push(`${t('coordination.assign.tipNote')}: ${a.note}`);
  if (focus) parts.push(t('coordination.assign.tipFocus'));
  return parts.length ? parts.join(' · ') : null;
}

interface MatrixRowProps {
  id: string;
  row: Map<string, Assignment> | undefined;
  focus: string | null;
  activity: Activity;
  groups: { name: string; features: Feature[] }[];
  passed: ReadonlySet<string>;
  live: boolean;
}

/** One agent's row; memoised so the once-a-second agent patches re-render only the rows that actually changed. */
const MatrixRow = memo(function MatrixRow({ id, row, focus, activity, groups, passed, live }: MatrixRowProps) {
  const t = useT();
  return (
    <tr>
      <th className={s.mAgent}><AgentChip id={id} size="sm" dot={live} /></th>
      {groups.map((g) => g.features.map((f, i) => {
        const a = row?.get(f.id);
        const here = focus === f.id;
        const tip = a || here ? assignTip(a, here, t) : null;
        return (
          <td key={f.id} className={cx(i === 0 && s.mGroupStart, passed.has(f.id) && s.mPassedCol)} title={tip ? `${id} → ${f.id} · ${tip}` : undefined}>
            {(a || here) && (
              <span className={s.mCell}>
                {a && <i className={s.mAssigned} />}
                {here && <i className={s.mFocus} style={{ borderColor: activityVar(activity) }} />}
              </span>
            )}
          </td>
        );
      }))}
    </tr>
  );
});

function Matrix({ data }: { data: AssignData }) {
  const t = useT();
  const features = useFeatures();
  const agents = useAgents();
  const sample = useSample();
  const rows = useMemo(() => flowAgents(agents), [agents]);
  const groups = useMemo(() => categories(features), [features]);
  const cutoff = sample ? sample.t : null;
  const passedKey = features.filter((f) => f.passing && (cutoff == null || (f.passed_t ?? Infinity) <= cutoff)).map((f) => f.id).join(',');
  const passed = useMemo(() => new Set(passedKey ? passedKey.split(',') : []), [passedKey]);
  return (
    <div className={s.matrixWrap}>
      <table className={s.matrix}>
        <thead>
          <tr>
            <th className={s.mCorner} rowSpan={2} />
            {groups.map((g) => (
              <th key={g.name} colSpan={g.features.length} className={s.mCat}><span className="truncate">{g.name}</span></th>
            ))}
          </tr>
          <tr>
            {groups.map((g) => g.features.map((f, i) => (
              <th key={f.id} className={cx(s.mFeat, i === 0 && s.mGroupStart, passed.has(f.id) && s.mPassed)} title={f.title}>
                <button type="button" onClick={() => openDrawer('feature', f.id)}>{f.id.replace(/^F0*/, '') || f.id}</button>
              </th>
            )))}
          </tr>
        </thead>
        <tbody>
          {rows.map((agent) => (
            <MatrixRow
              key={agent.id} id={agent.id} row={data.byAgent.get(agent.id)} groups={groups} passed={passed} live={!sample}
              focus={sample ? sample.focusOf(agent.id) : agent.focus} activity={sample ? sample.activityOf(agent.id) : agent.activity}
            />
          ))}
        </tbody>
      </table>
      <ul className={s.mLegend}>
        <li><span className={s.mCell}><i className={s.mAssigned} /></span>{t('coordination.assign.legendAssigned')}</li>
        <li><span className={s.mCell}><i className={s.mFocus} /></span>{t('coordination.assign.legendFocus')}</li>
        <li><i className={s.mPassedSwatch} />{t('coordination.assign.legendPassed')}</li>
      </ul>
    </div>
  );
}

function AgentList({ items }: { items: Assignment[] }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, GROUP_CHIPS);
  return (
    <span className={s.gAgents}>
      {shown.map((a, i) => (
        <span key={`${a.agent}-${i}`} title={assignTip(a, false, t) ?? undefined}><AgentChip id={a.agent} size="sm" /></span>
      ))}
      {items.length > GROUP_CHIPS && (
        <button type="button" className={s.gMore} onClick={() => setAll((v) => !v)}>
          {all ? t('coordination.assign.less') : t('coordination.assign.more', { n: items.length - GROUP_CHIPS })}
        </button>
      )}
    </span>
  );
}

function Grouped({ data }: { data: AssignData }) {
  const t = useT();
  const features = useFeatures();
  const groups = useMemo(
    () => categories(features).map((g) => ({ name: g.name, features: g.features.filter((f) => data.byFeature.has(f.id)) })).filter((g) => g.features.length > 0),
    [features, data],
  );
  // Features the team assigned that are not (or no longer) on the checklist still deserve a row.
  const known = useMemo(() => new Set(features.map((f) => f.id)), [features]);
  const strays = [...data.byFeature.keys()].filter((id) => !known.has(id));
  return (
    <div className={s.groups}>
      {groups.map((g) => (
        <section key={g.name} className={s.group}>
          <h3 className={s.groupTitle}>{g.name}<span>{g.features.length}</span></h3>
          {g.features.map((f) => (
            <div key={f.id} className={s.gRow}>
              <FeatureChip id={f.id} size="sm" showTitle className={s.gFeature} />
              <AgentList items={data.byFeature.get(f.id) ?? []} />
            </div>
          ))}
        </section>
      ))}
      {(strays.length > 0 || data.unassigned.length > 0) && (
        <section className={s.group}>
          <h3 className={s.groupTitle}>{t('coordination.assign.unassigned')}<span>{data.unassigned.length + strays.length}</span></h3>
          {strays.map((id) => (
            <div key={id} className={s.gRow}>
              <FeatureChip id={id} size="sm" className={s.gFeature} />
              <AgentList items={data.byFeature.get(id) ?? []} />
            </div>
          ))}
          {data.unassigned.length > 0 && <div className={s.gRow}><AgentList items={data.unassigned} /></div>}
        </section>
      )}
    </div>
  );
}

export type AssignView = 'matrix' | 'grouped';

export interface AssignState {
  data: AssignData;
  view: AssignView;
  setView: (v: AssignView) => void;
  matrixOk: boolean;
}

/** Shared by the card header (tabs, counts) and the body. The matrix is the default only while it stays small. */
export function useAssignments(): AssignState {
  const lens = useLens();
  const agentCount = useRunStore((st) => st.agents.length);
  const featureCount = useRunStore((st) => st.features.length);
  const list = useStableBy(lens.assignments, lens.assignments.map((a) => `${a.agent}|${a.feature}|${a.role}|${a.note}`).join(';'));
  const data = useMemo(() => indexAssignments(list), [list]);
  const matrixOk = agentCount <= MATRIX_MAX_AGENTS && featureCount <= MATRIX_MAX_FEATURES && featureCount > 0;
  const [picked, setView] = useState<AssignView | null>(null);
  const view = picked === 'matrix' && !matrixOk ? 'grouped' : picked ?? (matrixOk ? 'matrix' : 'grouped');
  return { data, view, setView, matrixOk };
}

export function AssignTabs({ state }: { state: AssignState }) {
  const t = useT();
  return (
    <Tabs<AssignView>
      variant="segmented" value={state.view} onChange={state.setView}
      tabs={[{ id: 'matrix', label: t('coordination.assign.matrix'), disabled: !state.matrixOk }, { id: 'grouped', label: t('coordination.assign.grouped') }]}
    />
  );
}

export const Assignments = memo(function Assignments({ data, view, lensOk }: { data: AssignData; view: AssignView; lensOk: boolean }) {
  const t = useT();
  if (data.count === 0) {
    return lensOk
      ? <EmptyState title={t('coordination.assign.empty')} hint={t('coordination.assign.emptyHint')} />
      : <EmptyState title={t('coordination.assign.emptyLens')} hint={t('coordination.assign.emptyLensHint')} />;
  }
  return view === 'matrix' ? <Matrix data={data} /> : <Grouped data={data} />;
});
