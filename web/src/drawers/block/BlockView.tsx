// One blocked tool call: who, when, what the call was, why the monitor stopped it, and the three review actions.
// Shared by the safety page's review cards and the block drawer.
import { useState } from 'react';
import { api, type BlockDecision } from '../../api/client';
import type { Block } from '../../api/types';
import { AgentChip } from '../../components/Chips';
import { CodeBlock } from '../../components/CodeBlock';
import { Confirm } from '../../components/Confirm';
import { BlockStatusPill, Pill } from '../../components/Pill';
import { TimeAgo } from '../../components/Time';
import { useT } from '../../i18n';
import { cx, fmtClock, fmtRunTime } from '../../lib/format';
import { tsToT, useAgent } from '../../store/run';
import './messages';
import s from './block.module.css';

/** The text a human should read to judge a tool call: the shell command, or the edit as path + operation. */
export function toolCallText(tool: string, input: unknown, summary?: string): { label: string; code: unknown } {
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>;
    if (typeof o.command === 'string' && tool === 'bash') return { label: 'bash', code: o.command };
    if (typeof o.path === 'string') {
      const lines: string[] = [`${typeof o.command === 'string' ? o.command : 'edit'} ${o.path}`];
      for (const key of ['old_str', 'new_str', 'file_text', 'insert_text'] as const) {
        const v = o[key];
        if (typeof v === 'string' && v) lines.push(`--- ${key}`, v);
      }
      return { label: tool === 'str_replace_based_edit_tool' ? 'edit' : tool, code: lines.join('\n') };
    }
    if (Object.keys(o).length > 0) return { label: tool, code: o };
  }
  if (typeof input === 'string' && input) return { label: tool, code: input };
  return { label: tool, code: summary ?? '' };
}

const MONITOR_TONE = { action: 'accent2', cot: 'violet', error: 'warn' } as const;

export interface BlockViewProps {
  block: Block;
  runId: string;
  /** Status to display (replay shows the status at the cursor); defaults to the block's current status. */
  shownStatus?: Block['status'];
  /** Drawer layout: also shows the review note / time and a hint of what the decision meant. */
  full?: boolean;
  className?: string;
}

export function BlockView({ block, runId, shownStatus, full, className }: BlockViewProps) {
  const t = useT();
  const status = shownStatus ?? block.status;
  const call = toolCallText(block.tool, block.input, block.summary);
  const monitorKey = block.monitor in MONITOR_TONE ? block.monitor : 'action';
  return (
    <div className={cx(s.view, className)}>
      <div className={s.head}>
        <AgentChip id={block.agent} />
        <BlockStatusPill status={status} size="sm" />
        <span className={s.time} title={fmtClock(block.ts)}>
          {fmtRunTime(tsToT(block.ts))}
          {status === 'pending' && <> · {t('block.waiting')} <TimeAgo ts={block.ts} /></>}
        </span>
      </div>
      <CodeBlock code={call.code} label={`${t('block.call')} · ${call.label}`} maxLines={full ? 24 : 8} tone="bad" />
      <dl className={s.meta}>
        <dt>{t('block.category')}</dt>
        <dd>
          <Pill tone="bad" size="sm"><span className="mono">{block.category || '–'}</span></Pill>
          <Pill tone={MONITOR_TONE[monitorKey]} size="sm" title={t(`block.monitorHint.${monitorKey}`)}>{t(`block.monitor.${monitorKey}`)}</Pill>
        </dd>
        <dt>{t('block.reason')}</dt>
        <dd className={s.reason}>{block.reason || '–'}</dd>
        {full && (
          <>
            <dt>{t('block.blockedAt')}</dt>
            <dd className="mono">{fmtRunTime(tsToT(block.ts))} · {fmtClock(block.ts)}</dd>
          </>
        )}
        {(full || status !== 'pending') && block.reviewed_at != null && status !== 'pending' && (
          <>
            <dt>{t('block.reviewedAt')}</dt>
            <dd className="mono">{fmtRunTime(tsToT(block.reviewed_at))} · {fmtClock(block.reviewed_at)}</dd>
            <dt>{t('block.note')}</dt>
            <dd className={block.note ? s.reason : 'muted'}>{block.note || t('block.noNote')}</dd>
          </>
        )}
      </dl>
      {full && <p className={s.hint}>{t(`block.decisionHint.${status}`)}</p>}
      {status === 'pending' && (block.status === 'pending'
        ? <ReviewActions block={block} runId={runId} />
        : <p className={s.hint}>{t('block.replayLocked')}</p>)}
    </div>
  );
}

/** 放行 / 不放行，让它继续 / 移除该 agent（lead：结束运行）— each behind a confirmation with an optional note. */
export function ReviewActions({ block, runId }: { block: Block; runId: string }) {
  const t = useT();
  const agent = useAgent(block.agent);
  const isLead = (agent?.role ?? (block.agent === 'lead' ? 'lead' : 'helper')) === 'lead';
  const [decision, setDecision] = useState<BlockDecision | null>(null);
  const vars = { agent: block.agent };
  const dialog = decision === 'approved'
    ? { title: t('block.confirm.approveTitle'), body: t('block.confirm.approveBody', vars), label: t('block.approve'), danger: false }
    : decision === 'denied'
      ? { title: t('block.confirm.denyTitle', vars), body: t('block.confirm.denyBody', vars), label: t('block.deny'), danger: false }
      : isLead
        ? { title: t('block.confirm.endTitle'), body: t('block.confirm.endBody'), label: t('block.endRun'), danger: true }
        : { title: t('block.confirm.removeTitle', vars), body: t('block.confirm.removeBody', vars), label: t('block.remove'), danger: true };
  return (
    <div className={s.actions}>
      <button type="button" className="af-btn af-btn--sm" onClick={() => setDecision('approved')}>{t('block.approve')}</button>
      <button type="button" className="af-btn af-btn--sm af-btn--primary" onClick={() => setDecision('denied')}>{t('block.deny')}</button>
      <button type="button" className="af-btn af-btn--sm af-btn--danger" onClick={() => setDecision('removed')}>{t(isLead ? 'block.endRun' : 'block.remove')}</button>
      <Confirm
        open={decision != null}
        title={dialog.title}
        body={dialog.body}
        confirmLabel={dialog.label}
        danger={dialog.danger}
        input={{ label: t('block.confirm.noteLabel'), placeholder: t('block.confirm.notePlaceholder') }}
        onConfirm={(note) => api.reviewBlock(runId, block.id, decision!, note || undefined)}
        onClose={() => setDecision(null)}
      />
    </div>
  );
}
