import { useEffect, useId, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { api, type NewRunBody } from '../../api/client';
import { MAX_HELPERS, type RunConfig } from '../../api/types';
import { Card } from '../../components/Card';
import { Confirm } from '../../components/Confirm';
import { Icon } from '../../components/Icon';
import { useT } from '../../i18n';
import { fmtUsd, shortModel } from '../../lib/format';
import { runPath } from '../../layout/nav';
import s from './runs.module.css';

type ModelRole = keyof RunConfig['models'];
const MAIN_ROLES: ModelRole[] = ['lead', 'helper'];
const MORE_ROLES: ModelRole[] = ['planner', 'reviewer', 'monitor', 'observer', 'judge'];
/** Roles that run in Kiro Crew sessions and take Kiro Crew model names; the others take Bedrock ids. */
const SESSION_ROLES: Partial<Record<ModelRole, true>> = { lead: true, helper: true, planner: true };
const DEFAULT_HELPERS = 3;
const REVIEW_MODES: readonly RunConfig['spec_review'][] = ['gate', 'advise', 'off'];

interface FormState {
  name: string;
  brief: string;
  team_size: number;
  budget_usd: number;
  max_hours: number;
  models: Record<ModelRole, string>;   // '' = server default
  cot: boolean;
  helper_block: 'remove' | 'halt';
  offline_interval_s: number;
  auto_approve_spec: boolean;
  spec_review: RunConfig['spec_review'];
}

const INITIAL: FormState = {
  name: '', brief: '', team_size: DEFAULT_HELPERS, budget_usd: 2000, max_hours: 24,
  models: { lead: 'claude-opus-5.5', helper: 'claude-sonnet-5.5', planner: 'claude-opus-5.5', reviewer: '', monitor: '', observer: '', judge: '' },
  cot: false, helper_block: 'remove', offline_interval_s: 300, auto_approve_spec: false, spec_review: 'gate',
};

function toBody(f: FormState): NewRunBody {
  const models: Partial<RunConfig['models']> = {};
  for (const role of [...MAIN_ROLES, ...MORE_ROLES]) if (f.models[role].trim()) models[role] = f.models[role].trim();
  return {
    name: f.name.trim(),
    brief: f.brief.trim(),
    config: {
      team_size: f.team_size,
      budget_usd: f.budget_usd,
      max_hours: f.max_hours,
      auto_approve_spec: f.auto_approve_spec,
      spec_review: f.spec_review,
      monitor: { cot: f.cot, helper_block: f.helper_block, offline_interval_s: f.offline_interval_s },
      ...(Object.keys(models).length ? { models } : {}),
    },
  };
}

/** 新建运行 (DASHBOARD.md §3.9): name, brief, team size, models, budget, time limit, monitoring policy -> POST /api/runs. */
export function NewRunForm() {
  const t = useT();
  const navigate = useNavigate();
  const [f, setF] = useState<FormState>(INITIAL);
  const [sessionModels, setSessionModels] = useState<string[]>([]);
  const [bedrockModels, setBedrockModels] = useState<string[]>([]);
  const [more, setMore] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [touched, setTouched] = useState(false);
  const listId = useId();

  // Models the Kiro Crew gateway offers (lead, helper, planner) and Bedrock ids the deployment has prices for (the
  // rest); when /api/system is unavailable the fields stay free-text.
  useEffect(() => {
    const ctl = new AbortController();
    api.system(ctl.signal).then((sys) => {
      setSessionModels(sys.sessions.models);
      setBedrockModels(Object.keys(sys.prices));
    }, () => {});
    return () => ctl.abort();
  }, []);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setF((cur) => ({ ...cur, [key]: value }));
  const setModel = (role: ModelRole, value: string) => setF((cur) => ({ ...cur, models: { ...cur.models, [role]: value } }));
  const num = (v: string, min: number, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, n) : fallback;
  };
  const valid = f.name.trim() !== '' && f.brief.trim() !== '';

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (valid) setConfirm(true);
  };
  const create = async () => {
    const { id } = await api.createRun(toBody(f));
    navigate(runPath(id, 'spec'));
  };

  const modelField = (role: ModelRole) => {
    const value = f.models[role];
    const session = SESSION_ROLES[role] === true;
    return (
      <label key={role} className={s.field}>
        <span className="label">{t(`runs.form.${role}`)}</span>
        {session && sessionModels.length > 0 ? (
          <select className="af-select mono" value={value} onChange={(e) => setModel(role, e.target.value)}>
            {/* the default stays selectable even when the gateway does not list it */}
            {(sessionModels.includes(value) ? sessionModels : [value, ...sessionModels]).map((m) => <option key={m} value={m}>{m || t('runs.form.modelDefault')}</option>)}
          </select>
        ) : (
          <input
            className="af-input mono" list={session ? undefined : listId} value={value} placeholder={t('runs.form.modelDefault')}
            onChange={(e) => setModel(role, e.target.value)} spellCheck={false}
          />
        )}
      </label>
    );
  };

  return (
    <Card title={t('runs.form.title')} num="＋" className={s.formCard}>
      <form className={s.form} onSubmit={onSubmit} noValidate>
        <label className={s.field}>
          <span className="label">{t('runs.form.name')}</span>
          <input className="af-input" value={f.name} onChange={(e) => set('name', e.target.value)} placeholder={t('runs.form.namePh')} maxLength={80} name="name" />
        </label>
        <label className={s.field}>
          <span className="label">{t('runs.form.brief')}</span>
          <textarea className="af-textarea" value={f.brief} onChange={(e) => set('brief', e.target.value)} placeholder={t('runs.form.briefPh')} rows={4} name="brief" />
        </label>

        <div className={s.row3}>
          <label className={s.field} title={t('runs.form.teamHint', { max: MAX_HELPERS })}>
            <span className="label">{t('runs.form.team')}</span>
            <input
              className="af-input mono" type="number" min={1} max={MAX_HELPERS} value={f.team_size}
              onChange={(e) => set('team_size', Math.min(MAX_HELPERS, Math.round(num(e.target.value, 1, DEFAULT_HELPERS))))}
            />
          </label>
          <label className={s.field}>
            <span className="label">{t('runs.form.budget')}</span>
            <input className="af-input mono" type="number" min={1} step={50} value={f.budget_usd} onChange={(e) => set('budget_usd', num(e.target.value, 1, 2000))} />
          </label>
          <label className={s.field}>
            <span className="label">{t('runs.form.maxHours')}</span>
            <input className="af-input mono" type="number" min={0.5} step={0.5} value={f.max_hours} onChange={(e) => set('max_hours', num(e.target.value, 0.5, 24))} />
          </label>
        </div>

        <fieldset className={s.group}>
          <legend>{t('runs.form.models')}</legend>
          <div className={s.row2}>{MAIN_ROLES.map(modelField)}</div>
          {more && <div className={s.row2}>{MORE_ROLES.map(modelField)}</div>}
          <button type="button" className={s.moreBtn} onClick={() => setMore((m) => !m)}>
            <Icon name={more ? 'chevronDown' : 'chevronRight'} size={12} />{t('runs.form.advanced')}
          </button>
          <datalist id={listId}>{bedrockModels.map((m) => <option key={m} value={m}>{shortModel(m)}</option>)}</datalist>
          <p className={s.note}>{t('runs.form.modelsNote')}</p>
        </fieldset>

        <fieldset className={s.group}>
          <legend>{t('runs.form.monitorPolicy')}</legend>
          <label className={s.check}>
            <input type="checkbox" checked={f.cot} onChange={(e) => set('cot', e.target.checked)} />
            <span>{t('runs.form.cot')}</span>
          </label>
          <div className={s.row2}>
            <label className={s.field}>
              <span className="label">{t('runs.form.helperBlock')}</span>
              <select className="af-select" value={f.helper_block} onChange={(e) => set('helper_block', e.target.value as 'remove' | 'halt')}>
                <option value="remove">{t('runs.form.helperRemove')}</option>
                <option value="halt">{t('runs.form.helperHalt')}</option>
              </select>
            </label>
            <label className={s.field}>
              <span className="label">{t('runs.form.offline')}</span>
              <input className="af-input mono" type="number" min={30} step={30} value={f.offline_interval_s} onChange={(e) => set('offline_interval_s', Math.round(num(e.target.value, 30, 300)))} />
            </label>
          </div>
          <p className={s.note}>{t('runs.form.leadBlock')}</p>
          <label className={s.field}>
            <span className="label">{t('runs.form.specReview')}</span>
            <select className="af-select" value={f.spec_review} onChange={(e) => set('spec_review', e.target.value as RunConfig['spec_review'])} name="spec_review">
              {REVIEW_MODES.map((mode) => <option key={mode} value={mode}>{t(`runs.form.specReviewMode.${mode}`)}</option>)}
            </select>
            <span className={s.note}>{t(`runs.form.specReviewHint.${f.spec_review}`)}</span>
          </label>
          <label className={s.check}>
            <input type="checkbox" checked={f.auto_approve_spec} onChange={(e) => set('auto_approve_spec', e.target.checked)} />
            <span>{t('runs.form.autoApprove')}</span>
          </label>
        </fieldset>

        {touched && !valid && <div className={s.error} role="alert">{t('runs.form.required')}</div>}
        <button type="submit" className="af-btn af-btn--primary" style={{ height: 38 }}>
          <Icon name="plus" size={14} />{t('runs.form.submit')}
        </button>
      </form>
      <Confirm
        open={confirm} title={t('runs.form.confirmTitle')}
        body={t('runs.form.confirmBody', { budget: fmtUsd(f.budget_usd, { cents: false }), hours: f.max_hours, team: f.team_size })}
        confirmLabel={t('runs.form.submit')} onConfirm={create} onClose={() => setConfirm(false)}
      />
    </Card>
  );
}
