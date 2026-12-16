import './messages';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Card } from '../../components/Card';
import { EmptyState } from '../../components/EmptyState';
import { Page } from '../../components/Page';
import { Pill } from '../../components/Pill';
import { Tooltip } from '../../components/Tooltip';
import { useT } from '../../i18n';
import { pageMeta } from '../../layout/nav';
import { fmtRunTime } from '../../lib/format';
import { useRoundViews } from '../../store/rounds';
import { useFeatures, useRun } from '../../store/run';
import { useViewT } from '../../store/view';
import { CompareTable } from './CompareTable';
import { CostChart } from './CostChart';
import { InstructionLog } from './InstructionLog';
import { buildRows, type RoundsProps } from './model';
import { RoundRings } from './RoundRings';
import { ScopeChart } from './ScopeChart';
import { SelectedRound } from './SelectedRound';
import { WallTimeline } from './WallTimeline';
import s from './iterations.module.css';

const meta = pageMeta('iterations');

/** 迭代: a run as a sequence of rounds — each an instruction, a spec revision and the team's work until the checklist is green again. */
export default function IterationsPage() {
  const t = useT();
  const run = useRun();
  const viewT = useViewT();
  const views = useRoundViews();
  const features = useFeatures();
  const runId = run?.id;
  const specVersion = run?.spec_version ?? null;
  const rows = useMemo(() => buildRows(views, features, specVersion), [views, features, specVersion]);

  // null = follow the current round (live: the newest; replay: the one under the cursor). Picking another round pins it.
  const [picked, setPicked] = useState<number | null>(null);
  useEffect(() => setPicked(null), [runId]);
  const current = rows[rows.length - 1];
  const currentN = current?.n;
  const onSelect = useCallback((n: number) => setPicked(n === currentN ? null : n), [currentN]);
  const selected = rows.find((r) => r.n === picked) ?? current;
  const props: RoundsProps | null = selected ? { rows, selected, onSelect, replay: viewT != null } : null;

  return (
    <Page
      num={meta.num} title={t(meta.labelKey)} sub={t('rounds.sub')}
      actions={(
        <>
          {viewT != null && (
            <Tooltip content={t('rounds.replayHint')}>
              <span><Pill tone="accent2" dot><span className="mono">{t('rounds.replay', { t: fmtRunTime(viewT) })}</span></Pill></span>
            </Tooltip>
          )}
          {rows.length > 0 && <Pill tone="ink"><span className="mono">{t('common.round.count', { n: rows.length })}</span></Pill>}
        </>
      )}
    >
      {props ? (
        <>
          <RoundRings {...props} />
          <div className={s.sideCell}><SelectedRound {...props} /></div>
          <ScopeChart />
          <CostChart {...props} />
          <CompareTable {...props} />
          <WallTimeline {...props} />
          <InstructionLog {...props} />
        </>
      ) : (
        <Card span={12}><EmptyState title={t('rounds.empty')} hint={t('rounds.emptyHint')} /></Card>
      )}
    </Page>
  );
}
