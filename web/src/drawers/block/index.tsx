import { EmptyState } from '../../components/EmptyState';
import { useT } from '../../i18n';
import type { DrawerProps } from '../../layout/DrawerHost';
import { useRunStore } from '../../store/run';
import { BlockView } from './BlockView';
import './messages';
import s from './block.module.css';

/** Block drawer: everything about one tool call the real-time monitor refused, with the review actions while it is pending. */
export default function BlockDrawer({ id, runId }: DrawerProps) {
  const t = useT();
  const block = useRunStore((st) => st.blocks.find((b) => String(b.id) === id));
  if (!block) return <EmptyState icon="safety" title={t('block.notFound')} hint={t('block.notFoundHint')} />;
  return (
    <div className={s.drawer}>
      <BlockView block={block} runId={runId} full />
      <p className={s.caption}>{t('block.caption')}</p>
    </div>
  );
}
