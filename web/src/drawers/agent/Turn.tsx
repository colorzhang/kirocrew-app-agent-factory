// One transcript turn. Assistant: thinking (collapsed), text, tool-call cards with the monitor's verdict, usage
// footer. User (= what the harness fed back): notices as system lines, text, tool results collapsed with exit status.
import { memo, useState, type ReactNode } from 'react';
import type { ContentBlock, TranscriptItem } from '../../api/types';
import { CodeBlock } from '../../components/CodeBlock';
import { Icon } from '../../components/Icon';
import { Markdown } from '../../components/Markdown';
import { Pill, VerdictPill } from '../../components/Pill';
import { translateOr, useT, type TFn } from '../../i18n';
import { cx, fmtBytes, fmtClock, fmtCompact, fmtSpan, fmtUsd } from '../../lib/format';
import s from './agent.module.css';

type ToolUse = Extract<ContentBlock, { type: 'tool_use' }>;
type ToolResult = Extract<ContentBlock, { type: 'tool_result' }>;
type Verdict = NonNullable<TranscriptItem['meta']['verdicts']>[string];

/** The outcome of one finished tool call (from the user turn that carries its result and / or the live stream). */
export interface ToolOutcome {
  /** null = unknown (the tool reports no exit code). */
  exit: number | null;
  error: boolean;
  ms: number | null;
}

const EDIT_TOOL = 'str_replace_based_edit_tool';
const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));

/** One line describing a tool call: the shell command's first line, or "<edit op> <path>". */
export function toolSummary(block: ToolUse): string {
  const input = block.input ?? {};
  if (block.name === 'bash') {
    if (input.restart) return 'restart shell';
    const first = str(input.command).trim().split('\n')[0] ?? '';
    return first.length > 96 ? `${first.slice(0, 95)}…` : first;
  }
  if (block.name === EDIT_TOOL) return `${str(input.command)} ${str(input.path)}`.trim();
  return block.name;
}

/** Exit code a shell result ends with ("[exit code 2]"), else null. */
export function exitOf(block: ToolResult): number | null {
  const m = /\[exit code (-?\d+)\]\s*$/.exec(block.content.slice(-48));
  return m ? Number(m[1]) : null;
}

function OutcomePill({ outcome, t }: { outcome: ToolOutcome; t: TFn }) {
  const bad = outcome.error || (outcome.exit != null && outcome.exit !== 0);
  const label = outcome.exit != null ? t('agentDrawer.chat.exit', { code: outcome.exit }) : t(bad ? 'agentDrawer.chat.error' : 'agentDrawer.chat.ok');
  return <Pill size="sm" tone={bad ? 'bad' : 'ok'}><span className="mono">{label}</span>{outcome.ms != null && <span className={s.pillMs}>{fmtSpan(outcome.ms)}</span>}</Pill>;
}

function Fold({ label, preview, right, tone, children, defaultOpen = false }: {
  label: ReactNode; preview?: ReactNode; right?: ReactNode; tone?: 'muted' | 'bad'; children: ReactNode; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={cx(s.fold, tone === 'bad' && s.foldBad, open && s.foldOpen)}>
      <button type="button" className={s.foldHead} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        <span className={s.foldLabel}>{label}</span>
        {preview != null && <span className={s.foldPreview}>{preview}</span>}
        {right != null && <span className={s.foldRight}>{right}</span>}
      </button>
      {open && <div className={s.foldBody}>{children}</div>}
    </div>
  );
}

function EditInput({ input, t }: { input: Record<string, unknown>; t: TFn }) {
  const op = str(input.command);
  const range = Array.isArray(input.view_range) && input.view_range.length === 2 ? input.view_range : null;
  const head = (
    <div className={s.editHead}>
      <span className={s.editOp}>{translateOr(`agentDrawer.chat.edit.${op}`, op)}</span>
      {/* truncated from the left (the file name matters most); <bdi> keeps the path itself left-to-right */}
      <span className={s.editPath} title={str(input.path)}><bdi>{str(input.path)}</bdi></span>
      {range && <span className={s.editNote}>{t('agentDrawer.chat.edit.lines', { a: str(range[0]), b: str(range[1]) })}</span>}
      {op === 'insert' && input.insert_line != null && <span className={s.editNote}>{t('agentDrawer.chat.edit.atLine', { n: str(input.insert_line) })}</span>}
    </div>
  );
  if (op === 'str_replace') {
    const minus = str(input.old_str).split('\n'), plus = str(input.new_str).split('\n');
    return <>{head}<Diff minus={minus} plus={plus} /></>;
  }
  const body = op === 'create' ? str(input.file_text) : op === 'insert' ? str(input.new_str ?? input.insert_text) : '';
  return <>{head}{body && <CodeBlock code={body} maxLines={8} copy={false} />}</>;
}

function Diff({ minus, plus }: { minus: string[]; plus: string[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const lines = [...minus.map((l) => ({ sign: '-', l })), ...plus.map((l) => ({ sign: '+', l }))];
  const LIMIT = 10;
  const shown = open ? lines : lines.slice(0, LIMIT);
  return (
    <div className={s.diff}>
      <pre>
        {shown.map((x, i) => <span key={i} className={x.sign === '-' ? s.diffDel : s.diffAdd}>{x.sign} {x.l}{'\n'}</span>)}
      </pre>
      {lines.length > LIMIT && (
        <button type="button" className={s.diffMore} onClick={() => setOpen((o) => !o)}>
          {open ? t('common.actions.collapse') : `${t('common.actions.expand')} · +${lines.length - LIMIT}`}
        </button>
      )}
    </div>
  );
}

function ToolCall({ block, verdict, outcome, pending, t }: { block: ToolUse; verdict: Verdict | undefined; outcome: ToolOutcome | undefined; pending: boolean; t: TFn }) {
  const stopped = verdict && verdict.verdict !== 'allow';
  return (
    <div className={cx(s.tool, verdict?.verdict === 'block' && s.toolBlock, verdict?.verdict === 'flag' && s.toolFlag)}>
      <div className={s.toolHead}>
        <span className={s.toolName}>{block.name === EDIT_TOOL ? 'edit' : block.name}</span>
        {verdict && <span className={s.toolMonitor} title={t('agentDrawer.chat.monitor')}><VerdictPill verdict={verdict.verdict} size="sm" variant={verdict.verdict === 'block' ? 'solid' : 'outline'} /></span>}
        <span className={s.toolSpacer} />
        {verdict?.verdict !== 'block' && (outcome
          ? <OutcomePill outcome={outcome} t={t} />
          : pending && <Pill size="sm" tone="accent2" pulse>{t('agentDrawer.chat.running')}</Pill>)}
      </div>
      {stopped && (
        <div className={s.toolReason}>
          {verdict.category && <span className={s.toolCategory}>{verdict.category}</span>}
          {verdict.reason}
        </div>
      )}
      <div className={s.toolBody}>
        {block.name === 'bash'
          ? <CodeBlock code={block.input?.restart ? 'restart shell' : str(block.input?.command)} maxLines={6} copy={false} />
          : block.name === EDIT_TOOL
            ? <EditInput input={block.input ?? {}} t={t} />
            : <CodeBlock code={block.input} maxLines={6} copy={false} />}
      </div>
    </div>
  );
}

export interface TurnProps {
  item: TranscriptItem;
  agentId: string;
  /** Summary of the tool call behind each tool_result of a user turn, by tool_use id. */
  callOf: ReadonlyMap<string, string>;
  /** Outcome of each tool call of an assistant turn, by tool_use id. */
  outcomeOf: ReadonlyMap<string, ToolOutcome>;
  /** Changes whenever one of this turn's lookups changed (the maps themselves are stable references). */
  sig: string;
  /** This is the latest turn of a live run: its calls without a result are still running. */
  pending: boolean;
}

export const Turn = memo(function Turn({ item, agentId, callOf, outcomeOf, pending }: TurnProps) {
  const t = useT();
  const { meta } = item;
  const assistant = item.role === 'assistant';
  const u = meta.usage;
  const cache = u ? u.cache_read_input_tokens + u.cache_creation_input_tokens : 0;
  // a turn in a Kiro Crew session is metered in credits: its token counts are all 0 and say nothing
  const tokens = u != null && u.input_tokens + cache + u.output_tokens > 0 ? u : null;
  const results = assistant ? [] : item.blocks.filter((b): b is ToolResult => b.type === 'tool_result');
  return (
    <article className={cx(s.turn, assistant ? s.turnAssistant : s.turnUser)}>
      <header className={s.turnHead}>
        <span className={s.turnWho}>{assistant ? agentId : t('agentDrawer.chat.harness')}</span>
        <span className={s.turnSeq}>#{item.seq}</span>
        <time className={s.turnTime} dateTime={new Date(item.ts).toISOString()}>{fmtClock(item.ts)}</time>
      </header>

      {meta.notices?.map((n, i) => (
        <div key={`n${i}`} className={s.notice}>
          <span className={s.noticeKind}>{n.kind || t('agentDrawer.chat.notice')}</span>
          <span className={s.noticeText}>{n.text}</span>
        </div>
      ))}

      {item.blocks.map((b, i) => {
        if (b.type === 'thinking') {
          if (!b.thinking.trim()) return null;
          return (
            <Fold key={i} tone="muted" label={t('agentDrawer.chat.thinking')} preview={b.thinking.trim().split('\n')[0]}>
              <div className={s.thinking}>{b.thinking}</div>
            </Fold>
          );
        }
        if (b.type === 'text') {
          if (!b.text.trim()) return null;
          return <Markdown key={i} compact className={s.text}>{b.text}</Markdown>;
        }
        if (b.type === 'tool_use') return <ToolCall key={i} block={b} verdict={meta.verdicts?.[b.id]} outcome={outcomeOf.get(b.id)} pending={pending} t={t} />;
        if (b.type === 'tool_result') {
          const outcome = outcomeOf.get(b.tool_use_id) ?? { exit: exitOf(b), error: b.is_error === true, ms: null };
          const bad = outcome.error || (outcome.exit != null && outcome.exit !== 0);
          return (
            <Fold
              key={i} tone={bad ? 'bad' : undefined} label={t('agentDrawer.chat.result')} preview={callOf.get(b.tool_use_id)}
              right={<><OutcomePill outcome={outcome} t={t} /><span className={s.bytes}>{fmtBytes(b.content.length)}</span></>}
            >
              <pre className={s.result}>{b.content || ' '}</pre>
            </Fold>
          );
        }
        return null;
      })}

      {assistant && (tokens || meta.cost != null || meta.ms != null) && (
        <footer className={s.turnFoot}>
          {tokens && <span>{t('agentDrawer.chat.tokens', { in: fmtCompact(tokens.input_tokens + cache), cache: fmtCompact(cache), out: fmtCompact(tokens.output_tokens) })}</span>}
          {meta.cost != null && <span>{meta.cost < 0.01 ? `$${meta.cost.toFixed(4)}` : fmtUsd(meta.cost)}</span>}
          {meta.ms != null && <span>{t('agentDrawer.chat.latency', { d: fmtSpan(meta.ms) })}</span>}
          {meta.stop_reason && meta.stop_reason !== 'end_turn' && meta.stop_reason !== 'tool_use' && <span className={s.stop}>{t('agentDrawer.chat.stop', { reason: meta.stop_reason })}</span>}
        </footer>
      )}
      {!assistant && results.length > 1 && <footer className={s.turnFoot}><span>{t('agentDrawer.chat.results', { n: results.length })}</span></footer>}
    </article>
  );
}, (a, b) => a.item === b.item && a.sig === b.sig && a.agentId === b.agentId && a.pending === b.pending);
