import { useCallback, useRef, useState } from 'react';
import type { Agent } from '../../api/types';
import { CanvasStage, type StageFrame } from '../../components/CanvasStage';
import { EmptyState } from '../../components/EmptyState';
import { Stat } from '../../components/Stat';
import { FloatingTip } from '../../components/Tooltip';
import { translate, translateOr, useT } from '../../i18n';
import { fmtHms, fmtRunTime } from '../../lib/format';
import { getLiveT, getRunState, isRunLive } from '../../store/run';
import { getViewT } from '../../store/view';
import { withAlpha, type ThemeColors } from '../../theme/colors';
import { segmentsOf, vmAgents, vmHistory, type Segment, type VmState } from './model';
import s from './sandboxes.module.css';

const GUTTER = 62;
const PAD_R = 16;
const TOP = 16;
const AXIS_H = 26;
const TICK_STEPS = [60, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400];

export interface VmCounts { running: number; suspended: number; terminated: number; launched: number }

function bandColor(c: ThemeColors, state: VmState): string | null {
  switch (state) {
    case 'RUNNING': return withAlpha(c.ok, 0.62);
    case 'SUSPENDED': return withAlpha(c.warn, 0.8);
    case 'SUSPENDING': return withAlpha(c.warn, 0.45);
    case 'PENDING': return withAlpha(c.blue, 0.8);
    case 'TERMINATING': return withAlpha(c.muted, 0.5);
    default: return null; // TERMINATED: no band, just the end mark
  }
}

interface Row { agent: Agent; segs: Segment[] }
interface Hover { agent: string; seg: Segment | null; cx: number; cy: number }

export function lifecycleHeight(n: number): number {
  return Math.min(300, Math.max(132, TOP + AXIS_H + n * 16));
}

/** Compact gantt: one row per agent, the state bands of its sessions over run time, open ticks and close marks. */
export function Lifecycle({ counts, height, hasVms }: { counts: VmCounts; height: number; hasVms: boolean }) {
  const t = useT();
  const [hover, setHover] = useState<Hover | null>(null);
  const hoverRow = useRef(-1);
  const rows = useRef<{ src: unknown; version: number; endT: number; list: Row[] }>({ src: null, version: -1, endT: 0, list: [] });
  const drawn = useRef<{ dom: number; viewT: number | null; hover: number } | null>(null);
  const geom = useRef({ rowH: 16, n: 0, dom: 60, plotW: 1 });

  const draw = useCallback((f: StageFrame) => {
    const st = getRunState();
    const { ctx, width: W, height: H, colors: c } = f;
    const liveT = getLiveT();
    const viewT = getViewT();
    const dom = Math.max(60, liveT);
    const r = rows.current;
    const stale = r.src !== st.agents || r.version !== vmHistory.version || Math.abs(dom - r.endT) > r.endT * 0.003;
    const d = drawn.current;
    if (!stale && !f.resized && !f.themeChanged && d && d.viewT === viewT && d.hover === hoverRow.current) return;
    if (stale) rows.current = { src: st.agents, version: vmHistory.version, endT: dom, list: vmAgents(st.agents).map((agent) => ({ agent, segs: segmentsOf(agent, liveT) })) };
    drawn.current = { dom, viewT, hover: hoverRow.current };
    const list = rows.current.list;
    const n = Math.max(1, list.length);
    const rowH = Math.min(18, (H - TOP - AXIS_H) / n);
    const bottom = TOP + rowH * n;
    const plotW = W - GUTTER - PAD_R;
    geom.current = { rowH, n: list.length, dom, plotW };
    const x = (tt: number) => GUTTER + (Math.min(Math.max(tt, 0), dom) / dom) * plotW;

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = withAlpha(c.ink, 0.025);
    ctx.fillRect(GUTTER, TOP, plotW, bottom - TOP);

    // axis
    const step = TICK_STEPS.find((v) => dom / v <= 10) ?? 86400;
    ctx.font = `11px ${c.mono}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.strokeStyle = c.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let tt = 0; tt <= dom; tt += step) { const px = Math.round(x(tt)) + 0.5; ctx.moveTo(px, TOP - 4); ctx.lineTo(px, bottom + 5); }
    ctx.stroke();
    ctx.fillStyle = c.muted;
    for (let tt = 0; tt <= dom; tt += step) ctx.fillText(step < 3600 ? fmtHms(tt).slice(0, 5) : `${Math.round(tt / 3600)}h`, x(tt), bottom + 15);

    // bands
    const pad = rowH >= 8 ? Math.min(3, rowH * 0.18) : 0;
    const every = rowH >= 12 ? 1 : Math.ceil(13 / rowH);
    ctx.textAlign = 'right';
    for (let i = 0; i < list.length; i++) {
      const row = list[i]!;
      const y = TOP + i * rowH;
      if (hoverRow.current === i) { ctx.fillStyle = withAlpha(c.ink, 0.07); ctx.fillRect(GUTTER, y, plotW, rowH); }
      for (const sg of row.segs) {
        const col = bandColor(c, sg.state);
        const x0 = x(sg.t0);
        if (col) {
          ctx.fillStyle = col;
          ctx.fillRect(x0, y + pad, Math.max(1, x(sg.t1) - x0), Math.max(1, rowH - pad * 2));
        } else if (rowH >= 5) {
          // terminated: an end mark
          ctx.fillStyle = c.bad;
          ctx.fillRect(x0 - 1, y + pad, 2, Math.max(1, rowH - pad * 2));
        }
        if (sg.launch && rowH >= 5) {
          ctx.fillStyle = c.ink;
          ctx.fillRect(x0, y + pad, 2, Math.max(1, rowH - pad * 2));
        }
      }
      if (i % every === 0 || hoverRow.current === i) {
        ctx.fillStyle = hoverRow.current === i ? c.ink : row.agent.role === 'lead' ? c.accent : c.muted;
        ctx.fillText(row.agent.id, GUTTER - 10, y + rowH / 2);
      }
    }

    if (viewT != null) {
      const px = x(viewT);
      ctx.fillStyle = withAlpha(c.surface, 0.72);
      ctx.fillRect(px, 0, W - px, bottom + 6);
      ctx.strokeStyle = c.accent;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 2); ctx.lineTo(px, bottom + 6);
      ctx.stroke();
      ctx.fillStyle = c.accent;
      ctx.textAlign = px > W - 150 ? 'right' : 'left';
      ctx.fillText(translate('sandboxes.replay', { t: fmtRunTime(viewT) }), px + (px > W - 150 ? -6 : 6), 7);
    } else if (isRunLive(st.run?.status)) {
      ctx.fillStyle = c.ink2;
      ctx.textAlign = 'right';
      ctx.fillText(translate('sandboxes.life.now'), x(liveT), 7);
    }
  }, []);

  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const g = geom.current;
    const ox = e.nativeEvent.offsetX, oy = e.nativeEvent.offsetY;
    const i = Math.floor((oy - TOP) / g.rowH);
    const row = ox >= GUTTER && ox <= GUTTER + g.plotW && i >= 0 && i < g.n ? rows.current.list[i] : undefined;
    hoverRow.current = row ? i : -1;
    if (!row) { if (hover) setHover(null); return; }
    const tt = ((ox - GUTTER) / g.plotW) * g.dom;
    const seg = row.segs.find((sg) => tt >= sg.t0 && tt < sg.t1) ?? null;
    if (hover && hover.agent === row.agent.id && hover.seg === seg && Math.abs(hover.cx - e.clientX) < 12) return;
    setHover({ agent: row.agent.id, seg, cx: e.clientX, cy: e.currentTarget.getBoundingClientRect().top + TOP + i * g.rowH });
  };
  const onLeave = () => { hoverRow.current = -1; setHover(null); };

  return (
    <div className={s.life}>
      <div className={s.lifeStats}>
        <Stat size="sm" label={t('sandboxes.life.running')} value={counts.running} tone="ok" />
        <Stat size="sm" label={t('sandboxes.life.suspended')} value={counts.suspended} tone={counts.suspended > 0 ? 'warn' : 'ink'} />
        <Stat size="sm" label={t('sandboxes.life.terminated')} value={counts.terminated} tone="muted" />
        <Stat size="sm" label={t('sandboxes.life.launched')} value={counts.launched} />
      </div>
      <div className={s.lifeStage} style={{ height }}>
        <CanvasStage draw={draw} autoClear={false} height={height} onPointerMove={onMove} onPointerLeave={onLeave} data-canvas="vm-lifecycle" />
        {!hasVms && <div className={s.overlay}><EmptyState compact icon="clock" title={t('sandboxes.life.empty')} hint={t('sandboxes.life.emptyHint')} /></div>}
        <FloatingTip x={hover?.cx ?? null} y={hover?.cy ?? null}>
          {hover && (
            <div className={s.lifeTip}>
              <b className="mono">{hover.agent}</b>
              {hover.seg
                ? <><span>{translateOr(`common.vmState.${hover.seg.state}`, hover.seg.state)}</span><span className="mono">{fmtRunTime(hover.seg.t0)} → {fmtHms(hover.seg.t1)}</span></>
                : <span>{t('sandboxes.life.none')}</span>}
            </div>
          )}
        </FloatingTip>
      </div>
      <div className={s.lifeLegend}>
        <span><i data-k="run" />RUNNING</span>
        <span><i data-k="susp" />SUSPENDED</span>
        <span><i data-k="launch" />{t('sandboxes.life.launch')}</span>
        <span><i data-k="term" />{t('sandboxes.life.terminate')}</span>
      </div>
    </div>
  );
}
