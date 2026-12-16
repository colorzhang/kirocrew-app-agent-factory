import type { ReactNode } from 'react';
import { cx } from '../lib/format';
import s from './Page.module.css';

export interface PageProps {
  /** Chapter number in front of the title ("01" … "08"; matches the nav rail order). */
  num?: string;
  title: ReactNode;
  /** One muted line after the title. */
  sub?: ReactNode;
  /** Right side of the page header. */
  actions?: ReactNode;
  /** Rendered between the header and the grid (banners such as "observer has not read the schema yet"). */
  banner?: ReactNode;
  /** Lay children out on the 12-column grid (default). `false` = plain block, e.g. a single full-bleed canvas. */
  grid?: boolean;
  className?: string;
  children?: ReactNode;
}

/** Page frame: serif title with an outlined chapter number, then a 12-column grid (Card `span` props place the cards). */
export function Page({ num, title, sub, actions, banner, grid = true, className, children }: PageProps) {
  return (
    <div className={cx(s.page, className)}>
      <header className={s.header}>
        <h1 className={s.title}>
          {num && <span className={s.num}>{num}</span>}
          {title}
        </h1>
        {sub != null && <p className={s.sub}>{sub}</p>}
        {actions != null && <div className={s.actions}>{actions}</div>}
      </header>
      {banner}
      <div className={grid ? s.grid : s.block}>{children}</div>
    </div>
  );
}
