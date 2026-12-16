// 活动 tab: the agent's whole run as one colored band (from the timeline, one sample a minute) with the features it
// sat on underneath, and the time split per activity.
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { ACTIVITY_CODES, type Activity, type Agent, type Timeline } from '../../api/types';
import { ActivityDot, ActivityLegend } from '../../components/Activity';
import { CanvasStage, type CanvasStageHandle, type StageFrame } from '../../components/CanvasStage';
import { FeatureChip } from '../../components/Chips';
import { EmptyState } from '../../components/EmptyState';
import { FloatingTip } from '../../components/Tooltip';
import { useT } from '../../i18n';
import { fmtRunTime } from '../../lib/format';
import { useTimeline } from '../../store/timeline';
import { setViewT, useViewT } from '../../store/view';
import { ACTIVITIES, withAlpha } from '../../theme/colors';
import s from './agent.module.css';

interface Track {
  end: number;
  acts: { t0: number; t1: number; act: Activity }[];
  focus: { t0: number; t1: number; feature: string }[];
  /** Samples per activity (≈ minutes when the step is 60 s). */
  samples: Partial<Record<Activity, number>>;
  /** Features by time spent, longest first. */
  features: { id: string; samples: number }[];
  stepS: number;
}

function buildTrack(tl: Timeline | null, agentId: string): Track | null {
  if (!tl || tl.t.length === 0) return null;
  const col = tl.agents.indexOf(agentId);
  if (col < 0) return null;
  const n = tl.t.length;
  const end = tl.t[n - 1]! + tl.step_s;
  const acts: Track['acts'] = [];
  const focus: Track['focus'] = [];
  const samples: Partial<Record<Activity, number>> = {};
  const perFeature = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const t0 = tl.t[i]!, t1 = i + 1 < n ? tl.t[i + 1]! : end;
    const act = ACTIVITY_CODES[tl.activity[i]?.[col] ?? 'o'] ?? 'off';
    samples[act] = (samples[act] ?? 0) + 1;
    const lastA = acts[acts.length - 1];
    if (lastA && lastA.act === act) lastA.t1 = t1; else acts.push({ t0, t1, act });
    const fi = tl.focus[i]?.[col] ?? -1;
    const feature = fi >= 0 ? tl.features[fi] : undefined;
    if (feature) {
      perFeature.set(feature, (perFeature.get(feature) ?? 0) + 1);
      const lastF = focus[focus.length - 1];
      if (lastF && lastF.feature === feature && lastF.t1 === t0) lastF.t1 = t1; else focus.push({ t0, t1, feature });
    }
  }
  const features = [...perFeature.entries()].map(([id, c]) => ({ id, samples: c })).sort((a, b) => b.samples - a.samples);
  return { end, acts, focus, samples, features, stepS: tl.step_s };
}

const PAD_X = 2, BAND_Y = 4, BAND_H = 24, LANE_Y = 34, LANE_H = 16, AXIS_Y = 58, STAGE_H = 76;

function tickStep(end: number): number {
  for (const step of [300, 600, 900, 1800, 3600, 7200, 14400]) if (end / step <= 8) return step;
  return 28800;
}

function Band({ track }: { track: Track }) {
  const t = useT();
  const viewT = useViewT();
  const stage = useRef<CanvasStageHandle>(null);
  const hoverT = useRef<number | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; t: number } | null>(null);

  const draw = useCallback((f: StageFrame) => {
    const { ctx, width, colors: c } = f;
    const w = width - PAD_X * 2;
    const X = (time: number) => PAD_X + (time / track.end) * w;
    ctx.fillStyle = c.surface2;
    ctx.fillRect(PAD_X, BAND_Y, w, BAND_H);
    ctx.fillRect(PAD_X, LANE_Y, w, LANE_H);
    for (const seg of track.acts) {
      ctx.fillStyle = c.act[seg.act];
      const x0 = X(seg.t0);
      ctx.fillRect(x0, BAND_Y, Math.max(1, X(seg.t1) - x0), BAND_H);
    }
    ctx.textBaseline = 'middle'; ctx.textAlign = 'center'; ctx.font = `9.5px ${c.mono}`;
    track.focus.forEach((seg, i) => {
      const x0 = X(seg.t0), x1 = X(seg.t1);
      ctx.fillStyle = withAlpha(c.accent, i % 2 ? 0.2 : 0.34);
      ctx.fillRect(x0, LANE_Y, Math.max(1, x1 - x0 - 0.5), LANE_H);
      if (x1 - x0 > ctx.measureText(seg.feature).width + 6) {
        ctx.fillStyle = c.ink;
        ctx.fillText(seg.feature, (x0 + x1) / 2, LANE_Y + LANE_H / 2 + 0.5);
      }
    });
    // axis
    const step = tickStep(track.end);
    ctx.fillStyle = c.muted; ctx.strokeStyle = c.line2; ctx.lineWidth = 1; ctx.textBaseline = 'top';
    ctx.beginPath();
    for (let tt = 0; tt <= track.end; tt += step) {
      const x = Math.round(X(tt)) + 0.5;
      ctx.moveTo(x, AXIS_Y - 4); ctx.lineTo(x, AXIS_Y);
      ctx.textAlign = tt === 0 ? 'left' : x > width - 24 ? 'right' : 'center';
      const h = Math.floor(tt / 3600), m = Math.round((tt % 3600) / 60);
      ctx.fillText(tt === 0 ? '0' : m === 0 ? `${h}h` : h === 0 ? `${m}m` : `${h}h${m}`, x, AXIS_Y + 2);
    }
    ctx.stroke();
    // cursors: replay position (warn) and the hovered time
    const cursor = (time: number, color: string) => {
      const x = Math.round(X(Math.min(time, track.end))) + 0.5;
      ctx.strokeStyle = color; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(x, BAND_Y - 3); ctx.lineTo(x, LANE_Y + LANE_H + 3); ctx.stroke();
    };
    if (viewT != null) cursor(viewT, c.warn);
    if (hoverT.current != null) cursor(hoverT.current, c.ink);
  }, [track, viewT]);

  useEffect(() => { stage.current?.invalidate(); }, [draw]);

  const timeAt = (e: MouseEvent<HTMLCanvasElement>) => {
    const w = e.currentTarget.clientWidth - PAD_X * 2;
    return Math.min(track.end, Math.max(0, ((e.nativeEvent.offsetX - PAD_X) / w) * track.end));
  };
  const onMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const time = timeAt(e);
    hoverT.current = time;
    stage.current?.invalidate();
    const rect = e.currentTarget.getBoundingClientRect();
    setTip({ x: e.clientX, y: rect.top, t: time });
  };
  const onLeave = () => {
    hoverT.current = null;
    stage.current?.invalidate();
    setTip(null);
  };
  const at = tip ? track.acts.find((seg) => tip.t >= seg.t0 && tip.t < seg.t1) : undefined;
  const on = tip ? track.focus.find((seg) => tip.t >= seg.t0 && tip.t < seg.t1) : undefined;

  return (
    <div className={s.band}>
      <CanvasStage
        stageRef={stage} draw={draw} mode="demand" height={STAGE_H} className={s.bandCanvas} role="img" aria-label={t('agentDrawer.activity.band')}
        onPointerMove={onMove} onPointerLeave={onLeave} onClick={(e) => setViewT(timeAt(e))}
      />
      <FloatingTip x={tip?.x ?? null} y={tip?.y ?? null}>
        {tip && (
          <span className={s.bandTip}>
            <span className="mono">{fmtRunTime(tip.t)}</span>
            {at && <ActivityDot activity={at.act} size={7} pulse={false} label />}
            {on && <span className="mono">{on.feature}</span>}
          </span>
        )}
      </FloatingTip>
    </div>
  );
}

export function ActivityTab({ agent }: { agent: Agent }) {
  const t = useT();
  const timeline = useTimeline();
  const track = useMemo(() => buildTrack(timeline, agent.id), [timeline, agent.id]);
  const minutes = useMemo(() => {
    const out: Partial<Record<Activity, number>> = {};
    if (track) for (const a of ACTIVITIES) if (track.samples[a]) out[a] = Math.round((track.samples[a]! * track.stepS) / 60);
    return out;
  }, [track]);
  const shown = ACTIVITIES.filter((a) => minutes[a] != null);

  return (
    <div className={s.tabScroll}>
      <section className={s.block}>
        <header className={s.blockHead}><span className="label">{t('agentDrawer.activity.band')}</span><span className={s.blockNote}>{t('agentDrawer.activity.clickHint')}</span></header>
        {track ? <Band track={track} /> : <EmptyState compact title={t('agentDrawer.activity.noTimeline')} hint={t('agentDrawer.activity.noTimelineHint')} />}
      </section>

      {track && (
        <section className={s.block}>
          <header className={s.blockHead}><span className="label">{t('agentDrawer.activity.share')}</span><span className={s.blockNote}>{t('agentDrawer.activity.minutesUnit')}</span></header>
          <ActivityLegend activities={shown} counts={minutes} bars layout="column" />
        </section>
      )}

      {track && (
        <section className={s.block}>
          <header className={s.blockHead}><span className="label">{t('agentDrawer.activity.features')}</span></header>
          {track.features.length === 0 ? <div className={s.dim}>{t('agentDrawer.activity.noFeatures')}</div> : (
            <ul className={s.featList}>
              {track.features.slice(0, 12).map((f) => (
                <li key={f.id}><FeatureChip id={f.id} size="sm" /><span>{t('agentDrawer.activity.minutes', { n: Math.round((f.samples * track.stepS) / 60) })}</span></li>
              ))}
            </ul>
          )}
        </section>
      )}
      <p className={s.caption}>{t('agentDrawer.activity.caption')}</p>
    </div>
  );
}
