import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api/client';
import type { FactoryEvent } from '../../api/types';
import { Card } from '../../components/Card';
import { Confirm } from '../../components/Confirm';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { IterateDialog } from '../../components/IterateDialog';
import { TimeAgo } from '../../components/Time';
import { useT } from '../../i18n';
import { fmtRunTime } from '../../lib/format';
import { canIterate } from '../../lib/rounds';
import { getRunState, isRunLive, onEvent, tsToT, useCounter, useCurrentIteration, useLens, useRun, useRunId } from '../../store/run';
import { useViewT } from '../../store/view';
import s from './overview.module.css';

type Reminder = { ts: number; text: string };

const asReminder = (e: FactoryEvent): Reminder | null =>
  e.type === 'notice' && e.data.kind === 'reminder' ? { ts: e.ts, text: String(e.data.text ?? '') } : null;

/** All reminders seen so far (ring scan on mount, then live), oldest first. */
function useReminders(runId: string | null): Reminder[] {
  const [list, setList] = useState<Reminder[]>([]);
  useEffect(() => {
    setList(getRunState().events.map(asReminder).filter((r): r is Reminder => r != null));
    return onEvent('notice', (e) => {
      const r = asReminder(e);
      if (r) setList((prev) => (prev.some((p) => p.ts === r.ts && p.text === r.text) ? prev : [...prev.slice(-50), r]));
    });
  }, [runId]);
  return list;
}

export function LeadVoice() {
  const t = useT();
  const run = useRun();
  const runId = useRunId();
  const lens = useLens();
  const viewT = useViewT();
  const nudges = useCounter('nudges');
  const reminders = useReminders(runId);
  const [text, setText] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [sent, setSent] = useState(false);
  const [iterate, setIterate] = useState(false);
  const lastRound = useCurrentIteration();

  const quotes = useMemo(() => {
    const list = lens.announcements.filter((a) => viewT == null || a.ts == null || tsToT(a.ts) <= viewT);
    return list.map((a, i) => ({ ...a, i })).sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0) || b.i - a.i).slice(0, 3);
  }, [lens, viewT]);
  const reminder = [...reminders].reverse().find((r) => viewT == null || tsToT(r.ts) <= viewT);
  const live = isRunLive(run?.status);
  // the run has ended: the lead takes no more notes, but the factory takes another instruction
  const iterable = !live && viewT == null && canIterate(run?.status);
  const nextRound = (lastRound?.n ?? 1) + 1;
  const body = text.trim();

  return (
    <Card
      title={t('overview.lead.title')} num="6" fill className={s.rowCard} bodyClassName={s.leadBody}
      actions={viewT != null ? <span className={s.replay}>{t('overview.replayAt', { t: fmtRunTime(viewT) })}</span> : undefined}
      caption={t('overview.lead.caption')}
    >
      <div className={s.quotes}>
        {quotes.length === 0
          ? <EmptyState compact title={t('overview.lead.empty')} hint={lens.ok ? t('overview.lead.emptyHint') : t('overview.lead.lensPending')} />
          : quotes.map((q, i) => (
            <blockquote key={`${q.ts}-${q.i}`} className={i === 0 ? s.quoteLatest : s.quote}>
              <p>{q.body}</p>
              <footer><span className="mono">{q.author ?? 'lead'}</span> · {q.ts != null ? <TimeAgo ts={q.ts} /> : '–'}</footer>
            </blockquote>
          ))}
      </div>
      <div className={s.reminder}>
        <span className={s.reminderTag}>{t('overview.lead.reminder')}</span>
        {reminder
          ? <><span className={s.reminderText} title={reminder.text}>{reminder.text}</span><TimeAgo ts={reminder.ts} className={s.reminderTime} /></>
          : <span className="muted">{t('overview.lead.noReminder')}</span>}
      </div>
      {iterable ? (
        <>
          <button type="button" className={`af-btn af-btn--primary ${s.iterateBtn}`} data-action="iterate" onClick={() => setIterate(true)}>
            <Icon name="iterations" size={14} />{t('common.round.send')}
          </button>
          <div className={s.nudgeNote} title={t('common.round.sendHint', { n: nextRound })}>{t('common.round.sendHint', { n: nextRound })}</div>
          <IterateDialog open={iterate} onClose={() => setIterate(false)} />
        </>
      ) : (
        <>
          <form className={s.nudge} onSubmit={(e) => { e.preventDefault(); if (body && live) setConfirm(true); }}>
            <input
              className="af-input" value={text} maxLength={2000} disabled={!live}
              placeholder={live ? t('overview.lead.nudgePh') : t('overview.lead.nudgeEnded')} aria-label={t('overview.lead.nudgeLabel')}
              onChange={(e) => { setText(e.target.value); setSent(false); }}
            />
            <button type="submit" className="af-btn af-btn--primary" disabled={!body || !live}>{t('common.actions.send')}</button>
          </form>
          <div className={s.nudgeNote}>
            {sent ? <span className={s.up}>{t('overview.lead.nudgeSent')}</span> : t('overview.lead.nudgeNote', { n: nudges })}
          </div>
        </>
      )}
      <Confirm
        open={confirm} title={t('overview.lead.confirmTitle')} confirmLabel={t('common.actions.send')}
        body={<><p>{t('overview.lead.confirmBody')}</p><blockquote className={s.confirmQuote}>{body}</blockquote></>}
        onConfirm={async () => {
          if (!runId) return;
          await api.nudge(runId, body);
          setText('');
          setSent(true);
        }}
        onClose={() => setConfirm(false)}
      />
    </Card>
  );
}
