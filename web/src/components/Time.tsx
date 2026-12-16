import { useEffect, useState } from 'react';
import { useT } from '../i18n';
import { fmtDateTime, fmtHms, fmtSpan } from '../lib/format';
import { serverNow } from '../store/run';

export interface TimeAgoProps {
  /** Epoch ms (server clock). */
  ts: number | null | undefined;
  className?: string;
}

/** "3 分钟前" — relative to the server clock, refreshed on its own; the absolute time is in the tooltip. */
export function TimeAgo({ ts, className }: TimeAgoProps) {
  const t = useT();
  const [, tick] = useState(0);
  const age = ts == null ? null : Math.max(0, serverNow() - ts);
  const every = age == null ? 0 : age < 60_000 ? 1000 : age < 3_600_000 ? 15_000 : 60_000;
  useEffect(() => {
    if (!every) return;
    const id = window.setInterval(() => tick((n) => n + 1), every);
    return () => clearInterval(id);
  }, [every]);
  if (ts == null || age == null) return <span className={className}>–</span>;
  const sec = Math.floor(age / 1000);
  const text = sec < 5 ? t('common.time.justNow')
    : sec < 60 ? t('common.time.secondsAgo', { n: sec })
    : sec < 3600 ? t('common.time.minutesAgo', { n: Math.floor(sec / 60) })
    : sec < 86400 ? t('common.time.hoursAgo', { n: Math.floor(sec / 3600) })
    : t('common.time.daysAgo', { n: Math.floor(sec / 86400) });
  return <time className={className} dateTime={new Date(ts).toISOString()} title={fmtDateTime(ts)}>{text}</time>;
}

export interface DurationProps {
  /** Run time in seconds … */
  seconds?: number | null;
  /** … or in ms (one of the two). */
  ms?: number | null;
  /** clock = "T+02:14:36" (run time, default) · plain = "02:14:36" · span = "2h 14m" (lengths). */
  format?: 'clock' | 'plain' | 'span';
  className?: string;
}

/** Formats run time. Purely presentational: pass it a ticking value (useLiveT) for a live clock. */
export function Duration({ seconds, ms, format = 'clock', className }: DurationProps) {
  const sec = seconds ?? (ms == null ? null : ms / 1000);
  const text = sec == null ? '–' : format === 'span' ? fmtSpan(sec * 1000) : `${format === 'clock' ? 'T+' : ''}${fmtHms(sec)}`;
  return <span className={className} style={{ fontFamily: 'var(--mono)', fontVariantNumeric: 'tabular-nums' }}>{text}</span>;
}
