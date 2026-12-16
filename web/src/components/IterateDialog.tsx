import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { api, errorMessage } from '../api/client';
import { MAX_HELPERS } from '../api/types';
import { useT } from '../i18n';
import { fmtUsd } from '../lib/format';
import { useCounters, useCurrentIteration, useRun } from '../store/run';
import { Spinner } from './EmptyState';
import { Icon } from './Icon';
import { RoundBadge } from './RoundBadge';
import confirm from './Confirm.module.css';
import s from './IterateDialog.module.css';

const MIN_BRIEF = 10;

export interface IterateDialogProps {
  open: boolean;
  onClose: () => void;
}

/**
 * "发送新指令": the next round of a finished run. The instruction goes to a planner that revises the spec and the
 * checklist on top of the current main; the team then works until the checklist is green again. Budget and hours are
 * this round's allowance. The dialog is its own confirmation: it says what will start and what it may cost.
 */
export function IterateDialog({ open, onClose }: IterateDialogProps) {
  const t = useT();
  const run = useRun();
  const last = useCurrentIteration();
  const counters = useCounters();
  const titleId = useId();
  const briefRef = useRef<HTMLTextAreaElement>(null);
  const [brief, setBrief] = useState('');
  const [budget, setBudget] = useState(200);
  const [hours, setHours] = useState(4);
  const [team, setTeam] = useState(3);
  const [target, setTarget] = useState(20);
  const [auto, setAuto] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !run) return;
    setBusy(false);
    setError(null);
    setBudget(last?.budget_usd ?? run.config.budget_usd);
    setHours(last?.max_hours ?? run.config.max_hours);
    setTeam(Math.min(run.kind === 'simulation' ? 999 : MAX_HELPERS, last?.team_size ?? run.config.team_size));
    setTarget(Math.min(20, run.config.feature_target));
    setAuto(run.config.auto_approve_spec);
    briefRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open || !run) return null;
  const next = (last?.n ?? 1) + 1;
  const text = brief.trim();
  const maxTeam = run.kind === 'simulation' ? 999 : MAX_HELPERS;   // a real run's team is capped; simulations are not
  const valid = text.length >= MIN_BRIEF && budget > 0 && hours > 0 && team >= 1 && team <= maxTeam && target >= 1 && target <= 200;
  const num = (v: string, fallback: number) => (Number.isFinite(Number(v)) && v !== '' ? Number(v) : fallback);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !valid) return;
    setBusy(true);
    setError(null);
    try {
      await api.iterate(run.id, { brief: text, budget_usd: budget, max_hours: hours, team_size: Math.round(team), feature_target: Math.round(target), auto_approve_spec: auto });
      setBrief('');
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return createPortal(
    <div className={confirm.backdrop} onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      {/* noValidate: the browser's step check would refuse $1,000 or 4 h; `valid` above is the check */}
      <form className={s.dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} onSubmit={submit} noValidate>
        <h2 id={titleId} className={s.title}><RoundBadge n={next} size="md" />{t('common.round.dialog.title', { n: next })}</h2>
        <p className={s.lede}>{t('common.round.dialog.lede', { passed: counters.features_passed, total: counters.features_total, spent: fmtUsd(counters.cost_usd) })}</p>
        <ol className={s.steps}>
          <li><b>{t('common.round.dialog.step1')}</b>{t('common.round.dialog.step1Hint')}</li>
          <li><b>{t(auto ? 'common.round.dialog.step2Auto' : 'common.round.dialog.step2')}</b>{t('common.round.dialog.step2Hint')}</li>
          <li><b>{t('common.round.dialog.step3', { n: team })}</b>{t('common.round.dialog.step3Hint')}</li>
        </ol>
        <label className={confirm.field}>
          <span className="label">{t('common.round.dialog.brief')}</span>
          <textarea
            ref={briefRef} className="af-textarea" rows={5} maxLength={8000} value={brief} disabled={busy}
            placeholder={t('common.round.dialog.briefPh')} onChange={(e) => setBrief(e.target.value)} name="brief"
          />
        </label>
        <div className={s.row}>
          <label className={confirm.field}>
            <span className="label">{t('common.round.dialog.budget')}</span>
            <input className="af-input mono" type="number" min={0} step={10} value={budget} disabled={busy} onChange={(e) => setBudget(num(e.target.value, budget))} />
          </label>
          <label className={confirm.field}>
            <span className="label">{t('common.round.dialog.hours')}</span>
            <input className="af-input mono" type="number" min={0} step={0.5} value={hours} disabled={busy} onChange={(e) => setHours(num(e.target.value, hours))} />
          </label>
          <label className={confirm.field}>
            <span className="label">{t('common.round.dialog.team')}</span>
            <input className="af-input mono" type="number" min={1} max={maxTeam} value={team} disabled={busy} onChange={(e) => setTeam(num(e.target.value, team))} />
          </label>
          <label className={confirm.field} title={t('common.round.dialog.targetHint')}>
            <span className="label">{t('common.round.dialog.target')}</span>
            <input className="af-input mono" type="number" min={1} max={200} value={target} disabled={busy} onChange={(e) => setTarget(num(e.target.value, target))} />
          </label>
        </div>
        <label className={s.check}>
          <input type="checkbox" checked={auto} disabled={busy} onChange={(e) => setAuto(e.target.checked)} />
          <span>{t('common.round.dialog.auto')}</span>
        </label>
        <p className={s.note}>
          {t('common.round.dialog.caps', { budget: fmtUsd(counters.cost_usd + budget), hours })}
          {run.kind === 'simulation' && <> {t('common.round.dialog.sim')}</>}
        </p>
        {error && <div className={confirm.error} role="alert">{error}</div>}
        <div className={confirm.buttons}>
          <button type="button" className="af-btn af-btn--ghost" onClick={onClose} disabled={busy}>{t('common.actions.cancel')}</button>
          <button type="submit" className="af-btn af-btn--primary" disabled={busy || !valid} data-action="iterate">
            {busy ? <Spinner size={12} /> : <Icon name="play" size={12} />}
            {t('common.round.dialog.submit', { n: next })}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
