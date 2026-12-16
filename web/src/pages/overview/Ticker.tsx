import { memo, useEffect, useMemo, useState } from 'react';
import type { FactoryEvent } from '../../api/types';
import { Card } from '../../components/Card';
import { AgentChip } from '../../components/Chips';
import { EmptyState } from '../../components/EmptyState';
import { Tabs } from '../../components/Tabs';
import { useT, type TFn } from '../../i18n';
import { cx, fmtClock, fmtRunTime } from '../../lib/format';
import { serverNow, tsToT, useEvents } from '../../store/run';
import { momentsUntil, useTimeline } from '../../store/timeline';
import { openDrawer, useViewT } from '../../store/view';
import { describeEvent, EV_ICON_PATHS, isNoise, type EvIcon } from './eventText';
import s from './overview.module.css';

const MAX_ROWS = 200;

function Glyph({ name, color }: { name: EvIcon; color: string }) {
  return (
    <svg className={s.evIcon} width={15} height={15} viewBox="0 0 16 16" fill="none" stroke={color} strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={EV_ICON_PATHS[name]} />
    </svg>
  );
}

function ago(ts: number, now: number, t: TFn): string {
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  return sec < 3 ? t('common.time.justNow')
    : sec < 60 ? t('common.time.secondsAgo', { n: sec })
    : sec < 3600 ? t('common.time.minutesAgo', { n: Math.floor(sec / 60) })
    : sec < 86400 ? t('common.time.hoursAgo', { n: Math.floor(sec / 3600) })
    : t('common.time.daysAgo', { n: Math.floor(sec / 86400) });
}

const Row = memo(function Row({ e, time, t }: { e: FactoryEvent; time: string; t: TFn }) {
  const line = describeEvent(e, t);
  const open = line.open;
  return (
    <li
      className={cx(s.evRow, line.level === 2 && s.evHead, line.level === 1 && s.evNotable, open && s.evClick)}
      style={line.level === 2 ? ({ '--ev': line.color } as React.CSSProperties) : undefined}
      onClick={open ? () => openDrawer(open[0], open[1]) : undefined}
    >
      <time className={s.evTime} title={`${fmtClock(e.ts)} · ${fmtRunTime(tsToT(e.ts))}`}>{time}</time>
      <Glyph name={line.icon} color={line.color} />
      <span className={s.evAgent}>{e.agent ? <AgentChip id={e.agent} size="sm" dot={false} /> : <span className={s.evSystem}>{t('overview.ticker.system')}</span>}</span>
      <span className={s.evText} title={line.text}>{line.text}</span>
    </li>
  );
});

export function Ticker() {
  const t = useT();
  const events = useEvents();
  const viewT = useViewT();
  const tl = useTimeline();
  const [mode, setMode] = useState<'key' | 'all'>('key');
  const [now, setNow] = useState(serverNow);
  useEffect(() => {
    const id = window.setInterval(() => setNow(serverNow()), 1000);
    return () => clearInterval(id);
  }, []);

  const rows = useMemo(() => {
    const out: FactoryEvent[] = [];
    for (let i = events.length - 1; i >= 0 && out.length < MAX_ROWS; i--) {
      const e = events[i]!;
      if (mode === 'all' || !isNoise(e)) out.push(e);
    }
    return out;
  }, [events, mode]);
  const moments = useMemo(() => (viewT == null ? [] : momentsUntil(viewT, tl).slice(-MAX_ROWS).reverse()), [viewT, tl]);

  const tabs = (
    <Tabs
      variant="segmented" value={mode} onChange={(id) => setMode(id as 'key' | 'all')}
      tabs={[{ id: 'key', label: t('overview.ticker.key') }, { id: 'all', label: t('overview.ticker.all') }]}
    />
  );
  return (
    <Card
      title={t('overview.ticker.title')} num="7" fill flush className={s.rowCard} bodyClassName={s.tickerBody}
      actions={viewT != null ? <span className={s.replay}>{t('overview.replayAt', { t: fmtRunTime(viewT) })}</span> : tabs}
      caption={viewT != null ? t('overview.ticker.captionReplay') : t('overview.ticker.caption', { n: MAX_ROWS })}
    >
      {viewT != null ? (
        moments.length === 0
          ? <EmptyState compact title={t('overview.ticker.emptyReplay')} />
          : (
            <ul className={s.evList}>
              {moments.map((m, i) => (
                <li key={`${m.t}-${i}`} className={cx(s.evRow, s.evNotable)}>
                  <time className={s.evTime}>{fmtRunTime(m.t)}</time>
                  <Glyph name={m.kind === 'iteration' ? 'loop' : 'star'} color="var(--accent)" />
                  <span className={s.evAgent}>{m.agent ? <AgentChip id={m.agent} size="sm" dot={false} /> : <span className={s.evSystem}>{t('overview.ticker.system')}</span>}</span>
                  <span className={s.evText} title={m.detail ?? m.title}>{m.title}{m.detail ? ` — ${m.detail}` : ''}</span>
                </li>
              ))}
            </ul>
          )
      ) : rows.length === 0
        ? <EmptyState compact title={t('overview.ticker.empty')} hint={t('overview.ticker.emptyHint')} />
        : <ul className={s.evList}>{rows.map((e) => <Row key={e.id} e={e} t={t} time={ago(e.ts, now, t)} />)}</ul>}
    </Card>
  );
}
