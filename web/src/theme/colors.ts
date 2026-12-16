// Resolved CSS-variable colors for canvases and charts. Values are cached and refreshed when the theme changes.
import type { Activity } from '../api/types';
import { useTheme } from '../store/view';

export interface ThemeColors {
  bg: string; bg2: string; surface: string; surface2: string; line: string; line2: string;
  ink: string; ink2: string; muted: string; faint: string;
  accent: string; accent2: string; ok: string; warn: string; bad: string; violet: string; blue: string; pink: string;
  onAccent: string; grid: string; shadow: string;
  dbWrite: string; dbRead: string;
  /** Activity -> color (the --act-* tokens). */
  act: Record<Activity, string>;
  sans: string; serif: string; mono: string;
  /** Raw lookup for any other custom property, e.g. v('--r'). */
  v(name: string): string;
}

export const ACTIVITIES: readonly Activity[] = ['think', 'edit', 'shell', 'build', 'git', 'sql', 'idle', 'wait', 'blocked', 'handoff', 'off'];

let cache: ThemeColors | null = null;

function build(): ThemeColors {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string) => cs.getPropertyValue(name).trim();
  const act = {} as Record<Activity, string>;
  for (const a of ACTIVITIES) act[a] = v(`--act-${a}`);
  return {
    bg: v('--bg'), bg2: v('--bg-2'), surface: v('--surface'), surface2: v('--surface-2'), line: v('--line'), line2: v('--line-2'),
    ink: v('--ink'), ink2: v('--ink-2'), muted: v('--muted'), faint: v('--faint'),
    accent: v('--accent'), accent2: v('--accent-2'), ok: v('--ok'), warn: v('--warn'), bad: v('--bad'),
    violet: v('--violet'), blue: v('--blue'), pink: v('--pink'),
    onAccent: v('--on-accent'), grid: v('--grid'), shadow: v('--shadow'),
    dbWrite: v('--db-write'), dbRead: v('--db-read'),
    act,
    sans: v('--sans'), serif: v('--serif'), mono: v('--mono'),
    v,
  };
}

let cacheTheme: string | undefined;

/** Current theme's colors. Cheap to call every frame: the object is rebuilt only after a theme switch. */
export function themeColors(): ThemeColors {
  const theme = document.documentElement.dataset.theme;
  if (!cache || cacheTheme !== theme) {
    cache = build();
    cacheTheme = theme;
  }
  return cache;
}

/** React flavour: re-renders the component on theme change. */
export function useThemeColors(): ThemeColors {
  useTheme();
  return themeColors();
}

/** "#rrggbb" / "#rgb" -> "rgba(r,g,b,a)". Other color syntaxes fall back to color-mix. */
export function withAlpha(color: string, alpha: number): string {
  let hex = color.trim();
  if (hex.startsWith('#')) {
    if (hex.length === 4) hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
    if (hex.length === 7) {
      const n = parseInt(hex.slice(1), 16);
      return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
    }
  }
  return `color-mix(in srgb, ${color} ${Math.round(alpha * 100)}%, transparent)`;
}

/** Linear blend of two "#rrggbb" colors, t in [0,1]. */
export function mixColor(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  const ch = (shift: number) => Math.round(((pa >> shift) & 255) + (((pb >> shift) & 255) - ((pa >> shift) & 255)) * t);
  return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
}
