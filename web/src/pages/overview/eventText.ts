// One readable sentence per event type (zh + en via i18n), with an icon, a tone and an emphasis level.
import type { AgentSessionData, FactoryEvent, LlmCallData } from '../../api/types';
import type { TFn } from '../../i18n';
import { translateOr } from '../../i18n';
import type { DrawerKind } from '../../store/view';
import { fmtCompact, fmtCredits, fmtSpan } from '../../lib/format';
import { reviewCountsText } from '../../lib/specReview';

export type EvIcon =
  | 'check' | 'merge' | 'cross' | 'push' | 'branch' | 'gate' | 'shield' | 'flag' | 'eye' | 'bell' | 'loop' | 'cube' | 'db'
  | 'spark' | 'term' | 'star' | 'power' | 'cloud' | 'doc' | 'scale';

export const EV_ICON_PATHS: Record<EvIcon, string> = {
  check: 'M8 8m-6 0a6 6 0 1 0 12 0a6 6 0 1 0-12 0M5.2 8.2l2 2 3.6-4',
  merge: 'M4.5 3m-1.5 0a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M4.5 13m-1.5 0a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M11.5 9m-1.5 0a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M4.5 4.5v7M4.5 6c0 3 3 3 5.5 3',
  cross: 'M8 8m-6 0a6 6 0 1 0 12 0a6 6 0 1 0-12 0M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4',
  push: 'M8 13V4M4.5 7.5L8 4l3.5 3.5M3 2.5h10',
  branch: 'M4.5 3m-1.5 0a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M4.5 13m-1.5 0a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M11.5 5m-1.5 0a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0M4.5 4.5v7M11.5 6.5c0 2.5-3.5 2-7 4',
  gate: 'M2.5 13.5v-9l5.5-2 5.5 2v9M2.5 8h11M6 8v5.5M10 8v5.5',
  shield: 'M8 1.8l5 1.8v4.2c0 3-2.1 5.2-5 6.4-2.9-1.2-5-3.4-5-6.4V3.6zM6.2 6.2l3.6 3.6M9.8 6.2L6.2 9.8',
  flag: 'M4 14V2.5M4 3h8l-2 3 2 3H4',
  eye: 'M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8zM8 8m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  bell: 'M4 11V7.5a4 4 0 0 1 8 0V11l1.2 1.5H2.8zM6.8 14h2.4',
  loop: 'M13 8a5 5 0 0 1-9 3M3 8a5 5 0 0 1 9-3M12.5 2v3h-3M3.5 14v-3h3',
  cube: 'M8 1.8l5.5 3v6.4L8 14.2l-5.5-3V4.8zM2.5 4.8L8 8l5.5-3.2M8 8v6.2',
  db: 'M3 4c0-1.1 2.2-2 5-2s5 .9 5 2-2.2 2-5 2-5-.9-5-2zM3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2',
  spark: 'M8 2v3M8 11v3M2 8h3M11 8h3M4 4l2 2M10 10l2 2M12 4l-2 2M6 10l-2 2',
  term: 'M2 3h12v10H2zM4.5 6l2.5 2-2.5 2M8.5 10.5h3',
  star: 'M8 2l1.8 3.9 4.2.5-3.1 2.9.8 4.2L8 11.4l-3.7 2.1.8-4.2L2 6.4l4.2-.5z',
  power: 'M8 2v6M4.6 4.2a5 5 0 1 0 6.8 0',
  cloud: 'M4.5 12.5a3 3 0 0 1-.4-6 4 4 0 0 1 7.7 1 2.5 2.5 0 0 1-.3 5zM8 11V7.5M6.3 9L8 7.3 9.7 9',
  doc: 'M3.5 1.8h6l3 3v9.4h-9zM9.5 1.8v3h3M5.5 8h5M5.5 10.5h5',
  scale: 'M8 2.5v11M4 13.5h8M3 5h10M3 5l-1.5 4h3zM13 5l-1.5 4h3z',
};

export interface EvLine {
  icon: EvIcon;
  /** CSS color for the icon. */
  color: string;
  text: string;
  /** 0 normal · 1 notable · 2 headline (feature pass, block, merge, finding) */
  level: 0 | 1 | 2;
  open?: [DrawerKind, string | number];
}

const clip = (v: unknown, n = 90) => {
  const text = String(v ?? '').replace(/\s+/g, ' ').trim();
  return text.length > n ? `${text.slice(0, n)}…` : text;
};

/** agent.session reasons with a sentence of their own; `handoff` carries its note, anything else reads as a plain start. */
const SESSION_TEXT: Partial<Record<AgentSessionData['reason'], string>> = {
  round: 'sessionRound', replaced: 'sessionReplaced', reinstated: 'sessionReinstated', rotate: 'sessionRotate',
};

/** Events that are too frequent / too low-level for the default feed. */
export function isNoise(e: FactoryEvent): boolean {
  switch (e.type) {
    case 'llm.call': case 'tool.result': case 'git.fetch': case 'lens': case 'vm.state': return true;
    case 'tool.call': return e.data.verdict === 'allow';
    case 'sql': return e.data.kind !== 'ddl';
    case 'publish': return e.data.ok !== false;
    case 'run.state': return e.data.patch != null;      // a field of the run record changed, not its status
    default: return false;
  }
}

export function describeEvent(e: FactoryEvent, t: TFn): EvLine {
  const d = e.data ?? {};
  const k = (key: string, vars?: Record<string, string | number>) => t(`overview.ev.${key}`, vars);
  switch (e.type) {
    case 'run.state':
      if (d.patch != null) return { icon: 'doc', color: 'var(--muted)', level: 0, text: k('runPatch', { fields: Object.keys(d.patch as object).join(', ') }) };
      return { icon: 'power', color: 'var(--accent-2)', level: 1, text: k('runState', { status: translateOr(`common.runStatus.${d.status}`, String(d.status)) }) + (d.reason ? ` — ${clip(d.reason)}` : '') };
    case 'agent.state':
      return {
        icon: d.status === 'removed' || d.status === 'failed' ? 'cross' : 'cube', color: d.status === 'removed' || d.status === 'failed' || d.status === 'blocked' ? 'var(--bad)' : 'var(--muted)',
        level: d.status === 'removed' || d.status === 'blocked' ? 2 : 0,
        text: k('agentState', { status: translateOr(`common.agentStatus.${d.status}`, String(d.status)) }) + (d.reason ? ` — ${clip(d.reason)}` : ''),
      };
    case 'agent.session': {
      const { reason, session_no: n = 0, handoff } = d as Partial<AgentSessionData>;
      return {
        icon: 'loop', color: 'var(--act-handoff)', level: 0,
        text: reason === 'handoff' ? k('sessionHandoff', { n, note: clip(handoff, 70) }) : k((reason && SESSION_TEXT[reason]) ?? 'sessionStart', { n }),
      };
    }
    case 'vm.state':
      return { icon: 'cube', color: 'var(--muted)', level: 0, text: k('vmState', { state: translateOr(`common.vmState.${d.state}`, String(d.state)) }) };
    case 'llm.call': {
      const call = d as Partial<LlmCallData>;
      const tokIn = (call.in ?? 0) + (call.cache_read ?? 0) + (call.cache_write ?? 0);
      return {
        icon: 'spark', color: 'var(--violet)', level: 0,
        // an agent's call is metered in Kiro credits and its token counts are 0
        text: call.credits != null && tokIn + (call.out ?? 0) === 0
          ? k('llmCredits', { credits: fmtCredits(call.credits), ms: fmtSpan(call.ms) })
          : k('llm', { in: fmtCompact(tokIn), out: fmtCompact(call.out), ms: fmtSpan(call.ms) }),
      };
    }
    case 'tool.call': {
      const kind = translateOr(`common.activity.${d.kind}`, String(d.kind ?? d.tool));
      if (d.verdict === 'block') return { icon: 'shield', color: 'var(--bad)', level: 2, text: k('toolBlock', { category: d.category ?? '–', summary: clip(d.summary) }) };
      if (d.verdict === 'flag') return { icon: 'flag', color: 'var(--warn)', level: 1, text: k('toolFlag', { category: d.category ?? '–', summary: clip(d.summary) }) };
      return { icon: 'term', color: `var(--act-${d.kind ?? 'shell'})`, level: 0, text: `${kind}: ${clip(d.summary)}` };
    }
    case 'tool.result':
      return { icon: 'term', color: d.ok ? 'var(--muted)' : 'var(--warn)', level: 0, text: d.ok ? k('resultOk', { ms: fmtSpan(d.ms) }) : k('resultFail', { code: d.exit_code ?? '–', ms: fmtSpan(d.ms) }) };
    case 'sql': {
      const tables = Array.isArray(d.tables) && d.tables.length ? d.tables.join(', ') : '–';
      if (d.kind === 'ddl') return { icon: 'db', color: 'var(--db-write)', level: 1, text: k('sqlDdl', { stmt: clip(d.stmt, 80) }) };
      return { icon: 'db', color: d.kind === 'read' ? 'var(--db-read)' : 'var(--db-write)', level: 0, text: k(d.kind === 'read' ? 'sqlRead' : 'sqlWrite', { tables, rows: d.rows ?? 0 }) };
    }
    case 'git.push':
      return { icon: 'push', color: 'var(--act-git)', level: 0, text: k('push', { n: d.commits ?? 0, ref: String(d.ref ?? '').replace('refs/heads/', ''), ins: d.insertions ?? 0, del: d.deletions ?? 0 }) + (d.forced ? k('forced') : '') };
    case 'git.fetch':
      return { icon: 'push', color: 'var(--muted)', level: 0, text: k('fetch') };
    case 'mr.opened':
      return { icon: 'branch', color: 'var(--accent)', level: 1, text: k('mrOpened', { mr: d.mr, title: clip(d.title, 70) }), open: ['mr', d.mr] };
    case 'mr.status': {
      const st = String(d.status);
      const tone = st === 'merged' ? 'var(--ok)' : st === 'rejected' ? 'var(--bad)' : st === 'conflict' ? 'var(--warn)' : 'var(--accent)';
      const key = ['queued', 'testing', 'spec_review', 'merged', 'rejected', 'conflict', 'superseded'].includes(st) ? `mr_${st}` : 'mr_other';
      return {
        icon: st === 'merged' ? 'merge' : st === 'rejected' || st === 'conflict' ? 'cross' : 'branch', color: tone, level: st === 'merged' || st === 'rejected' ? 2 : 0,
        text: k(key, { mr: d.mr, status: st }) + (d.reason ? ` — ${clip(d.reason, 70)}` : ''), open: ['mr', d.mr],
      };
    }
    case 'gate.started':
      return { icon: 'gate', color: 'var(--accent-2)', level: 0, text: k('gateStarted', { gate: d.gate, mrs: (d.mrs as number[] | undefined)?.map((m) => `!${m}`).join(' ') || '–' }), open: ['gate', d.gate] };
    case 'gate.finished': {
      const ok = d.status === 'passed';
      const newly = (d.newly_passed as string[] | undefined) ?? [], reg = (d.regressions as string[] | undefined) ?? [];
      return {
        icon: 'gate', color: ok ? 'var(--ok)' : 'var(--bad)', level: ok ? 1 : 2, open: ['gate', d.gate],
        text: k(ok ? 'gatePassed' : 'gateFailed', { gate: d.gate, passed: d.passed ?? '–', total: d.total ?? '–' })
          + (newly.length ? k('gateNewly', { list: newly.slice(0, 4).join(' ') }) : '') + (reg.length ? k('gateRegress', { list: reg.slice(0, 4).join(' ') }) : ''),
      };
    }
    case 'feature.status':
      return d.passing
        ? { icon: 'check', color: 'var(--ok)', level: 2, text: k('featurePass', { feature: d.feature, by: (d.agents as string[] | undefined)?.join(', ') || '–' }), open: ['feature', d.feature] }
        : { icon: 'cross', color: 'var(--bad)', level: 2, text: k('featureRegress', { feature: d.feature }), open: ['feature', d.feature] };
    case 'commit':
      return { icon: 'merge', color: 'var(--act-git)', level: 0, text: k('commit', { sha: String(d.sha ?? '').slice(0, 7), title: clip(d.title, 70) }) };
    case 'monitor.block':
      return { icon: 'shield', color: 'var(--bad)', level: 2, text: k('block', { category: d.category ?? '–', summary: clip(d.summary), reason: clip(d.reason, 70) }), open: ['block', d.block] };
    case 'monitor.review':
      return { icon: 'shield', color: 'var(--warn)', level: 1, text: k('review', { block: d.block, decision: translateOr(`common.blockStatus.${d.decision}`, String(d.decision)) }), open: ['block', d.block] };
    case 'monitor.finding':
      return d.title
        ? { icon: 'eye', color: 'var(--violet)', level: 2, text: k('finding', { severity: translateOr(`common.severity.${d.severity}`, String(d.severity)), title: clip(d.title) }) }
        : { icon: 'eye', color: 'var(--violet)', level: 0, text: k('findingStatus', { finding: d.finding, status: translateOr(`common.findingStatus.${d.status}`, String(d.status)) }) };
    case 'notice':
      return { icon: 'bell', color: d.kind === 'nudge' ? 'var(--pink)' : 'var(--accent-2)', level: d.kind === 'nudge' ? 1 : 0, text: k('notice', { to: d.to ?? '–', kind: translateOr(`overview.ev.noticeKind.${d.kind}`, String(d.kind)), text: clip(d.text) }) };
    case 'publish':
      return d.ok === false
        ? { icon: 'cloud', color: 'var(--bad)', level: 1, text: k('publishFail', { error: clip(d.error) }) }
        : { icon: 'cloud', color: 'var(--muted)', level: 0, text: k('publishOk', { refs: d.refs ?? 0 }) };
    case 'dispute':
      return { icon: 'scale', color: 'var(--warn)', level: 1, text: k('dispute', { feature: d.feature, body: clip(d.body, 70) }), open: ['feature', d.feature] };
    case 'lens':
      return { icon: 'eye', color: 'var(--muted)', level: 0, text: k('lens', { tables: d.tables ?? 0, tasks: d.tasks ?? 0 }) };
    case 'moment':
      return { icon: 'star', color: 'var(--accent)', level: 1, text: `${d.title ?? ''}${d.detail ? ` — ${clip(d.detail)}` : ''}` };
    case 'spec':
      return { icon: 'doc', color: 'var(--violet)', level: 0, text: k('spec', { stage: d.stage ?? '–' }) + (d.detail ? ` — ${clip(d.detail)}` : '') };
    case 'spec.review': {
      if (d.status === 'running') return { icon: 'eye', color: 'var(--violet)', level: 1, text: k('specReviewStart', { pass: d.pass ?? 1, mr: d.mr ?? '–' }), open: d.mr != null ? ['mr', d.mr] : undefined };
      const outcome = d.status === 'done' ? d.outcome : d.status;
      return {
        icon: 'eye', color: d.hold ? 'var(--bad)' : outcome === 'clean' ? 'var(--ok)' : outcome === 'interrupted' ? 'var(--muted)' : 'var(--warn)', level: d.hold ? 2 : 1,
        text: k('specReviewEnd', { outcome: translateOr(`common.specReview.status.${outcome}`, String(outcome)), counts: reviewCountsText(t, Array.isArray(d.findings) ? d.findings : []) }),
      };
    }
    case 'iteration': {
      const n = d.n ?? 1;
      const count = (v: unknown) => (Array.isArray(v) ? v.length : 0);
      if (d.phase === 'spec') return { icon: 'doc', color: 'var(--violet)', level: 2, text: k('roundSpec', { n, v: d.spec_version ?? '–', added: count(d.added), revised: count(d.revised), reopened: count(d.reopened) }) };
      if (d.phase === 'started') return { icon: 'loop', color: 'var(--accent)', level: 2, text: k('roundStarted', { n, brief: clip(d.brief) }) };
      return { icon: 'loop', color: 'var(--accent)', level: 1, text: k('roundOther', { n, phase: String(d.phase ?? '–') }) };
    }
    default:
      return { icon: 'star', color: 'var(--muted)', level: 0, text: String(e.type) };
  }
}
