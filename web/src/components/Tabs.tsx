import type { ReactNode } from 'react';
import { cx } from '../lib/format';
import s from './Tabs.module.css';

export interface TabItem<K extends string = string> {
  id: K;
  label: ReactNode;
  /** Small count after the label. */
  badge?: ReactNode;
  disabled?: boolean;
}

export interface TabsProps<K extends string = string> {
  tabs: readonly TabItem<K>[];
  value: K;
  onChange: (id: K) => void;
  /** underline = section tabs (drawer); segmented = compact filter switch (card actions). */
  variant?: 'underline' | 'segmented';
  className?: string;
  'aria-label'?: string;
}

export function Tabs<K extends string = string>({ tabs, value, onChange, variant = 'underline', className, ...aria }: TabsProps<K>) {
  return (
    <div role="tablist" className={cx(s.tabs, s[variant], className)} aria-label={aria['aria-label']}>
      {tabs.map((tab) => (
        <button
          key={tab.id} type="button" role="tab" aria-selected={tab.id === value} disabled={tab.disabled}
          className={cx(s.tab, tab.id === value && s.active)} onClick={() => onChange(tab.id)}
        >
          {tab.label}
          {tab.badge != null && <span className={s.badge}>{tab.badge}</span>}
        </button>
      ))}
    </div>
  );
}
