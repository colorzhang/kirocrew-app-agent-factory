import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { Iteration } from '../../api/types';
import { Card } from '../../components/Card';
import { toneVar } from '../../components/Pill';
import { RoundBadge } from '../../components/RoundBadge';
import { Tooltip } from '../../components/Tooltip';
import { useT } from '../../i18n';
import { clamp, cx, fmtDateTime, fmtSpan } from '../../lib/format';
import { roundTone } from '../../lib/rounds';
import { isRunLive, runTimeRate, useIterations, useRun, useServerNow } from '../../store/run';
import { useViewT } from '../../store/view';
import { fmtExact, type RoundRow, type RoundsProps } from './model';
import s from './iterations.module.css';

// ---------------------------------------------------------------- time scale

/** A stretch of the axis: a round from its instruction to its end, or the idle time between two rounds. */
interface Piece {
  a: number; b: number;
  /** Position on the axis as fractions of its width. */
  x0: number; x1: number;
  idle: boolean;
  /** An idle stretch drawn narrower than its real length (the axis is broken there). */
  squeezed: boolean;
}

/** Share of the axis a squeezed idle stretch gets. */
const IDLE_SHARE = 0.04;
/** Squeeze idle time by default once it takes this much of the axis. */
const AUTO_SQUEEZE = 0.35;
const TICK_STEPS_MS = [60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 10800e3, 21600e3, 43200e3, 86400e3, 172800e3, 604800e3];
const TICK_GAP_PX = 84;
const LABEL_MIN_PX = 48;

function buildScale(iterations: readonly Iteration[], start: number, end: number, squeeze: boolean): Piece[] {
  const raw: { a: number; b: number; idle: boolean }[] = [];
  let at = start;
  iterations.forEach((it, i) => {
    const a = clamp(it.created_at, at, end);
    if (a > at) raw.push({ a: at, b: a, idle: true });
    const b = clamp(it.ended_at ?? iterations[i + 1]?.created_at ?? end, a, end);
    if (b > a) raw.push({ a, b, idle: false });
    at = Math.max(a, b);
  });
  if (end > at) raw.push({ a: at, b: end, idle: true });
  const span = Math.max(1, end - start);
  const squeezed = raw.map((p) => squeeze && p.idle && (p.b - p.a) / span > IDLE_SHARE);
  const fixed = squeezed.filter(Boolean).length * IDLE_SHARE;
  const rest = Math.max(1, raw.reduce((sum, p, i) => (squeezed[i] ? sum : sum + (p.b - p.a)), 0));
  let x = 0;
  return raw.map((p, i) => {
    const w = squeezed[i] ? IDLE_SHARE : ((p.b - p.a) / rest) * (1 - fixed);
    const piece: Piece = { ...p, x0: x, x1: x + w, squeezed: !!squeezed[i] };
    x += w;
    return piece;
  });
}

function toX(pieces: readonly Piece[], ts: number): number {
  for (const p of pieces) {
    if (ts <= p.b) return p.x0 + (p.x1 - p.x0) * clamp((ts - p.a) / Math.max(1, p.b - p.a), 0, 1);
  }
  return 1;
}

interface Tick { ts: number; x: number }

/** Local date-time ticks: every round's start and the axis end first, then regular steps wherever labels still fit. */
function buildTicks(pieces: readonly Piece[], width: number): Tick[] {
  const first = pieces[0], last = pieces[pieces.length - 1];
  if (!first || !last || width <= 0) return [];
  const shownMs = pieces.reduce((sum, p) => (p.squeezed ? sum : sum + (p.b - p.a)), 0);
  const want = Math.max(2, Math.floor(width / 110));
  const step = TICK_STEPS_MS.find((ms) => shownMs / ms <= want) ?? TICK_STEPS_MS[TICK_STEPS_MS.length - 1]!;
  const off = new Date(first.a).getTimezoneOffset() * 60_000;
  const major: number[] = [], minor: number[] = [];
  for (const p of pieces) {
    if (p.squeezed) continue;
    if (!p.idle) major.push(p.a);
    for (let ts = Math.ceil((p.a - off) / step) * step + off; ts < p.b; ts += step) if (ts > p.a) minor.push(ts);
  }
  major.push(last.b);
  const kept: Tick[] = [];
  for (const ts of [...major, ...minor]) {
    const x = toX(pieces, ts);
    if (kept.every((k) => Math.abs(k.x - x) * width >= TICK_GAP_PX)) kept.push({ ts, x });
  }
  return kept.sort((p, q) => p.x - q.x);
}

// ---------------------------------------------------------------- lanes

interface Seg {
  kind: 'spec' | 'wait' | 'team';
  a: number; b: number;
  /** Still going (it ends at "now", or at the replay cursor). */
  open: boolean;
}
interface Lane { row: RoundRow; segs: Seg[]; a: number; b: number }

/** A round's wall-clock phases up to `openEnd` (where a round that is still going ends: now, or the replay cursor). */
function buildLane(row: RoundRow, next: RoundRow | undefined, openEnd: number): Lane {
  const it = row.v.it;
  const open = row.v.live;
  const limit = Math.max(it.created_at, open ? openEnd : it.ended_at ?? next?.v.it.created_at ?? it.started_at ?? it.spec_at ?? it.created_at);
  const cap = (ts: number) => clamp(ts, it.created_at, limit);
  const specEnd = cap(it.spec_at ?? it.started_at ?? limit);
  const segs: Seg[] = [{ kind: 'spec', a: it.created_at, b: specEnd, open: open && it.spec_at == null && it.started_at == null }];
  if (it.spec_at != null) segs.push({ kind: 'wait', a: specEnd, b: cap(it.started_at ?? limit), open: open && it.started_at == null });
  if (it.started_at != null) segs.push({ kind: 'team', a: cap(it.started_at), b: limit, open });
  return { row, a: it.created_at, b: limit, segs: segs.filter((seg) => seg.b > seg.a || seg.open) };
}

function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

/** 9.6 时间线: every round on one wall-clock axis — spec, waiting, team at work, and the idle time in between. */
export function WallTimeline({ rows, selected, onSelect, replay }: RoundsProps) {
  const t = useT();
  const run = useRun();
  const iterations = useIterations();
  const viewT = useViewT();
  const live = isRunLive(run?.status);
  const now = useServerNow(live && !replay);
  const [squeezePick, setSqueezePick] = useState<boolean | null>(null);
  const [trackRef, width] = useWidth();

  const start = iterations[0]?.created_at ?? now;
  const lastTs = iterations.reduce((max, it) => Math.max(max, it.ended_at ?? it.started_at ?? it.spec_at ?? it.created_at), start);
  const end = Math.max(start + 1000, live ? now : lastTs);
  const idleShare = useMemo(() => buildScale(iterations, start, end, false).reduce((sum, p) => (p.idle ? sum + (p.x1 - p.x0) : sum), 0), [iterations, start, end]);
  const canSqueeze = useMemo(() => buildScale(iterations, start, end, true).some((p) => p.squeezed), [iterations, start, end]);
  const squeeze = canSqueeze && (squeezePick ?? idleShare > AUTO_SQUEEZE);
  const pieces = useMemo(() => buildScale(iterations, start, end, squeeze), [iterations, start, end, squeeze]);
  const ticks = useMemo(() => buildTicks(pieces, width), [pieces, width]);

  // Replay: the round under the cursor ends where the cursor is. Run time maps to wall time only approximately (pauses are ignored).
  const cur = rows[rows.length - 1]?.v;
  const cursorTs = !replay || viewT == null || !cur ? null
    : cur.it.started_at == null ? cur.it.ended_at ?? end
    : Math.min(cur.it.started_at + ((viewT - cur.t0) * 1000) / runTimeRate(run), cur.it.ended_at ?? end);
  const lanes = rows.map((row, i) => buildLane(row, rows[i + 1], cursorTs ?? end));
  const pct = (x: number) => `${x * 100}%`;

  return (
    <Card
      span={12} num="9.6" title={t('rounds.wall.title')} caption={t('rounds.wall.caption')}
      actions={(
        <span className={s.chartLegend}>
          <span><i className={s.lgSpec} />{t('rounds.wall.spec')}</span>
          <span><i className={s.lgWait} />{t('rounds.wall.wait')}</span>
          <span><i className={s.lgDev} />{t('rounds.wall.team')}</span>
          <span><i className={s.lgIdle} />{t('rounds.wall.idleLegend')}</span>
          {canSqueeze && (
            <button type="button" className="af-btn af-btn--sm" aria-pressed={squeeze} onClick={() => setSqueezePick(!squeeze)} title={t('rounds.wall.squeezeHint')}>
              {t(squeeze ? 'rounds.wall.linear' : 'rounds.wall.squeeze')}
            </button>
          )}
        </span>
      )}
    >
      <div className={s.wall}>
        <div className={s.wallRow}>
          <div className={s.wallLabel} />
          <div className={s.wallAxis} ref={trackRef}>
            {ticks.map((tick) => (
              <span
                key={tick.ts} title={fmtExact(tick.ts)} style={{ left: pct(tick.x) }}
                className={cx(s.wallTick, tick.x * width < 34 && s.wallTickStart, (1 - tick.x) * width < 34 && s.wallTickEnd)}
              >
                {fmtDateTime(tick.ts)}
              </span>
            ))}
          </div>
        </div>
        {lanes.map((lane) => (
          <div key={lane.row.n} className={cx(s.wallRow, lane.row.n === selected.n && s.wallRowOn)} style={{ '--rc': toneVar(roundTone(lane.row.n)) } as CSSProperties}>
            <button type="button" className={s.wallLabel} onClick={() => onSelect(lane.row.n)} title={t('common.round.label', { n: lane.row.n })}>
              <RoundBadge n={lane.row.n} variant={lane.row.n === selected.n ? 'solid' : 'outline'} />
              <span className={s.wallSpan}>{fmtSpan(lane.b - lane.a)}</span>
            </button>
            <div className={s.wallTrack}>
              {lane.segs.map((seg) => {
                const x0 = toX(pieces, seg.a), x1 = toX(pieces, seg.b);
                return (
                  <Tooltip
                    key={seg.kind} delay={80}
                    content={(
                      <div className={s.tip}>
                        <div className={s.tipHead}><RoundBadge n={lane.row.n} /><b>{t(`rounds.wall.${seg.kind}`)}</b></div>
                        <div className={s.tipMono}>{fmtExact(seg.a)} → {seg.open ? t('rounds.wall.ongoing') : fmtExact(seg.b)}</div>
                        <div className={s.tipMeta}><span>{fmtSpan(seg.b - seg.a)}</span></div>
                      </div>
                    )}
                  >
                    <div className={cx(s.seg, s[`seg_${seg.kind}`], seg.open && s.segOpen)} style={{ left: pct(x0), width: pct(x1 - x0) }}>
                      {(x1 - x0) * width >= LABEL_MIN_PX && <span>{fmtSpan(seg.b - seg.a)}</span>}
                    </div>
                  </Tooltip>
                );
              })}
            </div>
          </div>
        ))}
        <div className={s.wallOverlay} aria-hidden>
          {ticks.map((tick) => <i key={tick.ts} className={s.wallGrid} style={{ left: pct(tick.x) }} />)}
          {pieces.filter((p) => p.idle && (p.x1 - p.x0) * width >= 6).map((p) => (
            <div key={p.a} className={cx(s.wallIdle, p.squeezed && s.wallIdleCut)} style={{ left: pct(p.x0), width: pct(p.x1 - p.x0) }}>
              {(p.x1 - p.x0) * width >= 40 && <span>{(p.x1 - p.x0) * width >= 96 ? t('rounds.wall.idle', { span: fmtSpan(p.b - p.a) }) : fmtSpan(p.b - p.a)}</span>}
            </div>
          ))}
          {cursorTs != null && <i className={s.wallCursor} style={{ left: pct(toX(pieces, cursorTs)) }} />}
        </div>
      </div>
    </Card>
  );
}
