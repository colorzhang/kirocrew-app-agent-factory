import { useEffect, useRef } from 'react';
import { fmtInt } from '../lib/format';

export interface NumberTweenProps {
  value: number | null | undefined;
  /** Number -> text. Default: thousands-separated integer. */
  format?: (n: number) => string;
  /** ms, default 400 */
  duration?: number;
  className?: string;
}

const reduceMotion = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Rolls from the previous value to the new one (400 ms ease-out). Writes textContent directly, so the tween itself
 * never re-renders React. The first value appears without animation.
 */
export function NumberTween({ value, format = fmtInt, duration = 400, className }: NumberTweenProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const shown = useRef<number | null>(null);
  const fmt = useRef(format);
  fmt.current = format;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (value == null || !Number.isFinite(value)) {
      shown.current = null;
      el.textContent = '–';
      return;
    }
    const from = shown.current;
    if (from == null || from === value || duration <= 0 || reduceMotion() || document.hidden) {
      shown.current = value;
      el.textContent = fmt.current(value);
      return;
    }
    const start = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const k = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - k, 3);
      const v = from + (value - from) * eased;
      shown.current = v;
      el.textContent = fmt.current(k === 1 ? value : v);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, duration]);

  // Re-format in place when only the formatter changed (language switch).
  useEffect(() => {
    if (ref.current && shown.current != null) ref.current.textContent = format(shown.current);
  }, [format]);

  return <span ref={ref} className={className} style={{ fontVariantNumeric: 'tabular-nums' }} />;
}
