import { Fragment, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { Card } from '../../components/Card';
import { Icon } from '../../components/Icon';
import { IterateDialog } from '../../components/IterateDialog';
import { Pill, toneVar } from '../../components/Pill';
import { ProgressBar } from '../../components/Progress';
import { RoundBadge } from '../../components/RoundBadge';
import { useT } from '../../i18n';
import { runPath } from '../../layout/nav';
import { cx, fmtInt, fmtRunTime, fmtSpan, fmtUsd } from '../../lib/format';
import { canIterate, ROUND_PHASE_TONE, roundTone, type RoundView } from '../../lib/rounds';
import { useRoundViews } from '../../store/rounds';
import { useRun } from '../../store/run';
import { setViewT, useViewT } from '../../store/view';
import s from './overview.module.css';

/** Phases in which something is happening right now (the dot breathes); waiting for a person or held does not. */
const BUSY: Partial<Record<RoundView['phase'], true>> = { spec: true, provisioning: true, dev: true };

function Join({ dashed }: { dashed?: boolean }) {
  const t = useT();
  return (
    <div className={cx(s.railJoin, dashed && s.railJoinNext)} aria-hidden>
      <i className={s.railArrow} />
      <span>{t('overview.rail.onMain')}</span>
    </div>
  );
}

function Tile({ view, onOpen }: { view: RoundView; onOpen: () => void }) {
  const t = useT();
  const { it, n } = view;
  // round 1 of runs recorded before rounds existed lists no features: the whole checklist it ended with is its own
  const added = it.features_added.length || (n === 1 ? view.featuresTotal : 0);
  const revised = it.features_revised.length, reopened = it.features_reopened.length;
  return (
    <div
      className={cx(s.railTile, view.live && s.railLive)} style={{ '--rc': toneVar(roundTone(n)) } as React.CSSProperties}
      role="link" tabIndex={0} data-round={n} aria-label={t('common.round.label', { n })}
      onClick={onOpen} onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) onOpen(); }}
    >
      <div className={s.railHead}>
        <RoundBadge n={n} size="md" variant={view.live ? 'solid' : 'outline'} />
        <Pill tone={ROUND_PHASE_TONE[view.phase]} size="sm" dot pulse={view.live && BUSY[view.phase] === true}>{t(`common.round.phase.${view.phase}`)}</Pill>
        <span className={s.railT0}>{fmtRunTime(view.t0)}</span>
        <button
          type="button" className={s.railReplay} title={t('overview.rail.replay')} aria-label={t('overview.rail.replay')}
          onClick={(e) => { e.stopPropagation(); setViewT(view.t0); }}
        >
          <Icon name="play" size={10} />
        </button>
      </div>
      <p className={s.railBrief} title={it.brief}>{it.brief || '–'}</p>
      <div className={s.railProgress} title={t('overview.rail.scopeHint')}>
        <ProgressBar value={view.done} max={view.scope || 1} tone={roundTone(n)} height={4} />
        <span className="mono">{view.scope > 0 ? `${fmtInt(view.done)} / ${fmtInt(view.scope)}` : '–'}</span>
      </div>
      <div className={s.railStats}>
        <span title={t('common.round.addedHint')}>+{fmtInt(added)}</span>
        {revised > 0 && <span title={t('common.round.revisedHint')}>{t('common.round.revised', { n: revised })}</span>}
        {reopened > 0 && <span title={t('common.round.reopenedHint')}>{t('common.round.reopened', { n: reopened })}</span>}
        <span title={t('overview.rail.timeHint')}>{fmtSpan(view.durationS * 1000)}</span>
        <span>{fmtUsd(view.totals.cost_usd)}</span>
        <span>{t('overview.rail.mrs', { n: fmtInt(view.totals.mrs_merged) })}</span>
      </div>
    </div>
  );
}

/** 迭代 / Rounds: one tile per round of the run, joined left to right, ending with "send the next instruction". */
export function RoundRail() {
  const t = useT();
  const run = useRun();
  const views = useRoundViews();
  const viewT = useViewT();
  const navigate = useNavigate();
  const [dialog, setDialog] = useState(false);
  const railRef = useRef<HTMLDivElement>(null);
  const replay = viewT != null;
  const last = views[views.length - 1];
  const next = (last?.n ?? 1) + 1;
  const ended = canIterate(run?.status);
  const cta = !replay && ended ? 'send' : !ended ? 'wait' : null;

  // keep the newest round (and the call to action after it) in view
  useEffect(() => {
    const el = railRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [views.length, cta]);

  const open = () => { if (run) navigate(runPath(run.id, 'iterations')); };
  return (
    <Card
      title={t('overview.rail.title')} num="3" className={s.lineCard}
      actions={<>
        {replay && <span className={s.replay}>{t('overview.replayAt', { t: fmtRunTime(viewT) })}</span>}
        {last && <span className="mono">{t('overview.rail.summary', { n: views.length, passed: fmtInt(last.featuresPassed), total: last.featuresTotal > 0 ? fmtInt(last.featuresTotal) : '–' })}</span>}
        {run && <Link to={runPath(run.id, 'iterations')} className={s.railLink}>{t('overview.rail.open')}<Icon name="chevronRight" size={12} /></Link>}
      </>}
      caption={replay ? t('overview.rail.captionReplay') : t('overview.rail.caption')}
    >
      <div className={s.rail} ref={railRef}>
        {views.map((v, i) => (
          <Fragment key={v.n}>
            {i > 0 && <Join />}
            <Tile view={v} onOpen={open} />
          </Fragment>
        ))}
        {cta && views.length > 0 && <Join dashed />}
        {cta === 'send' && (
          <div className={cx(s.railNext, s.railNextOn)}>
            <div className={s.railHead}><RoundBadge n={next} size="md" /><span className={s.railNextLabel}>{t('common.round.sendShort')}</span></div>
            <p className={s.railHint}>{t('common.round.sendHint', { n: next })}</p>
            <button type="button" className="af-btn af-btn--primary af-btn--sm" data-action="iterate" onClick={() => setDialog(true)}>
              <Icon name="iterations" size={13} />{t('common.round.send')}
            </button>
          </div>
        )}
        {cta === 'wait' && (
          <div className={s.railNext}>
            <div className={s.railHead}><RoundBadge n={next} size="md" /><span className={s.railNextLabel}>{t('common.round.notYetShort')}</span></div>
            <p className={s.railHint}>{t('common.round.notYet')}</p>
          </div>
        )}
      </div>
      <IterateDialog open={dialog} onClose={() => setDialog(false)} />
    </Card>
  );
}
