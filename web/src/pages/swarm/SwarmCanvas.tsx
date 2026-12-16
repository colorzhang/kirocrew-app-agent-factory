import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { ActivityDot } from '../../components/Activity';
import { CanvasStage, type StageFrame } from '../../components/CanvasStage';
import { FeatureStatePill } from '../../components/Pill';
import { FloatingTip } from '../../components/Tooltip';
import { useT } from '../../i18n';
import { fmtRunTime, fmtSpan, shortModel } from '../../lib/format';
import { onEvent, runTimeRate, serverNow, useAgent, useFeature, useRunStore } from '../../store/run';
import { useSample } from '../../store/timeline';
import { getViewT, openDrawer } from '../../store/view';
import { passingAt } from './model';
import { SwarmScene, type Hit } from './scene';
import s from './swarm.module.css';

interface Tip extends Hit {
  /** Viewport coordinates of the tooltip anchor. */
  vx: number; vy: number;
}

/** The canvas itself plus hover tooltips and click-to-open. All drawing lives in SwarmScene. */
export function SwarmCanvas() {
  const t = useT();
  const scene = useMemo(() => new SwarmScene(), []);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [tip, setTip] = useState<Tip | null>(null);

  useEffect(() => {
    scene.onHover = (hit) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      canvas.style.cursor = hit ? 'pointer' : 'default';
      if (!hit) { setTip(null); return; }
      const rect = canvas.getBoundingClientRect();
      setTip({ ...hit, vx: rect.left + hit.x, vy: rect.top + hit.y - hit.r - 4 });
    };
    // Ring a dot whenever its agent makes a tool call (live only: replay has no per-call events).
    const off = onEvent('tool.call', (ev) => {
      if (ev.agent && getViewT() == null) scene.flash(ev.agent, ev.data.kind);
    });
    if (import.meta.env.DEV) Object.assign(window, { __swarm: scene });
    return () => { off(); scene.onHover = () => {}; };
  }, [scene]);

  const draw = useCallback((f: StageFrame) => scene.frame(f), [scene]);
  const onMove = (e: PointerEvent<HTMLCanvasElement>) => {
    canvasRef.current = e.currentTarget;
    scene.setPointer(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
  };
  const onClick = (e: MouseEvent<HTMLCanvasElement>) => {
    const hit = scene.hitAt(e.nativeEvent.offsetX, e.nativeEvent.offsetY);
    if (hit) openDrawer(hit.kind, hit.id);
  };

  return (
    <>
      <CanvasStage
        draw={draw} className={s.canvas} role="img" aria-label={t('swarm.canvasLabel')}
        onPointerMove={onMove} onPointerLeave={() => scene.clearPointer()} onClick={onClick}
      />
      <FloatingTip x={tip?.vx ?? null} y={tip?.vy ?? null}>
        {tip && (tip.kind === 'agent' ? <AgentTip id={tip.id} /> : <FeatureTip id={tip.id} />)}
      </FloatingTip>
    </>
  );
}

function AgentTip({ id }: { id: string }) {
  const t = useT();
  const agent = useAgent(id);
  const sample = useSample();
  const rate = useRunStore((st) => runTimeRate(st.run));
  const activity = sample ? sample.activityOf(id) : agent?.activity ?? 'off';
  const focusId = sample ? sample.focusOf(id) : agent?.focus ?? null;
  const focus = useFeature(focusId);
  const since = !sample && agent ? Math.max(0, serverNow() - agent.activity_since) * rate : null;
  return (
    <div className={s.tip}>
      <div className={s.tipHead}>
        <span className={s.tipId}>{id}</span>
        {agent && <span className={s.tipRole}>{t(`common.role.${agent.role}`)}</span>}
        {agent && !sample && agent.status !== 'active' && <span className={s.tipBad}>{t(`common.agentStatus.${agent.status}`)}</span>}
      </div>
      <dl className={s.tipGrid}>
        <dt>{t('swarm.tip.activity')}</dt>
        <dd><ActivityDot activity={activity} size={7} pulse={false} label />{since != null && <span className={s.tipMuted}> · {t('swarm.tip.since', { d: fmtSpan(since) })}</span>}</dd>
        {!sample && agent?.detail && (<><dt>{t('swarm.tip.detail')}</dt><dd className={s.tipMono}>{agent.detail}</dd></>)}
        <dt>{t('swarm.tip.focus')}</dt>
        <dd>
          {focusId
            ? <><span className={s.tipMono}>{focusId}</span>{focus && <> {focus.title}</>}{!sample && agent?.focus_source && <span className={s.tipMuted}> · {t(`swarm.tip.source.${agent.focus_source}`)}</span>}</>
            : <span className={s.tipMuted}>{t('swarm.tip.noFocus')}</span>}
        </dd>
        {agent && (<><dt>{t('swarm.tip.model')}</dt><dd className={s.tipMono}>{shortModel(agent.model)}</dd></>)}
      </dl>
      <div className={s.tipFoot}>{sample ? t('swarm.tip.replayNote') : t('swarm.tip.clickAgent')}</div>
    </div>
  );
}

function FeatureTip({ id }: { id: string }) {
  const t = useT();
  const feature = useFeature(id);
  const sample = useSample();
  const agents = useRunStore((st) => st.agents);
  // In replay the workers are whoever the sample places here; live uses the server's list.
  const workers = useMemo(() => {
    if (!feature) return [];
    if (!sample) return feature.workers;
    return agents.filter((a) => sample.focusOf(a.id) === id).map((a) => a.id);
  }, [feature, sample, agents, id]);
  if (!feature) return <div className={s.tip}><span className={s.tipId}>{id}</span></div>;
  const passing = passingAt(feature, sample ? sample.t : null);
  const shown = workers.slice(0, 10);
  return (
    <div className={s.tip}>
      <div className={s.tipHead}>
        <span className={s.tipId}>{feature.id}</span>
        <FeatureStatePill passing={passing} size="sm" />
        {passing && feature.passed_t != null && <span className={s.tipMuted}>{t('swarm.tip.passedAt', { t: fmtRunTime(feature.passed_t) })}</span>}
      </div>
      <div className={s.tipTitle}>{feature.title}</div>
      <dl className={s.tipGrid}>
        <dt>{t('swarm.tip.category')}</dt>
        <dd>{feature.category || t('swarm.uncategorised')}</dd>
        <dt>{t('swarm.tip.workers')}</dt>
        <dd>
          {workers.length === 0
            ? <span className={s.tipMuted}>{t('swarm.tip.noWorkers')}</span>
            : <><span className={s.tipMono}>{shown.join(' ')}</span>{workers.length > shown.length && <span className={s.tipMuted}> {t('swarm.tip.more', { n: workers.length - shown.length })}</span>}</>}
        </dd>
        {!sample && (
          <>
            <dt>{t('swarm.tip.landedBy')}</dt>
            <dd>{feature.landed_by.length ? <span className={s.tipMono}>{feature.landed_by.join(' ')}</span> : <span className={s.tipMuted}>{t('swarm.tip.notLanded')}</span>}</dd>
          </>
        )}
        {feature.depends_on.length > 0 && (<><dt>{t('swarm.tip.dependsOn')}</dt><dd className={s.tipMono}>{feature.depends_on.join(' ')}</dd></>)}
      </dl>
      <div className={s.tipFoot}>{t('swarm.tip.clickFeature')}</div>
    </div>
  );
}
