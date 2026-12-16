import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Gate, MergeRequest } from '../../api/types';
import { AgentChip, FeatureChip, GateChip } from '../../components/Chips';
import { Icon } from '../../components/Icon';
import { GateStatusPill } from '../../components/Pill';
import { translateOr, useT } from '../../i18n';
import { cx, fmtSpan } from '../../lib/format';
import { runTimeRate, serverNow, tsToT } from '../../store/run';
import { openDrawer } from '../../store/view';
import { isOpenMr, runMs, type GitView } from './model';
import s from './pipeline.module.css';

const QUEUE_MAX = 8;
const MAIN_MAX = 6;
const TRAY_MAX = 6;
const GATE_CARDS_MAX = 8;

/**
 * FLIP: after every render, compare each `[data-flip]` element's layout position with the previous render and
 * animate it from where it was. Positions use offsetLeft/Top (transform-free), so a card that is still moving
 * does not corrupt the next measurement.
 */
function useFlip(root: RefObject<HTMLElement | null>) {
  const prev = useRef<Map<string, { x: number; y: number }> | null>(null);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const next = new Map<string, { x: number; y: number }>();
    el.querySelectorAll<HTMLElement>('[data-flip]').forEach((node) => {
      let x = 0, y = 0;
      for (let n: HTMLElement | null = node; n && n !== el; n = n.offsetParent as HTMLElement | null) { x += n.offsetLeft; y += n.offsetTop; }
      const id = node.dataset.flip!;
      next.set(id, { x, y });
      if (reduce || !prev.current) return;
      const was = prev.current.get(id);
      if (!was) {
        node.animate([{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'none' }], { duration: 320, easing: 'cubic-bezier(.2,.8,.2,1)' });
      } else if (Math.abs(was.x - x) > 1 || Math.abs(was.y - y) > 1) {
        node.animate(
          [{ transform: `translate(${was.x - x}px, ${was.y - y}px)`, zIndex: 5 }, { transform: 'none', zIndex: 5 }],
          { duration: 560, easing: 'cubic-bezier(.2,.8,.2,1)' },
        );
      }
    });
    prev.current = next;
  });
}

function MrCard({ mr, extra, tone }: { mr: MergeRequest; extra?: ReactNode; tone: 'queue' | 'gate' | 'main' | 'tray' }) {
  return (
    <div
      className={cx(s.card, s[`card_${tone}`])} data-flip={mr.id} data-status={mr.status} role="button" tabIndex={0}
      onClick={() => openDrawer('mr', mr.id)} onKeyDown={(e) => { if (e.key === 'Enter') openDrawer('mr', mr.id); }}
    >
      <div className={s.cardTop}>
        <span className={s.mrId}>!{mr.id}</span>
        <span className={cx(s.cardTitle, 'truncate')} title={mr.title}>{mr.title}</span>
      </div>
      <div className={s.cardMeta}>
        <AgentChip id={mr.agent} size="sm" />
        <span className={s.diff}><b className={s.add}>+{mr.insertions}</b> <b className={s.del}>−{mr.deletions}</b></span>
        {extra}
      </div>
    </div>
  );
}

function Elapsed({ since, replayT }: { since: number; replayT: number | null }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (replayT != null) return;
    const id = window.setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(id);
  }, [replayT]);
  const ms = replayT != null ? (replayT - tsToT(since)) * 1000 : (serverNow() - since) * runTimeRate();
  return <span className={s.elapsed}>{fmtSpan(Math.max(0, ms))}</span>;
}

function GateBox({ gate, cards, replayT }: { gate: Gate; cards: MergeRequest[]; replayT: number | null }) {
  const t = useT();
  return (
    <div className={s.gateBox}>
      <div className={s.gateHead}>
        <GateChip id={gate.id} />
        <span className={s.gateKind}>{translateOr(`common.gateKind.${gate.kind}`, gate.kind)}</span>
        <span className={s.gateRun}><i className={s.runDot} />{t('git.pipe.running')}</span>
        <span className={s.gateTime}>{t('git.pipe.elapsed')} <Elapsed since={gate.started_at} replayT={replayT} /></span>
      </div>
      <div className={s.shimmer} aria-hidden><i /></div>
      <div className={s.cards}>
        {cards.slice(0, GATE_CARDS_MAX).map((m) => <MrCard key={m.id} mr={m} tone="gate" />)}
        {cards.length === 0 && gate.mrs.length > 0 && (
          <span className={s.ids}>{gate.mrs.map((id) => <span key={id} className={s.mrId}>!{id}</span>)}</span>
        )}
        {cards.length > GATE_CARDS_MAX && <span className={s.more}>{t('git.pipe.more', { n: cards.length - GATE_CARDS_MAX })}</span>}
      </div>
    </div>
  );
}

function LastGate({ gate }: { gate: Gate }) {
  const t = useT();
  const ok = gate.status === 'passed';
  return (
    <div
      className={cx(s.last, ok ? s.lastOk : s.lastBad)} role="button" tabIndex={0}
      onClick={() => openDrawer('gate', gate.id)} onKeyDown={(e) => { if (e.key === 'Enter') openDrawer('gate', gate.id); }}
    >
      <span className={s.lastLabel}>{t('git.pipe.last')}</span>
      <span className={s.mrId}>G{gate.id}</span>
      <GateStatusPill status={gate.status} size="sm" />
      {gate.passed != null && gate.total != null && <span className={s.lastNum}>{t('git.pipe.passed', { a: gate.passed, b: gate.total })}</span>}
      {gate.duration_ms != null && <span className={s.lastDur}>{fmtSpan(runMs(gate.duration_ms))}</span>}
      <span className={s.lastChips}>
        {gate.newly_passed.slice(0, 4).map((f, i) => <FeatureChip key={`${f}:${i}`} id={f} size="sm" />)}
        {gate.newly_passed.length > 4 && <span className={s.more}>+{gate.newly_passed.length - 4}</span>}
        {gate.regressions.slice(0, 3).map((f, i) => <FeatureChip key={`${f}:${i}`} id={f} size="sm" className={s.regress} />)}
        {gate.newly_passed.length === 0 && gate.regressions.length === 0 && <span className={s.dim}>{t('git.pipe.noNew')}</span>}
      </span>
    </div>
  );
}

function Lane({ name, hint, count, tone, children }: { name: string; hint: string; count?: number; tone: 'queue' | 'gate' | 'main'; children: ReactNode }) {
  return (
    <section className={cx(s.lane, s[`lane_${tone}`])}>
      <header className={s.laneHead}>
        <span className={s.laneName}>{name}</span>
        {count != null && <span className={s.laneCount}>{count}</span>}
        <span className={cx(s.laneHint, 'truncate')}>{hint}</span>
      </header>
      {children}
    </section>
  );
}

const Flow = () => (
  <div className={s.flow} aria-hidden>
    <i /><Icon name="chevronRight" size={18} />
  </div>
);

/** 排队 → 门禁 → main, with rejected / conflicting merge requests dropping to a tray. Cards FLIP between lanes. */
export function Pipeline({ view, mainHead }: { view: GitView; mainHead: string | null }) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  useFlip(root);
  const { mrs, gates, replayT } = view;

  const lanes = useMemo(() => {
    const byId = new Map(mrs.map((m) => [m.id, m]));
    const running = gates.filter((g) => g.status === 'running').reverse();
    const inGate = new Set<number>();
    const gateCards = running.map((g) => {
      const cards = g.mrs.map((id) => byId.get(id)).filter((m): m is MergeRequest => m != null && isOpenMr(m.status));
      for (const c of cards) inGate.add(c.id);
      return { gate: g, cards };
    });
    const queue: MergeRequest[] = [];
    const orphanTesting: MergeRequest[] = [];
    const merged: MergeRequest[] = [];
    const dropped: MergeRequest[] = [];
    for (const m of mrs) {
      if (inGate.has(m.id)) continue;
      if (m.status === 'queued' || m.status === 'spec_review') queue.push(m);
      else if (m.status === 'testing') orphanTesting.push(m);
      else if (m.status === 'merged') merged.push(m);
      else if (m.status === 'rejected' || m.status === 'conflict') dropped.push(m);
    }
    queue.sort((a, b) => a.created_at - b.created_at);
    merged.sort((a, b) => b.updated_at - a.updated_at);
    dropped.sort((a, b) => b.updated_at - a.updated_at);
    const last = gates.find((g) => g.status !== 'running') ?? null;
    return { gateCards, queue, orphanTesting, merged, dropped, last };
  }, [mrs, gates]);

  const { gateCards, queue, orphanTesting, merged, dropped, last } = lanes;
  const gateBusy = gateCards.length > 0 || orphanTesting.length > 0;
  return (
    <div className={s.pipe} ref={root}>
      <div className={s.lanes}>
        <Lane name={t('git.pipe.queue')} hint={t('git.pipe.queueHint')} count={queue.length} tone="queue">
          <div className={s.cards}>
            {queue.slice(0, QUEUE_MAX).map((m) => (
              <MrCard key={m.id} mr={m} tone="queue" extra={m.status === 'spec_review' ? <span className={s.spec}>{t('git.pipe.specReview')}</span> : undefined} />
            ))}
            {queue.length > QUEUE_MAX && <span className={s.more}>{t('git.pipe.more', { n: queue.length - QUEUE_MAX })}</span>}
          </div>
          {queue.length === 0 && <div className={s.empty}>{t('git.pipe.queueEmpty')}</div>}
        </Lane>
        <Flow />
        <Lane name={t('git.pipe.gate')} hint={t('git.pipe.gateHint')} tone="gate">
          {gateCards.map(({ gate, cards }) => <GateBox key={gate.id} gate={gate} cards={cards} replayT={replayT} />)}
          {orphanTesting.length > 0 && (
            <div className={s.cards}>{orphanTesting.slice(0, GATE_CARDS_MAX).map((m) => <MrCard key={m.id} mr={m} tone="gate" />)}</div>
          )}
          {!gateBusy && <div className={s.empty}><i className={s.idleDot} />{t('git.pipe.gateIdle')}</div>}
          {last && <LastGate key={last.id} gate={last} />}
        </Lane>
        <Flow />
        <Lane name={t('git.pipe.main')} hint={t('git.pipe.mainHint')} count={merged.length} tone="main">
          <div className={s.rail}>
            <i className={s.railDot} />
            <span className={s.railName}>main</span>
            <span className={s.railSha}>{mainHead ? mainHead.slice(0, 10) : '–'}</span>
          </div>
          <div className={s.cards}>
            {merged.slice(0, MAIN_MAX).map((m) => (
              <MrCard
                key={m.id} mr={m} tone="main"
                extra={m.features.length > 0 ? (
                  <span className={s.feats}>
                    {m.features.slice(0, 2).map((f) => <FeatureChip key={f} id={f} size="sm" />)}
                    {m.features.length > 2 && <span className={s.more}>+{m.features.length - 2}</span>}
                  </span>
                ) : undefined}
              />
            ))}
          </div>
          {merged.length === 0 && <div className={s.empty}>{t('git.pipe.mainEmpty')}</div>}
        </Lane>
      </div>
      <section className={s.tray}>
        <header className={s.laneHead}>
          <span className={cx(s.laneName, s.trayName)}>{t('git.pipe.tray')}</span>
          <span className={s.laneCount}>{dropped.length}</span>
          <span className={cx(s.laneHint, 'truncate')}>{t('git.pipe.trayHint')}</span>
        </header>
        <div className={s.trayCards}>
          {dropped.slice(0, TRAY_MAX).map((m) => (
            <div key={m.id} className={s.trayItem}>
              <MrCard mr={m} tone="tray" extra={<span className={cx(s.trayStatus, m.status === 'conflict' && s.conflict)}>{translateOr(`common.mrStatus.${m.status}`, m.status)}</span>} />
              <div className={cx(s.reason, 'truncate')} title={m.reason ?? undefined}>{m.reason ?? t('git.pipe.noReason')}</div>
            </div>
          ))}
          {dropped.length === 0 && <div className={s.empty}>{t('git.pipe.trayEmpty')}</div>}
        </div>
      </section>
    </div>
  );
}
