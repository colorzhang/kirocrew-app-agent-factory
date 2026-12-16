// Table cards (DASHBOARD.md §3.3.2): one per table the team created — what the observer thinks it is for, who reads
// and writes it, and a peek at its newest rows.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, errorMessage, type TableRows } from '../../api/client';
import type { TableStat } from '../../api/types';
import { AgentChip } from '../../components/Chips';
import { DataTable, type Column } from '../../components/DataTable';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { Pill } from '../../components/Pill';
import type { Tone } from '../../components/Stat';
import { Duration, TimeAgo } from '../../components/Time';
import { Tooltip } from '../../components/Tooltip';
import { useT } from '../../i18n';
import { cx, fmtDateTime, fmtInt, fmtPct } from '../../lib/format';
import { tsToT, useRunId, useTables } from '../../store/run';
import { useViewT } from '../../store/view';
import { useTableCounts, type TableCounts } from './shared';
import s from './coordination.module.css';

const PEEK_ROWS = 20;
const MAX_COLUMN_CHIPS = 9;

const SEMANTIC_TONE: Record<NonNullable<TableStat['semantic']>, Tone> = {
  announce: 'accent', assign: 'blue', notes: 'violet', subtasks: 'accent2', landed: 'ok', other: 'muted',
};

type PeekState =
  | { status: 'loading'; data: TableRows | null }
  | { status: 'ok'; data: TableRows }
  | { status: 'error'; data: TableRows | null; error: string };

function cellText(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function Cell({ value, column }: { value: unknown; column: string }) {
  if (value == null) return <span className={s.nil}>null</span>;
  if (typeof value === 'boolean') return <span className={value ? s.yes : s.no}>{String(value)}</span>;
  // Epoch-millisecond columns read better as a clock; the raw value stays in the tooltip.
  if (typeof value === 'number' && value > 1e11 && /(_at|_ts|time|date)$/i.test(column)) {
    return <span title={String(value)}>{fmtDateTime(value)}:{String(new Date(value).getSeconds()).padStart(2, '0')}</span>;
  }
  const text = cellText(value);
  return <span title={text.length > 40 ? text : undefined}>{text}</span>;
}

function Peek({ runId, name }: { runId: string; name: string }) {
  const t = useT();
  const [state, setState] = useState<PeekState>({ status: 'loading', data: null });
  const ctl = useRef<AbortController | null>(null);

  const load = useCallback(() => {
    ctl.current?.abort();
    const c = (ctl.current = new AbortController());
    setState((prev) => ({ status: 'loading', data: prev.data }));
    api.table(runId, name, PEEK_ROWS, c.signal).then(
      (data) => { if (!c.signal.aborted) setState({ status: 'ok', data }); },
      (e: unknown) => { if (!c.signal.aborted) setState((prev) => ({ status: 'error', data: prev.data, error: errorMessage(e) })); },
    );
  }, [runId, name]);

  useEffect(() => {
    load();
    return () => ctl.current?.abort();
  }, [load]);

  const data = state.data;
  const columns = useMemo<Column<unknown[]>[]>(() => (data?.columns ?? []).map((col, i) => ({
    key: String(i),
    header: col,
    mono: true,
    truncate: true,
    render: (row) => <Cell value={row[i]} column={col} />,
    sortValue: (row) => {
      const v = row[i];
      return typeof v === 'number' || typeof v === 'string' ? v : v == null ? null : cellText(v);
    },
  })), [data?.columns]);
  const index = useMemo(() => new Map((data?.rows ?? []).map((row, i) => [row, i])), [data?.rows]);

  return (
    <div className={s.peek}>
      <div className={s.peekBar}>
        <span className="label">
          {data ? t('coordination.tables.showing', { n: fmtInt(data.rows.length), total: fmtInt(data.total) }) : t('coordination.tables.loading', { n: PEEK_ROWS })}
        </span>
        <span className={s.peekNote}>{t('coordination.tables.readOnly')}</span>
        <button type="button" className="af-btn af-btn--ghost af-btn--sm" onClick={load} disabled={state.status === 'loading'}>
          {state.status === 'loading' ? t('common.actions.loading') : t('coordination.tables.refresh')}
        </button>
      </div>
      {state.status === 'error' && (
        <EmptyState
          compact kind="error" title={t('coordination.tables.loadFailed')} hint={state.error}
          action={<button type="button" className="af-btn af-btn--sm" onClick={load}>{t('coordination.tables.retry')}</button>}
        />
      )}
      {state.status !== 'error' && !data && <EmptyState compact kind="loading" title={t('coordination.tables.loading', { n: PEEK_ROWS })} />}
      {state.status !== 'error' && data && (data.rows.length === 0
        ? <EmptyState compact title={t('coordination.tables.emptyRows')} hint={t('coordination.tables.emptyRowsHint')} />
        : <DataTable dense columns={columns} rows={data.rows} rowKey={(row) => index.get(row) ?? 0} maxHeight={320} className={s.peekTable} />)}
    </div>
  );
}

function SplitBar({ label, lead, helpers, max, kind }: { label: string; lead: number; helpers: number; max: number; kind: 'w' | 'r' }) {
  const t = useT();
  const total = lead + helpers;
  // Square-root scale: reads outnumber writes by an order of magnitude and a linear bar would hide the writes.
  const width = max > 0 && total > 0 ? Math.max(2, Math.sqrt(total / max) * 100) : 0;
  const leadPct = total > 0 ? (lead / total) * 100 : 0;
  return (
    <div className={cx(s.split, s[kind])}>
      <span className={s.splitLabel}>{label}</span>
      <b className={s.splitTotal}>{fmtInt(total)}</b>
      <span className={s.splitParts}>
        <span><i className={s.swLead} />{t('coordination.tables.lead')} <b>{fmtInt(lead)}</b></span>
        <span><i className={s.swHelpers} />{t('coordination.tables.helpers')} <b>{fmtInt(helpers)}</b></span>
      </span>
      <Tooltip content={total > 0 ? `${t('coordination.tables.lead')} ${fmtPct(lead / total)} · ${t('coordination.tables.helpers')} ${fmtPct(helpers / total)}` : null}>
        <span className={s.splitTrack}>
          <span className={s.splitFill} style={{ width: `${width}%` }}>
            <i className={s.splitLead} style={{ width: `${leadPct}%` }} />
            <i className={s.splitHelpers} style={{ width: `${100 - leadPct}%` }} />
          </span>
        </span>
      </Tooltip>
    </div>
  );
}

/**
 * Column names for a table the observer has not described yet: one row from the table endpoint is enough to learn
 * them. Types stay unknown; a failed request just leaves the "no column info" note.
 */
function usePeekedColumns(runId: string | null, table: TableStat): string[] | null {
  const need = runId != null && table.columns.length === 0;
  const hasRows = (table.rows ?? 0) > 0; // an empty table may answer without columns: ask again once it has rows
  const [names, setNames] = useState<string[] | null>(null);
  useEffect(() => {
    if (!need || runId == null) return;
    const ctl = new AbortController();
    api.table(runId, table.name, 1, ctl.signal).then((d) => setNames(d.columns), () => setNames(null));
    return () => ctl.abort();
  }, [need, runId, table.name, hasRows]);
  return need ? names : null;
}

function TableCard({ table, counts, max, cutoff, runId }: { table: TableStat; counts: TableCounts | undefined; max: number; cutoff: number | null; runId: string | null }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const lastWriteT = table.last_write_at == null ? null : tsToT(table.last_write_at);
  const peeked = usePeekedColumns(runId, table);
  const cols: { name: string; type: string }[] = table.columns.length > 0 ? table.columns : (peeked ?? []).map((name) => ({ name, type: '' }));
  const semantic = table.semantic ?? 'unknown';
  const c = counts ?? { writesLead: 0, writesHelpers: 0, readsLead: 0, readsHelpers: 0, exists: true };
  return (
    <article className={cx(s.tcard, open && s.tcardOpen, !c.exists && s.tcardDim)}>
      <header className={s.tcardHead}>
        <h3 className={s.tcardName}>{table.name}</h3>
        <Pill size="sm" tone={table.semantic ? SEMANTIC_TONE[table.semantic] : 'muted'}>{t(`coordination.tables.semantic.${semantic}`)}</Pill>
        <span className={s.tcardRows}>
          <b>{table.rows == null ? '–' : fmtInt(table.rows)}</b> {t('coordination.tables.rows')}
        </span>
      </header>
      <p className={cx(s.tcardPurpose, !table.purpose && s.tcardPurposeNone)}>
        {!c.exists ? t('coordination.tables.notYet') : table.purpose ?? t('coordination.tables.purposeNone')}
      </p>
      <div className={s.tcardCols}>
        <span className="label">{t('coordination.tables.columns')}</span>
        {cols.length === 0 && <span className={s.colNone}>{t('coordination.tables.columnsNone')}</span>}
        {cols.slice(0, MAX_COLUMN_CHIPS).map((col) => (
          <span key={col.name} className={s.col} title={`${col.name} ${col.type}`.trim()}>{col.name}{col.type && <i>{col.type}</i>}</span>
        ))}
        {cols.length > MAX_COLUMN_CHIPS && (
          <Tooltip content={cols.slice(MAX_COLUMN_CHIPS).map((col) => `${col.name} ${col.type}`.trim()).join(' · ')}>
            <span className={s.col}>{t('coordination.tables.columnsMore', { n: cols.length - MAX_COLUMN_CHIPS })}</span>
          </Tooltip>
        )}
      </div>
      <SplitBar kind="w" label={t('coordination.tables.writes')} lead={c.writesLead} helpers={c.writesHelpers} max={max} />
      <SplitBar kind="r" label={t('coordination.tables.reads')} lead={c.readsLead} helpers={c.readsHelpers} max={max} />
      <footer className={s.tcardFoot}>
        <div className={s.metas}>
          <span className={s.meta}>
            <span className="label">{t('coordination.tables.createdBy')}</span>
            {table.created_by ? <AgentChip id={table.created_by} size="sm" dot={false} /> : <span className="muted">{t('coordination.tables.unknown')}</span>}
            {table.created_at != null && <Duration seconds={tsToT(table.created_at)} className={s.metaTime} />}
          </span>
          <span className={s.meta}>
            <span className="label">{t('coordination.tables.lastWrite')}</span>
            {lastWriteT == null
              ? <span className="muted">{t('coordination.tables.never')}</span>
              : cutoff == null ? <TimeAgo ts={table.last_write_at} className={s.metaTime} />
              // Only the latest write is recorded: in replay it is shown when it is not later than the cursor.
              : lastWriteT <= cutoff ? <Duration seconds={lastWriteT} className={s.metaTime} /> : <span className="muted" title={t('coordination.tables.lastWriteLater')}>–</span>}
          </span>
        </div>
        <button type="button" className={cx('af-btn af-btn--sm', s.peekBtn)} onClick={() => setOpen((v) => !v)} aria-expanded={open} disabled={!runId}>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
          {open ? t('coordination.tables.hide') : t('coordination.tables.peek')}
        </button>
      </footer>
      {open && runId && <Peek runId={runId} name={table.name} />}
    </article>
  );
}

export function TableCards() {
  const t = useT();
  const tables = useTables();
  const runId = useRunId();
  const { byName, max } = useTableCounts();
  const cutoff = useViewT();
  if (tables.length === 0) return <EmptyState title={t('coordination.tables.empty')} hint={t('coordination.tables.emptyHint')} />;
  return (
    <div className={s.tgrid}>
      {tables.map((tb) => <TableCard key={tb.name} table={tb} counts={byName.get(tb.name)} max={max} cutoff={cutoff} runId={runId} />)}
    </div>
  );
}
