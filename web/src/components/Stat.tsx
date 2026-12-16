import type { ReactNode } from 'react';
import { cx, fmtInt } from '../lib/format';
import { NumberTween } from './NumberTween';
import s from './Stat.module.css';

export type Tone = 'ink' | 'accent' | 'accent2' | 'ok' | 'warn' | 'bad' | 'violet' | 'blue' | 'pink' | 'muted';

export interface StatProps {
  /** Mono uppercase label above the number. */
  label: ReactNode;
  /** A number tweens; a string / node is shown as is. */
  value: number | string | null | undefined | ReactNode;
  format?: (n: number) => string;
  /** Rendered right after the number in a smaller size, e.g. "/ 60". */
  suffix?: ReactNode;
  /** Secondary line under the number. */
  sub?: ReactNode;
  /** Change indicator; `goodWhen` picks the color (default: up is good). */
  delta?: { value: number; format?: (n: number) => string; goodWhen?: 'up' | 'down' | 'none'; label?: ReactNode };
  /** md = 28px, lg = 40px, xl = 56px */
  size?: 'sm' | 'md' | 'lg' | 'xl';
  tone?: Tone;
  align?: 'left' | 'right';
  className?: string;
}

/** Label + big tabular number (tweened) + optional sub line and delta. */
export function Stat({ label, value, format = fmtInt, suffix, sub, delta, size = 'md', tone = 'ink', align = 'left', className }: StatProps) {
  const d = delta && Number.isFinite(delta.value) ? delta : null;
  const good = d ? (d.goodWhen === 'none' || d.value === 0 ? 'flat' : (d.value > 0) === ((d.goodWhen ?? 'up') === 'up') ? 'good' : 'poor') : 'flat';
  return (
    <div className={cx(s.stat, s[size], s[`tone_${tone}`], align === 'right' && s.right, className)}>
      <div className={s.label}>{label}</div>
      <div className={s.valueRow}>
        <span className={s.value}>
          {typeof value === 'number' ? <NumberTween value={value} format={format} /> : value ?? '–'}
        </span>
        {suffix != null && <span className={s.suffix}>{suffix}</span>}
        {d && (
          <span className={cx(s.delta, s[good])}>
            {d.value > 0 ? '▲' : d.value < 0 ? '▼' : '•'} {(d.format ?? fmtInt)(Math.abs(d.value))}{d.label != null && <> {d.label}</>}
          </span>
        )}
      </div>
      {sub != null && <div className={s.sub}>{sub}</div>}
    </div>
  );
}
