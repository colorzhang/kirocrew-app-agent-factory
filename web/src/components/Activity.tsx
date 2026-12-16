import type { Activity } from '../api/types';
import { useT } from '../i18n';
import { cx, fmtInt } from '../lib/format';
import { ACTIVITIES } from '../theme/colors';
import s from './Activity.module.css';

/** "var(--act-think)" … for inline styles. Canvases use themeColors().act instead. */
export function activityVar(activity: Activity): string {
  return `var(--act-${activity})`;
}

/** Activities that mean "doing something right now" (these pulse). */
export const BUSY_ACTIVITIES: ReadonlySet<Activity> = new Set<Activity>(['think', 'edit', 'shell', 'build', 'git', 'sql', 'handoff']);

export interface ActivityDotProps {
  activity: Activity;
  /** px, default 8 */
  size?: number;
  /** Breathing ring. Default: on for busy activities. */
  pulse?: boolean;
  /** Show the translated activity name after the dot. */
  label?: boolean;
  className?: string;
}

export function ActivityDot({ activity, size = 8, pulse, label, className }: ActivityDotProps) {
  const t = useT();
  const name = t(`common.activity.${activity}`);
  const dot = (
    <i
      className={cx(s.dot, (pulse ?? BUSY_ACTIVITIES.has(activity)) && s.pulse, !label && className)}
      style={{ width: size, height: size, background: activityVar(activity), color: activityVar(activity) }}
      title={label ? undefined : name}
    />
  );
  if (!label) return dot;
  return <span className={cx(s.labelled, className)}>{dot}{name}</span>;
}

export interface ActivityLegendProps {
  /** Subset / order to show. Default: all eleven. */
  activities?: readonly Activity[];
  /** Head-count per activity: adds a number (and a bar when `bars`). */
  counts?: Partial<Record<Activity, number>>;
  /** Proportional bars next to the counts (the swarm side panel). */
  bars?: boolean;
  layout?: 'row' | 'column';
  className?: string;
}

/** The single legend for agent activity colors — use it wherever activity colors appear. */
export function ActivityLegend({ activities = ACTIVITIES, counts, bars, layout = 'row', className }: ActivityLegendProps) {
  const t = useT();
  const max = counts ? Math.max(1, ...activities.map((a) => counts[a] ?? 0)) : 1;
  return (
    <ul className={cx(s.legend, s[layout], className)}>
      {activities.map((a) => (
        <li key={a} className={s.item} title={t(`common.activityHint.${a}`)}>
          <i className={s.dot} style={{ width: 8, height: 8, background: activityVar(a) }} />
          <span className={s.name}>{t(`common.activity.${a}`)}</span>
          {counts && bars && (
            <span className={s.bar}><i style={{ width: `${((counts[a] ?? 0) / max) * 100}%`, background: activityVar(a) }} /></span>
          )}
          {counts && <span className={s.count}>{fmtInt(counts[a] ?? 0)}</span>}
        </li>
      ))}
    </ul>
  );
}
