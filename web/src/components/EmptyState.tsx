import type { ReactNode } from 'react';
import { cx } from '../lib/format';
import { Icon, type IconName } from './Icon';
import s from './EmptyState.module.css';

export interface EmptyStateProps {
  /** One short sentence saying what is missing. */
  title: ReactNode;
  /** Why it is empty / when it will fill. */
  hint?: ReactNode;
  icon?: IconName;
  /** Button or link under the text. */
  action?: ReactNode;
  /** loading = spinner instead of the icon; error = red tint. */
  kind?: 'empty' | 'loading' | 'error';
  /** Less padding, for small cards. */
  compact?: boolean;
  className?: string;
}

/** Meaningful placeholder for "no data (yet)", loading and error states — never leave a card blank. */
export function EmptyState({ title, hint, icon, action, kind = 'empty', compact, className }: EmptyStateProps) {
  return (
    <div className={cx(s.empty, compact && s.compact, kind === 'error' && s.error, className)} role={kind === 'error' ? 'alert' : 'status'}>
      {kind === 'loading' ? <Spinner size={compact ? 16 : 22} /> : <Icon name={icon ?? (kind === 'error' ? 'alert' : 'clock')} size={compact ? 18 : 26} className={s.icon} />}
      <div className={s.title}>{title}</div>
      {hint != null && <div className={s.hint}>{hint}</div>}
      {action != null && <div className={s.action}>{action}</div>}
    </div>
  );
}

export function Spinner({ size = 16, className }: { size?: number; className?: string }) {
  return <i className={cx(s.spinner, className)} style={{ width: size, height: size }} aria-hidden />;
}
