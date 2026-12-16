import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { CanvasStage } from '../../components/CanvasStage';
import { Card } from '../../components/Card';
import { Pill, toneVar } from '../../components/Pill';
import { ProgressBar } from '../../components/Progress';
import { RoundBadge } from '../../components/RoundBadge';
import { FloatingTip } from '../../components/Tooltip';
import { useLang, useT } from '../../i18n';
import { cx, fmtRunTime } from '../../lib/format';
import { roundTone } from '../../lib/rounds';
import { useFeatures, useIterations, useRunStore } from '../../store/run';
import { openDrawer, useViewT } from '../../store/view';
import type { RoundsProps } from './model';
import { buildRings, RingsRenderer, type Ring, type RingCell } from './ringsModel';
import s from './iterations.module.css';

interface Tip { x: number; y: number; below: boolean; ring: number; cell: number }

function CellTip({ ring, cell, reopenedIn }: { ring: Ring; cell: RingCell; reopenedIn: readonly number[] }) {
  const t = useT();
  const f = cell.feature;
  return (
    <div className={s.tip}>
      <div className={s.tipHead}>
        <b className="mono">{cell.id}</b>
        <RoundBadge n={ring.n} />
        {cell.kind === 'reopened' && <Pill size="sm" tone="warn">{t('rounds.rings.tip.reopenedCell')}</Pill>}
      </div>
      {f ? <div className={s.tipTitle}>{f.title}</div> : <div className={s.tipMuted}>{t('rounds.rings.tip.gone')}</div>}
      {f && (
        <div className={s.tipMeta}>
          <span>{t('rounds.rings.tip.added', { n: f.iteration })}</span>
          {f.revised_in != null && <span>{t('rounds.rings.tip.revised', { n: f.revised_in })}</span>}
          {reopenedIn.length > 0 && <span>{t('rounds.rings.tip.reopened', { rounds: reopenedIn.map((n) => `R${n}`).join(' ') })}</span>}
        </div>
      )}
      {f && (
        <div className={cell.green ? s.tipGreen : s.tipMuted}>
          {cell.reopenedLater != null ? t('rounds.rings.tip.passedBefore', { n: cell.reopenedLater })
            : !cell.green ? t('rounds.rings.tip.notYet')
            : f.passed_t != null ? t('rounds.rings.tip.passedAt', { t: fmtRunTime(f.passed_t), n: cell.greenRound })
            : t('rounds.rings.tip.passing')}
        </div>
      )}
      {f && cell.green && cell.reopenedLater == null && f.landed_by.length > 0 && (
        <div className={s.tipMeta}><span>{t('rounds.rings.tip.landedBy', { who: f.landed_by.join(' ') })}</span></div>
      )}
      {cell.working && f && <div className={s.tipMeta}><span>{t('rounds.rings.tip.working', { who: f.workers.join(' ') })}</span></div>}
      <div className={s.tipHint}>{t('rounds.rings.tip.click')}</div>
    </div>
  );
}

/** 9.1 迭代年轮: one ring per round, one cell per feature the round added or reopened. */
export function RoundRings({ rows, selected, onSelect }: RoundsProps) {
  const t = useT();
  const lang = useLang();
  const features = useFeatures();
  const featureById = useRunStore((st) => st.featureById);
  const iterations = useIterations();
  const viewT = useViewT();
  const renderer = useMemo(() => new RingsRenderer(), []);
  const data = useMemo(() => buildRings(rows, features, featureById, iterations, viewT), [rows, features, featureById, iterations, viewT]);
  const [tip, setTip] = useState<Tip | null>(null);

  useEffect(() => {
    renderer.setData(data);
    renderer.setSelected(selected.n);
    renderer.setLang(lang);
  }, [renderer, data, selected.n, lang]);

  const move = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const el = e.currentTarget;
    const hit = renderer.hit(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
    const prev = renderer.hover;
    if (hit?.ring === prev?.ring && hit?.cell === prev?.cell) return;
    renderer.hover = hit;
    el.style.cursor = hit ? 'pointer' : 'default';
    const at = hit ? renderer.anchor(hit) : null;
    if (!hit || !at) { setTip(null); return; }
    const r = el.getBoundingClientRect();
    setTip({ x: r.left + at.x, y: r.top + at.y, below: at.y > el.clientHeight / 2, ring: hit.ring, cell: hit.cell });
  };
  const leave = () => {
    renderer.hover = null;
    setTip(null);
  };
  const click = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const hit = renderer.hit(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
    if (!hit) return;
    const cell = hit.cell >= 0 ? data.rings[hit.ring]?.cells[hit.cell] : undefined;
    if (cell) openDrawer('feature', cell.id); else onSelect(hit.n);
  };

  const tipRing = tip ? data.rings[tip.ring] : undefined;
  const tipCell = tip ? tipRing?.cells[tip.cell] : undefined;
  return (
    <Card
      span={7} flush num="9.1" title={t('rounds.rings.title')}
      actions={<span className="mono">{t('rounds.rings.readout', { passed: data.passed, total: data.total })}</span>}
      caption={t('rounds.rings.caption')}
    >
      <div className={s.ringsStage}>
        <CanvasStage
          draw={(f) => renderer.draw(f)} onPointerMove={move} onPointerLeave={leave} onClick={click}
          role="img" aria-label={t('rounds.rings.aria', { n: rows.length, passed: data.passed, total: data.total })}
        />
        <ul className={s.legend} style={{ '--rc': toneVar(roundTone(selected.n)) } as CSSProperties}>
          <li><i className={s.lgGreen} />{t('rounds.rings.legend.green')}</li>
          <li><i className={s.lgPending} />{t('rounds.rings.legend.pending')}</li>
          <li><i className={s.lgReopened} />{t('rounds.rings.legend.reopened')}</li>
          <li><i className={s.lgWorking} />{t('rounds.rings.legend.working')}</li>
        </ul>
        <ol className={s.keys} aria-label={t('rounds.rings.keys')}>
          {[...rows].reverse().map((r) => (
            <li key={r.n}>
              <button
                type="button" className={cx(s.key, r.n === selected.n && s.keyOn)} onClick={() => onSelect(r.n)}
                aria-pressed={r.n === selected.n} title={t('common.round.label', { n: r.n })}
              >
                <RoundBadge n={r.n} variant={r.n === selected.n ? 'solid' : 'outline'} />
                <span className={s.keyNum}>{r.v.done}<small> / {r.v.scope}</small></span>
                <ProgressBar value={r.v.done} max={r.v.scope || 1} tone={roundTone(r.n)} height={3} className={s.keyBar} />
              </button>
            </li>
          ))}
        </ol>
        <FloatingTip x={tip?.x ?? null} y={tip?.y ?? null} placement={tip?.below ? 'bottom' : 'top'}>
          {tipRing && tipCell ? <CellTip ring={tipRing} cell={tipCell} reopenedIn={data.reopenedIn.get(tipCell.id) ?? []} /> : null}
        </FloatingTip>
      </div>
    </Card>
  );
}
