import type { CSSProperties } from 'react';
import { Card } from '../../components/Card';
import { toneVar } from '../../components/Pill';
import { ProgressBar } from '../../components/Progress';
import { RoundBadge } from '../../components/RoundBadge';
import { TimeAgo } from '../../components/Time';
import { useT, type TFn } from '../../i18n';
import { cx, fmtDateTime, fmtInt, fmtSpan, fmtUsd } from '../../lib/format';
import { roundTone } from '../../lib/rounds';
import { useIterations } from '../../store/run';
import { total, type RoundRow, type RoundsProps } from './model';
import { PhasePill, SendButton, useSendState } from './shared';
import s from './iterations.module.css';

/** What the factory made of an instruction, in one or two sentences composed from the round's numbers. */
function outcome(t: TFn, r: RoundRow): string[] {
  const { v } = r;
  const it = v.it;
  const out: string[] = [];
  const specLanded = it.spec_at != null || it.started_at != null || r.specV != null || r.added > 0;
  if (specLanded) {
    const marks = [
      r.revised > 0 && t('common.round.revised', { n: r.revised }),
      r.reopened > 0 && t('common.round.reopened', { n: r.reopened }),
    ].filter((x): x is string => typeof x === 'string').join(t('rounds.log.sep'));
    const version = r.specV != null ? ` v${r.specV}` : '';
    out.push(t(marks ? 'rounds.log.specMarks' : 'rounds.log.spec', { v: version, added: r.added, marks }));
  } else {
    out.push(v.live ? t('rounds.log.specRunning', { cost: fmtUsd(r.cost) }) : t('rounds.log.specNone'));
  }
  const work = { done: v.done, scope: v.scope, time: fmtSpan(v.durationS * 1000), cost: fmtUsd(r.cost), mrs: fmtInt(total(v, 'mrs_merged')) };
  if (v.live) {
    if (v.phase === 'approval') out.push(t('rounds.log.waiting'));
    else if (v.phase === 'provisioning') out.push(t('rounds.log.provisioning'));
    else if (v.phase === 'dev' || v.phase === 'held') out.push(t(v.phase === 'held' ? 'rounds.log.held' : 'rounds.log.working', work));
  } else {
    if (it.started_at != null || v.durationS > 0) out.push(t('rounds.log.worked', work));
    // The reason is the server's own wording; drop its closing punctuation so the sentence does not end twice.
    const reason = it.reason?.replace(/[.。\s]+$/, '');
    out.push(v.phase === 'failed' && reason ? t('rounds.log.end.failedWhy', { reason }) : t(`rounds.log.end.${v.phase === 'done' || v.phase === 'ended' ? v.phase : 'failed'}`));
  }
  return out;
}

/** 9.7 指令记录: the conversation between the operator and the factory, one exchange per round. */
export function InstructionLog({ rows, selected, onSelect, replay }: RoundsProps) {
  const t = useT();
  const send = useSendState(replay);
  // The next round's number comes from the run, not from the rows: in replay the rows stop at the cursor.
  const iterations = useIterations();
  const nextN = (iterations[iterations.length - 1]?.n ?? 0) + 1;
  return (
    <Card span={12} num="9.7" title={t('rounds.log.title')} caption={t('rounds.log.caption')}>
      <ol className={s.thread}>
        {rows.map((r) => {
          const it = r.v.it;
          return (
            <li key={r.n} className={cx(s.turn, r.n === selected.n && s.turnOn)} style={{ '--rc': toneVar(roundTone(r.n)) } as CSSProperties}>
              <div className={s.say}>
                <div className={s.sayHead}>
                  <span className={s.sayWho}>{t('rounds.log.operator')}</span>
                  <span>{t(r.n === 1 ? 'common.round.brief' : 'common.round.instruction')}</span>
                  <TimeAgo ts={it.created_at} />
                  <span className="mono">{fmtDateTime(it.created_at)}</span>
                </div>
                <p className={s.sayText}>{it.brief || t('rounds.selected.noBrief')}</p>
              </div>
              <div className={s.node}>
                <button type="button" className={s.nodeBtn} onClick={() => onSelect(r.n)} aria-pressed={r.n === selected.n} title={t('common.round.label', { n: r.n })}>
                  <RoundBadge n={r.n} size="md" variant={r.n === selected.n ? 'solid' : 'outline'} />
                </button>
              </div>
              <div className={cx(s.say, s.reply)}>
                <div className={s.sayHead}>
                  <span className={s.sayWho}>{t('rounds.log.factory')}</span>
                  <PhasePill v={r.v} size="sm" />
                  <span className={s.replyDone}>{r.v.done} / {r.v.scope}</span>
                </div>
                <p className={s.replyText}>{outcome(t, r).join(t('rounds.log.join'))}</p>
                <ProgressBar value={r.v.done} max={r.v.scope || 1} tone={roundTone(r.n)} height={3} />
              </div>
            </li>
          );
        })}
        <li className={s.turn}>
          <div className={cx(s.composer, send === 'send' && s.composerOn)}>
            <RoundBadge n={nextN} size="md" />
            <span className={s.composerText}>
              {send === 'send' ? t('common.round.sendHint', { n: nextN }) : t(send === 'replay' ? 'rounds.send.replay' : 'common.round.notYet')}
            </span>
            {send === 'send' && <SendButton />}
          </div>
        </li>
      </ol>
    </Card>
  );
}
