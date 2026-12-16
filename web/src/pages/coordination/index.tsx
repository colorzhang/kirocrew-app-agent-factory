// 协作 — how the team organises itself: the tables it designed (DASHBOARD.md §3.3).
import './messages';
import { ActivityLegend } from '../../components/Activity';
import { Card } from '../../components/Card';
import { Icon } from '../../components/Icon';
import { Page } from '../../components/Page';
import { TimeAgo } from '../../components/Time';
import { useT } from '../../i18n';
import { cx, fmtInt } from '../../lib/format';
import { pageMeta } from '../../layout/nav';
import { useLens, useRunStore } from '../../store/run';
import { useViewT } from '../../store/view';
import { FlowCanvas } from './FlowCanvas';
import { Announcements, Assignments, AssignTabs, Notes, NOTES_SHOWN, useAnnouncements, useAssignments, useNotes } from './Panels';
import { FlowReadout, ReplayMark, useCaption } from './shared';
import { TableCards } from './TableCards';
import { TaskTree } from './TaskTree';
import s from './coordination.module.css';

const meta = pageMeta('coordination');

export default function CoordinationPage() {
  const t = useT();
  const lens = useLens();
  const tableCount = useRunStore((st) => st.tables.length);
  // The observer keeps only the newest notes; the notes table's row count is the real total.
  const noteRows = useRunStore((st) => st.tables.find((tb) => tb.semantic === 'notes')?.rows ?? 0);
  const replay = useViewT() != null;
  const caption = useCaption();
  const announcements = useAnnouncements();
  const notes = useNotes();
  const assign = useAssignments();

  const banner = lens.ok ? null : (
    <div className={s.banner} role="status">
      <Icon name="alert" size={18} />
      <div>
        <b>{t('coordination.banner.title')}</b>
        <p>{t('coordination.banner.body')}</p>
      </div>
    </div>
  );

  return (
    <Page
      num={meta.num} title={t(meta.labelKey)} sub={t('coordination.sub')} banner={banner}
      actions={(
        <span className={s.pageActions}>
          <ReplayMark />
          <span className={s.lensStamp}>
            {lens.updated_at == null ? t('coordination.lensNever') : <>{t('coordination.lensAt')} <TimeAgo ts={lens.updated_at} /></>}
          </span>
        </span>
      )}
    >
      <Card
        span={12} flush title={t('coordination.flow.title')} eyebrow={t('coordination.flow.eyebrow')} actions={<FlowReadout />}
        caption={caption(t(replay ? 'coordination.flow.captionReplay' : 'coordination.flow.caption'))}
      >
        <FlowCanvas />
        <div className={s.flowLegend}>
          <span className={s.lgLine}><i className={s.w} />{t('coordination.flow.legendWrite')}</span>
          <span className={s.lgLine}><i className={s.r} />{t('coordination.flow.legendRead')}</span>
          <span className={s.lgNote}>{t('coordination.flow.legendActivity')}</span>
          <ActivityLegend className={s.lgActivities} />
        </div>
      </Card>

      <Card
        span={12} title={t('coordination.tables.title')} eyebrow={t('coordination.tables.eyebrow')}
        actions={<><ReplayMark /><span>{t('coordination.tables.count', { n: tableCount })}</span></>}
        caption={caption(t('coordination.tables.caption') + (replay ? ` ${t('coordination.tables.captionReplay')}` : ''))}
      >
        <TableCards />
      </Card>

      <Card
        span={7} fill className={s.treeCard} title={t('coordination.tree.title')} eyebrow={t('coordination.tree.eyebrow')} actions={<ReplayMark />}
        caption={caption(t('coordination.tree.caption') + (replay ? ` ${t('coordination.tree.captionReplay')}` : ''))}
      >
        <TaskTree />
      </Card>

      <div className={cx(s.sideCol, lens.tasks.length === 0 && s.sideShort)}>
        <div className={s.sideInner}>
          <Card
            className={s.annCard} bodyClassName={s.scrollBody} title={t('coordination.announce.title')} eyebrow={t('coordination.announce.eyebrow')}
            actions={<><ReplayMark /><span>{t('coordination.announce.count', { n: fmtInt(announcements.items.length) })}</span></>}
            caption={caption(t('coordination.announce.caption'))}
          >
            <Announcements items={announcements.items} hasAny={announcements.hasAny} lensOk={lens.ok} />
          </Card>
          <Card
            className={s.notesCard} bodyClassName={s.scrollBody} title={t('coordination.notes.title')} eyebrow={t('coordination.notes.eyebrow')}
            actions={<><ReplayMark /><span>{t('coordination.notes.count', { n: fmtInt(notes.shown.length), total: fmtInt(replay ? notes.total : Math.max(notes.total, noteRows)) })}</span></>}
            caption={caption(t('coordination.notes.caption', { n: NOTES_SHOWN }))}
          >
            <Notes items={notes.shown} hasAny={notes.hasAny} lensOk={lens.ok} />
          </Card>
        </div>
      </div>

      <Card
        span={12} title={t('coordination.assign.title')} eyebrow={t('coordination.assign.eyebrow')}
        actions={(
          <>
            {assign.view === 'matrix' && <ReplayMark />}
            {assign.data.count > 0 && <span>{t('coordination.assign.count', { a: fmtInt(assign.data.agents), f: fmtInt(assign.data.features) })}</span>}
            {assign.data.count > 0 && <AssignTabs state={assign} />}
          </>
        )}
        caption={caption(
          assign.view === 'matrix'
            ? t('coordination.assign.caption') + (replay ? ` ${t('coordination.assign.captionReplay')}` : '')
            : t('coordination.assign.captionGrouped'),
        )}
      >
        <Assignments data={assign.data} view={assign.view} lensOk={lens.ok} />
      </Card>
    </Page>
  );
}
