import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, errorMessage, type FeatureDetail } from '../../api/client';
import type { MergeRequest } from '../../api/types';
import { AgentChip, FeatureChip, GateChip, MrChip } from '../../components/Chips';
import { CodeBlock } from '../../components/CodeBlock';
import { EmptyState, Spinner } from '../../components/EmptyState';
import { FeatureStatePill, MrStatusPill, Pill } from '../../components/Pill';
import { RoundBadge } from '../../components/RoundBadge';
import { useT } from '../../i18n';
import type { DrawerProps } from '../../layout/DrawerHost';
import { fmtClock, fmtRunTime } from '../../lib/format';
import { tsToT, useFeature, useMrs } from '../../store/run';
import './messages';
import s from './feature.module.css';

function Section({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className={s.section}>
      <h3 className={s.sectionTitle}>{title}{count != null && <span>{count}</span>}</h3>
      {children}
    </section>
  );
}

/** Feature drawer: status, description, dependencies, acceptance tests (source), pass history, merge requests, workers. */
export default function FeatureDrawer({ id, runId }: DrawerProps) {
  const t = useT();
  const live = useFeature(id);
  const allMrs = useMrs();
  const [detail, setDetail] = useState<FeatureDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  // Re-fetch when the feature flips (new history entry, new merge requests).
  const passing = live?.passing;

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    api.feature(runId, id, ctl.signal)
      .then((d) => { setDetail(d); setError(null); setLoading(false); })
      .catch((e) => { if (!ctl.signal.aborted) { setError(errorMessage(e)); setLoading(false); } });
    return () => ctl.abort();
  }, [runId, id, passing, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  const f = live ?? detail?.feature;
  const mrs = useMemo<MergeRequest[]>(() => {
    if (detail) return detail.mrs;
    if (!f) return [];
    const ids = new Set(f.landed_mrs);
    return allMrs.filter((m) => ids.has(m.id) || m.features.includes(f.id));
  }, [detail, allMrs, f]);

  if (!f) {
    return loading
      ? <EmptyState kind="loading" title={t('common.state.loading')} />
      : <EmptyState icon="spec" title={t('featureDrawer.notFound')} hint={error ?? t('featureDrawer.notFoundHint')} />;
  }
  const sources = new Map(detail?.tests.map((x) => [x.path, x.source]));
  const testPaths = detail ? detail.tests.map((x) => x.path) : f.tests;

  return (
    <div className={s.drawer}>
      <header className={s.head}>
        <div className={s.pills}>
          <FeatureStatePill passing={f.passing} />
          <Pill tone="ink">{f.category}</Pill>
          <span className={s.ord}>#{f.ord + 1}</span>
        </div>
        <h2 className={s.title}>{f.title}</h2>
        <p className={s.when}>
          {f.passing && f.passed_t != null ? t('featureDrawer.passedAt', { t: fmtRunTime(f.passed_t) }) : f.passing ? t('common.feature.passing') : t('featureDrawer.notYet')}
          {' · '}{t('featureDrawer.judged')}
        </p>
        <p className={s.rounds}>
          <span><RoundBadge n={f.iteration} />{t('featureDrawer.addedIn', { n: f.iteration })}</span>
          {f.revised_in != null && (
            <span title={t('common.round.revisedHint')}><RoundBadge n={f.revised_in} />{t('featureDrawer.revisedIn', { n: f.revised_in })}</span>
          )}
        </p>
      </header>

      {f.description && (
        <Section title={t('featureDrawer.description')}>
          <p className={s.text}>{f.description}</p>
        </Section>
      )}

      <div className={s.cols}>
        <Section title={t('featureDrawer.workers')} count={f.workers.length}>
          {f.workers.length === 0 ? <p className={s.none}>{t('featureDrawer.workersNone')}</p>
            : <div className={s.chips}>{f.workers.map((a) => <AgentChip key={a} id={a} />)}</div>}
        </Section>
        <Section title={t('featureDrawer.landedBy')} count={f.landed_by.length}>
          {f.landed_by.length === 0 ? <p className={s.none}>–</p>
            : <div className={s.chips}>{f.landed_by.map((a) => <AgentChip key={a} id={a} />)}{f.landed_mrs.map((m) => <MrChip key={m} id={m} />)}</div>}
        </Section>
      </div>

      <Section title={t('featureDrawer.deps')} count={f.depends_on.length}>
        {f.depends_on.length === 0 ? <p className={s.none}>{t('featureDrawer.depsNone')}</p>
          : <div className={s.chips}>{f.depends_on.map((d) => <FeatureChip key={d} id={d} showTitle />)}</div>}
      </Section>

      {error && (
        <div className={s.error} role="alert">
          <div>
            <b>{t('featureDrawer.detailError')}</b>
            <span>{error}</span>
          </div>
          <button type="button" className="af-btn af-btn--sm" onClick={retry}>{t('featureDrawer.retry')}</button>
        </div>
      )}
      {loading && !detail && !error && <p className={s.loading}><Spinner size={12} />{t('featureDrawer.detailLoading')}</p>}

      <Section title={t('featureDrawer.tests')} count={testPaths.length}>
        {testPaths.length === 0 ? <p className={s.none}>{t('featureDrawer.testsNone')}</p> : (
          <div className={s.stack}>
            {testPaths.map((path) => {
              const source = sources.get(path);
              return source != null
                ? <CodeBlock key={path} label={path} code={source} maxLines={18} wrap={false} />
                : <div key={path} className={s.testPath}><span className="mono">{path}</span><span className="muted">{t('featureDrawer.sourceMissing')}</span></div>;
            })}
          </div>
        )}
      </Section>

      <Section title={t('featureDrawer.history')} count={detail?.history.length}>
        {!detail ? <p className={s.none}>{f.passed_t != null ? t('featureDrawer.passedAt', { t: fmtRunTime(f.passed_t) }) : t('featureDrawer.historyNone')}</p>
          : detail.history.length === 0 ? <p className={s.none}>{t('featureDrawer.historyNone')}</p> : (
            <ol className={s.history}>
              {[...detail.history].sort((a, b) => b.ts - a.ts).map((h, i) => (
                <li key={`${h.gate}-${i}`}>
                  <i className={h.passing ? s.dotPass : s.dotFail} />
                  <span className={h.passing ? s.pass : s.fail}>{t(h.passing ? 'featureDrawer.historyPass' : 'featureDrawer.historyFail')}</span>
                  <GateChip id={h.gate} size="sm" />
                  <span className={s.time}>{fmtRunTime(tsToT(h.ts))} · {fmtClock(h.ts)}</span>
                </li>
              ))}
            </ol>
          )}
      </Section>

      <Section title={t('featureDrawer.mrs')} count={mrs.length}>
        {mrs.length === 0 ? <p className={s.none}>{t('featureDrawer.mrsNone')}</p> : (
          <ul className={s.mrs}>
            {mrs.map((m) => (
              <li key={m.id}>
                <MrChip id={m.id} size="sm" />
                <span className={s.mrTitle} title={m.title}>{m.title}</span>
                <AgentChip id={m.agent} size="sm" dot={false} />
                <MrStatusPill status={m.status} size="sm" />
              </li>
            ))}
          </ul>
        )}
      </Section>

      <p className={s.caption}>{t('featureDrawer.caption')}</p>
    </div>
  );
}
