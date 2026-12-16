// The gate (DASHBOARD.md §3.6-2): tool calls stream left → right through the real-time monitor.
// Everything is drawn in one requestAnimationFrame loop from module-local particle state; React renders only the
// canvas element and the hover tip.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Activity, FactoryEvent } from '../../api/types';
import { CanvasStage, type StageFrame } from '../../components/CanvasStage';
import { FloatingTip } from '../../components/Tooltip';
import { translate, useT } from '../../i18n';
import { fmtRunTime } from '../../lib/format';
import { getRunState, onEvent, tsToT } from '../../store/run';
import { getViewT, openDrawer } from '../../store/view';
import { withAlpha } from '../../theme/colors';
import { feedRate, feedTape, verdictOf } from './monitorFeed';

interface Particle {
  agent: string;
  kind: Activity;
  /** 0 allow · 1 flag · 2 block */
  verdict: number;
  age: number;
  /** ms the dot waits at the gate (scaled monitor latency). */
  hold: number;
  /** Vertical offset inside its lane, px. */
  jitter: number;
  marked: boolean;
}
interface Mark { y: number; age: number }
interface Parked { id: number; agent: string; x: number; y: number }

const APPROACH_MS = 1700;
const EXIT_MS = 1500;
const BLOCK_LINGER_MS = 1600;
const MARK_MS = 60_000;
const MAX_PARTICLES = 420;
/** Above this many events per second only a share of the allowed calls is drawn (flags and blocks always are). */
const FULL_RATE = 36;
const PAD_L = 64, PAD_R = 18, TOP = 30, BOTTOM = 34;

const easeOut = (x: number) => 1 - (1 - x) * (1 - x);

export function GateCanvas({ height = 320 }: { height?: number }) {
  useT(); // redraw labels on language switch (the loop reads translate() every frame)
  const particles = useRef<Particle[]>([]);
  const marks = useRef<Mark[]>([]);
  const parked = useRef<Parked[]>([]);
  const lanes = useRef<{ agentsRef: unknown; index: Map<string, number>; count: number }>({ agentsRef: null, index: new Map(), count: 1 });
  const geom = useRef({ gateX: 0, laneH: 0, laneCount: 1, top: TOP });
  const sampling = useRef(1);
  const [tip, setTip] = useState<{ x: number; y: number; id: number; agent: string } | null>(null);

  useEffect(() => onEvent('tool.call', (e: FactoryEvent) => {
    if (getViewT() != null || document.hidden) return;
    const verdict = verdictOf(e);
    const list = particles.current;
    if (verdict === 'allow') {
      const rate = feedRate();
      const keep = rate > FULL_RATE ? FULL_RATE / rate : 1;
      sampling.current = keep;
      if (list.length >= MAX_PARTICLES || Math.random() > keep) return;
    }
    const ms = typeof e.data.monitor_ms === 'number' ? e.data.monitor_ms : 400;
    list.push({
      agent: e.agent ?? '', kind: (e.data.kind ?? 'shell') as Activity,
      verdict: verdict === 'allow' ? 0 : verdict === 'flag' ? 1 : 2,
      // Events arrive in bursts (one network flush): a small negative start age spreads each burst along the lane.
      age: -Math.random() * 600, hold: Math.min(900, Math.max(120, ms * 0.55)), jitter: Math.random() * 2 - 1, marked: false,
    });
  }), []);

  const draw = useCallback((f: StageFrame) => {
    const { ctx, width: W, height: H, colors: c, dt } = f;
    const st = getRunState();
    const viewT = getViewT();
    const replay = viewT != null;

    // ---- lanes: one per agent while they fit, otherwise agents share lanes
    const L = lanes.current;
    const innerH = Math.max(40, H - TOP - BOTTOM);
    if (L.agentsRef !== st.agents || f.resized) {
      const ids = st.agents.filter((a) => a.role !== 'planner').map((a) => a.id);
      ids.sort((a, b) => (a === 'lead' ? -1 : b === 'lead' ? 1 : a.localeCompare(b, undefined, { numeric: true })));
      const maxLanes = Math.max(1, Math.floor(innerH / 16));
      L.count = Math.max(1, Math.min(ids.length, maxLanes));
      L.index = new Map(ids.map((id, i) => [id, i % L.count]));
      L.agentsRef = st.agents;
    }
    const laneCount = L.count;
    const laneH = innerH / laneCount;
    const gateX = Math.round(PAD_L + (W - PAD_L - PAD_R) * 0.6);
    geom.current = { gateX, laneH, laneCount, top: TOP };
    const laneY = (agent: string) => TOP + ((L.index.get(agent) ?? 0) + 0.5) * laneH;
    const labelled = L.index.size <= laneCount && laneH >= 13;
    const R = Math.max(2.2, Math.min(4, laneH * 0.28));

    // ---- backdrop: zones, lane guides, the gate
    ctx.fillStyle = withAlpha(c.ok, 0.045);
    ctx.fillRect(gateX, TOP, W - PAD_R - gateX, innerH);
    ctx.strokeStyle = withAlpha(c.line, 0.7);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < laneCount; i++) {
      const y = Math.round(TOP + (i + 0.5) * laneH) + 0.5;
      ctx.moveTo(PAD_L, y);
      ctx.lineTo(W - PAD_R, y);
    }
    ctx.stroke();

    ctx.font = `10.5px ${c.mono}`;
    ctx.textBaseline = 'middle';
    if (labelled) {
      ctx.textAlign = 'right';
      for (const [id, i] of L.index) {
        ctx.fillStyle = id === 'lead' ? c.accent : c.muted;
        ctx.fillText(id, PAD_L - 10, TOP + (i + 0.5) * laneH);
      }
    }
    ctx.textAlign = 'left';
    ctx.fillStyle = c.muted;
    ctx.font = `10.5px ${c.mono}`;
    ctx.fillText(`${translate('safety.gate.zoneIn')} →`, PAD_L, 14);
    ctx.textAlign = 'right';
    ctx.fillText(`${translate('safety.gate.zoneOut')} →`, W - PAD_R, 14);
    ctx.textAlign = 'center';
    ctx.fillStyle = c.accent;
    ctx.fillText(translate('safety.gate.zoneGate'), gateX, 14);

    // gate posts
    ctx.fillStyle = c.accent;
    ctx.fillRect(gateX - 1, TOP - 4, 2, innerH + 8);
    ctx.fillStyle = withAlpha(c.accent, 0.14);
    ctx.fillRect(gateX - 7, TOP - 4, 14, innerH + 8);
    ctx.fillStyle = c.accent;
    ctx.fillRect(gateX - 7, TOP - 6, 14, 2);
    ctx.fillRect(gateX - 7, TOP + innerH + 4, 14, 2);

    // ---- flag marks left on the gate
    const mk = marks.current;
    for (let i = mk.length - 1; i >= 0; i--) {
      const m = mk[i]!;
      m.age += dt;
      if (m.age > MARK_MS) { mk.splice(i, 1); continue; }
      ctx.fillStyle = withAlpha(c.warn, 0.9 * (1 - m.age / MARK_MS) + 0.1);
      ctx.fillRect(gateX + 3, m.y - 1.5, 9, 3);
    }

    // ---- particles
    const list = particles.current;
    if (replay && list.length) list.length = 0;
    const stopX = gateX - 9 - R;
    const endX = W - PAD_R;
    const still = f.reducedMotion;
    const byColor = new Map<string, number[]>();
    const put = (color: string, x: number, y: number, alpha: number) => {
      const key = alpha >= 0.995 ? color : withAlpha(color, Math.max(0, alpha));
      let arr = byColor.get(key);
      if (!arr) byColor.set(key, (arr = []));
      arr.push(x, y);
    };
    const rings: number[] = [];
    for (let i = list.length - 1; i >= 0; i--) {
      const p = list[i]!;
      p.age += still ? dt * 4 : dt;
      if (p.age < 0) continue;
      const y = laneY(p.agent) + p.jitter * Math.min(4, laneH * 0.22);
      if (p.age < APPROACH_MS) {
        if (!still) put(c.act[p.kind] ?? c.muted, PAD_L + (stopX - PAD_L) * easeOut(p.age / APPROACH_MS), y, Math.min(1, p.age / 200));
        continue;
      }
      const after = p.age - APPROACH_MS;
      if (after < p.hold) {
        // being read by the monitor
        if (!still) { put(c.act[p.kind] ?? c.muted, stopX, y, 1); rings.push(stopX, y, after / p.hold); }
        continue;
      }
      if (p.verdict === 2) {
        const linger = after - p.hold;
        if (linger > BLOCK_LINGER_MS) { list.splice(i, 1); continue; }
        put(c.bad, stopX, y, 1);
        rings.push(stopX, y, -(linger / BLOCK_LINGER_MS) - 0.001);
        continue;
      }
      if (p.verdict === 1 && !p.marked) {
        p.marked = true;
        mk.push({ y, age: 0 });
        if (mk.length > 80) mk.shift();
      }
      const k = (after - p.hold) / EXIT_MS;
      if (k >= 1 || still) { list.splice(i, 1); continue; }
      // leave the gate at a steady pace (a slow start reads as a queue behind the gate)
      put(p.verdict === 1 ? c.warn : c.ok, stopX + (endX - stopX) * k * (0.55 + 0.45 * k), y, k > 0.75 ? (1 - k) * 4 : 1);
    }
    for (const [color, pts] of byColor) {
      ctx.fillStyle = color;
      ctx.beginPath();
      for (let i = 0; i < pts.length; i += 2) {
        ctx.moveTo(pts[i]! + R, pts[i + 1]!);
        ctx.arc(pts[i]!, pts[i + 1]!, R, 0, Math.PI * 2);
      }
      ctx.fill();
    }
    // scanning ring while the monitor reads a call (k ≥ 0), expanding red ring when a call is refused (k < 0)
    for (let i = 0; i < rings.length; i += 3) {
      const k = rings[i + 2]!;
      ctx.strokeStyle = k >= 0 ? withAlpha(c.accent, 0.75) : withAlpha(c.bad, 1 + k);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      if (k >= 0) ctx.arc(rings[i]!, rings[i + 1]!, R + 3, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * k);
      else ctx.arc(rings[i]!, rings[i + 1]!, R + 3 + -k * 14, 0, Math.PI * 2);
      ctx.stroke();
    }

    // ---- blocks waiting for review: parked in front of the gate until someone decides (authoritative: store)
    const pk: Parked[] = [];
    const pulse = still ? 0.5 : (f.now % 1600) / 1600;
    const perLane = new Map<number, number>();
    for (const b of st.blocks) {
      let pending = b.status === 'pending';
      if (replay) {
        const bt = tsToT(b.ts);
        pending = bt <= viewT && (b.status === 'pending' || b.reviewed_at == null || tsToT(b.reviewed_at) > viewT);
      }
      if (!pending) continue;
      const lane = L.index.get(b.agent) ?? 0;
      const n = perLane.get(lane) ?? 0;
      perLane.set(lane, n + 1);
      const x = stopX - n * (R * 2 + 30), y = TOP + (lane + 0.5) * laneH;
      const pr = Math.max(R + 1, 4.5);
      ctx.fillStyle = c.bad;
      ctx.beginPath();
      ctx.arc(x, y, pr, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = withAlpha(c.bad, 0.8 * (1 - pulse));
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(x, y, pr + 2 + pulse * 9, 0, Math.PI * 2);
      ctx.stroke();
      ctx.font = `600 10.5px ${c.mono}`;
      ctx.textAlign = 'right';
      ctx.fillStyle = c.bad;
      ctx.fillText(`#${b.id}`, x - pr - 6, y);
      pk.push({ id: b.id, agent: b.agent, x, y });
    }
    parked.current = pk;

    // ---- tape of the most recent verdicts (live traffic: hidden while replaying)
    const tape = replay ? [] : feedTape();
    const tapeY = H - 16;
    ctx.font = `10.5px ${c.mono}`;
    ctx.textAlign = 'left';
    ctx.fillStyle = c.muted;
    const tapeLabel = replay ? '' : translate('safety.gate.tape', { n: tape.length });
    ctx.fillText(tapeLabel, PAD_L, tapeY);
    const tx0 = PAD_L + ctx.measureText(tapeLabel).width + 12;
    const cell = Math.max(2, Math.min(5, (W - PAD_R - tx0) / Math.max(1, tape.length)));
    const fit = Math.floor((W - PAD_R - tx0) / cell);
    const from = Math.max(0, tape.length - fit);
    for (let pass = 0; pass < 3; pass++) {
      ctx.fillStyle = pass === 0 ? withAlpha(c.ok, 0.55) : pass === 1 ? c.warn : c.bad;
      for (let i = from; i < tape.length; i++) {
        if (tape[i] !== pass) continue;
        const h = pass === 0 ? 6 : 12;
        ctx.fillRect(tx0 + (i - from) * cell, tapeY - h / 2, Math.max(1, cell - 1), h);
      }
    }

    // ---- notes
    const live = st.run?.status === 'running';
    let note: string | null = null;
    if (replay) note = `${translate('safety.gate.replayNote')} · ${fmtRunTime(viewT)}`;
    else if (list.length === 0 && pk.length === 0) note = live ? (tape.length === 0 ? translate('safety.gate.waiting') : null) : translate('safety.gate.idle');
    if (note) {
      ctx.font = `13px ${c.sans}`;
      ctx.textAlign = 'center';
      ctx.fillStyle = c.muted;
      ctx.fillText(note, PAD_L + (gateX - PAD_L) / 2, TOP + innerH / 2 - (labelled && laneCount % 2 ? laneH / 2 : 0));
    }
    if (!replay && sampling.current < 0.99 && feedRate() > FULL_RATE) {
      ctx.font = `10.5px ${c.mono}`;
      ctx.textAlign = 'right';
      ctx.fillStyle = c.muted;
      ctx.fillText(translate('safety.gate.sampled', { n: Math.round(1 / sampling.current) }), W - PAD_R, tapeY);
    }
  }, []);

  const hit = (x: number, y: number): Parked | null => {
    for (const p of parked.current) if (Math.hypot(p.x - x, p.y - y) <= 14) return p;
    return null;
  };

  return (
    <>
      <CanvasStage
        draw={draw} height={height}
        style={{ cursor: tip ? 'pointer' : 'default' }}
        onPointerMove={(e) => {
          const p = hit(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
          if (!p) { if (tip) setTip(null); return; }
          if (tip?.id === p.id) return;
          const r = e.currentTarget.getBoundingClientRect();
          setTip({ x: r.left + p.x, y: r.top + p.y - 8, id: p.id, agent: p.agent });
        }}
        onPointerLeave={() => setTip(null)}
        onClick={(e) => {
          const p = hit(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
          if (p) openDrawer('block', p.id);
        }}
      />
      <FloatingTip x={tip?.x ?? null} y={tip?.y ?? null}>
        {tip && translate('safety.gate.parkedTip', { id: tip.id, agent: tip.agent })}
      </FloatingTip>
    </>
  );
}
