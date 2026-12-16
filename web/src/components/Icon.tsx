import type { CSSProperties } from 'react';

// 16px stroke icons drawn on a 16×16 grid. currentColor everywhere so they follow text color.
const PATHS = {
  overview: 'M2 2.5h5v5H2zM9 2.5h5v3H9zM9 7.5h5v6H9zM2 9.5h5v4H2z',
  swarm: 'M8 8m-1.6 0a1.6 1.6 0 1 0 3.2 0a1.6 1.6 0 1 0-3.2 0M3 4m-1.2 0a1.2 1.2 0 1 0 2.4 0a1.2 1.2 0 1 0-2.4 0M13 4m-1.2 0a1.2 1.2 0 1 0 2.4 0a1.2 1.2 0 1 0-2.4 0M3 12m-1.2 0a1.2 1.2 0 1 0 2.4 0a1.2 1.2 0 1 0-2.4 0M13 12m-1.2 0a1.2 1.2 0 1 0 2.4 0a1.2 1.2 0 1 0-2.4 0M4 4.8l2.7 2.1M12 4.8L9.3 6.9M4 11.2l2.7-2.1M12 11.2L9.3 9.1',
  coordination: 'M2 3.5h12v3H2zM2 9.5h12v3H2zM5 6.5v3M11 6.5v3M8 6.5v3',
  git: 'M4 3m-1.5 0a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M4 13m-1.5 0a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M12 6m-1.5 0a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M4 4.5v7M12 7.5c0 2.5-3 2.5-8 4',
  sandboxes: 'M8 1.8l5.5 3v6.4L8 14.2l-5.5-3V4.8zM2.5 4.8L8 8l5.5-3.2M8 8v6.2',
  safety: 'M8 1.8l5 1.8v4.2c0 3-2.1 5.2-5 6.4-2.9-1.2-5-3.4-5-6.4V3.6zM5.6 8l1.7 1.7 3.1-3.4',
  economics: 'M2 13.5h12M3.5 11V7.5M6.5 11V4.5M9.5 11V8.5M12.5 11V2.5',
  spec: 'M3.5 1.8h6l3 3v9.4h-9zM9.5 1.8v3h3M5.5 8h5M5.5 10.5h5M5.5 5.5h2',
  iterations: 'M13.2 8a5.2 5.2 0 1 1-1.5-3.7M13.3 1.9v3.5H9.8M8 5.7v2.5l1.7 1',
  runs: 'M2 3.5h12M2 8h12M2 12.5h12',
  play: 'M4.5 2.8v10.4l8.5-5.2z',
  pause: 'M4.5 3v10M11.5 3v10',
  live: 'M8 8m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0M3.8 3.8a6 6 0 0 0 0 8.4M12.2 3.8a6 6 0 0 1 0 8.4',
  sun: 'M8 8m-2.6 0a2.6 2.6 0 1 0 5.2 0a2.6 2.6 0 1 0-5.2 0M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1',
  moon: 'M13.2 9.6A5.6 5.6 0 0 1 6.4 2.8a5.6 5.6 0 1 0 6.8 6.8z',
  chevronDown: 'M4 6l4 4 4-4',
  chevronRight: 'M6 4l4 4-4 4',
  close: 'M3.5 3.5l9 9M12.5 3.5l-9 9',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  alert: 'M8 2l6.2 11H1.8zM8 6.5v3M8 11.6h.01',
  check: 'M3 8.5l3.2 3.2L13 4.8',
  plus: 'M8 3v10M3 8h10',
  external: 'M9.5 2.5h4v4M13.5 2.5L7.5 8.5M11.5 9.5v4h-9v-9h4',
  copy: 'M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3',
  logout: 'M6.5 2.5h-4v11h4M10 5l3 3-3 3M13 8H6',
  flask: 'M6 2h4M6.8 2v4.2L3 12.6c-.4.7.1 1.4.9 1.4h8.2c.8 0 1.3-.7.9-1.4L9.2 6.2V2M5 10h6',
  clock: 'M8 8m-6 0a6 6 0 1 0 12 0a6 6 0 1 0-12 0M8 4.5V8l2.4 1.6',
  search: 'M7 7m-4.5 0a4.5 4.5 0 1 0 9 0a4.5 4.5 0 1 0-9 0M10.3 10.3l3.4 3.4',
  sortUp: 'M8 3.5l3.5 5h-7z',
  sortDown: 'M8 12.5l3.5-5h-7z',
  stop: 'M3.5 3.5h9v9h-9z',
} as const;

export type IconName = keyof typeof PATHS;
const FILLED: ReadonlySet<IconName> = new Set<IconName>(['play', 'sortUp', 'sortDown']);

export interface IconProps {
  name: IconName;
  /** px, default 16 */
  size?: number;
  className?: string;
  style?: CSSProperties;
  title?: string;
}

export function Icon({ name, size = 16, className, style, title }: IconProps) {
  const filled = FILLED.has(name);
  return (
    <svg
      className={className} style={{ flex: 'none', ...style }} width={size} height={size} viewBox="0 0 16 16"
      fill={filled ? 'currentColor' : 'none'} stroke={filled ? 'none' : 'currentColor'} strokeWidth={1.4}
      strokeLinecap="round" strokeLinejoin="round" role={title ? 'img' : undefined} aria-hidden={title ? undefined : true}
    >
      {title && <title>{title}</title>}
      <path d={PATHS[name]} />
    </svg>
  );
}
