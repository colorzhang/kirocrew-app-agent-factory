// Number / time formatting shared by every page. All functions are pure and locale-independent unless noted.

const intFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/** 12,345 */
export function fmtInt(n: number | null | undefined): string {
  return n == null || !Number.isFinite(n) ? '–' : intFmt.format(Math.round(n));
}

/** 950 · 12.3k · 4.56M · 1.2B — for counters that would otherwise overflow a tile. */
export function fmtCompact(n: number | null | undefined, digits = 1): string {
  if (n == null || !Number.isFinite(n)) return '–';
  const a = Math.abs(n);
  if (a < 10_000) return intFmt.format(Math.round(n));
  if (a < 1e6) return `${(n / 1e3).toFixed(digits)}k`;
  if (a < 1e9) return `${(n / 1e6).toFixed(a < 1e7 ? 2 : digits)}M`;
  return `${(n / 1e9).toFixed(2)}B`;
}

/** $0.42 · $12.30 · $132 · $2,000 */
export function fmtUsd(n: number | null | undefined, opts: { cents?: boolean } = {}): string {
  if (n == null || !Number.isFinite(n)) return '–';
  const cents = opts.cents ?? Math.abs(n) < 100;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 })}`;
}

/** Kiro credits: 0.42 · 12.5 · 950 · 12.3k */
export function fmtCredits(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '–';
  return Math.abs(n) < 100 ? String(+n.toFixed(2)) : fmtCompact(n);
}

/** What one Kiro credit counts as: $0.04 · $0.0125 (up to four decimals, at least two). */
export function fmtCreditRate(usd: number | null | undefined): string {
  if (usd == null || !Number.isFinite(usd)) return '–';
  return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

/** 0.384 -> 38% (digits = 0) */
export function fmtPct(ratio: number | null | undefined, digits = 0): string {
  return ratio == null || !Number.isFinite(ratio) ? '–' : `${(ratio * 100).toFixed(digits)}%`;
}

const pad = (n: number) => (n < 10 ? `0${n}` : String(n));

/** Seconds of run time -> "02:14:36" (hours keep growing past 99). */
export function fmtHms(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '--:--:--';
  const s = Math.max(0, Math.floor(seconds));
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** Seconds of run time -> "T+02:14:36". */
export function fmtRunTime(seconds: number | null | undefined): string {
  return `T+${fmtHms(seconds)}`;
}

/** A wall-clock span in ms as a stopwatch: "0:42" · "17:42" · "1:02:03" (for timers that tick every second). */
export function fmtTimer(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '–';
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** Hours for display, at most one decimal: "24" · "7.3". The time cap of a multi-round run is a sum with a long fraction. */
export function fmtHours(hours: number | null | undefined): string {
  return hours == null || !Number.isFinite(hours) ? '–' : String(+hours.toFixed(1));
}

/** A span in ms -> "850ms" · "12.4s" · "3m 05s" · "2h 14m" · "3d 4h". */
export function fmtSpan(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '–';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${pad(Math.floor(s % 60))}s`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

/** Epoch ms -> local "14:03:27". */
export function fmtClock(ts: number | null | undefined): string {
  if (ts == null) return '–';
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Epoch ms -> local "11-13 14:03". */
export function fmtDateTime(ts: number | null | undefined): string {
  if (ts == null) return '–';
  const d = new Date(ts);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 1536 -> "1.5 KB" */
export function fmtBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '–';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 || v >= 100 ? 0 : 1)} ${units[i]}`;
}

/** "global.anthropic.claude-sonnet-5-5" -> "claude-sonnet-5-5" */
export function shortModel(model: string | null | undefined): string {
  if (!model) return '–';
  const i = model.indexOf('claude');
  return i > 0 ? model.slice(i) : model;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Join class names, skipping falsy entries. */
export function cx(...parts: (string | false | null | undefined)[]): string {
  let out = '';
  for (const p of parts) if (p) out = out ? `${out} ${p}` : p;
  return out;
}
