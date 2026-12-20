import { useMemo, type ReactNode } from 'react';
import type { Activity } from '../../api/types';
import { ACTIVITY_CODES } from '../../api/types';
import { activityVar } from '../../components/Activity';
import { NumberTween } from '../../components/NumberTween';
import { toneVar } from '../../components/Pill';
import { ProgressBar, RingProgress } from '../../components/Progress';
import { Sparkline } from '../../components/Sparkline';
import { Tooltip } from '../../components/Tooltip';
import { useT } from '../../i18n';
import { cx, fmtCompact, fmtCredits, fmtInt, fmtPct, fmtUsd } from '../../lib/format';
import { roundTone } from '../../lib/rounds';
import { useRoundViews } from '../../store/rounds';
import { getLiveT, useAgents, useCounters, usePassed, useRun } from '../../store/run';
import { useSample, useTimeline } from '../../store/timeline';
import { ACTIVITIES } from '../../theme/colors';
import { passedInLastHour, useRates } from './pulse';
import s from './overview.module.css';

const RATE_KEYS = ['tool_calls', 'cost_usd'] as const;

function Cell({ label, hint, wide, children }: { label: ReactNode; hint?: string; wide?: boolean; children: ReactNode }) {
  return (
    <section className={cx(s.kn, wide && s.knWide)}>
      <Tooltip content={hint}><div className={s.knLabel}>{label}</div></Tooltip>
      {children}
    </section>
  );
}

function Trio({ items }: { items: { label: string; value: number | null; color?: string; format?: (n: number) => string }[] }) {
  return (
    <div className={s.trio}>
      {items.map((it) => (
        <div key={it.label} className={s.trioItem}>
          <span className={s.trioValue} style={it.color ? { color: it.color } : undefined}><NumberTween value={it.value} format={it.format ?? fmtCompact} /></span>
          <span className={s.trioLabel}>{it.label}</span>
        </div>
      ))}
    </div>
  );
}

/** Per-step increase of a cumulative series (for rate sparklines). */
function diffs(col: readonly number[] | undefined, end: number): number[] {
  if (!col) return [];
  const out: number[] = [];
  for (let i = Math.max(1, end - 90); i <= end && i < col.length; i++) out.push(Math.max(0, col[i]! - col[i - 1]!));
  return out;
}

export function KeyNumbers() {
  const t = useT();
  const run = useRun();
  const c = useCounters();
  const agents = useAgents();
  const passed = usePassed();
  const sample = useSample();
  const tl = useTimeline();
  const rates = useRates(RATE_KEYS);
  const rounds = useRoundViews(5000);
  const round = rounds.length > 1 ? rounds[rounds.length - 1] : undefined;
  const replay = sample != null;
  const v = sample?.series;
  const T = sample ? sample.t : getLiveT();

  const passedN = sample ? sample.passedCount : c.features_passed;
  const total = rounds[rounds.length - 1]?.featuresTotal ?? c.features_total;      // in replay: the checklist as it was then
  const lastHour = passedInLastHour(passed, T);

  const end = sample ? sample.i1 : tl ? tl.t.length - 1 : -1;
  const spark = useMemo(() => ({
    passed: tl ? tl.series.features_passed.slice(0, end + 1) : [],
    active: tl ? tl.series.agents_active.slice(Math.max(0, end - 90), end + 1) : [],
    tools: diffs(tl?.series.tool_calls, end),
    cost: tl ? tl.series.cost_usd.slice(0, end + 1) : [],
  }), [tl, end]);

  const byActivity = useMemo(() => {
    const counts = {} as Record<Activity, number>;
    for (const a of ACTIVITIES) counts[a] = 0;
    if (sample) {
      sample.agents.forEach((id, i) => { if (id !== 'planner') counts[ACTIVITY_CODES[sample.activityCodes[i] ?? 'o'] ?? 'off']++; });
    } else {
      for (const a of agents) if (a.role !== 'planner') counts[a.activity]++;
    }
    return counts;
  }, [agents, sample]);
  const teamN = ACTIVITIES.reduce((n, a) => n + byActivity[a], 0);
  const topActs = ACTIVITIES.filter((a) => byActivity[a] > 0).sort((a, b) => byActivity[b] - byActivity[a]).slice(0, 3);

  const tokIn = v ? v.tokens_in + v.cache_read : c.tokens_in + c.cache_read + c.cache_write;
  const tokOut = v ? v.tokens_out : c.tokens_out;
  const cacheRead = v ? v.cache_read : c.cache_read;
  const cost = v ? v.cost_usd : c.cost_usd;
  // Kiro Crew meters credits and counts no tokens: only a run from when the control plane asked Amazon Bedrock has
  // any. The timeline keeps cost, not credits: at the cursor they are the cost at the run's own rate.
  const credits = v ? (c.cost_usd > 0 ? (v.cost_usd * c.credits) / c.cost_usd : 0) : c.credits;
  const budget = run?.config.budget_usd ?? 0;
  const pending = replay ? 0 : c.blocks_pending;

  return (
    <div className={s.numbers}>
      <Cell wide label={t('overview.kn.accepted')} hint={t('overview.kn.acceptedHint')}>
        <div className={s.accept}>
          <RingProgress value={passedN} max={total || 1} size={104} stroke={9} tone={total > 0 && passedN >= total ? 'ok' : 'accent'}>
            <span className={s.ringPct}>{total > 0 ? fmtPct(passedN / total) : '–'}</span>
          </RingProgress>
          <div className={s.acceptMain}>
            <div className={s.acceptValue}>
              <NumberTween value={passedN} /><span className={s.acceptTotal}>/ {total > 0 ? fmtInt(total) : '–'}</span>
            </div>
            <div className={s.knSub}>
              <span className={lastHour > 0 ? s.up : undefined}>{t('overview.lastHour', { n: lastHour })}</span>
              {total > 0 && <span> · {t('overview.kn.remaining', { n: Math.max(0, total - passedN) })}</span>}
            </div>
            {round && (
              <div className={s.knSub}>
                <span style={{ color: toneVar(roundTone(round.n)) }}>{t('common.round.label', { n: round.n })}</span>
                <span> · {t('overview.kn.round', { done: fmtInt(round.done), scope: fmtInt(round.scope) })}</span>
              </div>
            )}
          </div>
          <div className={s.acceptSpark}>
            <Sparkline data={spark.passed} height={64} color="accent" step max={total || undefined} />
            <div className={s.sparkCap}>{t('overview.kn.sparkPassed')}</div>
          </div>
        </div>
      </Cell>

      <Cell label={t('overview.kn.agents')} hint={t('overview.kn.agentsHint')}>
        <div className={s.knRow}>
          <div className={s.knValue}>
            <NumberTween value={v ? Math.round(v.agents_active) : c.agents_active} /><span className={s.knOf}>/ {fmtInt(replay ? teamN : c.agents_total)}</span>
          </div>
          <div className={s.knSpark}><Sparkline data={spark.active} height={30} color="accent2" min={0} /></div>
        </div>
        <div className={s.actBar} aria-hidden>
          {ACTIVITIES.map((a) => byActivity[a] > 0 && <i key={a} style={{ flexGrow: byActivity[a], background: activityVar(a) }} />)}
        </div>
        <div className={s.knSub}>
          {topActs.length ? topActs.map((a) => (
            <span key={a} className={s.actItem}><i style={{ background: activityVar(a) }} />{t(`common.activity.${a}`)} {byActivity[a]}</span>
          )) : t('overview.kn.noAgents')}
        </div>
      </Cell>

      <Cell label={t('overview.kn.mrs')} hint={t('overview.kn.mrsHint')}>
        <Trio items={[
          { label: t('overview.kn.merged'), value: v ? Math.round(v.mrs_merged) : c.mrs_merged, color: 'var(--ok)' },
          { label: t('overview.kn.rejected'), value: v ? Math.round(v.mrs_rejected) : c.mrs_rejected, color: 'var(--bad)' },
          { label: t('overview.kn.queued'), value: replay ? null : c.mrs_queued, color: 'var(--blue)' },
        ]} />
        <div className={s.knSub}>
          {t('overview.kn.opened', { n: fmtInt(v ? v.mrs_opened : c.mrs_opened) })}
          {!replay && c.mrs_conflict > 0 && <span> · {t('overview.kn.conflict', { n: c.mrs_conflict })}</span>}
        </div>
      </Cell>

      <Cell label={t('overview.kn.tools')} hint={t('overview.kn.toolsHint')}>
        <div className={s.knRow}>
          <div className={s.knValue}><NumberTween value={v ? v.tool_calls : c.tool_calls} /></div>
          <div className={s.knSpark}><Sparkline data={spark.tools} height={30} color="violet" min={0} /></div>
        </div>
        <div className={s.knSub}>
          {t('overview.kn.perMin', { n: fmtInt(rates.tool_calls / 60) })} · {t('overview.kn.llmCalls', { n: fmtCompact(v ? v.llm_calls : c.llm_calls) })}
        </div>
      </Cell>

      {c.tokens_in + c.tokens_out > 0 ? (
        <Cell label={t('overview.kn.tokens')} hint={t('overview.kn.tokensHint')}>
          <Trio items={[
            { label: t('overview.kn.tokIn'), value: tokIn },
            { label: t('overview.kn.tokOut'), value: tokOut },
          ]} />
          <div className={s.knSub}>{t('overview.kn.cacheShare', { pct: tokIn > 0 ? fmtPct(cacheRead / tokIn) : '–' })}</div>
        </Cell>
      ) : (
        <Cell label={t('overview.kn.credits')} hint={t('overview.kn.creditsHint')}>
          <div className={s.knRow}>
            <div className={s.knValue}><NumberTween value={credits} format={fmtCredits} /></div>
          </div>
          <div className={s.knSub}>{t('overview.kn.llmCalls', { n: fmtCompact(v ? v.llm_calls : c.llm_calls) })}</div>
        </Cell>
      )}

      <Cell label={t('overview.kn.cost')} hint={t('overview.kn.costHint')}>
        <div className={s.knRow}>
          <div className={s.knValue}>
            <NumberTween value={cost} format={fmtUsd} /><span className={s.knOf}>/ {fmtUsd(budget, { cents: false })}</span>
          </div>
        </div>
        <ProgressBar value={cost} max={budget || 1} warnAt={0.7} badAt={0.9} height={5} />
        <div className={s.knSub}>
          {budget > 0 ? fmtPct(cost / budget, cost / budget < 0.1 ? 1 : 0) : '–'} · {t('overview.kn.perHour', { v: fmtUsd(rates.cost_usd) })}
        </div>
      </Cell>

      <Cell label={t('overview.kn.monitor')} hint={replay ? t('overview.kn.monitorReplayHint') : t('overview.kn.monitorHint')}>
        <div className={s.monitorRow}>
          <Trio items={[
            { label: t('overview.kn.checked'), value: v ? v.tool_calls : c.monitor_checked },
            { label: t('overview.kn.flagged'), value: v ? Math.round(v.monitor_flagged) : c.monitor_flagged, color: 'var(--warn)' },
            { label: t('overview.kn.blocked'), value: v ? Math.round(v.monitor_blocked) : c.monitor_blocked, color: 'var(--bad)' },
            { label: t('overview.kn.findings'), value: replay ? null : c.findings, color: 'var(--violet)' },
          ]} />
          <div className={cx(s.pending, pending > 0 && s.pendingOn)}>
            {pending > 0 ? t('overview.kn.pending', { n: pending }) : replay ? t('overview.kn.replayNote') : t('overview.kn.noPending')}
          </div>
        </div>
      </Cell>
    </div>
  );
}
