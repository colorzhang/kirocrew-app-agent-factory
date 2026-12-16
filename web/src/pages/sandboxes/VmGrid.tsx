import { memo, useCallback, useMemo, useRef, useState } from 'react';
import type { Activity, Agent } from '../../api/types';
import { ActivityDot } from '../../components/Activity';
import { CanvasStage, type StageFrame } from '../../components/CanvasStage';
import { EmptyState } from '../../components/EmptyState';
import { VmStatePill } from '../../components/Pill';
import { FloatingTip } from '../../components/Tooltip';
import { useT } from '../../i18n';
import { cx } from '../../lib/format';
import { getRunState, useAgents } from '../../store/run';
import { sampleAt, useSample } from '../../store/timeline';
import { getViewT, openDrawer, useViewT } from '../../store/view';
import { withAlpha, type ThemeColors } from '../../theme/colors';
import { vmAgents, vmAt, vmHistory, type VmView } from './model';
import s from './sandboxes.module.css';

const COMPACT_ABOVE = 60;

interface CardProps {
  agent: Agent;
  vm: VmView;
  activity: Activity;
  replay: boolean;
  /** Render as a static block (inside the hover tip). */
  inert?: boolean;
}

const VmCard = memo(function VmCard({ agent, vm, activity, replay, inert }: CardProps) {
  const t = useT();
  const live = !replay;
  const state = vm.state ?? 'NONE';
  const body = (
    <>
      <div className={s.cardTop}>
        <ActivityDot activity={activity} size={8} pulse={live && activity !== 'off' && activity !== 'idle' && activity !== 'wait'} />
        <span className={cx(s.agentId, agent.role === 'lead' && s.lead)}>{agent.id}</span>
        <span className={s.role}>{agent.role}</span>
        <VmStatePill state={vm.state} size="sm" className={s.statePill} />
      </div>
      <div className={s.metaRow}>
        <span>{t('sandboxes.grid.opened', { n: vm.launches })}</span>
        <span className={cx(s.vmId, 'truncate')} title={agent.vm.id ?? undefined}>{agent.vm.id ?? t('sandboxes.grid.noSession')}</span>
      </div>
      <div className={s.activity}>
        <span className={s.actName}>{t(`common.activity.${activity}`)}</span>
        <span className={cx(s.detail, 'truncate')} title={live ? agent.detail ?? undefined : undefined}>{(live && agent.detail) || <span className={s.faint}>{live ? t('sandboxes.grid.idle') : '–'}</span>}</span>
      </div>
    </>
  );
  if (inert) return <div className={cx(s.card, s.tipCard)} data-state={state}>{body}</div>;
  return (
    <div
      className={s.card} data-state={state} data-vm={agent.id} role="button" tabIndex={0}
      onClick={() => openDrawer('agent', agent.id)} onKeyDown={(e) => { if (e.key === 'Enter') openDrawer('agent', agent.id); }}
    >
      {body}
    </div>
  );
});

function stateColor(c: ThemeColors, state: VmView['state']): string {
  switch (state) {
    case 'RUNNING': return c.ok;
    case 'SUSPENDED': case 'SUSPENDING': return c.warn;
    case 'PENDING': return c.blue;
    default: return c.faint;
  }
}

interface Tile { agent: Agent; vm: VmView; activity: Activity; x: number; y: number }

/** Hundreds of sessions: one canvas, one small tile per session (state stripe, activity dot); details on hover. */
function CompactGrid({ agents }: { agents: Agent[] }) {
  const n = agents.length;
  const cw = n > 600 ? 38 : n > 220 ? 56 : 84;
  const ch = n > 600 ? 22 : n > 220 ? 30 : 40;
  const gap = 4;
  const [height, setHeight] = useState(Math.ceil(n / 24) * (ch + gap));
  const [hover, setHover] = useState<{ tile: Tile; cx: number; cy: number; replay: boolean } | null>(null);
  const hoverId = useRef<string | null>(null);
  const tiles = useRef<Tile[]>([]);
  const geom = useRef({ cols: 1, cw, ch });
  const order = useRef<{ src: readonly Agent[]; ids: string[] }>({ src: [], ids: [] });
  const replayCache = useRef<{ key: string; views: Map<string, VmView> }>({ key: '', views: new Map() });

  const draw = useCallback((f: StageFrame) => {
    const { ctx, width: W, colors: c } = f;
    const st = getRunState();
    const viewT = getViewT();
    if (order.current.src !== agents) order.current = { src: agents, ids: agents.map((a) => a.id) };
    const cols = Math.max(1, Math.floor((W + gap) / (cw + gap)));
    // stretch tiles so the grid fills the width exactly
    const tw = (W - gap * (cols - 1)) / cols;
    const rows = Math.ceil(n / cols);
    const need = rows * (ch + gap) - gap;
    if (Math.abs(need - f.height) > 1) setHeight(need);
    geom.current = { cols, cw: tw, ch };

    const sample = viewT != null ? sampleAt(viewT) : null;
    let views: Map<string, VmView> | null = null;
    if (viewT != null) {
      const key = `${Math.round(viewT)}:${vmHistory.version}:${st.agents.length}`;
      if (replayCache.current.key !== key) {
        const m = new Map<string, VmView>();
        for (const id of order.current.ids) { const a = st.agentById.get(id); if (a) m.set(id, vmAt(a, viewT)); }
        replayCache.current = { key, views: m };
      }
      views = replayCache.current.views;
    }

    const out: Tile[] = [];
    const showId = tw >= 54;
    ctx.font = `${ch >= 30 ? 11 : 10}px ${c.mono}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const pulse = f.reducedMotion ? 0.9 : 0.65 + 0.35 * Math.sin(f.now / 260);
    for (let i = 0; i < order.current.ids.length; i++) {
      const agent = st.agentById.get(order.current.ids[i]!);
      if (!agent) continue;
      const vm: VmView = views?.get(agent.id) ?? { state: agent.vm.state, startedAt: agent.vm.started_at, launches: agent.vm.launches };
      const activity = sample ? sample.activityOf(agent.id) : agent.activity;
      const x = (i % cols) * (tw + gap), y = Math.floor(i / cols) * (ch + gap);
      out.push({ agent, vm, activity, x, y });
      const down = vm.state == null || vm.state === 'TERMINATED';
      ctx.globalAlpha = down ? 0.45 : 1;
      ctx.fillStyle = c.surface2;
      ctx.fillRect(x, y, tw, ch);
      ctx.fillStyle = stateColor(c, vm.state);
      ctx.fillRect(x, y, 3, ch);
      // activity dot
      const busy = activity !== 'off' && activity !== 'idle' && activity !== 'wait';
      ctx.fillStyle = busy && viewT == null ? withAlpha(c.act[activity], pulse) : c.act[activity];
      const r = ch >= 30 ? 3.5 : 3;
      ctx.beginPath();
      ctx.arc(x + tw - r - 5, y + ch / 2, r, 0, Math.PI * 2);
      ctx.fill();
      if (showId) {
        ctx.fillStyle = agent.role === 'lead' ? c.accent : c.ink2;
        ctx.fillText(agent.id, x + 8, y + ch / 2 + 0.5);
      }
      if (hoverId.current === agent.id) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = c.ink;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x + 0.75, y + 0.75, tw - 1.5, ch - 1.5);
      }
    }
    ctx.globalAlpha = 1;
    tiles.current = out;
  }, [agents, n, cw, ch]);

  const pick = (ox: number, oy: number): Tile | null => {
    const g = geom.current;
    const col = Math.floor(ox / (g.cw + gap)), row = Math.floor(oy / (g.ch + gap));
    if (col < 0 || col >= g.cols || ox - col * (g.cw + gap) > g.cw || oy - row * (g.ch + gap) > g.ch) return null;
    return tiles.current[row * g.cols + col] ?? null;
  };
  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const tile = pick(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
    if ((tile?.agent.id ?? null) === hoverId.current) return;
    hoverId.current = tile?.agent.id ?? null;
    if (!tile) { setHover(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    setHover({ tile, cx: r.left + tile.x + geom.current.cw / 2, cy: r.top + tile.y, replay: getViewT() != null });
  };
  const onLeave = () => { hoverId.current = null; setHover(null); };
  const onClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const tile = pick(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
    if (tile) openDrawer('agent', tile.agent.id);
  };

  return (
    <>
      <CanvasStage
        draw={draw} height={height} onPointerMove={onMove} onPointerLeave={onLeave} onClick={onClick}
        style={{ cursor: hover ? 'pointer' : 'default' }} data-canvas="vm-grid"
      />
      <FloatingTip x={hover?.cx ?? null} y={hover?.cy ?? null}>
        {hover && <VmCard inert agent={hover.tile.agent} vm={hover.tile.vm} activity={hover.tile.activity} replay={hover.replay} />}
      </FloatingTip>
    </>
  );
}

function FullGrid({ agents, historyVersion }: { agents: Agent[]; historyVersion: number }) {
  const viewT = useViewT();
  const sample = useSample();
  // replay views change only when the cursor moves to another second or history grows
  const replayKey = viewT == null ? null : Math.round(viewT);
  const views = useMemo(
    () => (replayKey == null ? null : new Map(agents.map((a) => [a.id, vmAt(a, replayKey)]))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agents, replayKey, historyVersion],
  );
  const liveViews = useRef(new Map<string, { src: Agent['vm']; view: VmView }>());
  return (
    <div className={s.grid}>
      {agents.map((a) => {
        let vm = views?.get(a.id);
        if (!vm) {
          // keep the VmView reference stable while the agent's vm object is unchanged (memo)
          const cached = liveViews.current.get(a.id);
          if (cached && cached.src === a.vm) vm = cached.view;
          else {
            vm = { state: a.vm.state, startedAt: a.vm.started_at, launches: a.vm.launches };
            liveViews.current.set(a.id, { src: a.vm, view: vm });
          }
        }
        return <VmCard key={a.id} agent={a} vm={vm} activity={sample ? sample.activityOf(a.id) : a.activity} replay={viewT != null} />;
      })}
    </div>
  );
}

export function useVmAgents(): Agent[] {
  const agents = useAgents();
  return useMemo(() => vmAgents(agents), [agents]);
}

export function VmGrid({ agents, historyVersion }: { agents: Agent[]; historyVersion: number }) {
  const t = useT();
  if (agents.length === 0) return <EmptyState icon="sandboxes" title={t('sandboxes.grid.empty')} hint={t('sandboxes.grid.emptyHint')} />;
  return agents.length > COMPACT_ABOVE ? <CompactGrid agents={agents} /> : <FullGrid agents={agents} historyVersion={historyVersion} />;
}
