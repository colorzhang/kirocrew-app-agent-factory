import { useCallback, useRef, useState } from 'react';
import type { Agent, Commit, MergeRequest } from '../../api/types';
import { CanvasStage, type StageFrame } from '../../components/CanvasStage';
import { EmptyState } from '../../components/EmptyState';
import { FloatingTip } from '../../components/Tooltip';
import { translate, translateOr, useT } from '../../i18n';
import { fmtHms, fmtRunTime } from '../../lib/format';
import { drawRoundBands } from '../../lib/roundChart';
import { getLiveT, getRunState, isRunLive, serverNow, tsToT, useRunStore } from '../../store/run';
import { getViewT, openDrawer } from '../../store/view';
import { withAlpha } from '../../theme/colors';
import { isOpenMr, pushHistory, type Push } from './model';
import s from './git.module.css';

const GUTTER = 62;
const PAD_R = 16;
const MAIN_Y = 24;
const LANES_TOP = 48;
const AXIS_H = 26;
const GATE_Y = MAIN_Y + 10; // where rejected / still-open arcs stop: just short of main
const TICK_STEPS = [60, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400];

type Hit =
  | { kind: 'mr'; key: string; x: number; y: number; mr: MergeRequest }
  | { kind: 'push'; key: string; x: number; y: number; push: Push }
  | { kind: 'commit'; key: string; x: number; y: number; commit: Commit };

interface Hover { hit: Hit; cx: number; cy: number }

interface Drawn {
  mrs: unknown; commits: unknown; agentCount: number; pushVersion: number; dom: number; viewT: number | null; hover: string | null;
  runId: string | null; iterations: unknown;
}

function laneOrder(agents: readonly Agent[]): Map<string, number> {
  const ids = agents.filter((a) => a.role !== 'planner').map((a) => a.id);
  ids.sort((a, b) => (a === 'lead' ? -1 : b === 'lead' ? 1 : a.localeCompare(b, undefined, { numeric: true })));
  return new Map(ids.map((id, i) => [id, i]));
}

export function riverHeight(agentCount: number): number {
  return Math.min(460, Math.max(240, LANES_TOP + AXIS_H + agentCount * 24));
}

/** Canvas: main on top, one lane per agent, pushes as dots, merge requests as arcs up to main. */
export function CommitRiver({ height }: { height: number }) {
  const t = useT();
  const hasData = useRunStore((st) => st.mrs.length > 0 || st.commits.length > 0 || st.counters.git_pushes > 0);
  const [hover, setHover] = useState<Hover | null>(null);
  const hoverKey = useRef<string | null>(null);
  const hoverHit = useRef<Hit | null>(null);
  const hits = useRef<Hit[]>([]);
  const lanes = useRef<{ count: number; runId: string | null; map: Map<string, number> }>({ count: -1, runId: null, map: new Map() });
  const drawn = useRef<Drawn | null>(null);

  const draw = useCallback((f: StageFrame) => {
    const st = getRunState();
    const { ctx, width: W, height: H, colors: c } = f;
    const liveT = getLiveT();
    const viewT = getViewT();
    const dom = Math.max(60, liveT);
    const now = serverNow();
    const newest = st.mrs.find((m) => m.status === 'merged');
    const pulseAge = newest ? now - newest.updated_at : Infinity;
    const pulsing = !f.reducedMotion && pulseAge >= 0 && pulseAge < 2400;

    const d = drawn.current;
    const dirty = f.resized || f.themeChanged || !d || pulsing || d.mrs !== st.mrs || d.commits !== st.commits || d.agentCount !== st.agents.length
      || d.pushVersion !== pushHistory.version || d.viewT !== viewT || d.hover !== hoverKey.current || d.runId !== st.runId
      || d.iterations !== st.iterations || Math.abs(dom - d.dom) > d.dom * 0.003;
    if (!dirty) return;
    drawn.current = {
      mrs: st.mrs, commits: st.commits, agentCount: st.agents.length, pushVersion: pushHistory.version, dom, viewT, hover: hoverKey.current, runId: st.runId,
      iterations: st.iterations,
    };

    if (lanes.current.count !== st.agents.length || lanes.current.runId !== st.runId) {
      lanes.current = { count: st.agents.length, runId: st.runId, map: laneOrder(st.agents) };
    }
    const laneOf = lanes.current.map;
    const n = Math.max(1, laneOf.size);
    const laneH = Math.min(26, (H - LANES_TOP - AXIS_H) / n);
    const lanesBottom = LANES_TOP + laneH * n;
    const plotW = W - GUTTER - PAD_R;
    const x = (tt: number) => GUTTER + (Math.min(tt, dom) / dom) * plotW;
    const laneY = (i: number) => LANES_TOP + laneH * (i + 0.5);
    const out: Hit[] = [];

    ctx.clearRect(0, 0, W, H);
    ctx.lineCap = 'round';

    // lanes
    if (laneH >= 6) {
      ctx.fillStyle = withAlpha(c.ink, 0.03);
      for (let i = 0; i < n; i += 2) ctx.fillRect(GUTTER, LANES_TOP + i * laneH, plotW, laneH);
    } else {
      ctx.fillStyle = withAlpha(c.ink, 0.02);
      ctx.fillRect(GUTTER, LANES_TOP, plotW, lanesBottom - LANES_TOP);
    }

    // rounds: a band per round behind everything else, labelled in the strip above main (nothing for a single round)
    drawRoundBands(ctx, st.iterations, dom, x, 0, lanesBottom + 5, c, { labelY: 2 });

    // time axis
    const step = TICK_STEPS.find((v) => dom / v <= 10) ?? 86400;
    ctx.font = `11px ${c.mono}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.strokeStyle = c.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let tt = 0; tt <= dom; tt += step) {
      const px = Math.round(x(tt)) + 0.5;
      ctx.moveTo(px, MAIN_Y - 10);
      ctx.lineTo(px, lanesBottom + 5);
    }
    ctx.stroke();
    ctx.fillStyle = c.muted;
    for (let tt = 0; tt <= dom; tt += step) {
      if (x(dom) - x(tt) < 30 && tt !== 0 && tt + step > dom && dom - tt < step * 0.35) continue;
      ctx.fillText(step < 3600 ? fmtHms(tt).slice(0, 5) : `${Math.round(tt / 3600)}h`, x(tt), lanesBottom + 15);
    }

    // lane labels
    ctx.textAlign = 'right';
    const every = laneH >= 12 ? 1 : Math.ceil(13 / laneH);
    const hv = hoverHit.current;
    const hoverAgent = hv?.kind === 'mr' ? hv.mr.agent : hv?.kind === 'push' ? hv.push.agent : null;
    for (const [id, i] of laneOf) {
      if (i % every !== 0 && id !== hoverAgent) continue;
      ctx.fillStyle = id === hoverAgent ? c.ink : id === 'lead' ? c.accent : c.muted;
      ctx.fillText(id, GUTTER - 10, laneY(i));
    }
    ctx.fillStyle = c.ink;
    ctx.font = `600 12px ${c.mono}`;
    ctx.fillText('main', GUTTER - 10, MAIN_Y);

    // main line
    ctx.strokeStyle = withAlpha(c.ok, 0.55);
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(x(0), MAIN_Y);
    ctx.lineTo(x(liveT), MAIN_Y);
    ctx.stroke();

    // merge-request arcs, batched by color
    const dense = st.mrs.length > 80;
    const merged = new Path2D(), dropped = new Path2D(), open = new Path2D();
    const arc = (p: Path2D, x0: number, y0: number, x1: number, y1: number) => {
      const dy = y0 - y1;
      p.moveTo(x0, y0);
      p.bezierCurveTo(x0, y0 - dy * 0.55, x1, y1 + dy * 0.3, x1, y1);
    };
    const ends = new Map<number, { x0: number; y0: number; x1: number; y1: number }>();
    for (const m of st.mrs) {
      const li = laneOf.get(m.agent);
      if (li == null) continue;
      const x0 = x(tsToT(m.created_at)), y0 = laneY(li);
      const isOpen = isOpenMr(m.status);
      const x1 = isOpen ? x(liveT) : Math.max(x0, x(tsToT(m.updated_at)));
      const y1 = m.status === 'merged' ? MAIN_Y : GATE_Y;
      ends.set(m.id, { x0, y0, x1, y1 });
      arc(m.status === 'merged' ? merged : isOpen ? open : dropped, x0, y0, x1, y1);
      out.push({ kind: 'mr', key: `m${m.id}`, x: x0, y: y0, mr: m });
      if (!isOpen) out.push({ kind: 'mr', key: `m${m.id}`, x: x1, y: y1, mr: m });
    }
    ctx.lineWidth = dense ? 1 : 1.4;
    ctx.strokeStyle = withAlpha(c.ok, dense ? 0.4 : 0.7);
    ctx.stroke(merged);
    ctx.strokeStyle = withAlpha(c.bad, dense ? 0.5 : 0.8);
    ctx.stroke(dropped);
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = withAlpha(c.muted, 0.9);
    ctx.stroke(open);
    ctx.setLineDash([]);

    // pushes
    const pr = laneH >= 12 ? 2.2 : laneH >= 5 ? 1.6 : 1;
    ctx.fillStyle = withAlpha(c.accent2, laneH >= 5 ? 0.95 : 0.75);
    ctx.beginPath();
    for (const p of pushHistory.pushes) {
      const li = laneOf.get(p.agent);
      if (li == null) continue;
      const px = x(tsToT(p.ts)), py = laneY(li);
      if (pr <= 1) ctx.rect(px - 1, py - 0.75, 2, 1.5);
      else { ctx.moveTo(px + pr, py); ctx.arc(px, py, pr, 0, Math.PI * 2); }
      out.push({ kind: 'push', key: `p${p.id}`, x: px, y: py, push: p });
    }
    ctx.fill();

    // main: merge commits (large) and other commits (small); rejected marks just below
    const mrIds = new Set<number>();
    ctx.strokeStyle = c.bad;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    for (const m of st.mrs) {
      mrIds.add(m.id);
      const e = ends.get(m.id);
      if (!e || m.status === 'merged' || isOpenMr(m.status)) continue;
      ctx.moveTo(e.x1 - 2.5, e.y1 - 2.5); ctx.lineTo(e.x1 + 2.5, e.y1 + 2.5);
      ctx.moveTo(e.x1 + 2.5, e.y1 - 2.5); ctx.lineTo(e.x1 - 2.5, e.y1 + 2.5);
    }
    ctx.stroke();
    ctx.fillStyle = c.ink2;
    ctx.beginPath();
    for (const cm of st.commits) {
      if (cm.mr != null && mrIds.has(cm.mr)) continue;
      const px = x(tsToT(cm.ts));
      const r = cm.mr != null ? 3.6 : 2;
      ctx.moveTo(px + r, MAIN_Y); ctx.arc(px, MAIN_Y, r, 0, Math.PI * 2);
      out.push({ kind: 'commit', key: `c${cm.sha}`, x: px, y: MAIN_Y, commit: cm });
    }
    ctx.fill();
    ctx.fillStyle = c.ok;
    ctx.strokeStyle = c.surface;
    ctx.lineWidth = 1.2;
    for (const m of st.mrs) {
      if (m.status !== 'merged') continue;
      const e = ends.get(m.id);
      if (!e) continue;
      ctx.beginPath();
      ctx.arc(e.x1, MAIN_Y, dense ? 3.2 : 4.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    if (pulsing && newest) {
      const e = ends.get(newest.id);
      if (e) {
        const k = pulseAge / 2400;
        ctx.strokeStyle = withAlpha(c.ok, 1 - k);
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(e.x1, MAIN_Y, 5 + k * 12, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // hovered element
    if (hv) {
      if (hv.kind === 'mr') {
        const e = ends.get(hv.mr.id);
        if (e) {
          const p = new Path2D();
          arc(p, e.x0, e.y0, e.x1, e.y1);
          ctx.lineWidth = 2.4;
          ctx.strokeStyle = hv.mr.status === 'merged' ? c.ok : isOpenMr(hv.mr.status) ? c.ink2 : c.bad;
          ctx.stroke(p);
          ctx.fillStyle = ctx.strokeStyle;
          ctx.beginPath();
          ctx.arc(e.x0, e.y0, 3.5, 0, Math.PI * 2);
          ctx.arc(e.x1, e.y1, 4.5, 0, Math.PI * 2);
          ctx.fill();
        }
      } else {
        ctx.strokeStyle = c.ink;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(hv.x, hv.y, 6, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // now marker / replay cursor
    ctx.font = `11px ${c.mono}`;
    if (viewT != null) {
      const px = x(viewT);
      ctx.fillStyle = withAlpha(c.surface, 0.72);
      ctx.fillRect(px, 0, W - px, lanesBottom + 6);
      ctx.strokeStyle = c.accent;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 4); ctx.lineTo(px, lanesBottom + 6);
      ctx.stroke();
      ctx.fillStyle = c.accent;
      ctx.textAlign = px > W - 150 ? 'right' : 'left';
      ctx.fillText(translate('git.replay', { t: fmtRunTime(viewT) }), px + (px > W - 150 ? -6 : 6), 8);
    } else if (isRunLive(st.run?.status)) {
      const px = x(liveT);
      ctx.strokeStyle = withAlpha(c.ink, 0.45);
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(px, 12); ctx.lineTo(px, lanesBottom + 5);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = c.ink2;
      ctx.textAlign = 'right';
      ctx.fillText(translate('git.river.now'), px - 5, 8);
    }
    hits.current = out;
  }, []);

  const pick = (ox: number, oy: number): Hit | null => {
    let best: Hit | null = null;
    let bestD = 81;
    for (const h of hits.current) {
      const dx = h.x - ox, dy = h.y - oy;
      // merge requests and commits win ties over the (far more numerous) pushes
      const dd = dx * dx + dy * dy - (h.kind === 'push' ? 0 : 6);
      if (dd < bestD) { bestD = dd; best = h; }
    }
    return best;
  };

  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const hit = pick(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
    const key = hit ? `${hit.key}@${Math.round(hit.x)}` : null;
    if (key === hoverKey.current) return;
    hoverKey.current = key;
    hoverHit.current = hit;
    if (!hit) { setHover(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    setHover({ hit, cx: r.left + hit.x, cy: r.top + hit.y });
  };
  const onLeave = () => { hoverKey.current = null; hoverHit.current = null; setHover(null); };
  const onClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const hit = pick(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
    if (!hit) return;
    if (hit.kind === 'mr') openDrawer('mr', hit.mr.id);
    else if (hit.kind === 'push') openDrawer('agent', hit.push.agent);
    else if (hit.commit.mr != null) openDrawer('mr', hit.commit.mr);
  };

  const h = hover?.hit;
  return (
    <div className={s.river} style={{ height }}>
      <CanvasStage
        draw={draw} autoClear={false} height={height} onPointerMove={onMove} onPointerLeave={onLeave} onClick={onClick}
        style={{ cursor: hover ? 'pointer' : 'default' }} data-canvas="commit-river"
      />
      {!hasData && <div className={s.riverEmpty}><EmptyState compact icon="git" title={t('git.river.empty')} hint={t('git.river.emptyHint')} /></div>}
      <FloatingTip x={hover?.cx ?? null} y={hover?.cy ?? null}>
        {h?.kind === 'mr' && (
          <div className={s.tip}>
            <div className={s.tipHead}><b className="mono">!{h.mr.id}</b><span>{translateOr(`common.mrStatus.${h.mr.status}`, h.mr.status)}</span></div>
            <div className={s.tipTitle}>{h.mr.title}</div>
            <div className={s.tipMeta}>
              <span className="mono">{h.mr.agent}</span>
              <span className="mono"><span className={s.add}>+{h.mr.insertions}</span> <span className={s.del}>−{h.mr.deletions}</span></span>
              <span className="mono">{fmtRunTime(tsToT(h.mr.created_at))} → {isOpenMr(h.mr.status) ? '…' : fmtHms(tsToT(h.mr.updated_at))}</span>
            </div>
            {h.mr.reason && <div className={s.tipReason}>{h.mr.reason}</div>}
          </div>
        )}
        {h?.kind === 'push' && (
          <div className={s.tip}>
            <div className={s.tipHead}><b>{t('git.river.pushTip', { agent: h.push.agent, n: h.push.commits })}</b></div>
            <div className={s.tipMeta}>
              <span className="mono">{h.push.ref.replace('refs/heads/', '')}</span>
              <span className="mono"><span className={s.add}>+{h.push.insertions}</span> <span className={s.del}>−{h.push.deletions}</span></span>
              <span className="mono">{fmtRunTime(tsToT(h.push.ts))}</span>
            </div>
          </div>
        )}
        {h?.kind === 'commit' && (
          <div className={s.tip}>
            <div className={s.tipHead}><b>{t('git.river.commitTip')}</b><span className="mono">{h.commit.sha.slice(0, 10)}</span></div>
            <div className={s.tipTitle}>{h.commit.title}</div>
            <div className={s.tipMeta}>
              {h.commit.author && <span className="mono">{h.commit.author}</span>}
              <span className="mono"><span className={s.add}>+{h.commit.insertions}</span> <span className={s.del}>−{h.commit.deletions}</span></span>
              <span className="mono">{fmtRunTime(tsToT(h.commit.ts))}</span>
            </div>
          </div>
        )}
      </FloatingTip>
    </div>
  );
}
