import type { ReactNode } from 'react';
import { Card } from '../../components/Card';
import { ProgressBar } from '../../components/Progress';
import { RoundBadge } from '../../components/RoundBadge';
import type { Tone } from '../../components/Stat';
import { useT } from '../../i18n';
import { cx, fmtCompact, fmtInt, fmtSpan, fmtUsd } from '../../lib/format';
import { roundTone, type RoundTotals } from '../../lib/rounds';
import { fmtRate, sumRows, type RoundsProps } from './model';
import { PhasePill } from './shared';
import dt from '../../components/DataTable.module.css';
import s from './iterations.module.css';

/** The numbers of one table line: a round, or the whole run. */
interface Line {
  specV: number | null;
  added: number; revised: number; reopened: number;
  done: number; scope: number;
  durationS: number;
  specMs: number | null;
  cost: number;
  perFeature: number | null;
  perHour: number | null;
  totals: RoundTotals;
  tone: Tone;
}

/** Counters are fractional in replay (interpolated): fmtInt rounds them, the `>= 0.5` tests mirror that rounding. */
function metricCells(line: Line): ReactNode {
  const m = line.totals;
  const sep = <span className={s.dim}> / </span>;
  const gatesRun = Math.round(m.gates_run), gatesFailed = Math.round(m.gates_failed);
  return (
    <>
      <td className={dt.mono}>{line.specV != null ? `v${line.specV}` : '–'}</td>
      <td className={dt.mono}>
        +{line.added}{sep}<span className={line.revised ? undefined : s.dim}>{line.revised}</span>{sep}<span className={line.reopened ? s.warnText : s.dim}>{line.reopened}</span>
      </td>
      <td className={dt.mono}>
        <span className={s.doneCell}>
          <span>{line.done}<span className={s.dim}> / {line.scope}</span></span>
          <ProgressBar value={line.done} max={line.scope || 1} tone={line.tone} height={4} className={s.miniBar} />
        </span>
      </td>
      <td className={cx(dt.mono, s.groupStart)}>{line.durationS > 0 ? fmtSpan(line.durationS * 1000) : '–'}</td>
      <td className={dt.mono}>{line.specMs != null ? fmtSpan(line.specMs) : '–'}</td>
      <td className={cx(dt.mono, s.groupStart)}>{fmtUsd(line.cost)}</td>
      <td className={dt.mono}>{fmtUsd(line.perFeature)}</td>
      <td className={dt.mono}>{fmtRate(line.perHour)}</td>
      <td className={cx(dt.mono, s.groupStart)}>
        <span className={s.okText}>{fmtInt(m.mrs_merged)}</span>{sep}<span className={m.mrs_rejected >= 0.5 ? s.badText : s.dim}>{fmtInt(m.mrs_rejected)}</span>{sep}<span className={m.mrs_conflict >= 0.5 ? s.warnText : s.dim}>{fmtInt(m.mrs_conflict)}</span>
      </td>
      <td className={dt.mono}>{fmtInt(Math.max(0, gatesRun - gatesFailed))}<span className={s.dim}> / {fmtInt(gatesRun)}</span></td>
      <td className={dt.mono}>{fmtInt(m.commits)}</td>
      <td className={dt.mono}><span className={s.okText}>+{fmtCompact(m.loc_added)}</span>{sep}<span className={s.badText}>−{fmtCompact(m.loc_deleted)}</span></td>
      <td className={cx(dt.mono, s.groupStart)}>{fmtCompact(m.tool_calls)}</td>
      <td className={dt.mono}>
        <span className={m.monitor_flagged >= 0.5 ? s.warnText : s.dim}>{fmtInt(m.monitor_flagged)}</span>{sep}<span className={m.monitor_blocked >= 0.5 ? s.badText : s.dim}>{fmtInt(m.monitor_blocked)}</span>
      </td>
    </>
  );
}

/** 9.5 轮次对比: one row per round, newest first, and the run's totals. */
export function CompareTable({ rows, selected, onSelect }: RoundsProps) {
  const t = useT();
  const sum = sumRows(rows);
  return (
    <Card span={12} flush num="9.5" title={t('rounds.table.title')} caption={t('rounds.table.caption')}>
      <div className={dt.wrap}>
        <table className={cx(dt.table, dt.dense, s.table)}>
          <thead>
            <tr className={s.groupRow}>
              <th colSpan={3}>{t('rounds.table.group.round')}</th>
              <th colSpan={3}>{t('rounds.table.group.checklist')}</th>
              <th colSpan={2} className={s.groupStart}>{t('rounds.table.group.time')}</th>
              <th colSpan={3} className={s.groupStart}>{t('rounds.table.group.cost')}</th>
              <th colSpan={4} className={s.groupStart}>{t('rounds.table.group.code')}</th>
              <th colSpan={2} className={s.groupStart}>{t('rounds.table.group.safety')}</th>
            </tr>
            <tr>
              <th>{t('rounds.table.round')}</th>
              <th className={s.instrHead}><span>{t('common.round.instruction')}</span></th>
              <th>{t('rounds.table.phase')}</th>
              <th>{t('rounds.table.specV')}</th>
              <th title={`${t('common.round.addedHint')} / ${t('common.round.revisedHint')} / ${t('common.round.reopenedHint')}`}>{t('rounds.table.features')}</th>
              <th title={t('rounds.table.doneHint')}>{t('rounds.table.done')}</th>
              <th className={s.groupStart} title={t('rounds.stat.teamTimeHint')}>{t('rounds.table.teamTime')}</th>
              <th title={t('rounds.stat.specTimeHint')}>{t('rounds.table.specTime')}</th>
              <th className={s.groupStart}>{t('rounds.table.cost')}</th>
              <th title={t('rounds.stat.perFeatureHint')}>{t('rounds.table.perFeature')}</th>
              <th title={t('rounds.stat.perHourHint')}>{t('rounds.table.perHour')}</th>
              <th className={s.groupStart} title={t('rounds.stat.mrsHint')}>{t('rounds.table.mrs')}</th>
              <th>{t('rounds.table.gates')}</th>
              <th>{t('rounds.table.commits')}</th>
              <th>{t('rounds.table.loc')}</th>
              <th className={s.groupStart}>{t('rounds.table.tools')}</th>
              <th>{t('rounds.table.monitor')}</th>
            </tr>
          </thead>
          <tbody>
            {[...rows].reverse().map((r) => (
              <tr
                key={r.n} className={cx(dt.clickable, r.n === selected.n && dt.selected)} tabIndex={0}
                onClick={() => onSelect(r.n)} onKeyDown={(e) => { if (e.key === 'Enter') onSelect(r.n); }}
              >
                <td><RoundBadge n={r.n} /></td>
                <td className={dt.truncate} title={r.v.it.brief}>{r.v.it.brief || '–'}</td>
                <td><PhasePill v={r.v} size="sm" /></td>
                {metricCells({
                  specV: r.specV, added: r.added, revised: r.revised, reopened: r.reopened, done: r.v.done, scope: r.v.scope,
                  durationS: r.v.durationS, specMs: r.v.specMs, cost: r.cost, perFeature: r.perFeature, perHour: r.perHour,
                  totals: r.v.totals, tone: roundTone(r.n),
                })}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td className={dt.mono}>Σ</td>
              <td colSpan={2}>{t('rounds.table.totals', { n: sum.rounds })}</td>
              {metricCells({
                specV: sum.specV, added: sum.added, revised: sum.revised, reopened: sum.reopened, done: sum.passed, scope: sum.total,
                durationS: sum.durationS, specMs: sum.specMs, cost: sum.cost, perFeature: sum.perFeature, perHour: sum.perHour,
                totals: sum.totals, tone: 'ink',
              })}
            </tr>
          </tfoot>
        </table>
      </div>
    </Card>
  );
}
