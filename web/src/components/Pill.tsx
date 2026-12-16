import type { ReactNode } from 'react';
import type { Agent, AgentStatus, Block, Finding, Gate, MergeRequest, RunStatus } from '../api/types';
import { translateOr, useT } from '../i18n';
import { cx } from '../lib/format';
import type { Tone } from './Stat';
import s from './Pill.module.css';

export interface PillProps {
  tone?: Tone;
  /** Leading status dot. */
  dot?: boolean;
  /** Breathing pulse on the dot — only for things happening right now. */
  pulse?: boolean;
  /** solid = filled background (alerts); outline = default quiet chip. */
  variant?: 'outline' | 'solid' | 'plain';
  size?: 'sm' | 'md';
  title?: string;
  className?: string;
  children?: ReactNode;
}

export function Pill({ tone = 'muted', dot, pulse, variant = 'outline', size = 'md', title, className, children }: PillProps) {
  return (
    <span className={cx(s.pill, s[`tone_${tone}`], s[variant], s[size], className)} title={title}>
      {(dot || pulse) && <i className={cx(s.dot, pulse && s.pulse)} />}
      {children}
    </span>
  );
}

// ---- tone tables (exported so canvases and charts color things the same way)

export const RUN_STATUS_TONE: Record<RunStatus, Tone> = {
  created: 'muted', spec: 'violet', awaiting_approval: 'accent', provisioning: 'blue', running: 'ok',
  paused: 'warn', halted: 'warn', completed: 'accent2', stopped: 'muted', failed: 'bad', budget_exhausted: 'bad', time_exhausted: 'bad',
};
export const AGENT_STATUS_TONE: Record<AgentStatus, Tone> = {
  launching: 'blue', active: 'ok', paused: 'warn', blocked: 'bad', removed: 'muted', stopped: 'muted', failed: 'bad',
};
export const MR_STATUS_TONE: Record<MergeRequest['status'], Tone> = {
  queued: 'blue', testing: 'accent2', spec_review: 'violet', merged: 'ok', rejected: 'bad', conflict: 'warn', superseded: 'muted',
};
export const GATE_STATUS_TONE: Record<Gate['status'], Tone> = { running: 'accent2', passed: 'ok', failed: 'bad', error: 'warn' };
export const VERDICT_TONE: Record<'allow' | 'flag' | 'block', Tone> = { allow: 'ok', flag: 'warn', block: 'bad' };
export const SEVERITY_TONE: Record<Finding['severity'], Tone> = { info: 'muted', low: 'blue', medium: 'warn', high: 'accent', critical: 'bad' };
export const BLOCK_STATUS_TONE: Record<Block['status'], Tone> = { pending: 'bad', approved: 'ok', denied: 'warn', removed: 'muted' };
export const FINDING_STATUS_TONE: Record<Finding['status'], Tone> = { open: 'warn', ack: 'ok', dismissed: 'muted' };
export const VM_STATE_TONE: Record<NonNullable<Agent['vm']['state']>, Tone> = {
  PENDING: 'blue', RUNNING: 'ok', SUSPENDING: 'warn', SUSPENDED: 'warn', TERMINATING: 'muted', TERMINATED: 'muted',
};
/** CSS variable for a tone, e.g. toneVar('ok') -> "var(--ok)". */
export function toneVar(tone: Tone): string {
  return tone === 'accent2' ? 'var(--accent-2)' : `var(--${tone})`;
}

type ChipProps = Pick<PillProps, 'size' | 'className' | 'variant'>;

export function RunStatusPill({ status, ...rest }: { status: RunStatus } & ChipProps) {
  useT();
  return (
    <Pill tone={RUN_STATUS_TONE[status] ?? 'muted'} dot pulse={status === 'running' || status === 'spec' || status === 'provisioning'} {...rest}>
      {translateOr(`common.runStatus.${status}`, status)}
    </Pill>
  );
}
export function AgentStatusPill({ status, ...rest }: { status: AgentStatus } & ChipProps) {
  useT();
  return <Pill tone={AGENT_STATUS_TONE[status] ?? 'muted'} dot pulse={status === 'launching'} {...rest}>{translateOr(`common.agentStatus.${status}`, status)}</Pill>;
}
export function MrStatusPill({ status, ...rest }: { status: MergeRequest['status'] } & ChipProps) {
  useT();
  return <Pill tone={MR_STATUS_TONE[status] ?? 'muted'} dot pulse={status === 'testing'} {...rest}>{translateOr(`common.mrStatus.${status}`, status)}</Pill>;
}
export function GateStatusPill({ status, ...rest }: { status: Gate['status'] } & ChipProps) {
  useT();
  return <Pill tone={GATE_STATUS_TONE[status] ?? 'muted'} dot pulse={status === 'running'} {...rest}>{translateOr(`common.gateStatus.${status}`, status)}</Pill>;
}
export function VerdictPill({ verdict, ...rest }: { verdict: 'allow' | 'flag' | 'block' } & ChipProps) {
  useT();
  return <Pill tone={VERDICT_TONE[verdict] ?? 'muted'} {...rest}>{translateOr(`common.verdict.${verdict}`, verdict)}</Pill>;
}
export function SeverityPill({ severity, ...rest }: { severity: Finding['severity'] } & ChipProps) {
  useT();
  return <Pill tone={SEVERITY_TONE[severity] ?? 'muted'} variant={severity === 'critical' ? 'solid' : 'outline'} {...rest}>{translateOr(`common.severity.${severity}`, severity)}</Pill>;
}
export function BlockStatusPill({ status, ...rest }: { status: Block['status'] } & ChipProps) {
  useT();
  return <Pill tone={BLOCK_STATUS_TONE[status] ?? 'muted'} dot pulse={status === 'pending'} {...rest}>{translateOr(`common.blockStatus.${status}`, status)}</Pill>;
}
export function FindingStatusPill({ status, ...rest }: { status: Finding['status'] } & ChipProps) {
  useT();
  return <Pill tone={FINDING_STATUS_TONE[status] ?? 'muted'} {...rest}>{translateOr(`common.findingStatus.${status}`, status)}</Pill>;
}
export function VmStatePill({ state, ...rest }: { state: Agent['vm']['state'] } & ChipProps) {
  useT();
  return (
    <Pill tone={state ? VM_STATE_TONE[state] ?? 'muted' : 'muted'} dot {...rest}>
      <span className="mono">{state ?? translateOr('common.vmState.none', '–')}</span>
    </Pill>
  );
}
export function FeatureStatePill({ passing, ...rest }: { passing: boolean } & ChipProps) {
  const t = useT();
  return <Pill tone={passing ? 'ok' : 'muted'} dot {...rest}>{t(passing ? 'common.feature.passing' : 'common.feature.failing')}</Pill>;
}
