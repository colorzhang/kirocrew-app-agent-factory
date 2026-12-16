import { useEffect, useState } from 'react';
import { api, errorMessage, type MrDetail } from '../../api/client';
import { AgentChip, FeatureChip, GateChip } from '../../components/Chips';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { Markdown } from '../../components/Markdown';
import { MrStatusPill, Pill } from '../../components/Pill';
import { useT } from '../../i18n';
import { cx, fmtInt, fmtRunTime } from '../../lib/format';
import type { DrawerProps } from '../../layout/DrawerHost';
import { tsToT, useRunStore } from '../../store/run';
import './messages';
import s from './mr.module.css';

const FILES_MAX = 40;

type Load = { state: 'loading' } | { state: 'ok'; data: MrDetail } | { state: 'error'; message: string };

export default function MrDrawer({ id, runId }: DrawerProps) {
  const t = useT();
  const mid = Number(id);
  const live = useRunStore((st) => st.mrs.find((m) => m.id === mid));
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [allFiles, setAllFiles] = useState(false);
  const stamp = live?.updated_at ?? 0;

  useEffect(() => {
    const ctl = new AbortController();
    api.mr(runId, id, ctl.signal).then(
      (data) => setLoad({ state: 'ok', data }),
      (e) => { if (!ctl.signal.aborted) setLoad((cur) => (cur.state === 'ok' ? cur : { state: 'error', message: errorMessage(e) })); },
    );
    return () => ctl.abort();
    // refetch when the merge request changes status (stamp)
  }, [runId, id, stamp]);

  const detail = load.state === 'ok' ? load.data : null;
  const mr = live ?? detail?.mr;
  if (!mr) {
    if (load.state === 'loading') return <EmptyState kind="loading" title={t('mrDrawer.loading')} />;
    return <EmptyState kind="error" title={t('mrDrawer.notFound', { id })} hint={load.state === 'error' ? load.message : t('mrDrawer.notFoundHint')} />;
  }

  const bad = mr.status === 'rejected' || mr.status === 'conflict';
  const diff = detail?.diffstat ?? [];
  const maxChange = diff.reduce((m, f) => Math.max(m, f.insertions + f.deletions), 1);
  const shown = allFiles ? diff : diff.slice(0, FILES_MAX);
  const total = mr.insertions + mr.deletions;
  return (
    <div className={s.root}>
      <header className={s.header}>
        <h3 className={s.title}>{mr.title}</h3>
        <div className={s.statusRow}>
          <MrStatusPill status={mr.status} />
          {mr.protected && <Pill tone="violet" title={t('mrDrawer.protected')}>spec</Pill>}
          <span className={s.diffSum}>
            <b className={s.add}>+{fmtInt(mr.insertions)}</b> <b className={s.del}>−{fmtInt(mr.deletions)}</b>
            <span className={s.muted}>{t('mrDrawer.files', { n: mr.files })}</span>
          </span>
          {mr.pr_url && (
            <a className={s.pr} href={mr.pr_url} target="_blank" rel="noreferrer">
              {t('mrDrawer.pr')}{mr.pr_number != null && ` #${mr.pr_number}`}<Icon name="external" size={12} />
            </a>
          )}
        </div>
        {total > 0 && (
          <div className={s.sumBar} aria-hidden>
            <i className={s.barAdd} style={{ width: `${(mr.insertions / total) * 100}%` }} />
            <i className={s.barDel} style={{ width: `${(mr.deletions / total) * 100}%` }} />
          </div>
        )}
        {mr.reason && (
          <div className={cx(s.reason, bad ? s.reasonBad : s.reasonNote)}>
            <span className="label">{t('mrDrawer.reason')}</span>
            <p>{mr.reason}</p>
          </div>
        )}
      </header>

      <dl className={s.facts}>
        <div><dt>{t('mrDrawer.agent')}</dt><dd><AgentChip id={mr.agent} /></dd></div>
        <div><dt>{t('mrDrawer.gate')}</dt><dd>{mr.gate != null ? <GateChip id={mr.gate} /> : '–'}</dd></div>
        <div className={s.wide}><dt>{t('mrDrawer.branch')}</dt><dd className={cx(s.mono, 'truncate')} title={mr.branch}>{mr.branch}</dd></div>
        <div><dt>{t('mrDrawer.head')}</dt><dd className={s.mono}>{mr.head.slice(0, 12)}</dd></div>
        <div><dt>{t('mrDrawer.merged')}</dt><dd className={s.mono}>{mr.merged_sha ? mr.merged_sha.slice(0, 12) : '–'}</dd></div>
        <div><dt>{t('mrDrawer.created')}</dt><dd className={s.mono} title={t('mrDrawer.time')}>{fmtRunTime(tsToT(mr.created_at))}</dd></div>
        <div><dt>{t('mrDrawer.updated')}</dt><dd className={s.mono} title={t('mrDrawer.time')}>{fmtRunTime(tsToT(mr.updated_at))}</dd></div>
      </dl>

      <section className={s.section}>
        <h4 className="label">{t('mrDrawer.features')}</h4>
        {mr.features.length > 0
          ? <div className={s.chips}>{mr.features.map((f) => <FeatureChip key={f} id={f} showTitle />)}</div>
          : <p className={s.none}>{mr.status === 'merged' ? t('mrDrawer.noFeatures') : '–'}</p>}
      </section>

      {load.state === 'loading' && <EmptyState compact kind="loading" title={t('mrDrawer.loading')} />}
      {load.state === 'error' && <EmptyState compact icon="alert" title={t('mrDrawer.detailFail')} hint={t('mrDrawer.detailFailHint', { msg: load.message })} />}
      {detail && (
        <>
          <section className={s.section}>
            <h4 className="label">{t('mrDrawer.body')}</h4>
            {detail.body?.trim() ? <Markdown compact>{detail.body}</Markdown> : <p className={s.none}>{t('mrDrawer.noBody')}</p>}
          </section>
          <section className={s.section}>
            <h4 className="label">{t('mrDrawer.diffstat')} · {diff.length}</h4>
            <ul className={s.files}>
              {shown.map((f) => (
                <li key={f.path} className={s.file}>
                  <span className={s.path} title={f.path}><bdi>{f.path}</bdi></span>
                  <span className={s.fileNum}><span className={s.add}>+{f.insertions}</span> <span className={s.del}>−{f.deletions}</span></span>
                  <span className={s.fileBar}>
                    <i className={s.barAdd} style={{ width: `${(f.insertions / maxChange) * 100}%` }} />
                    <i className={s.barDel} style={{ width: `${(f.deletions / maxChange) * 100}%` }} />
                  </span>
                </li>
              ))}
            </ul>
            {diff.length > FILES_MAX && !allFiles && (
              <button type="button" className={s.moreBtn} onClick={() => setAllFiles(true)}>{t('mrDrawer.more', { n: diff.length - FILES_MAX })}</button>
            )}
            {diff.length === 0 && <p className={s.none}>–</p>}
          </section>
          <section className={s.section}>
            <h4 className="label">{t('mrDrawer.commits')} · {detail.commits.length}</h4>
            {detail.commits.length === 0 ? <p className={s.none}>{t('mrDrawer.noCommits')}</p> : (
              <ul className={s.commits}>
                {detail.commits.map((c) => (
                  <li key={c.sha}>
                    <i className={s.cDot} />
                    <span className={s.cSha}>{c.sha.slice(0, 9)}</span>
                    <span className={cx(s.cTitle, 'truncate')} title={c.title}>{c.title}</span>
                    {tsToT(c.ts) > 0 && <span className={s.cTime}>{fmtRunTime(tsToT(c.ts))}</span>}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
      <footer className={s.source}>{t('mrDrawer.source')}</footer>
    </div>
  );
}
