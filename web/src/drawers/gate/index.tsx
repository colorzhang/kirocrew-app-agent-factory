import { useEffect, useMemo, useState } from 'react';
import { api, errorMessage, type GateDetail } from '../../api/client';
import { FeatureChip, MrChip } from '../../components/Chips';
import { CodeBlock } from '../../components/CodeBlock';
import { EmptyState } from '../../components/EmptyState';
import { GateStatusPill } from '../../components/Pill';
import { ProgressBar } from '../../components/Progress';
import { translateOr, useT } from '../../i18n';
import { cx, fmtRunTime, fmtSpan } from '../../lib/format';
import type { DrawerProps } from '../../layout/DrawerHost';
import { runTimeRate, serverNow, tsToT, useFeatures, useRunStore } from '../../store/run';
import { openDrawer } from '../../store/view';
import './messages';
import s from './gate.module.css';

type Load = { state: 'loading' } | { state: 'ok'; data: GateDetail } | { state: 'error'; message: string };
type Cell = 'pass' | 'fail' | 'newly' | 'regress' | 'unknown';

export default function GateDrawer({ id, runId }: DrawerProps) {
  const t = useT();
  const gid = Number(id);
  const live = useRunStore((st) => st.gates.find((g) => g.id === gid));
  const features = useFeatures();
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [, tick] = useState(0);
  const liveStatus = live?.status;

  useEffect(() => {
    const ctl = new AbortController();
    api.gate(runId, id, ctl.signal).then(
      (data) => setLoad({ state: 'ok', data }),
      (e) => { if (!ctl.signal.aborted) setLoad((cur) => (cur.state === 'ok' ? cur : { state: 'error', message: errorMessage(e) })); },
    );
    return () => ctl.abort();
    // refetch when the gate finishes (liveStatus)
  }, [runId, id, liveStatus]);

  const detail = load.state === 'ok' ? load.data : null;
  // the stream is fresher than the fetched detail while the gate is running
  const gate = live ?? detail;
  const running = gate?.status === 'running';
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);

  const cells = useMemo(() => {
    const results = detail?.results;
    if (!results || !gate) return [];
    const newly = new Set(gate.newly_passed), regress = new Set(gate.regressions);
    const known = new Set(features.map((f) => f.id));
    const ids = [...features.map((f) => f.id), ...Object.keys(results).filter((k) => !known.has(k)).sort()];
    return ids.map((fid): { id: string; kind: Cell } => {
      const r = results[fid];
      return { id: fid, kind: regress.has(fid) ? 'regress' : newly.has(fid) ? 'newly' : r == null ? 'unknown' : r ? 'pass' : 'fail' };
    });
  }, [detail, gate, features]);
  const titles = useMemo(() => new Map(features.map((f) => [f.id, f.title])), [features]);

  if (!gate) {
    if (load.state === 'loading') return <EmptyState kind="loading" title={t('gateDrawer.loading')} />;
    return <EmptyState kind="error" title={t('gateDrawer.notFound', { id })} hint={load.state === 'error' ? load.message : undefined} />;
  }

  const rate = runTimeRate();
  const durMs = gate.duration_ms != null ? gate.duration_ms * rate : Math.max(0, serverNow() - gate.started_at) * rate;
  const failed = gate.passed != null && gate.total != null ? gate.total - gate.passed : null;
  return (
    <div className={s.root}>
      <header className={s.header}>
        <div className={s.statusRow}>
          <GateStatusPill status={gate.status} />
          <span className={s.kind}>{translateOr(`common.gateKind.${gate.kind}`, gate.kind)}</span>
          <span className={s.dur}><span className="label">{t(running ? 'gateDrawer.elapsed' : 'gateDrawer.duration')}</span><b>{fmtSpan(durMs)}</b></span>
        </div>
        {gate.passed != null && gate.total != null && (
          <div className={s.score}>
            <span className={s.scoreNum}><b>{gate.passed}</b> / {gate.total} <span>{t('gateDrawer.passed')}</span></span>
            <ProgressBar value={gate.passed} max={gate.total || 1} tone={failed === 0 ? 'ok' : gate.status === 'passed' ? 'ok' : 'bad'} height={6} />
          </div>
        )}
      </header>

      <dl className={s.facts}>
        <div><dt>{t('gateDrawer.started')}</dt><dd className={s.mono} title={t('gateDrawer.time')}>{fmtRunTime(tsToT(gate.started_at))}</dd></div>
        <div><dt>{t('gateDrawer.tip')}</dt><dd className={s.mono}>{gate.tip ? gate.tip.slice(0, 12) : '–'}</dd></div>
        <div className={s.wide}>
          <dt>{t('gateDrawer.mrs')} · {gate.mrs.length}</dt>
          <dd>
            {gate.mrs.length > 0
              ? <span className={s.chips}>{gate.mrs.map((m) => <MrChip key={m} id={m} />)}</span>
              : <span className={s.none}>{t('gateDrawer.noMrs')}</span>}
          </dd>
        </div>
      </dl>

      {(gate.newly_passed.length > 0 || gate.regressions.length > 0) && (
        <section className={s.section}>
          {gate.newly_passed.length > 0 && (
            <>
              <h4 className="label">{t('gateDrawer.newlyList')} · {gate.newly_passed.length}</h4>
              <div className={s.chips}>{[...new Set(gate.newly_passed)].map((f) => <FeatureChip key={f} id={f} showTitle />)}</div>
            </>
          )}
          {gate.regressions.length > 0 && (
            <>
              <h4 className={cx('label', s.badLabel)}>{t('gateDrawer.regressList')} · {gate.regressions.length}</h4>
              <div className={s.chips}>{[...new Set(gate.regressions)].map((f) => <FeatureChip key={f} id={f} showTitle className={s.regressChip} />)}</div>
            </>
          )}
        </section>
      )}

      <section className={s.section}>
        <div className={s.sectionHead}>
          <h4 className="label">{t('gateDrawer.results')}</h4>
          <span className={s.legend}>
            {(['pass', 'fail', 'newly', 'regress'] as const).map((k) => <span key={k}><i className={cx(s.cell, s[k], s.swatch)} />{t(`gateDrawer.${k}`)}</span>)}
          </span>
        </div>
        {load.state === 'loading' && <EmptyState compact kind="loading" title={t('gateDrawer.loading')} />}
        {load.state === 'error' && <EmptyState compact icon="alert" title={t('gateDrawer.detailFail')} hint={load.message} />}
        {detail && cells.length === 0 && <p className={s.none}>{running ? t('gateDrawer.resultsRunning') : t('gateDrawer.noResults')}</p>}
        {cells.length > 0 && (
          <div className={s.grid}>
            {cells.map((c) => (
              <button
                key={c.id} type="button" className={cx(s.cell, s[c.kind])} onClick={() => openDrawer('feature', c.id)}
                title={`${c.id} · ${t(`gateDrawer.${c.kind}`)}${titles.get(c.id) ? ` · ${titles.get(c.id)}` : ''}`}
              >
                {c.id.replace(/^F0*/, '')}
              </button>
            ))}
          </div>
        )}
      </section>

      {detail && (
        <section className={s.section}>
          <h4 className="label">{t('gateDrawer.log')}</h4>
          {detail.log?.trim()
            ? <CodeBlock code={detail.log} label={`gate ${gate.id}`} maxLines={28} wrap={false} tone={gate.status === 'passed' || running ? 'default' : 'bad'} />
            : <p className={s.none}>{running ? t('gateDrawer.resultsRunning') : t('gateDrawer.noLog')}</p>}
        </section>
      )}
      <footer className={s.source}>{t('gateDrawer.source')}</footer>
    </div>
  );
}
