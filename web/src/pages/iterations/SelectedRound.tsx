import type { CSSProperties, ReactNode } from 'react';
import { Card } from '../../components/Card';
import { Icon } from '../../components/Icon';
import { Pill, toneVar } from '../../components/Pill';
import { ProgressBar } from '../../components/Progress';
import { RoundBadge } from '../../components/RoundBadge';
import type { Tone } from '../../components/Stat';
import { TimeAgo } from '../../components/Time';
import { useT, type TFn } from '../../i18n';
import { cx, fmtCompact, fmtDateTime, fmtInt, fmtPct, fmtSpan, fmtUsd } from '../../lib/format';
import { ROUND_PHASE_TONE, roundTone, type RoundPhase, type RoundView } from '../../lib/rounds';
import { fmtRate, total, type RoundsProps } from './model';
import { PhasePill, SendButton, useSendState } from './shared';
import s from './iterations.module.css';

interface Step { key: string; label: string; time: string; state: 'done' | 'active' | 'todo'; tone: Tone; pulse: boolean; title?: string }

/** Index of the step a live round is on (see buildSteps); phases past the team's work have none. */
const ACTIVE_STEP: Partial<Record<RoundPhase, number>> = { spec: 1, approval: 2, provisioning: 3, dev: 3, held: 3 };

/** 指令 → 规格 → 批准 → 团队开发 → 验收通过, each with its wall-clock time. Approval has no timestamp of its own: it shows the wait. */
function buildSteps(t: TFn, v: RoundView): Step[] {
  const it = v.it;
  const active = v.live ? ACTIVE_STEP[v.phase] ?? -1 : -1;
  const started = it.started_at != null;
  const own = roundTone(v.n);
  const end = ROUND_PHASE_TONE[v.phase];
  const wait = it.spec_at != null && it.started_at != null ? `+${fmtSpan(Math.max(0, it.started_at - it.spec_at))}` : '–';
  const steps: [string, string, string, boolean, string?][] = [
    ['instruction', t('rounds.steps.instruction'), fmtDateTime(it.created_at), true],
    ['spec', t('rounds.steps.spec'), fmtDateTime(it.spec_at), it.spec_at != null || started],
    ['approval', t('rounds.steps.approval'), wait, started || v.phase === 'provisioning', t('rounds.steps.approvalHint')],
    ['dev', t('rounds.steps.dev'), fmtDateTime(it.started_at), started],
    [
      'end', v.phase === 'ended' || v.phase === 'failed' ? t(`common.round.phase.${v.phase}`) : t('rounds.steps.green'),
      v.live ? '–' : fmtDateTime(it.ended_at), !v.live, !v.live && it.reason ? it.reason : undefined,
    ],
  ];
  return steps.map(([key, label, time, reached, title], i) => ({
    key, label, time, title,
    state: i === active ? 'active' : reached ? 'done' : 'todo',
    tone: i === active || key === 'end' ? end : own,
    pulse: i === active && v.phase !== 'held',
  }));
}

function Tile({ label, title, children }: { label: string; title?: string; children: ReactNode }) {
  return (
    <div className={s.tile} title={title}>
      <div className={s.tileLabel}>{label}</div>
      <div className={s.tileValue}>{children}</div>
    </div>
  );
}

/** 9.2 所选轮: the instruction, where the round is, and what it took. */
export function SelectedRound({ rows, selected, onSelect, replay }: RoundsProps) {
  const t = useT();
  const send = useSendState(replay);
  const { v } = selected;
  const it = v.it;
  const tone = roundTone(v.n);
  const at = rows.indexOf(selected);
  const prev = rows[at - 1], next = rows[at + 1];
  const steps = buildSteps(t, v);
  const budgetS = it.max_hours * 3600;
  const dash = <span className={s.dim}>–</span>;
  const sep = <span className={s.dim}> / </span>;
  return (
    <Card
      num="9.2" title={t('rounds.selected.title')} className={s.sideCard} bodyClassName={s.sideBody} caption={t('rounds.selected.caption')}
      actions={(
        <div className={s.pager}>
          <span className="mono">{t('common.round.of', { n: v.n, total: rows.length })}</span>
          <button type="button" className={s.pagerBtn} disabled={!prev} onClick={() => prev && onSelect(prev.n)} title={t('rounds.selected.prev')} aria-label={t('rounds.selected.prev')}>
            <Icon name="chevronRight" size={14} style={{ transform: 'rotate(180deg)' }} />
          </button>
          <button type="button" className={s.pagerBtn} disabled={!next} onClick={() => next && onSelect(next.n)} title={t('rounds.selected.next')} aria-label={t('rounds.selected.next')}>
            <Icon name="chevronRight" size={14} />
          </button>
        </div>
      )}
    >
      <div className={s.selHead}>
        <RoundBadge n={v.n} size="md" />
        <b className={s.selName}>{t('common.round.label', { n: v.n })}</b>
        <PhasePill v={v} />
        {v.current && rows.length > 1 && <span className={s.selCurrent}>{t('common.round.current')}</span>}
        <TimeAgo ts={it.created_at} className={s.selSent} />
      </div>

      <blockquote className={s.quote} style={{ borderLeftColor: toneVar(tone) }}>
        {it.brief || <span className={s.dim}>{t('rounds.selected.noBrief')}</span>}
      </blockquote>

      <ol className={s.steps}>
        {steps.map((st) => (
          <li key={st.key} className={cx(s.step, s[`step_${st.state}`])} style={{ '--tone': toneVar(st.tone) } as CSSProperties} title={st.title}>
            <i className={cx(s.stepDot, st.pulse && s.stepPulse)} />
            <span className={s.stepLabel}>{st.label}</span>
            <span className={s.stepTime}>{st.time}</span>
          </li>
        ))}
      </ol>

      <div className={s.stats}>
        <div className={cx(s.tile, s.tileWide)}>
          <div className={s.tileLabel}>{t('rounds.stat.done')}</div>
          <div className={s.doneRow}>
            <span className={s.doneValue}>{v.done}<small> / {v.scope}</small></span>
            <span className={s.donePct}>{fmtPct(v.scope > 0 ? v.done / v.scope : null)}</span>
            <span className={s.doneMarks}>
              <Pill size="sm" tone="ink" title={t('common.round.addedHint')}>{t('common.round.added', { n: selected.added })}</Pill>
              <Pill size="sm" tone={selected.revised ? 'violet' : 'muted'} title={t('common.round.revisedHint')}>{t('common.round.revised', { n: selected.revised })}</Pill>
              <Pill size="sm" tone={selected.reopened ? 'warn' : 'muted'} title={t('common.round.reopenedHint')}>{t('common.round.reopened', { n: selected.reopened })}</Pill>
              {selected.carried > 0 && <Pill size="sm" tone="muted" title={t('rounds.stat.carriedHint')}>{t('common.round.carried', { n: selected.carried })}</Pill>}
            </span>
          </div>
          <ProgressBar value={v.done} max={v.scope || 1} tone={tone} height={6} />
        </div>

        <div className={cx(s.tile, s.tileHalf)} title={t('rounds.stat.teamTimeHint')}>
          <div className={s.tileLabel}>{t('rounds.stat.teamTime')}</div>
          <div className={s.tileValue}>
            {it.started_at != null || v.durationS > 0 ? fmtSpan(v.durationS * 1000) : dash}
            <small> / {t('common.units.h', { n: it.max_hours })}</small>
          </div>
          <ProgressBar value={v.durationS} max={budgetS || 1} tone="accent2" warnAt={0.85} badAt={1} height={4} />
        </div>
        <div className={cx(s.tile, s.tileHalf)} title={t('rounds.stat.costHint', { spec: fmtUsd(v.specCost), dev: fmtUsd(v.devCost) })}>
          <div className={s.tileLabel}>{t('rounds.stat.cost')}</div>
          <div className={s.tileValue}>
            {fmtUsd(selected.cost)}
            <small> / {fmtUsd(it.budget_usd)}</small>
          </div>
          <ProgressBar
            value={selected.cost} max={it.budget_usd || 1} height={4}
            parts={[
              { value: v.specCost ?? 0, color: 'color-mix(in srgb, var(--violet) 45%, transparent)', title: `${t('rounds.stat.specCost')} ${fmtUsd(v.specCost)}` },
              { value: v.devCost, color: toneVar(tone), title: `${t('rounds.stat.devCost')} ${fmtUsd(v.devCost)}` },
            ]}
          />
        </div>

        <Tile label={t('rounds.stat.specV')}>{selected.specV != null ? `v${selected.specV}` : dash}</Tile>
        <Tile label={t('rounds.stat.specTime')} title={t('rounds.stat.specTimeHint')}>{v.specMs != null ? fmtSpan(v.specMs) : dash}</Tile>
        <Tile label={t('rounds.stat.team')}>{t('rounds.stat.teamValue', { n: it.team_size })}</Tile>
        <Tile label={t('rounds.stat.tokens')}>{fmtCompact(v.totals.tokens_in)}{sep}{fmtCompact(v.totals.tokens_out)}</Tile>
        <Tile label={t('rounds.stat.mrs')} title={t('rounds.stat.mrsHint')}>
          <span className={s.okText}>{fmtInt(total(v, 'mrs_merged'))}</span>{sep}<span className={s.badText}>{fmtInt(total(v, 'mrs_rejected'))}</span>{sep}<span className={s.warnText}>{fmtInt(total(v, 'mrs_conflict'))}</span>
        </Tile>
        <Tile label={t('rounds.stat.gates')}>
          {fmtInt(total(v, 'gates_run'))}{sep}<span className={total(v, 'gates_failed') > 0 ? s.badText : s.dim}>{fmtInt(total(v, 'gates_failed'))}</span>
        </Tile>
        <Tile label={t('rounds.stat.commits')}>{fmtInt(total(v, 'commits'))}</Tile>
        <Tile label={t('rounds.stat.loc')}>
          <span className={s.okText}>+{fmtCompact(v.totals.loc_added)}</span>{sep}<span className={s.badText}>−{fmtCompact(v.totals.loc_deleted)}</span>
        </Tile>
        <Tile label={t('rounds.stat.tools')}>{fmtCompact(v.totals.tool_calls)}</Tile>
        <Tile label={t('rounds.stat.monitor')}>
          <span className={total(v, 'monitor_flagged') > 0 ? s.warnText : s.dim}>{fmtInt(total(v, 'monitor_flagged'))}</span>{sep}<span className={total(v, 'monitor_blocked') > 0 ? s.badText : s.dim}>{fmtInt(total(v, 'monitor_blocked'))}</span>
        </Tile>
        <Tile label={t('rounds.stat.perFeature')} title={t('rounds.stat.perFeatureHint')}>{selected.perFeature != null ? fmtUsd(selected.perFeature) : dash}</Tile>
        <Tile label={t('rounds.stat.perHour')} title={t('rounds.stat.perHourHint')}>{selected.perHour != null ? fmtRate(selected.perHour) : dash}</Tile>
      </div>

      <div className={s.sideFoot}>
        {send === 'send' ? <SendButton /> : <span className={s.notYet}>{t(send === 'replay' ? 'rounds.send.replay' : 'common.round.notYet')}</span>}
      </div>
    </Card>
  );
}
