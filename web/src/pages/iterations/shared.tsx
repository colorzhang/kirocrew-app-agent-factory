import { useState } from 'react';
import { Icon } from '../../components/Icon';
import { IterateDialog } from '../../components/IterateDialog';
import { Pill, type PillProps } from '../../components/Pill';
import { useT } from '../../i18n';
import { canIterate, ROUND_PHASE_TONE, type RoundView } from '../../lib/rounds';
import { useRunStatus } from '../../store/run';

/** A round's phase as a pill; the dot pulses only while the phase is doing something by itself. */
export function PhasePill({ v, size }: { v: RoundView } & Pick<PillProps, 'size'>) {
  const t = useT();
  const moving = v.live && (v.phase === 'spec' || v.phase === 'provisioning' || v.phase === 'dev');
  return (
    <Pill tone={ROUND_PHASE_TONE[v.phase]} dot pulse={moving} size={size} title={!v.live && v.it.reason ? v.it.reason : undefined}>
      {t(`common.round.phase.${v.phase}`)}
    </Pill>
  );
}

/** send: the run has ended and can take an instruction · replay: it could, but the page is in replay · busy: a round is in progress. */
export type SendState = 'send' | 'replay' | 'busy';

export function useSendState(replay: boolean): SendState {
  const status = useRunStatus();
  return !canIterate(status) ? 'busy' : replay ? 'replay' : 'send';
}

/** "发送新指令": opens the one shared dialog. Render only when useSendState() says 'send'. */
export function SendButton({ small }: { small?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={small ? 'af-btn af-btn--primary af-btn--sm' : 'af-btn af-btn--primary'} onClick={() => setOpen(true)} data-action="open-iterate">
        <Icon name="plus" size={13} />
        {t('common.round.send')}
      </button>
      <IterateDialog open={open} onClose={() => setOpen(false)} />
    </>
  );
}
