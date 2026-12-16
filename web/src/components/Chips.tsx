import type { MouseEvent, ReactNode } from 'react';
import { useAgent, useFeature, useRunStore } from '../store/run';
import { openDrawer, type DrawerKind } from '../store/view';
import { cx } from '../lib/format';
import { ActivityDot } from './Activity';
import s from './Chips.module.css';

interface BaseProps {
  className?: string;
  /** Render as plain text (no button / drawer). */
  inert?: boolean;
  size?: 'sm' | 'md';
}

function Chip({ kind, id, inert, size = 'md', className, title, children }: BaseProps & { kind: DrawerKind; id: string | number; title?: string; children: ReactNode }) {
  const cls = cx(s.chip, s[size], className);
  if (inert) return <span className={cls} title={title}>{children}</span>;
  const onClick = (e: MouseEvent) => {
    e.stopPropagation(); // chips often sit inside clickable table rows
    openDrawer(kind, id);
  };
  return <button type="button" className={cx(cls, s.clickable)} title={title} onClick={onClick}>{children}</button>;
}

export interface AgentChipProps extends BaseProps {
  id: string;
  /** Leading activity dot (live). Default true. */
  dot?: boolean;
}

/** Agent id with its live activity dot; click opens the agent drawer. The lead is tinted. */
export function AgentChip({ id, dot = true, ...rest }: AgentChipProps) {
  const agent = useAgent(id);
  return (
    <Chip kind="agent" id={id} title={agent?.detail ?? agent?.digest ?? undefined} {...rest}>
      {dot && <ActivityDot activity={agent?.activity ?? 'off'} size={7} />}
      <span className={cx(s.mono, (agent?.role ?? (id === 'lead' ? 'lead' : '')) === 'lead' && s.lead)}>{id}</span>
    </Chip>
  );
}

export interface FeatureChipProps extends BaseProps {
  id: string;
  /** Append the feature title (truncated). */
  showTitle?: boolean;
}

/** Feature id with a pass mark (filled = passing on main); click opens the feature drawer. */
export function FeatureChip({ id, showTitle, ...rest }: FeatureChipProps) {
  const f = useFeature(id);
  return (
    <Chip kind="feature" id={id} title={f?.title} {...rest}>
      <i className={cx(s.mark, f?.passing && s.pass)} />
      <span className={s.mono}>{id}</span>
      {showTitle && f && <span className={s.title}>{f.title}</span>}
    </Chip>
  );
}

export interface MrChipProps extends BaseProps { id: number }

/** "!41" merge-request reference; click opens the MR drawer. */
export function MrChip({ id, ...rest }: MrChipProps) {
  const status = useRunStore((st) => st.mrs.find((m) => m.id === id)?.status);
  return (
    <Chip kind="mr" id={id} title={status} {...rest}>
      <span className={cx(s.mono, status && s[`mr_${status}`])}>!{id}</span>
    </Chip>
  );
}

export interface GateChipProps extends BaseProps { id: number }

/** "G12" gate reference; click opens the gate drawer. */
export function GateChip({ id, ...rest }: GateChipProps) {
  return <Chip kind="gate" id={id} {...rest}><span className={s.mono}>G{id}</span></Chip>;
}
