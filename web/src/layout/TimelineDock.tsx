import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { Moment } from '../api/types';
import { CanvasStage, type StageFrame } from '../components/CanvasStage';
import { Icon } from '../components/Icon';
import { RoundBadge } from '../components/RoundBadge';
import { FloatingTip } from '../components/Tooltip';
import { useT } from '../i18n';
import { clamp, cx, fmtRunTime } from '../lib/format';
import { drawRoundBands } from '../lib/roundChart';
import { roundAt } from '../lib/rounds';
import { getLiveT, getRunState, isRunLive, useLiveT, useRunStatus } from '../store/run';
import { getTimeline, sampleAt } from '../store/timeline';
import {
  advancePlayback, getViewState, getViewT, goLive, PLAY_SPEEDS, setPlaying, setSpeed, setViewT, togglePlay, usePlaying, useSpeed, useViewT,
} from '../store/view';
import { withAlpha, type ThemeColors } from '../theme/colors';
import s from './TimelineDock.module.css';

const PAD_X = 10;
const TICK_H = 9;       // moment ticks live in the top strip
const AXIS_H = 13;      // hour labels live in the bottom strip
const SNAP_PX = 5;
const TICK_STEPS = [300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400];

function momentColor(kind: string, c: ThemeColors): string {
  switch (kind) {
    case 'feature': return c.ok;
    case 'regression': case 'block': return c.bad;
    case 'finding': return c.warn;
    case 'announce': return c.violet;
    case 'table': return c.blue;
    case 'nudge': return c.pink;
    case 'iteration': return c.accent;
    case 'agent': return c.accent2;
    default: return c.muted;
  }
}

const tickLabel = (t: number) => (t % 3600 === 0 ? `${t / 3600}h` : t >= 3600 ? `${Math.floor(t / 3600)}h${String((t % 3600) / 60).padStart(2, '0')}` : `${t / 60}m`);

interface Geom { x0: number; x1: number; tEnd: number }
interface Hover { clientX: number; clientY: number; t: number; moment: Moment | null; passed: number | null; round: number | null }

/** Global replay control: play / pause, speed, a scrubber over the features-passed step chart, back-to-live. */
export function TimelineDock() {
  const t = useT();
  const status = useRunStatus();
  const live = isRunLive(status);
  const viewT = useViewT();
  const playing = usePlaying();
  const speed = useSpeed();
  const liveT = useLiveT(1000);
  const geom = useRef<Geom>({ x0: PAD_X, x1: 100, tEnd: 60 });
  const dragging = useRef(false);
  const hoverX = useRef<number | null>(null);
  const yMax = useRef(8);
  const [hover, setHover] = useState<Hover | null>(null);

  const draw = useCallback((f: StageFrame) => {
    const { ctx, width, height, colors: c } = f;
    const st = getRunState();
    const tl = getTimeline();
    const now = getLiveT();
    advancePlayback(f.dt / 1000, tl?.step_s ?? 60, now);
    const cursorT = getViewT();

    const lastSample = tl && tl.t.length ? tl.t[tl.t.length - 1]! : 0;
    const tEnd = Math.max(now, lastSample, 60);
    const x0 = PAD_X, x1 = width - PAD_X;
    geom.current = { x0, x1, tEnd };
    const X = (tt: number) => x0 + (tt / tEnd) * (x1 - x0);
    const bottom = height - AXIS_H;
    // y scale: the checklist size once the run is well under way; early on zoom in so the first steps are visible
    // (a 58px strip cannot show 3 of 60). The scale eases so it never jumps.
    const total = Math.max(st.counters.features_total, st.counters.features_passed, 1);
    const target = Math.min(total, Math.max(8, st.counters.features_passed * 1.6));
    yMax.current = f.resized || f.reducedMotion ? target : yMax.current + (target - yMax.current) * Math.min(1, f.dt / 300);
    const top = TICK_H + 5;
    const scale = yMax.current;
    const Y = (v: number) => bottom - (Math.min(v, scale) / scale) * (bottom - top);

    // rounds: tinted bands behind everything (nothing for a single-round run); moment ticks are stroked over them later
    drawRoundBands(ctx, st.iterations, tEnd, X, 0, bottom, c, { labelY: TICK_H + 1 });

    // time axis
    ctx.font = `10px ${c.mono}`;
    ctx.textBaseline = 'alphabetic';
    const step = TICK_STEPS.find((sec) => (sec / tEnd) * (x1 - x0) >= 56) ?? 86400;
    ctx.strokeStyle = c.line;
    ctx.fillStyle = c.faint;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let tt = step; tt < tEnd; tt += step) {
      const x = Math.round(X(tt)) + 0.5;
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.fillText(tickLabel(tt), x + 3, height - 2);
    }
    ctx.stroke();
    ctx.strokeStyle = c.line2;
    ctx.beginPath();
    ctx.moveTo(x0, bottom + 0.5);
    ctx.lineTo(x1, bottom + 0.5);
    ctx.stroke();

    // features_passed step chart: timeline samples, then the live counter at the live edge
    const ts = tl?.t ?? [];
    const vs = tl?.series.features_passed ?? [];
    const path = new Path2D();
    path.moveTo(X(0), Y(0));
    let prev = 0;
    for (let i = 0; i < ts.length; i++) {
      const x = X(ts[i]!);
      path.lineTo(x, Y(prev));
      prev = vs[i] ?? prev;
      path.lineTo(x, Y(prev));
    }
    const endV = Math.max(prev, st.counters.features_passed);
    if (tEnd > lastSample) {
      path.lineTo(X(tEnd), Y(prev));
      path.lineTo(X(tEnd), Y(endV));
    }
    const area = new Path2D(path);
    area.lineTo(X(tEnd), bottom);
    area.lineTo(X(0), bottom);
    area.closePath();

    const cursorX = cursorT == null ? x1 : X(clamp(cursorT, 0, tEnd));
    const paint = (from: number, to: number, stroke: string, fillAlpha: number) => {
      if (to <= from) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(from, 0, to - from, height);
      ctx.clip();
      ctx.fillStyle = withAlpha(stroke, fillAlpha);
      ctx.fill(area);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.5;
      ctx.lineJoin = 'round';
      ctx.stroke(path);
      ctx.restore();
    };
    paint(x0 - 1, cursorX, c.accent, 0.16);
    paint(cursorX, x1 + 1, c.faint, 0.08); // the part of the run "after" the replay cursor

    // moment ticks
    for (const m of st.moments) {
      const x = Math.round(X(Math.min(m.t, tEnd))) + 0.5;
      ctx.strokeStyle = momentColor(m.kind, c);
      ctx.globalAlpha = cursorT != null && m.t > cursorT ? 0.4 : 1;
      ctx.beginPath();
      ctx.moveTo(x, 1);
      ctx.lineTo(x, TICK_H);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // hover guide
    if (hoverX.current != null && !dragging.current) {
      const x = Math.round(clamp(hoverX.current, x0, x1)) + 0.5;
      ctx.strokeStyle = c.muted;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, bottom);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // cursor
    const liveRun = isRunLive(st.run?.status);
    const cc = cursorT == null ? (liveRun ? c.ok : c.accent2) : c.warn;
    const cx0 = Math.round(cursorX) + 0.5;
    ctx.strokeStyle = cc;
    ctx.fillStyle = cc;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx0, 0);
    ctx.lineTo(cx0, bottom);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx0 - 5, 0);
    ctx.lineTo(cx0 + 5, 0);
    ctx.lineTo(cx0, 7);
    ctx.closePath();
    ctx.fill();
    if (cursorT == null && liveRun && !f.reducedMotion) {
      const k = (f.now % 1600) / 1600;
      ctx.globalAlpha = 1 - k;
      ctx.beginPath();
      ctx.arc(cx0, Y(endV), 2 + k * 6, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.beginPath();
    ctx.arc(cx0, Y(cursorT == null ? endV : sampleAt(cursorT, tl)?.passedCount ?? 0), 2.5, 0, Math.PI * 2);
    ctx.fill();
  }, []);

  /** Pointer x (canvas CSS px) -> run time, snapping to a nearby moment tick. */
  const locate = (offsetX: number): { t: number; moment: Moment | null; atEnd: boolean } => {
    const { x0, x1, tEnd } = geom.current;
    const x = clamp(offsetX, x0, x1);
    let tt = ((x - x0) / (x1 - x0)) * tEnd;
    let best: Moment | null = null, bestD = SNAP_PX + 0.01;
    for (const m of getRunState().moments) {
      const d = Math.abs(x0 + (Math.min(m.t, tEnd) / tEnd) * (x1 - x0) - x);
      if (d < bestD) { bestD = d; best = m; }
    }
    if (best) tt = Math.min(best.t, tEnd);
    return { t: tt, moment: best, atEnd: x >= x1 - 3 };
  };

  const seek = (offsetX: number) => {
    const hit = locate(offsetX);
    if (hit.atEnd) goLive(); else setViewT(hit.t);
  };

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragging.current = true;
    seek(e.nativeEvent.offsetX);
  };
  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const x = e.nativeEvent.offsetX;
    hoverX.current = x;
    if (dragging.current) seek(x);
    const hit = locate(x);
    const smp = sampleAt(hit.t);
    const tl = getTimeline();
    const beyond = !tl || tl.t.length === 0 || hit.t > tl.t[tl.t.length - 1]!;
    const st = getRunState();
    setHover({
      clientX: e.clientX, clientY: e.currentTarget.getBoundingClientRect().top, t: hit.t, moment: hit.moment,
      passed: beyond ? st.counters.features_passed : smp?.passedCount ?? null,
      round: st.iterations.length > 1 ? roundAt(st.iterations, hit.t)?.n ?? null : null,
    });
  };
  const endDrag = (e: PointerEvent<HTMLCanvasElement>) => {
    dragging.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onLeave = () => { hoverX.current = null; setHover(null); };

  const onKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const stepS = getTimeline()?.step_s ?? 60;
    const end = getLiveT();
    const cur = getViewT() ?? end;
    if (e.key === 'ArrowLeft') setViewT(Math.max(0, cur - stepS));
    else if (e.key === 'ArrowRight') { if (cur + stepS >= end) goLive(); else setViewT(cur + stepS); }
    else if (e.key === 'Home') setViewT(0);
    else if (e.key === 'End') goLive();
    else if (e.key === 'PageUp' || e.key === 'PageDown') {
      // round boundaries: back to where the cursor's round began (or the one before), forward to the next one — live past the last
      const starts = getRunState().iterations.map((it) => it.t0);
      if (e.key === 'PageUp') setViewT(Math.max(0, starts.filter((b) => b < cur - 0.5).pop() ?? 0));
      else {
        const next = starts.find((b) => b > cur + 0.5);
        if (next == null || next >= end) goLive(); else setViewT(next);
      }
    }
    else if (e.key === ' ') togglePlay(end);
    else return;
    e.preventDefault();
  };

  const isPlaying = viewT == null ? live : playing;
  const onPlay = () => {
    if (viewT == null && !live) {
      // A finished run "at the end": play starts the replay from the beginning.
      setViewT(0);
      setPlaying(true);
    } else {
      togglePlay(getLiveT());
    }
  };
  const cycleSpeed = () => setSpeed(PLAY_SPEEDS[(PLAY_SPEEDS.indexOf(getViewState().speed) + 1) % PLAY_SPEEDS.length]!);

  return (
    <footer className={s.dock}>
      <div className={s.controls}>
        <button type="button" className={cx(s.play, isPlaying && s.playing)} onClick={onPlay} title={t(isPlaying ? 'shell.dock.pause' : 'shell.dock.play')} aria-label={t(isPlaying ? 'shell.dock.pause' : 'shell.dock.play')}>
          <Icon name={isPlaying ? 'pause' : 'play'} size={16} />
        </button>
        <button type="button" className={s.speed} onClick={cycleSpeed} title={t('shell.dock.speed')} aria-label={t('shell.dock.speed')}>
          {speed}×
        </button>
      </div>
      <div className={s.track} title={undefined}>
        <CanvasStage
          draw={draw} className={s.canvas} tabIndex={0} role="slider" aria-label={t('shell.dock.scrubber')}
          aria-valuemin={0} aria-valuemax={Math.round(liveT)} aria-valuenow={Math.round(viewT ?? liveT)} aria-valuetext={fmtRunTime(viewT ?? liveT)}
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag} onPointerLeave={onLeave}
          onKeyDown={onKeyDown}
        />
        <FloatingTip x={hover?.clientX ?? null} y={hover?.clientY ?? null}>
          {hover && (
            <div className={s.tip}>
              <div className={s.tipTime}>
                {fmtRunTime(hover.t)}
                {hover.passed != null && <span className={s.tipPassed}>{t('shell.dock.passedAt', { n: hover.passed })}</span>}
              </div>
              {hover.round != null && (
                <div className={s.tipRound}><RoundBadge n={hover.round} />{t('common.round.label', { n: hover.round })}</div>
              )}
              {hover.moment && (
                <div className={s.tipMoment}>
                  <span className={s.tipKind}>{hover.moment.kind}</span> {hover.moment.title}
                </div>
              )}
            </div>
          )}
        </FloatingTip>
      </div>
      <div className={s.readout}>
        <span className={cx(s.cursorT, viewT != null && s.replaying)}>{fmtRunTime(viewT ?? liveT)}</span>
        <span className={s.endT}>/ {fmtRunTime(liveT)}</span>
      </div>
      <button type="button" className={cx('af-btn', s.back, viewT != null && s.backActive)} onClick={goLive} disabled={viewT == null}>
        <Icon name="live" size={14} />
        {t(live ? 'shell.dock.backToLive' : 'shell.dock.backToEnd')}
      </button>
    </footer>
  );
}
