import './messages';
import { Page } from '../../components/Page';
import { useT } from '../../i18n';
import { pageMeta } from '../../layout/nav';
import { useRunStore } from '../../store/run';
import { AssemblyLine } from './AssemblyLine';
import { BurnUp } from './BurnUp';
import { KeyNumbers } from './KeyNumbers';
import { LeadVoice } from './LeadVoice';
import { usePulseRecorder } from './pulse';
import { RoundRail } from './RoundRail';
import { Ticker } from './Ticker';
import { Topology } from './Topology';
import s from './overview.module.css';

const meta = pageMeta('overview');

export default function OverviewPage() {
  const t = useT();
  const sim = useRunStore((st) => st.run?.kind === 'simulation');
  const helpers = useRunStore((st) => st.run?.config.team_size ?? 0);
  usePulseRecorder();
  return (
    <Page num={meta.num} title={t(meta.labelKey)} sub={sim ? t('overview.subSim') : t('overview.sub', { n: helpers })}>
      <div className={s.top}>
        <Topology />
        <KeyNumbers />
      </div>
      <RoundRail />
      <AssemblyLine />
      <div className={s.bottom}>
        <BurnUp />
        <LeadVoice />
        <Ticker />
      </div>
    </Page>
  );
}
