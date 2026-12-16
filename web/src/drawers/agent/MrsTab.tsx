import { useMemo } from 'react';
import { FeatureChip } from '../../components/Chips';
import { EmptyState } from '../../components/EmptyState';
import { MrStatusPill } from '../../components/Pill';
import { TimeAgo } from '../../components/Time';
import { useT } from '../../i18n';
import { useMrs } from '../../store/run';
import { openDrawer } from '../../store/view';
import s from './agent.module.css';

/** 合并请求 tab: this agent's merge requests, newest first; a row opens the MR drawer. */
export function MrsTab({ agentId }: { agentId: string }) {
  const t = useT();
  const all = useMrs();
  const mrs = useMemo(() => all.filter((m) => m.agent === agentId), [all, agentId]);
  if (mrs.length === 0) return <EmptyState title={t('agentDrawer.mrs.empty')} hint={t('agentDrawer.mrs.emptyHint')} icon="git" />;
  return (
    <div className={s.tabScroll}>
      <ul className={s.mrs}>
        {mrs.map((m) => (
          <li key={m.id}>
            <div className={s.mr} role="button" tabIndex={0} onClick={() => openDrawer('mr', m.id)} onKeyDown={(e) => { if (e.key === 'Enter') openDrawer('mr', m.id); }}>
              <div className={s.mrTop}>
                <span className={s.mrId}>!{m.id}</span>
                <span className={s.mrTitle}>{m.title}</span>
                <MrStatusPill status={m.status} size="sm" />
              </div>
              <div className={s.mrMeta}>
                <span className={s.mrBranch}>{m.branch}</span>
                <span>{t('agentDrawer.mrs.files', { n: m.files })}</span>
                <span className={s.ins}>+{m.insertions}</span>
                <span className={s.del}>−{m.deletions}</span>
                <TimeAgo ts={m.updated_at} className={s.mrTime} />
              </div>
              {m.reason && m.status !== 'merged' && <div className={s.mrReason}>{m.reason}</div>}
              {m.features.length > 0 && (
                <div className={s.mrFeatures}>
                  <span>{t('agentDrawer.mrs.greened')}</span>
                  {m.features.slice(0, 8).map((f) => <FeatureChip key={f} id={f} size="sm" />)}
                  {m.features.length > 8 && <span>+{m.features.length - 8}</span>}
                </div>
              )}
            </div>
          </li>
        ))}
      </ul>
      <p className={s.caption}>{t('agentDrawer.mrs.caption')}</p>
    </div>
  );
}

/** Badge for the tab label. */
export function useMrCount(agentId: string): number {
  const all = useMrs();
  return useMemo(() => all.reduce((n, m) => n + (m.agent === agentId ? 1 : 0), 0), [all, agentId]);
}
