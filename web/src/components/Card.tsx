import type { CSSProperties, ReactNode } from 'react';
import { cx } from '../lib/format';
import s from './Card.module.css';

export interface CardProps {
  /** Card heading (serif). Omit for a bare surface. */
  title?: ReactNode;
  /** Outlined chapter number shown before the title, e.g. "01" or "3.2". */
  num?: string;
  /** Small mono uppercase line above the title. */
  eyebrow?: ReactNode;
  /** Right side of the header: buttons, tabs, totals. */
  actions?: ReactNode;
  /** Figure caption under the body: one 12px grey line stating data source and caveats (DASHBOARD.md §1.1). */
  caption?: ReactNode;
  /** Columns to span inside a `Page` 12-column grid (1–12). */
  span?: number;
  /** Rows to span in the page grid. */
  rowSpan?: number;
  /** Remove body padding (canvases, tables that should touch the border). */
  flush?: boolean;
  /** Stretch the body to fill the card's height (when the grid row is taller than the content). */
  fill?: boolean;
  className?: string;
  bodyClassName?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

export function Card({ title, num, eyebrow, actions, caption, span, rowSpan, flush, fill, className, bodyClassName, style, children }: CardProps) {
  const grid: CSSProperties = {};
  if (span) grid.gridColumn = `span ${span}`;
  if (rowSpan) grid.gridRow = `span ${rowSpan}`;
  const hasHeader = title != null || eyebrow != null || actions != null;
  return (
    <section className={cx(s.card, fill && s.fill, className)} style={{ ...grid, ...style }}>
      {hasHeader && (
        <header className={s.header}>
          <div className={s.heading}>
            {eyebrow != null && <div className={s.eyebrow}>{eyebrow}</div>}
            {title != null && (
              <h2 className={s.title}>
                {num && <span className={s.num}>{num}</span>}
                <span className="truncate">{title}</span>
              </h2>
            )}
          </div>
          {actions != null && <div className={s.actions}>{actions}</div>}
        </header>
      )}
      <div className={cx(s.body, flush && s.flush, bodyClassName)}>{children}</div>
      {caption != null && <footer className={s.caption}>{caption}</footer>}
    </section>
  );
}
