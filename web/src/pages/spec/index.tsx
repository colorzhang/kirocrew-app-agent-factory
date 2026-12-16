import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { api, errorMessage, type SpecDoc } from '../../api/client';
import type { Dispute, Feature, Iteration, Run, SpecReview, SpecReviewFinding } from '../../api/types';
import { Card } from '../../components/Card';
import { AgentChip, FeatureChip, MrChip } from '../../components/Chips';
import { CodeBlock } from '../../components/CodeBlock';
import { Confirm } from '../../components/Confirm';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { Markdown } from '../../components/Markdown';
import { Page } from '../../components/Page';
import { Pill, toneVar } from '../../components/Pill';
import { ProgressBar } from '../../components/Progress';
import { RoundBadge } from '../../components/RoundBadge';
import type { Tone } from '../../components/Stat';
import { Tabs } from '../../components/Tabs';
import { TimeAgo } from '../../components/Time';
import { Tooltip } from '../../components/Tooltip';
import { translateOr, useT, type TFn } from '../../i18n';
import { pageMeta } from '../../layout/nav';
import { cx, fmtHours, fmtInt, fmtRunTime, fmtSpan, fmtUsd, shortModel } from '../../lib/format';
import { roundAt, roundTone } from '../../lib/rounds';
import { REVIEW_SEVERITIES, reviewCounts, specReviewMode, type ReviewSeverity } from '../../lib/specReview';
import { tsToT, useCurrentIteration, useDisputes, useFeatures, useIterations, useReviews, useRun, useServerNow } from '../../store/run';
import { useSample } from '../../store/timeline';
import { openDrawer, useDrawer, useViewT } from '../../store/view';
import './messages';
import s from './spec.module.css';

const meta = pageMeta('spec');

function spanText(t: TFn, seconds: number): string {
  if (seconds >= 3600) return t('common.units.hours', { n: +(seconds / 3600).toFixed(1) });
  if (seconds >= 60) return t('common.units.minutes', { n: Math.round(seconds / 60) });
  return t('common.units.seconds', { n: Math.round(seconds) });
}

export default function SpecPage() {
  const t = useT();
  const run = useRun();
  const viewT = useViewT();
  if (!run) return null;
  return (
    <Page
      num={meta.num} title={t(meta.labelKey)} sub={t('spec.sub')}
      actions={viewT != null && (
        <Tooltip content={t('spec.replayHint')}>
          <span><Pill tone="accent2" dot><span className="mono">{t('spec.replay', { t: fmtRunTime(viewT) })}</span></Pill></span>
        </Tooltip>
      )}
      banner={run.status === 'awaiting_approval' ? <ApproveBanner run={run} />
        : run.status === 'spec' && run.spec_stage ? (
          <div className={s.stage}><Pill tone="violet" dot pulse>{t('spec.stage', { stage: run.spec_stage.stage })}</Pill>{run.spec_stage.detail && <span>{run.spec_stage.detail}</span>}</div>
        ) : null}
    >
      <BriefCard run={run} />
      <ReviewCard run={run} />
      <DocsCard run={run} />
      <ChecklistCard />
      <DisputesCard runId={run.id} />
    </Page>
  );
}

// ---------------------------------------------------------------- approve

function ApproveBanner({ run }: { run: Run }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const features = useFeatures();
  const it = useCurrentIteration();
  const reviews = useReviews();
  // The newest look at this round's spec landed it on hold: the approver reads what is still open first.
  const held = it ? reviews.find((r) => r.iteration === it.n) : undefined;
  const blockers = held?.hold ? reviewCounts(held.findings).blocker : 0;
  // A later round revises an approved spec: say what the revision changes and quote that round's own allowance.
  const later = it != null && it.n > 1;
  const helpers = later ? it.team_size : run.config.team_size;
  const hours = t('common.units.hours', { n: later ? it.max_hours : run.config.max_hours });
  return (
    <div className={s.approve} role="region">
      <div>
        {later ? (
          <>
            <h2 className={s.approveRound}><RoundBadge n={it.n} size="md" />{t('spec.approve.roundTitle', { n: it.n })}</h2>
            <p>{t('spec.approve.roundBody', { n: it.n, added: it.features_added.length, revised: it.features_revised.length, reopened: it.features_reopened.length, helpers })}</p>
          </>
        ) : (
          <>
            <h2>{t('spec.approve.title')}</h2>
            <p>{t('spec.approve.body', { n: features.length, helpers })}</p>
          </>
        )}
        {held?.hold && (
          <p className={s.approveHold} title={run.status_reason ?? undefined} data-hold>
            <Icon name="alert" size={14} />
            {blockers > 0 ? t('spec.approve.holdBlockers', { n: blockers }) : t('spec.approve.holdIncomplete', { n: held.unreviewed.length })}
          </p>
        )}
      </div>
      <button type="button" className={cx('af-btn af-btn--primary', s.approveBtn)} onClick={() => setOpen(true)}>{t('spec.approve.action')}</button>
      <Confirm
        open={open} title={t('spec.approve.confirmTitle')} confirmLabel={t('spec.approve.action')}
        body={later
          ? t('spec.approve.roundConfirmBody', { n: it.n, helpers, budget: fmtUsd(it.budget_usd), hours, total: fmtUsd(run.config.budget_usd) })
          : t('spec.approve.confirmBody', { helpers, budget: fmtUsd(run.config.budget_usd), hours })}
        onConfirm={() => api.approve(run.id)} onClose={() => setOpen(false)}
      />
    </div>
  );
}

// ---------------------------------------------------------------- brief + config

const MODEL_ROLES = ['lead', 'helper', 'planner', 'reviewer', 'monitor', 'observer', 'judge'] as const;

/** What a round's spec did to the checklist, as "规格 v3 · 新增 4 · 修订 2 · 重开 1" (only the parts that are not zero). */
function roundMeta(t: TFn, it: Iteration, ownFeatures: number): string {
  const added = it.features_added.length || ownFeatures;      // round 1 of older runs has no list: count its own features
  return [
    it.spec_version != null && t('spec.brief.specV', { v: it.spec_version }),
    added > 0 && t('common.round.added', { n: added }),
    it.features_revised.length > 0 && t('common.round.revised', { n: it.features_revised.length }),
    it.features_reopened.length > 0 && t('common.round.reopened', { n: it.features_reopened.length }),
  ].filter((x): x is string => typeof x === 'string').join(' · ');
}

function BriefCard({ run }: { run: Run }) {
  const t = useT();
  const cfg = run.config;
  const iterations = useIterations();
  const features = useFeatures();
  const viewT = useViewT();
  const multi = iterations.length > 1;
  // The round this page is about: the current one live, the one under the cursor in replay.
  const shown = viewT != null ? roundAt(iterations, viewT) : iterations[iterations.length - 1];
  const own = useMemo(() => {
    const by = new Map<number, number>();
    for (const f of features) by.set(f.iteration, (by.get(f.iteration) ?? 0) + 1);
    return by;
  }, [features]);
  return (
    <Card
      span={5} title={t('spec.brief.title')} num="8.1" caption={t('spec.brief.caption')} style={{ alignSelf: 'stretch' }} bodyClassName={s.briefBody}
      actions={<Pill tone="accent" size="sm"><span className="mono">{t('spec.brief.version')} v{run.spec_version}</span></Pill>}
    >
      <div className="label">{t(multi ? 'spec.brief.instructions' : 'spec.brief.brief')}</div>
      {iterations.length === 0 ? (run.brief ? <blockquote className={s.brief}>{run.brief}</blockquote> : <p className="muted">{t('spec.brief.noBrief')}</p>) : (
        <ol className={s.rounds}>
          {iterations.map((it) => {
            const text = it.brief || (it.n === 1 ? run.brief : '');
            const info = roundMeta(t, it, own.get(it.n) ?? 0);
            return (
              <li
                key={it.n} data-round={it.n} style={{ '--rc': toneVar(roundTone(it.n)) } as CSSProperties}
                className={cx(s.round, it === shown && s.roundCurrent, viewT != null && it.n > 1 && it.t0 > viewT && s.roundFuture)}
              >
                <header className={s.roundHead}>
                  <RoundBadge n={it.n} />
                  <span className={s.roundName}>{t('common.round.label', { n: it.n })}</span>
                  {multi && viewT == null && it === shown && <span className={s.roundNow}>{t('common.round.current')}</span>}
                  <span className={s.roundTime}><TimeAgo ts={it.created_at} /></span>
                </header>
                {text ? <blockquote className={s.brief}>{text}</blockquote> : <p className="muted">{t('spec.brief.noBrief')}</p>}
                {info && <p className={s.roundMeta}>{info}</p>}
              </li>
            );
          })}
        </ol>
      )}
      {run.kind === 'simulation' && <p className={s.simNote}>{t('spec.brief.sim')}</p>}
      <dl className={s.config}>
        <dt>{t('spec.brief.team')}</dt>
        <dd><b>{t('spec.brief.teamValue', { n: cfg.team_size })}</b></dd>
        <dt>{t('spec.brief.budget')}</dt>
        <dd>
          {multi && shown
            ? <>{t('spec.brief.thisRound')} <b>{fmtUsd(shown.budget_usd)}</b>{t('spec.brief.cumulative', { v: fmtUsd(cfg.budget_usd) })}</>
            : <b>{fmtUsd(cfg.budget_usd)}</b>}
        </dd>
        <dt>{t('spec.brief.hours')}</dt>
        <dd>
          {multi && shown
            ? <>{t('spec.brief.thisRound')} <b>{t('common.units.hours', { n: fmtHours(shown.max_hours) })}</b>{t('spec.brief.cumulative', { v: t('common.units.hours', { n: fmtHours(cfg.max_hours) }) })}</>
            : <b>{t('common.units.hours', { n: fmtHours(cfg.max_hours) })}</b>}
        </dd>
        <dt>{t('spec.brief.target')}</dt>
        <dd>{t('spec.brief.targetValue', { n: cfg.feature_target })}</dd>
        <dt>{t('spec.brief.autoApprove')}</dt>
        <dd>{t(cfg.auto_approve_spec ? 'spec.brief.auto' : 'spec.brief.manual')}</dd>
        <dt>{t('spec.brief.review')}</dt>
        <dd>{t(`common.specReview.mode.${specReviewMode(cfg)}`)}<span className="muted"> · {t(`spec.brief.reviewMode.${specReviewMode(cfg)}`)}</span></dd>
        <dt>{t('spec.brief.repo')}</dt>
        <dd>{run.repo_url ? <a href={run.repo_url} target="_blank" rel="noreferrer noopener" className="mono">{run.repo ?? run.repo_url}</a> : <span className="muted">{run.repo ?? t('spec.brief.noRepo')}</span>}</dd>
        <dt>{t('spec.brief.models')}</dt>
        <dd>
          <ul className={s.models}>
            {MODEL_ROLES.map((role) => (
              <li key={role}>
                <span className={cx(s.role, role === 'lead' && s.roleLead)}>{role}</span>
                <span className="mono">{shortModel(cfg.models[role])}</span>
                {cfg.effort?.[role] && <span className={s.effort} title={t('spec.brief.effort')}>{cfg.effort[role]}</span>}
              </li>
            ))}
          </ul>
        </dd>
        <dt>{t('spec.brief.monitor')}</dt>
        <dd>
          <ul className={s.policy}>
            <li><span>{t('spec.brief.monitorCot')}</span><Pill size="sm" tone={cfg.monitor.cot ? 'ok' : 'muted'}>{t(cfg.monitor.cot ? 'spec.brief.on' : 'spec.brief.off')}</Pill></li>
            <li><span>{t('spec.brief.helperBlock')}</span><b>{t(cfg.monitor.helper_block === 'halt' ? 'spec.brief.helperHalt' : 'spec.brief.helperRemove')}</b></li>
            <li><span>{t('spec.brief.leadBlock')}</span><b>{t('spec.brief.leadHalt')}</b></li>
            <li><span>{t('spec.brief.offline')}</span><b>{t('spec.brief.every', { span: spanText(t, cfg.monitor.offline_interval_s) })}</b></li>
          </ul>
        </dd>
      </dl>
    </Card>
  );
}

// ---------------------------------------------------------------- SPEC.md / factory.yaml

function DocsCard({ run }: { run: Run }) {
  const t = useT();
  const [tab, setTab] = useState<'spec' | 'yaml'>('spec');
  const [doc, setDoc] = useState<SpecDoc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const { id, spec_version: version } = run;

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    api.spec(id, ctl.signal)
      .then((d) => { setDoc(d); setError(null); setLoading(false); })
      .catch((e) => { if (!ctl.signal.aborted) { setError(errorMessage(e)); setLoading(false); } });
    return () => ctl.abort();
  }, [id, version, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const text = (doc ? (tab === 'spec' ? doc.spec_md : doc.factory_yaml) : '') ?? '';   // null until the planner's spec lands

  return (
    <Card
      span={12} title={t('spec.docs.title')} num="8.3" caption={t(run.kind === 'simulation' && error ? 'spec.docs.captionSim' : 'spec.docs.caption')}
      actions={(
        <>
          {doc && <span className="mono">{t('spec.docs.version', { v: doc.version })}{doc.commit && <> · {t('spec.docs.commit', { sha: doc.commit.slice(0, 8) })}</>}</span>}
          <Tabs
            variant="segmented" value={tab} onChange={setTab}
            tabs={[{ id: 'spec', label: t('spec.docs.specMd') }, { id: 'yaml', label: t('spec.docs.yaml') }]}
          />
        </>
      )}
      bodyClassName={s.docs}
    >
      {loading && !doc ? <EmptyState kind="loading" title={t('spec.docs.loading')} />
        : error && !doc ? (
          <EmptyState
            kind="error" title={t('spec.docs.error')} hint={<span className="mono">{error}</span>}
            action={<button type="button" className="af-btn af-btn--sm" onClick={retry}>{t('spec.docs.retry')}</button>}
          />
        ) : !text.trim() ? <EmptyState icon="spec" title={t('spec.docs.empty')} hint={t('spec.docs.emptyHint')} />
          : tab === 'spec' ? <Markdown>{text}</Markdown>
            : <CodeBlock code={text} label="factory.yaml" maxLines={0} wrap={false} />}
    </Card>
  );
}

// ---------------------------------------------------------------- checklist

type Filter = 'all' | 'passing' | 'failing' | 'active';
type RoundFilter = 'all' | `r${number}`;
interface Row { f: Feature; passing: boolean; workers: readonly string[] }

function ChecklistCard() {
  const t = useT();
  const features = useFeatures();
  const iterations = useIterations();
  const sample = useSample();
  const viewT = useViewT();
  const drawer = useDrawer();
  const [filter, setFilter] = useState<Filter>('all');
  const [round, setRound] = useState<RoundFilter>('all');
  const multi = iterations.length > 1;

  // Rounds on screen: all of them live, the ones begun by the cursor in replay. A round's filter holds the features
  // it added plus the existing ones whose tests its spec rewrote (revised / reopened).
  const rounds = useMemo(() => (viewT == null ? iterations : iterations.filter((it, i) => i === 0 || it.t0 <= viewT)).map((it) => {
    const touched = new Set([...it.features_revised, ...it.features_reopened]);
    return { n: it.n, has: (f: Feature) => f.iteration === it.n || touched.has(f.id) };
  }), [iterations, viewT]);

  const rows = useMemo<Row[]>(() => {
    if (viewT == null || !sample) return features.map((f) => ({ f, passing: f.passing, workers: f.workers }));
    const at = new Map<string, string[]>();
    sample.focusRow.forEach((fi, ai) => {
      const fid = fi >= 0 ? sample.features[fi] : undefined;
      const agent = sample.agents[ai];
      if (!fid || !agent || sample.activityCodes[ai] === 'o') return;
      const list = at.get(fid);
      if (list) list.push(agent); else at.set(fid, [agent]);
    });
    // features of rounds that had not begun at the cursor were not on the checklist yet
    const begun = new Set(rounds.map((r) => r.n));
    return features.filter((f) => begun.size === 0 || begun.has(f.iteration))
      .map((f) => ({ f, passing: f.passed_t != null && f.passed_t <= viewT, workers: at.get(f.id) ?? [] }));
  }, [features, sample, viewT, rounds]);

  const roundCounts = useMemo(() => rounds.map((r) => rows.filter((x) => r.has(x.f)).length), [rounds, rows]);
  const picked = multi && round !== 'all' ? rounds.find((r) => round === `r${r.n}`) : undefined;
  const scoped = useMemo(() => (picked ? rows.filter((r) => picked.has(r.f)) : rows), [rows, picked]);

  const counts = useMemo(() => ({
    all: scoped.length,
    passing: scoped.filter((r) => r.passing).length,
    failing: scoped.filter((r) => !r.passing).length,
    active: scoped.filter((r) => r.workers.length > 0).length,
  }), [scoped]);

  const groups = useMemo(() => {
    const by = new Map<string, Row[]>();
    for (const r of scoped) {
      const list = by.get(r.f.category);
      if (list) list.push(r); else by.set(r.f.category, [r]);
    }
    return [...by].map(([category, all]) => ({
      category, total: all.length, passed: all.filter((r) => r.passing).length,
      shown: all.filter((r) => (filter === 'all' ? true : filter === 'passing' ? r.passing : filter === 'failing' ? !r.passing : r.workers.length > 0)),
    }));
  }, [scoped, filter]);
  const anyShown = groups.some((g) => g.shown.length > 0);
  const selected = drawer?.kind === 'feature' ? drawer.id : null;

  return (
    <Card
      span={12} title={t('spec.checklist.title')} num="8.4"
      caption={t(viewT != null ? 'spec.checklist.captionReplay' : 'spec.checklist.caption') + (multi ? t('spec.checklist.captionRounds') : '')}
      actions={rows.length > 0 && (
        <>
          <span className={s.overall}>
            <ProgressBar value={counts.passing} max={counts.all || 1} tone="ok" height={6} style={{ width: 160 }} />
            <span className="mono">{t('spec.checklist.progress', { a: counts.passing, b: counts.all })}</span>
          </span>
          {multi && (
            <Tabs
              variant="segmented" value={picked ? round : 'all'} onChange={setRound} aria-label={t('spec.checklist.roundFilter')}
              tabs={[
                { id: 'all' as RoundFilter, label: t('spec.checklist.allRounds'), badge: fmtInt(rows.length) },
                ...rounds.map((r, i) => ({
                  id: `r${r.n}` as RoundFilter, badge: fmtInt(roundCounts[i] ?? 0),
                  label: <span className={cx('mono', s.roundTab)} style={{ '--rc': toneVar(roundTone(r.n)) } as CSSProperties}>{t('common.round.short', { n: r.n })}</span>,
                })),
              ]}
            />
          )}
          <Tabs
            variant="segmented" value={filter} onChange={setFilter}
            tabs={(['all', 'passing', 'failing', 'active'] as const).map((id) => ({ id, label: t(`spec.checklist.${id}`), badge: fmtInt(counts[id]) }))}
          />
        </>
      )}
    >
      {rows.length === 0 ? <EmptyState icon="spec" title={t('spec.checklist.none')} hint={t('spec.checklist.noneHint')} />
        : !anyShown ? <EmptyState compact title={t('spec.checklist.noMatch')} />
          : (
            <div className={s.groups}>
              {groups.filter((g) => g.shown.length > 0).map((g) => (
                <section key={g.category} className={s.group}>
                  <header className={s.groupHead}>
                    <h3 title={g.category}>{g.category}</h3>
                    <span className={cx(s.groupCount, g.passed === g.total && s.groupDone)}>{g.passed}<i>/{g.total}</i></span>
                    <ProgressBar value={g.passed} max={g.total} tone="ok" segments={g.total <= 24 ? g.total : undefined} height={5} className={s.groupBar} />
                  </header>
                  <ul>
                    {g.shown.map((r) => <FeatureRow key={r.f.id} row={r} selected={selected === r.f.id} rounds={multi} />)}
                  </ul>
                </section>
              ))}
            </div>
          )}
    </Card>
  );
}

const MAX_CHIPS = 3;

function FeatureRow({ row, selected, rounds }: { row: Row; selected: boolean; rounds: boolean }) {
  const t = useT();
  const { f, passing, workers } = row;
  const landed = passing ? f.landed_by : [];
  return (
    <li>
      <div
        className={cx(s.feature, passing && s.passing, workers.length > 0 && !passing && s.active, selected && s.selected)}
        role="button" tabIndex={0} onClick={() => openDrawer('feature', f.id)}
        onKeyDown={(e) => { if (e.key === 'Enter') openDrawer('feature', f.id); }}
      >
        <i className={s.mark} />
        {rounds && <RoundBadge n={f.iteration} title={t('common.round.label', { n: f.iteration })} />}
        <span className={s.fid}>{f.id}</span>
        {rounds && f.revised_in != null && <span className={s.revised} title={t('common.round.revisedHint')}>{t('spec.checklist.revisedMark', { n: f.revised_in })}</span>}
        <span className={s.ftitle} title={f.description || f.title}>{f.title}</span>
        <span className={s.fright}>
          {workers.length > 0 && (
            <span className={s.who} title={t('spec.checklist.workers')}>
              {workers.slice(0, MAX_CHIPS).map((a) => <AgentChip key={a} id={a} size="sm" />)}
              {workers.length > MAX_CHIPS && <span className={s.more}>{t('spec.checklist.more', { n: workers.length - MAX_CHIPS })}</span>}
            </span>
          )}
          {landed.length > 0 && (
            <span className={s.who} title={t('spec.checklist.landed')}>
              <span className={s.arrow}>✓</span>
              {landed.slice(0, 2).map((a) => <AgentChip key={a} id={a} size="sm" dot={false} />)}
              {landed.length > 2 && <span className={s.more}>{t('spec.checklist.more', { n: landed.length - 2 })}</span>}
            </span>
          )}
          <span className={s.ftime} title={passing && f.passed_t != null ? t('spec.checklist.passedAt', { t: fmtRunTime(f.passed_t) }) : undefined}>
            {passing && f.passed_t != null ? fmtRunTime(f.passed_t) : '—'}
          </span>
        </span>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------- adversarial review

const SEVERITY_TONE: Record<ReviewSeverity, Tone> = { blocker: 'bad', major: 'warn', minor: 'muted' };
const REVIEW_TONE: Record<string, Tone> = { running: 'violet', clean: 'ok', sent_back: 'warn', open: 'warn', interrupted: 'muted', done: 'muted' };

function ReviewCard({ run }: { run: Run }) {
  const t = useT();
  const reviews = useReviews();              // newest first
  const multi = useIterations().length > 1;
  const mode = specReviewMode(run.config);
  const newest = reviews[0];
  const rounds = useMemo(() => {
    const by = new Map<number, SpecReview[]>();
    for (const r of reviews) {
      const list = by.get(r.iteration);
      if (list) list.push(r); else by.set(r.iteration, [r]);
    }
    return [...by].sort((a, b) => b[0] - a[0]);
  }, [reviews]);
  return (
    <Card
      span={7} title={t('spec.review.title')} num="8.2" caption={t('spec.review.caption')} bodyClassName={s.reviewBody}
      actions={newest?.hold
        ? <Pill tone="bad" dot title={run.status_reason ?? undefined}>{t('spec.review.hold')}</Pill>
        : <Pill tone={mode === 'off' ? 'muted' : 'violet'} size="sm">{t('spec.review.mode', { mode: t(`common.specReview.mode.${mode}`) })}</Pill>}
    >
      {reviews.length === 0 ? <p className="muted">{t(mode === 'off' ? 'spec.review.off' : 'spec.review.none')}</p> : (
        <div className={s.reviews}>
          {rounds.map(([n, looks]) => (
            <section key={n} className={cx(s.reviewRound, multi && s.reviewRoundMulti)} data-round={n} style={{ '--rc': toneVar(roundTone(n)) } as CSSProperties}>
              {looks.map((r) => <Look key={r.id} review={r} newest={r === newest} multi={multi} />)}
            </section>
          ))}
        </div>
      )}
    </Card>
  );
}

/** One look: its header line, what it could not review, and its findings (an older look keeps them behind a disclosure). */
function Look({ review: r, newest, multi }: { review: SpecReview; newest: boolean; multi: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(newest);
  const running = r.status === 'running';
  const now = useServerNow(running);
  // one word for what the look came to: its outcome once done, its status before that or when it was interrupted
  const state: string = r.status === 'done' ? r.outcome ?? 'done' : r.status;
  const counts = reviewCounts(r.findings);
  const end = running ? now : r.finished_at;
  return (
    <article className={cx(s.look, !newest && s.lookOlder)} data-review={r.id} data-state={state}>
      <header className={s.lookHead}>
        {multi && <RoundBadge n={r.iteration} title={t('common.round.label', { n: r.iteration })} />}
        <b className={s.lookName}>{t('spec.review.look', { n: r.pass })}</b>
        <Pill tone={state === 'open' && r.hold ? 'bad' : REVIEW_TONE[state] ?? 'muted'} size="sm" dot pulse={running}>
          {translateOr(`common.specReview.status.${state}`, state)}
        </Pill>
        {r.hold && <Pill tone="bad" size="sm" variant="solid">{t('spec.review.hold')}</Pill>}
        {REVIEW_SEVERITIES.filter((sev) => counts[sev] > 0).map((sev) => (
          <span key={sev} className={cx(s.count, s[`count_${sev}`])}>{t(`common.specReview.count.${sev}`, { n: counts[sev] })}</span>
        ))}
        <span className={s.lookMeta}>
          <span title={t('spec.review.cost')}>{fmtUsd(r.cost_usd)}</span>
          {end != null && <span title={t('spec.review.duration')}>{fmtSpan(end - r.started_at)}</span>}
          <span title={r.model}>{shortModel(r.model)}</span>
          <MrChip id={r.mr} size="sm" />
        </span>
      </header>
      {running && <p className={s.lookNote}>{t('spec.review.running')}</p>}
      {r.unreviewed.length > 0 && (
        <p className={s.unreviewed}>
          <Icon name="alert" size={13} />
          <span><b>{t('spec.review.unreviewed', { n: r.unreviewed.length })}</b>{r.unreviewed.join(' · ')}</span>
        </p>
      )}
      {!newest && r.findings.length > 0 && (
        <button type="button" className={s.disclose} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
          {t(open ? 'spec.review.hideFindings' : 'spec.review.showFindings', { n: r.findings.length })}
        </button>
      )}
      {open && r.findings.length > 0 && (
        <ul className={s.findings}>
          {r.findings.map((f) => <FindingRow key={f.n} finding={f} defaultOpen={newest && f.severity === 'blocker'} />)}
        </ul>
      )}
    </article>
  );
}

function FindingRow({ finding: f, defaultOpen }: { finding: SpecReviewFinding; defaultOpen: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const toggle = () => setOpen((o) => !o);
  return (
    <li className={cx(s.finding, s[`finding_${f.severity}`])} data-finding={f.n} data-severity={f.severity}>
      <div
        className={s.findingHead} role="button" tabIndex={0} aria-expanded={open} onClick={toggle}
        onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(); } }}
      >
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        <span className={s.fnum}>#{f.n}</span>
        <Pill tone={SEVERITY_TONE[f.severity] ?? 'muted'} size="sm" variant={f.severity === 'blocker' ? 'solid' : 'outline'}>
          {translateOr(`common.specReview.severity.${f.severity}`, f.severity)}
        </Pill>
        <Tooltip content={translateOr(`spec.review.kindHint.${f.kind}`, '') || null}>
          <span className={s.kind}>{translateOr(`spec.review.kind.${f.kind}`, f.kind)}</span>
        </Tooltip>
        {f.feature ? <FeatureChip id={f.feature} size="sm" /> : <span className={s.whole} title={t('spec.review.wholeSpecHint')}>{t('spec.review.wholeSpec')}</span>}
        {f.where && <code className={cx(s.where, 'truncate')} title={f.where}>{f.where}</code>}
        {f.earlier > 0 && <span className={s.earlier} title={t('spec.review.earlierHint')}>{t('spec.review.earlier', { n: f.earlier })}</span>}
      </div>
      <p className={s.claim}>{f.claim}</p>
      {open && (
        <dl className={s.proof}>
          <dt>{t('spec.review.evidence')}</dt>
          <dd className={s.evidence}>{f.evidence || '–'}</dd>
          <dt>{t('spec.review.fix')}</dt>
          <dd>{f.fix || '–'}</dd>
        </dl>
      )}
    </li>
  );
}

// ---------------------------------------------------------------- disputes

const DISPUTE_TONE = { open: 'warn', accepted: 'ok', rejected: 'muted' } as const;

function DisputesCard({ runId }: { runId: string }) {
  const t = useT();
  const disputes = useDisputes();
  const [act, setAct] = useState<{ dispute: Dispute; status: 'accepted' | 'rejected' } | null>(null);
  const sorted = useMemo(() => [...disputes].sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || b.ts - a.ts), [disputes]);
  const open = disputes.filter((d) => d.status === 'open').length;
  return (
    <Card
      span={12} title={t('spec.disputes.title')} num="8.5" caption={t('spec.disputes.caption')}
      actions={open > 0 && <Pill tone="warn" dot pulse>{t('spec.disputes.open', { n: open })}</Pill>}
    >
      {sorted.length === 0 ? <EmptyState compact icon="check" title={t('spec.disputes.none')} hint={t('spec.disputes.noneHint')} /> : (
        <ul className={s.disputes}>
          {sorted.map((d) => (
            <li key={d.id} className={cx(s.dispute, d.status !== 'open' && s.disputeDone)}>
              <header>
                <span className={s.did}>#{d.id}</span>
                <FeatureChip id={d.feature} showTitle />
                <AgentChip id={d.agent} size="sm" />
                <Pill tone={DISPUTE_TONE[d.status] ?? 'muted'} size="sm" dot>{translateOr(`common.disputeStatus.${d.status}`, d.status)}</Pill>
                <span className={s.dtime}>{fmtRunTime(tsToT(d.ts))} · <TimeAgo ts={d.ts} /></span>
              </header>
              <p className={s.dbody}>{d.body}</p>
              {d.resolution && <p className={s.dres}><span className="label">{t('spec.disputes.resolved')}</span>{d.resolution}</p>}
              {d.status === 'open' && (
                <footer>
                  <button type="button" className="af-btn af-btn--sm af-btn--primary" onClick={() => setAct({ dispute: d, status: 'accepted' })}>{t('spec.disputes.accept')}</button>
                  <button type="button" className="af-btn af-btn--sm" onClick={() => setAct({ dispute: d, status: 'rejected' })}>{t('spec.disputes.reject')}</button>
                </footer>
              )}
            </li>
          ))}
        </ul>
      )}
      <Confirm
        open={act != null}
        title={act ? t(act.status === 'accepted' ? 'spec.disputes.acceptTitle' : 'spec.disputes.rejectTitle', { feature: act.dispute.feature }) : ''}
        body={act ? t(act.status === 'accepted' ? 'spec.disputes.acceptBody' : 'spec.disputes.rejectBody') : undefined}
        confirmLabel={act ? t(act.status === 'accepted' ? 'spec.disputes.accept' : 'spec.disputes.reject') : undefined}
        danger={act?.status === 'rejected'}
        input={{ label: t('spec.disputes.resolution'), placeholder: t('spec.disputes.resolutionPlaceholder'), required: true, multiline: true }}
        onConfirm={(resolution) => api.resolveDispute(runId, act!.dispute.id, act!.status, resolution)}
        onClose={() => setAct(null)}
      />
    </Card>
  );
}
