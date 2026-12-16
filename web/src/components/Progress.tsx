import type { CSSProperties, ReactNode } from 'react';
import { clamp, cx } from '../lib/format';
import { toneVar } from './Pill';
import type { Tone } from './Stat';
import s from './Progress.module.css';

export interface ProgressBarProps {
  value: number | null | undefined;
  /** Default 1 (value is a ratio). */
  max?: number | null;
  tone?: Tone;
  /** Switch to warn / bad when the ratio passes these marks (budget, context window). */
  warnAt?: number;
  badAt?: number;
  /** px, default 6 */
  height?: number;
  /** Draw N discrete cells instead of a continuous bar (acceptance progress). */
  segments?: number;
  /** Stacked parts instead of a single value: [{value, color}], same unit as `max`. */
  parts?: { value: number; color: string; title?: string }[];
  className?: string;
  style?: CSSProperties;
  title?: string;
}

export function ProgressBar({ value, max = 1, tone = 'accent', warnAt, badAt, height = 6, segments, parts, className, style, title }: ProgressBarProps) {
  const m = max && max > 0 ? max : 1;
  const ratio = clamp((value ?? 0) / m, 0, 1);
  const color = badAt != null && ratio >= badAt ? 'var(--bad)' : warnAt != null && ratio >= warnAt ? 'var(--warn)' : toneVar(tone);
  if (segments && segments > 0) {
    const filled = Math.round(ratio * segments);
    return (
      <span className={cx(s.segments, className)} style={{ height, ...style }} title={title} role="progressbar" aria-valuenow={Math.round(ratio * 100)} aria-valuemin={0} aria-valuemax={100}>
        {Array.from({ length: segments }, (_, i) => <i key={i} style={i < filled ? { background: color } : undefined} />)}
      </span>
    );
  }
  return (
    <span className={cx(s.bar, className)} style={{ height, ...style }} title={title} role="progressbar" aria-valuenow={Math.round(ratio * 100)} aria-valuemin={0} aria-valuemax={100}>
      {parts
        ? parts.map((p, i) => <i key={i} title={p.title} style={{ width: `${clamp(p.value / m, 0, 1) * 100}%`, background: p.color }} />)
        : <i style={{ width: `${ratio * 100}%`, background: color }} />}
    </span>
  );
}

export interface RingProgressProps {
  value: number | null | undefined;
  max?: number | null;
  /** px, default 96 */
  size?: number;
  /** px, default 8 */
  stroke?: number;
  tone?: Tone;
  /** Centered content (a number, a label). */
  children?: ReactNode;
  className?: string;
}

export function RingProgress({ value, max = 1, size = 96, stroke = 8, tone = 'accent', children, className }: RingProgressProps) {
  const m = max && max > 0 ? max : 1;
  const ratio = clamp((value ?? 0) / m, 0, 1);
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  return (
    <span className={cx(s.ring, className)} style={{ width: size, height: size }} role="progressbar" aria-valuenow={Math.round(ratio * 100)} aria-valuemin={0} aria-valuemax={100}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--surface-2)" strokeWidth={stroke} />
        <circle
          className={s.arc} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={toneVar(tone)} strokeWidth={stroke}
          strokeDasharray={c} strokeDashoffset={c * (1 - ratio)} transform={`rotate(-90 ${size / 2} ${size / 2})`}
          strokeLinecap={ratio > 0 && ratio < 1 ? 'butt' : undefined}
        />
      </svg>
      {children != null && <span className={s.center}>{children}</span>}
    </span>
  );
}
