import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { useT } from '../i18n';
import { cx } from '../lib/format';
import { Icon } from './Icon';
import s from './DataTable.module.css';

export interface Column<T> {
  /** Unique column id (also the default sort id). */
  key: string;
  header: ReactNode;
  /** Cell content. Default: String(row[key]). */
  render?: (row: T, index: number) => ReactNode;
  /** Makes the column sortable: the value to sort by. */
  sortValue?: (row: T) => number | string | null | undefined;
  align?: 'left' | 'right' | 'center';
  /** CSS width (px number or any CSS length). */
  width?: number | string;
  /** Mono tabular cells (numbers, ids). */
  mono?: boolean;
  /** Truncate overflowing text with an ellipsis (needs `width` or a flexible column). */
  truncate?: boolean;
}

export interface SortState { key: string; dir: 'asc' | 'desc' }

export interface DataTableProps<T> {
  columns: readonly Column<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string | number;
  onRowClick?: (row: T) => void;
  /** Highlight this row (e.g. the one open in the drawer). */
  selectedKey?: string | number | null;
  /** Initial sort; omit to keep the incoming order until a header is clicked. */
  initialSort?: SortState;
  /** Scroll the body inside this height; the header stays stuck. */
  maxHeight?: number | string;
  /** Shown instead of rows when the list is empty. */
  empty?: ReactNode;
  dense?: boolean;
  rowClassName?: (row: T) => string | undefined;
  className?: string;
}

function compare(a: number | string | null | undefined, b: number | string | null | undefined): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1; // nulls last in both directions (handled by caller for desc)
  if (b == null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

/** Sortable table with a sticky header. Sorting is client-side and stable; click a header to cycle asc → desc → off. */
export function DataTable<T>({ columns, rows, rowKey, onRowClick, selectedKey, initialSort, maxHeight, empty, dense, rowClassName, className }: DataTableProps<T>) {
  const t = useT();
  const [sort, setSort] = useState<SortState | null>(initialSort ?? null);
  const sorted = useMemo(() => {
    const col = sort && columns.find((c) => c.key === sort.key);
    if (!sort || !col?.sortValue) return rows;
    const get = col.sortValue;
    const sign = sort.dir === 'asc' ? 1 : -1;
    return rows
      .map((row, i) => ({ row, i, v: get(row) }))
      .sort((a, b) => {
        if (a.v == null || b.v == null) return compare(a.v, b.v) || a.i - b.i;
        return sign * compare(a.v, b.v) || a.i - b.i;
      })
      .map((x) => x.row);
  }, [rows, columns, sort]);

  const cycle = (key: string) =>
    setSort((cur) => (cur?.key !== key ? { key, dir: 'desc' } : cur.dir === 'desc' ? { key, dir: 'asc' } : null));

  const wrapStyle: CSSProperties | undefined = maxHeight != null ? { maxHeight } : undefined;
  return (
    <div className={cx(s.wrap, className)} style={wrapStyle}>
      <table className={cx(s.table, dense && s.dense)}>
        <thead>
          <tr>
            {columns.map((c) => {
              const active = sort?.key === c.key;
              return (
                <th
                  key={c.key} style={{ width: c.width, textAlign: c.align }} className={cx(c.sortValue && s.sortable, active && s.sorted)}
                  aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                  onClick={c.sortValue ? () => cycle(c.key) : undefined}
                  title={c.sortValue ? t(active && sort.dir === 'desc' ? 'common.table.sortAsc' : 'common.table.sortDesc') : undefined}
                >
                  <span className={s.th}>
                    {c.header}
                    {c.sortValue && <Icon name={active && sort.dir === 'asc' ? 'sortUp' : 'sortDown'} size={10} className={s.sortIcon} />}
                  </span>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sorted.map((row, i) => {
            const key = rowKey(row);
            return (
              <tr
                key={key} className={cx(onRowClick && s.clickable, selectedKey != null && key === selectedKey && s.selected, rowClassName?.(row))}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
                tabIndex={onRowClick ? 0 : undefined}
                onKeyDown={onRowClick ? (e) => { if (e.key === 'Enter') onRowClick(row); } : undefined}
              >
                {columns.map((c) => (
                  <td key={c.key} style={{ textAlign: c.align }} className={cx(c.mono && s.mono, c.truncate && s.truncate)}>
                    {c.render ? c.render(row, i) : String((row as Record<string, unknown>)[c.key] ?? '–')}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      {sorted.length === 0 && <div className={s.empty}>{empty ?? t('common.table.empty')}</div>}
    </div>
  );
}
