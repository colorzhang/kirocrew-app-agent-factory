import { useEffect, useRef, useState } from 'react';
import { ActivityDot } from '../../components/Activity';
import { CanvasStage } from '../../components/CanvasStage';
import { Card } from '../../components/Card';
import { FloatingTip } from '../../components/Tooltip';
import { useT } from '../../i18n';
import { cx, fmtRunTime } from '../../lib/format';
import { onEvent, useAgent, useFeature } from '../../store/run';
import { useSample } from '../../store/timeline';
import { openDrawer, useViewT } from '../../store/view';
import { TopologyScene } from './topologyScene';
import s from './overview.module.css';

const LAYERS = ['session', 'realtime', 'offline'] as const;

function AgentTip({ id }: { id: string }) {
  const t = useT();
  const agent = useAgent(id);
  const sample = useSample();
  const activity = sample ? sample.activityOf(id) : agent?.activity ?? 'off';
  const focusId = sample ? sample.focusOf(id) : agent?.focus ?? null;
  const feature = useFeature(focusId);
  const gone = !sample && agent && (agent.status === 'removed' || agent.status === 'failed' || agent.status === 'stopped');
  return (
    <div className={s.tip}>
      <div className={s.tipHead}>
        <b className="mono">{id}</b>
        <span className="muted">{t(`common.role.${agent?.role ?? 'helper'}`)}</span>
        <ActivityDot activity={activity} label />
        {gone && <span className={s.tipBad}>{t(`common.agentStatus.${agent.status}`)}</span>}
      </div>
      {!sample && agent?.detail && <div className={cx('mono', s.tipDetail)}>{agent.detail}</div>}
      <div className={s.tipFocus}>
        <span className="muted">{t('overview.topo.tipFocus')}</span>
        {focusId ? <><span className="mono">{focusId}</span>{feature && <span className="truncate">{feature.title}</span>}</> : <span className="muted">{t('overview.topo.tipNoFocus')}</span>}
      </div>
      <div className={s.tipHint}>{sample ? t('overview.replayAt', { t: fmtRunTime(sample.t) }) : t('overview.topo.tipClick')}</div>
    </div>
  );
}

export function Topology() {
  const t = useT();
  const viewT = useViewT();
  const [layer, setLayer] = useState<number | null>(null);
  const [tip, setTip] = useState<{ id: string; x: number; y: number } | null>(null);
  const sceneRef = useRef<TopologyScene | null>(null);
  if (!sceneRef.current) sceneRef.current = new TopologyScene();
  const scene = sceneRef.current;
  scene.activeLayer = layer;

  useEffect(() => onEvent((e) => scene.onEvent(e)), [scene]);

  const point = (e: React.PointerEvent<HTMLCanvasElement> | React.MouseEvent<HTMLCanvasElement>) => {
    const i = scene.hit(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
    if (i === scene.hover) return i;
    scene.hover = i;
    const id = scene.agentIdAt(i);
    const r = scene.tileRect(i);
    if (id && r) {
      const box = e.currentTarget.getBoundingClientRect();
      setTip({ id, x: box.left + r.x + r.w / 2, y: box.top + r.y });
    } else setTip(null);
    e.currentTarget.style.cursor = i >= 0 ? 'pointer' : 'default';
    return i;
  };

  const toggles = (
    <div className={s.layers} role="group" aria-label={t('overview.safety.group')}>
      {viewT != null && <span className={s.replay}>{t('overview.replayAt', { t: fmtRunTime(viewT) })}</span>}
      <span className={s.layersLabel}>{t('overview.safety.group')}</span>
      {LAYERS.map((name, i) => (
        <button
          key={name} type="button" className={cx(s.layerBtn, s[`layer_${name}`], layer === i && s.layerOn)} aria-pressed={layer === i}
          onClick={() => setLayer(layer === i ? null : i)}
        >
          <span className={s.layerNum}>{'①②③'[i]}</span>{t(`overview.safety.${name}`)}
        </button>
      ))}
    </div>
  );

  const dot = (color: string) => <i className={s.legendDot} style={{ background: color }} />;
  return (
    <Card
      title={t('overview.topo.title')} num="1" actions={toggles} flush className={s.topoCard}
      caption={
        <span className={s.topoCaption}>
          <span>{t('overview.topo.captionParticles')}</span>
          <span className={s.legendItem}>{dot('var(--violet)')}{t('overview.topo.legend.llm')}</span>
          <span className={s.legendItem}>{dot('var(--act-git)')}{t('overview.topo.legend.git')}</span>
          <span className={s.legendItem}>{dot('var(--accent)')}{t('overview.topo.legend.mr')}</span>
          <span className={s.legendItem}>{dot('var(--db-read)')}{t('overview.topo.legend.read')}</span>
          <span className={s.legendItem}>{dot('var(--db-write)')}{t('overview.topo.legend.write')}</span>
          <span>{viewT != null ? t('overview.topo.captionReplay') : t('overview.topo.captionTiles')}</span>
        </span>
      }
    >
      <CanvasStage
        draw={scene.draw} className={s.topoCanvas} height="" aria-label={t('overview.topo.title')}
        onPointerMove={point}
        onPointerLeave={() => { scene.hover = -1; setTip(null); }}
        onClick={(e) => {
          const id = scene.agentIdAt(point(e));
          if (id) { setTip(null); openDrawer('agent', id); }
        }}
      />
      <FloatingTip x={tip?.x ?? null} y={tip?.y ?? null}>{tip && <AgentTip id={tip.id} />}</FloatingTip>
    </Card>
  );
}
