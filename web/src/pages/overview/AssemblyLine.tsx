import { useCallback, useEffect, useMemo, useRef, type ReactNode, type Ref } from 'react';
import type { Activity } from '../../api/types';
import { ACTIVITY_CODES } from '../../api/types';
import { activityVar } from '../../components/Activity';
import { CanvasStage, type StageFrame } from '../../components/CanvasStage';
import { Card } from '../../components/Card';
import { FeatureChip, MrChip } from '../../components/Chips';
import { NumberTween } from '../../components/NumberTween';
import { toneVar } from '../../components/Pill';
import { RoundBadge } from '../../components/RoundBadge';
import { useT } from '../../i18n';
import { clamp, cx, fmtInt, fmtRunTime } from '../../lib/format';
import { roundColor } from '../../lib/roundChart';
import { canIterate, roundTone } from '../../lib/rounds';
import { useRoundViews } from '../../store/rounds';
import { onEvent, useAgents, useCommits, useCounters, useGates, useLens, useMrs, usePassed, useRun } from '../../store/run';
import { useSample } from '../../store/timeline';
import { getViewT } from '../../store/view';
import { ACTIVITIES, withAlpha } from '../../theme/colors';
import { useRates } from './pulse';
import s from './overview.module.css';

const RATE_KEYS = ['tasks_total', 'tasks_done', 'mrs_opened', 'mrs_merged', 'mrs_rejected', 'commits', 'features_passed'] as const;
const N_BELTS = 7;
/** A new round's block takes this long to ride the return belt from 验收通过 back to 需求. */
const RETURN_MS = 1600;

function Station({ idx, name, tone, active, count, elRef, children }: { idx: number; name: string; tone: string; active?: boolean; count: ReactNode; elRef?: Ref<HTMLDivElement>; children: ReactNode }) {
  return (
    <div ref={elRef} className={cx(s.station, active && s.stationActive)} style={{ '--tone': tone } as React.CSSProperties}>
      <div className={s.stationHead}><span className={s.stationIdx}>{String(idx).padStart(2, '0')}</span><span className="truncate">{name}</span></div>
      <div className={s.stationCount}>{count}</div>
      <div className={s.stationStatus}>{children}</div>
    </div>
  );
}

const fmtRate = (perHour: number) => (perHour >= 10 ? fmtInt(perHour) : perHour > 0 ? perHour.toFixed(1) : '0');

/** What the canvas needs to know about the rounds; refreshed on every render, read every frame. */
interface LoopState {
  /** The spec of the current round is being compiled right now: belt 0 runs. */
  specLive: boolean;
  /** The run has ended and can take another instruction: the return belt drifts. */
  waiting: boolean;
  label: string;
  rounds: { n: number; done: boolean; current: boolean }[];
}

export function AssemblyLine() {
  const t = useT();
  const run = useRun();
  const c = useCounters();
  const lens = useLens();
  const agents = useAgents();
  const mrs = useMrs();
  const gates = useGates();
  const commits = useCommits();
  const passed = usePassed();
  const sample = useSample();
  const rates = useRates(RATE_KEYS);
  const views = useRoundViews(2000);
  const replay = sample != null;
  const v = sample?.series;

  // the round the line is working on: the last one, or the one under the replay cursor
  const cur = views[views.length - 1];
  const multi = views.length > 1;
  const specLive = !replay && !!cur && cur.live && cur.phase === 'spec';
  // spec compilations so far: one per round whose spec has landed, plus the one in progress
  const compiled = Math.max(views.filter((r) => r.it.spec_at != null || r.it.spec_version != null).length, c.features_total > 0 ? 1 : 0);
  const specNo = Math.max(1, compiled + (specLive ? 1 : 0));
  const waiting = canIterate(run?.status) && (!replay || (!!cur && cur.current && !cur.live));
  const total = cur?.featuresTotal ?? c.features_total;       // in replay: the checklist as it was then

  // items/hour on each belt (run time, last 5 minutes); belt 0 (brief -> spec) runs only while a spec is being compiled
  const beltRates = useMemo(
    () => [0, rates.tasks_total, rates.tasks_done, rates.mrs_opened, rates.mrs_merged + rates.mrs_rejected, replay ? rates.mrs_merged : rates.commits, rates.features_passed],
    [rates, replay],
  );
  const rateRef = useRef(beltRates);
  rateRef.current = beltRates;
  const loopRef = useRef<LoopState>({ specLive: false, waiting: false, label: '', rounds: [] });
  loopRef.current = {
    specLive, waiting, label: t('overview.line.returnLabel'),
    rounds: views.map((r, i) => ({ n: r.n, done: r.phase === 'done', current: i === views.length - 1 })),
  };

  const tasks = useMemo(() => {
    let open = 0, claimed = 0, done = 0;
    for (const k of lens.tasks) { if (k.status === 'open') open++; else if (k.status === 'claimed') claimed++; else if (k.status === 'done') done++; }
    return { open, claimed, done, total: lens.tasks.length };
  }, [lens]);

  const acts = useMemo(() => {
    const counts = {} as Record<Activity, number>;
    for (const a of ACTIVITIES) counts[a] = 0;
    if (sample) sample.agents.forEach((id, i) => { if (id !== 'planner') counts[ACTIVITY_CODES[sample.activityCodes[i] ?? 'o'] ?? 'off']++; });
    else for (const a of agents) if (a.role !== 'planner') counts[a.activity]++;
    return ACTIVITIES.filter((a) => counts[a] > 0 && a !== 'off').sort((a, b) => counts[b] - counts[a]).slice(0, 3).map((a) => [a, counts[a]] as const);
  }, [agents, sample]);

  const mrState = useMemo(() => {
    let queued = 0, testing = 0, review = 0;
    for (const m of mrs) { if (m.status === 'queued') queued++; else if (m.status === 'testing') testing++; else if (m.status === 'spec_review') review++; }
    return { queued, testing, review };
  }, [mrs]);
  const running = useMemo(() => gates.filter((g) => g.status === 'running'), [gates]);
  const runningMrs = running.flatMap((g) => g.mrs).slice(0, 4);
  const lastCommit = commits[0];
  const lastPassed = sample ? passed.filter((p) => p[1] <= sample.t).pop() : passed[passed.length - 1];
  const passedN = sample ? sample.passedCount : c.features_passed;

  // ---- conveyor canvas: belts and the return belt are measured from the DOM, blocks move at a speed tied to the belt's rate
  const lineRef = useRef<HTMLDivElement>(null);
  const beltEls = useRef<(HTMLDivElement | null)[]>([]);
  const firstRef = useRef<HTMLDivElement>(null);
  const lastRef = useRef<HTMLDivElement>(null);
  const anim = useRef({
    rects: [] as { x: number; y: number; w: number }[], offset: new Float32Array(N_BELTS), pulses: [] as { belt: number; t: number }[], frame: 0,
    /** Return belt: centre x of station 1 / station 8 and the stations' bottom edge; null until measured. */
    loop: null as { xL: number; xR: number; top: number } | null,
    drift: 0,
    /** The block of a round that has just begun, riding the return belt. */
    trip: null as { t: number; n: number } | null,
  });

  useEffect(() => onEvent(['mr.opened', 'gate.started', 'commit', 'feature.status'], (e) => {
    if (getViewT() != null || document.hidden || anim.current.pulses.length > 40) return;
    const belt = e.type === 'mr.opened' ? 3 : e.type === 'gate.started' ? 4 : e.type === 'commit' ? 5 : e.data.passing ? 6 : -1;
    if (belt >= 0) anim.current.pulses.push({ belt, t: 0 });
  }), []);
  useEffect(() => onEvent('iteration', (e) => {
    if (getViewT() != null || document.hidden || e.data.phase !== 'started') return;
    anim.current.trip = { t: 0, n: Number(e.data.n) || 1 };
  }), []);

  const draw = useCallback((f: StageFrame) => {
    const { ctx, colors: col, dt } = f;
    const a = anim.current;
    const loop = loopRef.current;
    if (f.resized || a.frame++ % 30 === 0 || a.rects.length !== N_BELTS) {
      const band = lineRef.current?.getBoundingClientRect();
      if (!band) return;
      a.rects = beltEls.current.slice(0, N_BELTS).map((el) => {
        const r = el?.getBoundingClientRect();
        return r ? { x: r.left - band.left, y: r.top - band.top + 48, w: r.width } : { x: 0, y: 0, w: 0 };
      });
      const r1 = firstRef.current?.getBoundingClientRect(), r8 = lastRef.current?.getBoundingClientRect();
      a.loop = r1 && r8 && r8.left > r1.left
        ? { xL: r1.left - band.left + r1.width / 2, xR: r8.left - band.left + r8.width / 2, top: Math.max(r1.bottom, r8.bottom) - band.top }
        : null;
    }
    const rate = rateRef.current;
    const block = 6, pitch = 20;
    for (let i = 0; i < a.rects.length; i++) {
      const r = a.rects[i]!;
      if (r.w <= 0) continue;
      const x0 = r.x - 6, x1 = r.x + r.w + 6, y = r.y;
      const perHour = rate[i] ?? 0;
      const moving = i === 0 ? loop.specLive : perHour > 0;
      // belt
      ctx.strokeStyle = col.line2;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x0, y - 6.5); ctx.lineTo(x1, y - 6.5);
      ctx.moveTo(x0, y + 6.5); ctx.lineTo(x1, y + 6.5);
      ctx.stroke();
      ctx.fillStyle = withAlpha(col.muted, 0.08);
      ctx.fillRect(x0, y - 6, x1 - x0, 12);
      // arrow head at the end
      ctx.fillStyle = moving ? col.accent : i === 0 ? col.ok : col.faint;
      ctx.beginPath(); ctx.moveTo(x1 + 5, y); ctx.lineTo(x1 - 1, y - 4.5); ctx.lineTo(x1 - 1, y + 4.5); ctx.closePath(); ctx.fill();
      if (i === 0 && !moving) {
        // every instruction so far has been compiled: a finished belt
        ctx.strokeStyle = col.ok;
        ctx.lineWidth = 1.6;
        const cx0 = (x0 + x1) / 2;
        ctx.beginPath(); ctx.moveTo(cx0 - 5, y); ctx.lineTo(cx0 - 1.5, y + 3.5); ctx.lineTo(cx0 + 5, y - 3.5); ctx.stroke();
        continue;
      }
      if (moving) {
        const speed = i === 0 ? 26 : clamp(5 + Math.pow(perHour, 0.6) * 2.4, 6, 78);
        if (!f.reducedMotion) a.offset[i] = (a.offset[i]! + (speed * dt) / 1000) % pitch;
        ctx.save();
        ctx.beginPath(); ctx.rect(x0, y - 6, x1 - x0, 12); ctx.clip();
        ctx.fillStyle = withAlpha(col.accent, 0.55);
        for (let x = x0 - pitch + a.offset[i]!; x < x1; x += pitch) ctx.fillRect(x, y - block / 2, block, block);
        ctx.restore();
      } else {
        ctx.fillStyle = col.faint;
        for (let x = x0 + 8; x < x1 - 4; x += pitch) ctx.fillRect(x, y - 1, 2, 2);
      }
    }
    // one bright block per real event
    if (a.pulses.length) {
      for (const p of a.pulses) {
        p.t += dt;
        const r = a.rects[p.belt];
        if (!r || f.reducedMotion) continue;
        const k = Math.min(1, p.t / 1100);
        const x = r.x - 6 + (r.w + 4) * (k * k * (3 - 2 * k));
        ctx.fillStyle = p.belt === 6 ? col.ok : col.ink;
        ctx.fillRect(x, r.y - 4.5, 9, 9);
      }
      a.pulses = a.pulses.filter((p) => p.t < 1100);
    }

    // ---- return belt: from 验收通过 down, back along the bottom, up into 需求 — the loop that makes the line iterative
    const g = a.loop;
    if (!g) return;
    const { xL, xR } = g;
    const top = g.top + 1, yB = g.top + 24, rad = 9;
    const tint = loop.waiting ? col.accent : col.muted;
    const path = () => {
      ctx.beginPath();
      ctx.moveTo(xR, top);
      ctx.arcTo(xR, yB, xR - rad, yB, rad);
      ctx.arcTo(xL, yB, xL, yB - rad, rad);
      ctx.lineTo(xL, top + 6);
    };
    ctx.save();
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
    path(); ctx.lineWidth = 11; ctx.strokeStyle = loop.waiting ? withAlpha(col.accent, 0.6) : col.line2; ctx.stroke();
    path(); ctx.lineWidth = 9; ctx.strokeStyle = col.surface; ctx.stroke();
    path(); ctx.strokeStyle = withAlpha(tint, loop.waiting ? 0.14 : 0.08); ctx.stroke();
    // arrow head into 需求, a stub where the belt leaves 验收通过
    ctx.fillStyle = loop.waiting ? col.accent : col.faint;
    ctx.beginPath(); ctx.moveTo(xL, top); ctx.lineTo(xL - 5.5, top + 7); ctx.lineTo(xL + 5.5, top + 7); ctx.closePath(); ctx.fill();
    // left-pointing chevrons; they drift while the line waits for the next instruction
    const cPitch = 22;
    if (loop.waiting && !f.reducedMotion) a.drift = (a.drift + (9 * dt) / 1000) % cPitch;
    const hx0 = xL + rad + 4, hx1 = xR - rad - 4;
    ctx.save();
    ctx.beginPath(); ctx.rect(hx0, yB - 5, hx1 - hx0, 10); ctx.clip();
    ctx.strokeStyle = loop.waiting ? withAlpha(col.accent, 0.75) : col.faint;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let x = hx1 + cPitch - (loop.waiting ? a.drift : 0); x > hx0 - 4; x -= cPitch) {
      ctx.moveTo(x + 3, yB - 2.5); ctx.lineTo(x, yB); ctx.lineTo(x + 3, yB + 2.5);
    }
    ctx.stroke();
    ctx.restore();
    // centred label, cut into the belt
    ctx.font = `500 11px ${col.sans}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    const mid = (xL + xR) / 2;
    const lw = Math.min(ctx.measureText(loop.label).width, hx1 - hx0 - 24);
    let labelLeft = mid;
    if (lw > 40) {
      labelLeft = mid - lw / 2 - 10;
      ctx.fillStyle = col.surface;
      ctx.fillRect(labelLeft, yB - 8, lw + 20, 16);
      ctx.fillStyle = loop.waiting ? col.accent : col.muted;
      ctx.fillText(loop.label, mid, yB + 0.5, lw);
    }
    // one marker per round, oldest first, between 需求 and the label; the newest are kept when they do not all fit
    const mw = 34, gap = 6;
    const room = Math.max(0, Math.floor((labelLeft - 8 - (hx0 + 8) + gap) / (mw + gap)));
    const shown = loop.rounds.slice(-room);
    if (room > 0 && shown.length) {
      ctx.font = `600 9.5px ${col.mono}`;
      let x = hx0 + 8;
      if (shown.length < loop.rounds.length) {
        ctx.fillStyle = col.surface; ctx.fillRect(x - 2, yB - 7, 14, 14);
        ctx.fillStyle = col.muted; ctx.fillText('…', x + 5, yB);
        x += 14 + gap;
        shown.shift();
      }
      for (const r of shown) {
        const color = roundColor(r.n, col);
        ctx.beginPath(); ctx.roundRect(x, yB - 7, mw, 14, 7);
        ctx.fillStyle = r.current ? color : col.surface; ctx.fill();
        ctx.lineWidth = 1; ctx.strokeStyle = r.current ? color : withAlpha(color, 0.6); ctx.stroke();
        ctx.fillStyle = r.current ? col.onAccent : color;
        ctx.fillText(r.done ? `R${r.n} ✓` : `R${r.n}`, x + mw / 2, yB + 0.5, mw - 6);
        x += mw + gap;
      }
    }
    // a round has just begun: its block rides the whole belt once, right to left
    const trip = a.trip;
    if (trip) {
      trip.t += dt;
      if (trip.t >= RETURN_MS) a.trip = null;
      else if (!f.reducedMotion) {
        const k0 = trip.t / RETURN_MS, k = k0 * k0 * (3 - 2 * k0);
        const drop = yB - top, across = xR - xL;
        const d = k * (drop * 2 + across);
        const px = d < drop ? xR : d < drop + across ? xR - (d - drop) : xL;
        const py = d < drop ? top + d : d < drop + across ? yB : yB - (d - drop - across);
        ctx.fillStyle = roundColor(trip.n, col);
        ctx.fillRect(px - 5, py - 5, 10, 10);
        ctx.strokeStyle = col.ink; ctx.lineWidth = 1;
        ctx.strokeRect(px - 5.5, py - 5.5, 11, 11);
      }
    }
    ctx.restore();
  }, []);

  const belt = (i: number) => (
    <div key={`b${i}`} className={s.belt} ref={(el) => { beltEls.current[i] = el; }}>
      <span className={s.beltRate}>{i === 0 ? t('overview.line.specNth', { n: specNo }) : t('overview.line.perHour', { n: fmtRate(beltRates[i] ?? 0) })}</span>
    </div>
  );

  const brief = cur?.it.brief || run?.brief || run?.name || '–';
  const addedN = cur && cur.n > 1 ? cur.it.features_added.length : 0;
  const revisedN = cur?.it.features_revised.length ?? 0;
  const specV = cur?.it.spec_version ?? run?.spec_version ?? 1;
  const dash = <span className="muted">–</span>;
  return (
    <Card
      title={t('overview.line.title')} num="4" className={s.lineCard}
      actions={replay ? <span className={s.replay}>{t('overview.replayAt', { t: fmtRunTime(sample.t) })}</span> : undefined}
      caption={replay ? t('overview.line.captionReplay') : t('overview.line.caption')}
    >
      <div className={s.lineWrap} ref={lineRef}>
        <CanvasStage draw={draw} className={s.bandCanvas} height="" aria-hidden />
        <div className={s.band}>
          <Station idx={1} name={t('overview.line.brief')} tone="var(--muted)" count={Math.max(1, views.length)} elRef={firstRef}>
            <span className="truncate" title={brief}>
              {cur && <RoundBadge n={cur.n} className={s.stationBadge} />}{brief}
            </span>
          </Station>
          {belt(0)}
          <Station idx={2} name={t('overview.line.spec')} tone="var(--violet)" active={specLive} count={total > 0 ? <NumberTween value={total} /> : '–'}>
            <span className="truncate">
              {total <= 0
                ? t('overview.line.specPending')
                : addedN > 0
                  ? <>{t('overview.line.specVersion', { v: specV })} · {t('overview.line.specRound', { n: addedN })}{revisedN > 0 && <> · {t('overview.line.specRevised', { n: revisedN })}</>}</>
                  : t('overview.line.specStatus', { v: specV })}
            </span>
          </Station>
          {belt(1)}
          <Station idx={3} name={t('overview.line.tasks')} tone="var(--blue)" count={<NumberTween value={v ? v.tasks_total : tasks.total || c.tasks_total} />}>
            {replay
              ? <span className="truncate">{t('overview.line.tasksDone', { n: fmtInt(v!.tasks_done) })}</span>
              : tasks.total > 0
                ? <span className="truncate" title={t('overview.line.tasksSource')}>
                    {t('common.taskStatus.open')} <b>{tasks.open}</b> · {t('common.taskStatus.claimed')} <b>{tasks.claimed}</b> · {t('common.taskStatus.done')} <b>{tasks.done}</b>
                  </span>
                : <span className="truncate muted">{t('overview.line.tasksEmpty')}</span>}
          </Station>
          {belt(2)}
          <Station idx={4} name={t('overview.line.dev')} tone="var(--accent)" active={!replay && c.agents_active > 0} count={<><NumberTween value={v ? Math.round(v.agents_active) : c.agents_active} /><small>{t('overview.line.agentsUnit')}</small></>}>
            {acts.length
              ? <span className={s.stationActs}>{acts.map(([a, n]) => <span key={a} className={s.actItem}><i style={{ background: activityVar(a) }} />{t(`common.activity.${a}`)} {n}</span>)}</span>
              : <span className="muted">{t('overview.line.devIdle')}</span>}
          </Station>
          {belt(3)}
          <Station idx={5} name={t('overview.line.mrs')} tone="var(--accent)" count={<NumberTween value={v ? v.mrs_opened : c.mrs_opened} />}>
            {replay
              ? <span className="truncate">{t('overview.line.mrsReplay', { m: fmtInt(v!.mrs_merged), r: fmtInt(v!.mrs_rejected) })}</span>
              : <span className="truncate">
                  {t('common.mrStatus.queued')} <b>{mrState.queued}</b> · {t('common.mrStatus.testing')} <b>{mrState.testing}</b>
                  {mrState.review > 0 && <> · {t('common.mrStatus.spec_review')} <b>{mrState.review}</b></>}
                </span>}
          </Station>
          {belt(4)}
          <Station idx={6} name={t('overview.line.gate')} tone="var(--accent-2)" active={!replay && running.length > 0} count={replay ? dash : <NumberTween value={c.gates_run} />}>
            {replay
              ? <span className="muted truncate">{t('overview.line.notSampled')}</span>
              : running.length > 0
                ? <span className={s.gateRunning}><span className={s.gateLabel}>{t('overview.line.testing')}</span>{runningMrs.map((id) => <MrChip key={id} id={id} size="sm" />)}{running.flatMap((g) => g.mrs).length > runningMrs.length && <span className="muted">…</span>}</span>
                : <span className="truncate">
                    {t('common.gateStatus.passed')} <b className={s.okText}>{c.gates_run - c.gates_failed}</b> · {t('common.gateStatus.failed')} <b className={c.gates_failed > 0 ? s.badText : undefined}>{c.gates_failed}</b>
                  </span>}
          </Station>
          {belt(5)}
          <Station idx={7} name="main" tone="var(--act-git)" count={replay ? dash : <NumberTween value={c.commits} />}>
            {replay
              ? <span className="muted truncate">{t('overview.line.notSampled')}</span>
              : lastCommit
                ? <span className="truncate" title={lastCommit.title}><span className="mono muted">{lastCommit.sha.slice(0, 7)}</span> {lastCommit.title}</span>
                : <span className="muted">{t('overview.line.noCommits')}</span>}
          </Station>
          {belt(6)}
          <Station idx={8} name={t('overview.line.passed')} tone="var(--ok)" count={<><NumberTween value={passedN} /><small>/ {total > 0 ? total : '–'}</small></>} elRef={lastRef}>
            {multi && cur ? (
              <span className={s.passedCol}>
                {lastPassed
                  ? <span className={s.passedRow}><span className={s.gateLabel}>{t('overview.line.latest')}</span><FeatureChip id={lastPassed[0]} size="sm" className={s.chipTight} /></span>
                  : <span className={cx(s.passedRow, 'muted')}>{t('overview.line.nonePassed')}</span>}
                <span className={s.passedRow}>
                  <span className="mono" style={{ color: toneVar(roundTone(cur.n)) }}>R{cur.n}</span>
                  <span className={s.passedRound}>{t('overview.line.roundDone')} <b>{fmtInt(cur.done)}</b> / {fmtInt(cur.scope)}</span>
                </span>
              </span>
            ) : lastPassed
              ? <span className={s.gateRunning}><span className={s.gateLabel}>{t('overview.line.latest')}</span><FeatureChip id={lastPassed[0]} size="sm" /></span>
              : <span className="muted">{t('overview.line.nonePassed')}</span>}
          </Station>
        </div>
        <div className={s.returnRow} />
      </div>
    </Card>
  );
}
