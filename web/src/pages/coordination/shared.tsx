// Small pieces shared by the panels of this page.
import { useMemo } from 'react';
import { NumberTween } from '../../components/NumberTween';
import { Pill } from '../../components/Pill';
import { useT } from '../../i18n';
import { fmtInt, fmtPct, fmtRunTime } from '../../lib/format';
import { tsToT, useRunStore, useTables } from '../../store/run';
import { useSample } from '../../store/timeline';
import { useViewT } from '../../store/view';
import s from './coordination.module.css';

/** "回放 T+01:23:45" marker — rendered only while the timeline cursor is not live. */
export function ReplayMark() {
  const t = useT();
  const viewT = useViewT();
  if (viewT == null) return null;
  return <Pill tone="warn" dot size="sm">{t('coordination.replay', { t: fmtRunTime(viewT) })}</Pill>;
}

/** Caption with the "simulated data" suffix on synthetic runs, so no figure passes for a real one. */
export function useCaption(): (text: string) => string {
  const t = useT();
  const sim = useRunStore((st) => st.run?.kind === 'simulation');
  return (text) => (sim ? `${text} · ${t('coordination.sim')}` : text);
}

export interface TableCounts {
  writesLead: number; writesHelpers: number; readsLead: number; readsHelpers: number;
  /** False in replay when the table had not been created at the cursor. */
  exists: boolean;
}

export interface TableCountsView {
  replay: boolean;
  byName: ReadonlyMap<string, TableCounts>;
  writes: number; reads: number; writesLead: number;
  /** Largest reads / writes total of a single table (bar scale). */
  max: number;
}

/**
 * Cumulative reads / writes per table at the timeline cursor: live values from the run store, or the (interpolated)
 * timeline sample while replaying. The flow readout and the table cards both use this, so their numbers agree.
 */
export function useTableCounts(): TableCountsView {
  const tables = useTables();
  const sample = useSample();
  return useMemo(() => {
    const byName = new Map<string, TableCounts>();
    let writes = 0, reads = 0, writesLead = 0, max = 0;
    for (const tb of tables) {
      let c: TableCounts;
      if (sample) {
        const i = sample.tables.names.indexOf(tb.name);
        const at = (row: number[]) => (i < 0 ? 0 : Math.round(row[i] ?? 0));
        c = {
          writesLead: at(sample.tables.writes_lead), writesHelpers: at(sample.tables.writes_helpers),
          readsLead: at(sample.tables.reads_lead), readsHelpers: at(sample.tables.reads_helpers), exists: true,
        };
        if (c.writesLead + c.writesHelpers + c.readsLead + c.readsHelpers === 0 && tb.created_at != null && tsToT(tb.created_at) > sample.t) c.exists = false;
      } else {
        c = { writesLead: tb.writes.lead, writesHelpers: tb.writes.helpers, readsLead: tb.reads.lead, readsHelpers: tb.reads.helpers, exists: true };
      }
      byName.set(tb.name, c);
      writes += c.writesLead + c.writesHelpers;
      reads += c.readsLead + c.readsHelpers;
      writesLead += c.writesLead;
      max = Math.max(max, c.writesLead + c.writesHelpers, c.readsLead + c.readsHelpers);
    }
    return { replay: sample != null, byName, writes, reads, writesLead, max };
  }, [tables, sample]);
}

/** Header readout of the flow card: 写 36,612 · 读 311,734 · 读写比 8.5 : 1 · lead 写入占比 12%. */
export function FlowReadout() {
  const t = useT();
  const { writes, reads, writesLead } = useTableCounts();
  return (
    <div className={s.readout}>
      <ReplayMark />
      <span className={s.readItem}><i className={s.w} />{t('coordination.flow.writes')}<b className={s.w}><NumberTween value={writes} format={fmtInt} /></b></span>
      <span className={s.readItem}><i className={s.r} />{t('coordination.flow.reads')}<b className={s.r}><NumberTween value={reads} format={fmtInt} /></b></span>
      <span className={s.readItem}>{t('coordination.flow.ratio')}<b>{writes > 0 ? `${(reads / writes).toFixed(1)} : 1` : '–'}</b></span>
      <span className={s.readItem}>{t('coordination.flow.leadShare')}<b>{writes > 0 ? fmtPct(writesLead / writes) : '–'}</b></span>
    </div>
  );
}
