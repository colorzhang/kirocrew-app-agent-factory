// 对话 tab: the transcript in chronological order inside its own scroller — newest at the bottom, sticks to the
// bottom while live turns arrive, loads older pages when scrolled near the top (keeping the view anchored).
import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Activity } from '../../api/types';
import { ActivityDot } from '../../components/Activity';
import { EmptyState, Spinner } from '../../components/EmptyState';
import { useT } from '../../i18n';
import { itemKey, type StreamStatus, type TranscriptState } from './data';
import { exitOf, toolSummary, Turn, type ToolOutcome } from './Turn';
import s from './agent.module.css';

export interface LiveResult { exit_code?: number | null; ms?: number; ok?: boolean }

export interface TranscriptProps {
  agentId: string;
  state: TranscriptState;
  loadOlder: () => void;
  retry: () => void;
  /** tool.result events seen on the live stream, by tool_use id (exact exit code and duration). */
  liveResults: ReadonlyMap<string, LiveResult>;
  liveRev: number;
  simulated: boolean;
  runLive: boolean;
  stream: StreamStatus;
  /** What the agent is doing right now (shown as the last line while the run is live). */
  activity: Activity | null;
  detail: string | null;
}

export function Transcript({ agentId, state, loadOlder, retry, liveResults, liveRev, simulated, runLive, stream, activity, detail }: TranscriptProps) {
  const t = useT();
  const { items, phase, next, loadingOlder } = state;
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const anchor = useRef<{ first: string | null; top: number; count: number }>({ first: null, top: 0, count: 0 });
  const [unseen, setUnseen] = useState(0);

  // Lookups across turns: the call behind each result, and the outcome of each call.
  const { callOf, outcomeOf, sigs } = useMemo(() => {
    const callOf = new Map<string, string>();
    const outcomeOf = new Map<string, ToolOutcome>();
    for (const it of items) {
      for (const b of it.blocks) {
        if (b.type === 'tool_use') callOf.set(b.id, toolSummary(b));
        else if (b.type === 'tool_result') {
          const live = liveResults.get(b.tool_use_id);
          outcomeOf.set(b.tool_use_id, { exit: live?.exit_code ?? exitOf(b), error: b.is_error === true || live?.ok === false, ms: live?.ms ?? null });
        }
      }
    }
    for (const [id, live] of liveResults) {
      if (!outcomeOf.has(id)) outcomeOf.set(id, { exit: live.exit_code ?? null, error: live.ok === false, ms: live.ms ?? null });
    }
    const sigs = items.map((it) => {
      let sig = '';
      for (const b of it.blocks) {
        const o = outcomeOf.get(b.type === 'tool_use' ? b.id : b.type === 'tool_result' ? b.tool_use_id : '');
        if (o) sig += `${o.exit ?? '_'}${o.error ? 'e' : ''}${o.ms ?? ''};`;
      }
      return sig;
    });
    return { callOf, outcomeOf, sigs };
    // liveRev stands for the (mutable) liveResults map
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, liveRev]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (stick.current && unseen) setUnseen(0);
    if (el.scrollTop < 320 && next != null && !loadingOlder) loadOlder();
  };

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const first = items[0] ? itemKey(items[0]) : null;
    const prev = anchor.current;
    const firstEl = prev.first != null ? el.querySelector<HTMLElement>(`[data-key="${prev.first}"]`) : null;
    if (prev.first != null && first !== prev.first && firstEl) {
      el.scrollTop += firstEl.offsetTop - prev.top;          // an older page was prepended: keep what was on screen in place
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    } else if (items.length > prev.count && prev.count > 0) {
      setUnseen((n) => n + items.length - prev.count);
    }
    const nowFirst = first != null ? el.querySelector<HTMLElement>(`[data-key="${first}"]`) : null;
    anchor.current = { first, top: nowFirst?.offsetTop ?? 0, count: items.length };
    // a short first page that does not fill the scroller: pull the next one right away
    if (next != null && !loadingOlder && el.scrollHeight <= el.clientHeight + 320) loadOlder();
  }, [items, next, loadingOlder, loadOlder]);

  if (phase === 'loading' && items.length === 0) return <EmptyState kind="loading" title={t('agentDrawer.chat.loading')} />;
  if (phase === 'error' && items.length === 0) {
    return <EmptyState kind="error" title={t('agentDrawer.chat.loadFailed')} hint={state.error} action={<button type="button" className="af-btn af-btn--sm" onClick={() => retry()}>{t('common.actions.retry')}</button>} />;
  }
  if (items.length === 0) {
    return simulated
      ? <EmptyState icon="flask" title={t('agentDrawer.chat.emptySim')} hint={t('agentDrawer.chat.emptySimHint')} />
      : <EmptyState title={t('agentDrawer.chat.empty')} hint={t('agentDrawer.chat.emptyHint')} />;
  }

  const jump = () => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setUnseen(0);
  };

  return (
    <div className={s.chatWrap}>
      <div className={s.chat} ref={scroller} onScroll={onScroll}>
        <div className={s.chatEdge}>
          {next != null ? <><Spinner size={12} /> {t('agentDrawer.chat.older')}</> : t('agentDrawer.chat.start')}
        </div>
        {items.map((it, i) => {
          const prev = items[i - 1];
          const newSession = prev ? prev.session_no !== it.session_no : next == null || it.seq === 0;
          return (
            <Fragment key={itemKey(it)}>
              {newSession && (
                <div className={s.session}>
                  <span>{t('agentDrawer.chat.session', { n: it.session_no })}</span>
                  {prev && <em>{t('agentDrawer.chat.sessionReset')}</em>}
                </div>
              )}
              <div data-key={itemKey(it)}>
                {/* a call without a result is "running" only in the latest turn of a live run; older ones have their result on an unloaded page */}
                <Turn item={it} agentId={agentId} callOf={callOf} outcomeOf={outcomeOf} sig={sigs[i] ?? ''} pending={runLive && i === items.length - 1} />
              </div>
            </Fragment>
          );
        })}
        <div className={s.chatTail}>
          {runLive && activity && activity !== 'off' ? (
            <>
              <ActivityDot activity={activity} size={7} label />
              {detail && <span className={s.tailDetail}>{detail}</span>}
              <span className={s.tailNote}>{stream === 'retrying' ? t('agentDrawer.chat.streamLost') : t('agentDrawer.chat.live')}</span>
            </>
          ) : <span className={s.tailNote}>{runLive ? t('agentDrawer.chat.live') : t('agentDrawer.chat.liveOff')}</span>}
        </div>
      </div>
      {unseen > 0 && <button type="button" className={s.jump} onClick={jump}>{t('agentDrawer.chat.newItems', { n: unseen })}</button>}
    </div>
  );
}
