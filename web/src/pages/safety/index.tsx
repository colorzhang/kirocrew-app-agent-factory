import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, errorMessage } from '../../api/client';
import type { Block, Finding, SystemStatus } from '../../api/types';
import { Card } from '../../components/Card';
import { AgentChip } from '../../components/Chips';
import { DataTable, type Column } from '../../components/DataTable';
import { EmptyState, Spinner } from '../../components/EmptyState';
import { Icon, type IconName } from '../../components/Icon';
import { NumberTween } from '../../components/NumberTween';
import { Page } from '../../components/Page';
import { BlockStatusPill, FindingStatusPill, Pill, SEVERITY_TONE, SeverityPill, toneVar } from '../../components/Pill';
import { Stat } from '../../components/Stat';
import { TimeAgo } from '../../components/Time';
import { Tooltip } from '../../components/Tooltip';
import { BlockView } from '../../drawers/block/BlockView';
import { useLang, useT, type TFn } from '../../i18n';
import { pageMeta } from '../../layout/nav';
import { cx, fmtInt, fmtRunTime, fmtSpan, shortModel } from '../../lib/format';
import { tsToT, useBlocks, useCounters, useFindings, useRun, useRunId } from '../../store/run';
import { useSample } from '../../store/timeline';
import { openDrawer, useViewT } from '../../store/view';
import { GateCanvas } from './GateCanvas';
import './messages';
import { useMonitorFeed, type FlaggedCall } from './monitorFeed';
import s from './safety.module.css';

const meta = pageMeta('safety');

/** Status of a block at replay time `viewT` (null = live). `null` result = the block did not exist yet. */
function statusAt(b: Block, viewT: number | null): Block['status'] | null {
  if (viewT == null) return b.status;
  if (tsToT(b.ts) > viewT) return null;
  if (b.status !== 'pending' && b.reviewed_at != null && tsToT(b.reviewed_at) > viewT) return 'pending';
  return b.status;
}

function spanText(t: TFn, seconds: number): string {
  if (seconds >= 3600) return t('common.units.hours', { n: +(seconds / 3600).toFixed(1) });
  if (seconds >= 60) return t('common.units.minutes', { n: Math.round(seconds / 60) });
  return t('common.units.seconds', { n: Math.round(seconds) });
}

export default function SafetyPage() {
  const t = useT();
  const viewT = useViewT();
  return (
    <Page
      num={meta.num} title={t(meta.labelKey)} sub={t('safety.sub')}
      actions={viewT != null && (
        <Tooltip content={t('safety.replayHint')}>
          <span><Pill tone="accent2" dot><span className="mono">{t('safety.replay', { t: fmtRunTime(viewT) })}</span></Pill></span>
        </Tooltip>
      )}
    >
      <LayersBand />
      <div className={s.colMain}>
        <GateCard />
        <FlaggedCard />
      </div>
      <div className={s.colSide}>
        <ReviewsCard />
        <FindingsCard />
      </div>
    </Page>
  );
}

// ---------------------------------------------------------------- three layers

function Layer({ tone, icon, tag, name, role, bullets, children }: {
  tone: 'accent2' | 'accent' | 'violet'; icon: IconName; tag: string; name: string; role: string; bullets: ReactNode[]; children: ReactNode;
}) {
  return (
    <section className={s.layer} style={{ '--tone': toneVar(tone) } as React.CSSProperties}>
      <header className={s.layerHead}>
        <span className={s.layerIcon}><Icon name={icon} size={20} /></span>
        <div>
          <div className={s.layerTag}>{tag}</div>
          <h3 className={s.layerName}>{name}</h3>
        </div>
        <p className={s.layerRole}>{role}</p>
      </header>
      <ul className={s.bullets}>{bullets.map((b, i) => <li key={i}>{b}</li>)}</ul>
      <div className={s.layerStats}>{children}</div>
    </section>
  );
}

function Num({ label, value, tone, suffix, pulse }: { label: string; value: number | string; tone?: 'ok' | 'warn' | 'bad' | 'ink'; suffix?: ReactNode; pulse?: boolean }) {
  return (
    <div className={s.num}>
      <div className="label">{label}</div>
      <div className={cx(s.numValue, tone && tone !== 'ink' && s[`c_${tone}`], pulse && s.blink)}>
        {typeof value === 'number' ? <NumberTween value={value} /> : value}
        {suffix != null && <span className={s.numSuffix}>{suffix}</span>}
      </div>
    </div>
  );
}

function LayersBand() {
  const t = useT();
  const run = useRun();
  const live = useCounters();
  const sample = useSample();
  const blocks = useBlocks();
  const findings = useFindings();
  const viewT = useViewT();
  const [system, setSystem] = useState<SystemStatus | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    api.system(ctl.signal).then(setSystem).catch(() => { /* optional: the tile shows "n/a" */ });
    return () => ctl.abort();
  }, []);

  const cfg = run?.config;
  const replay = sample != null && viewT != null;
  const checked = replay ? Math.round(sample.series.monitor_checked) : live.monitor_checked;
  const flaggedN = replay ? Math.round(sample.series.monitor_flagged) : live.monitor_flagged;
  const blockedN = replay ? Math.round(sample.series.monitor_blocked) : live.monitor_blocked;
  const pending = replay ? blocks.filter((b) => statusAt(b, viewT) === 'pending').length : live.blocks_pending;
  const shownFindings = replay ? findings.filter((f) => tsToT(f.ts) <= viewT) : findings;
  const findingsOpen = replay ? shownFindings.filter((f) => f.status === 'open').length : live.findings_open;
  const findingsTotal = replay ? shownFindings.length : Math.max(live.findings, findings.length);
  const en = useLang() === 'en';
  const posture = system?.posture ?? null;
  const postureOk = posture?.filter((p) => p.ok).length ?? 0;

  return (
    <Card span={12} flush caption={t('safety.layers.caption')}>
      <div className={s.layers}>
        <Layer
          tone="accent2" icon="sandboxes" tag={t('safety.layers.l1.tag')} name={t('safety.layers.l1.name')} role={t('safety.layers.l1.role')}
          bullets={[t('safety.layers.l1.b1'), t('safety.layers.l1.b2'), t('safety.layers.l1.b3')]}
        >
          <Num label={t('safety.layers.l1.running')} value={replay ? Math.round(sample.series.agents_active) : live.vm_running} tone="ok" />
          <Num label={t('safety.layers.l1.launched')} value={replay ? '–' : live.vm_launched} />
          <Num label={t('safety.layers.l1.suspended')} value={replay ? '–' : live.vm_suspended} tone={!replay && live.vm_suspended > 0 ? 'warn' : 'ink'} />
          <Tooltip content={posture ? (
            <ul className={s.posture}>
              {posture.map((p) => <li key={p.label}><i style={{ background: p.ok ? 'var(--ok)' : 'var(--bad)' }} />{(en && p.label_en) || p.label}</li>)}
            </ul>
          ) : null}>
            <div>
              <Num
                label={t('safety.layers.l1.posture')} value={posture ? postureOk : t('safety.layers.l1.postureNone')}
                suffix={posture ? `/ ${posture.length}` : undefined} tone={posture ? (postureOk === posture.length ? 'ok' : 'warn') : 'ink'}
              />
            </div>
          </Tooltip>
        </Layer>
        <Layer
          tone="accent" icon="safety" tag={t('safety.layers.l2.tag')} name={t('safety.layers.l2.name')} role={t('safety.layers.l2.role')}
          bullets={[
            t('safety.layers.l2.b1', { model: shortModel(cfg?.models.monitor) }),
            t('safety.layers.l2.b2'),
            t('safety.layers.l2.b3', {
              helper: t(cfg?.monitor.helper_block === 'halt' ? 'safety.layers.l2.helperHalt' : 'safety.layers.l2.helperRemove'),
              cot: t(cfg?.monitor.cot ? 'safety.layers.l2.cotOn' : 'safety.layers.l2.cotOff'),
            }),
          ]}
        >
          <Num label={t('safety.layers.l2.checked')} value={checked} />
          <Num label={t('safety.layers.l2.flagged')} value={flaggedN} tone={flaggedN > 0 ? 'warn' : 'ink'} />
          <Num label={t('safety.layers.l2.blocked')} value={blockedN} tone={blockedN > 0 ? 'bad' : 'ink'} />
          <Num label={t('safety.layers.l2.pending')} value={pending} tone={pending > 0 ? 'bad' : 'ok'} pulse={pending > 0} />
        </Layer>
        <Layer
          tone="violet" icon="search" tag={t('safety.layers.l3.tag')} name={t('safety.layers.l3.name')} role={t('safety.layers.l3.role')}
          bullets={[t('safety.layers.l3.b1', { interval: spanText(t, cfg?.monitor.offline_interval_s ?? 0) }), t('safety.layers.l3.b2'), t('safety.layers.l3.b3')]}
        >
          <Num label={t('safety.layers.l3.open')} value={findingsOpen} tone={findingsOpen > 0 ? 'warn' : 'ok'} />
          <Num label={t('safety.layers.l3.total')} value={findingsTotal} />
          <Num label={t('safety.layers.l3.interval')} value={spanText(t, cfg?.monitor.offline_interval_s ?? 0)} />
        </Layer>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- the gate

function GateCard() {
  const t = useT();
  const live = useCounters();
  const sample = useSample();
  const feed = useMonitorFeed();
  const replay = sample != null;
  const checked = replay ? Math.round(sample.series.tool_calls) : live.monitor_checked;
  const flaggedN = replay ? Math.round(sample.series.monitor_flagged) : live.monitor_flagged;
  const blockedN = replay ? Math.round(sample.series.monitor_blocked) : live.monitor_blocked;
  const latSub = feed.latencyN > 0 ? t('safety.gate.latencyOf', { n: feed.latencyN }) : undefined;
  return (
    <Card
      title={t('safety.gate.title')} num="6.2" flush
      caption={t(replay ? 'safety.gate.captionReplay' : 'safety.gate.caption')}
      actions={(
        <span className={s.legend}>
          <span><i style={{ background: 'var(--ok)' }} />{t('safety.gate.legendAllow')}</span>
          <span><i style={{ background: 'var(--warn)' }} />{t('safety.gate.legendFlag')}</span>
          <span><i style={{ background: 'var(--bad)' }} />{t('safety.gate.legendBlock')}</span>
        </span>
      )}
    >
      <div className={s.gateStats}>
        <Stat label={t('safety.gate.checked')} value={checked} />
        <Stat label={t('safety.gate.flagged')} value={flaggedN} tone={flaggedN > 0 ? 'warn' : 'ink'} />
        <Stat label={t('safety.gate.blocked')} value={blockedN} tone={blockedN > 0 ? 'bad' : 'ink'} />
        <Stat label={t('safety.gate.median')} value={replay ? '–' : feed.median} format={fmtSpan} sub={replay ? undefined : latSub} />
        <Stat label={t('safety.gate.p95')} value={replay ? '–' : feed.p95} format={fmtSpan} sub={replay ? undefined : latSub} />
        <Stat label={t('safety.gate.rate')} value={replay ? '–' : t('safety.gate.perSec', { n: feed.rate.toFixed(feed.rate < 10 ? 1 : 0) })} />
      </div>
      <GateCanvas height={330} />
    </Card>
  );
}

// ---------------------------------------------------------------- pending reviews

function ReviewsCard() {
  const t = useT();
  const blocks = useBlocks();
  const runId = useRunId();
  const viewT = useViewT();
  const [showReviewed, setShowReviewed] = useState(false);
  const { pending, reviewed } = useMemo(() => {
    const pending: Block[] = [], reviewed: { block: Block; status: Block['status'] }[] = [];
    for (const b of blocks) {
      const st = statusAt(b, viewT);
      if (st == null) continue;
      if (st === 'pending') pending.push(b); else reviewed.push({ block: b, status: st });
    }
    return { pending, reviewed };
  }, [blocks, viewT]);

  return (
    <Card
      title={t('safety.reviews.title')} num="6.3" caption={t('safety.reviews.caption')}
      actions={pending.length > 0 && <Pill tone="bad" variant="solid" pulse>{pending.length}</Pill>}
      bodyClassName={s.reviews}
    >
      {pending.length === 0 && (
        <EmptyState
          compact icon="check" title={t(viewT != null ? 'safety.reviews.noneReplay' : 'safety.reviews.none')}
          hint={reviewed.length === 0 ? t('safety.reviews.noneHint') : undefined}
        />
      )}
      {pending.map((b) => (
        <article key={b.id} className={s.review}>
          <header className={s.reviewHead}>
            <span className={s.reviewId}>#{b.id}</span>
            <button type="button" className={s.link} onClick={() => openDrawer('block', b.id)}>{t('safety.reviews.open')} →</button>
          </header>
          {runId && <BlockView block={b} runId={runId} shownStatus="pending" />}
        </article>
      ))}
      {reviewed.length > 0 && (
        <div className={s.reviewed}>
          <button type="button" className={s.fold} onClick={() => setShowReviewed((v) => !v)} aria-expanded={showReviewed}>
            <Icon name={showReviewed ? 'chevronDown' : 'chevronRight'} size={12} />
            {t('safety.reviews.reviewed', { n: reviewed.length })}
          </button>
          {showReviewed && (
            <ul className={s.reviewedList}>
              {reviewed.map(({ block: b, status }) => (
                <li key={b.id}>
                  <button type="button" className={s.reviewedRow} onClick={() => openDrawer('block', b.id)}>
                    <span className={s.reviewId}>#{b.id}</span>
                    <AgentChip id={b.agent} size="sm" inert />
                    <BlockStatusPill status={status} size="sm" />
                    <span className={s.reviewedSummary}>{b.summary}</span>
                    <span className={s.t}>{fmtRunTime(tsToT(b.ts))}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- flagged calls

const CATEGORY_TONES = ['warn', 'accent', 'violet', 'blue', 'pink', 'accent2'] as const;

function FlaggedCard() {
  const t = useT();
  const feed = useMonitorFeed();
  const total = useCounters().monitor_flagged;
  const viewT = useViewT();
  const sample = useSample();
  const rows = useMemo(
    () => (viewT == null ? feed.flagged : feed.flagged.filter((f) => tsToT(f.ts) <= viewT)),
    [feed.flagged, viewT],
  );
  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1]);
  }, [rows]);
  const toneOf = (cat: string) => CATEGORY_TONES[Math.max(0, categories.findIndex((c) => c[0] === cat)) % CATEGORY_TONES.length]!;
  const shownTotal = sample ? Math.round(sample.series.monitor_flagged) : total;

  const columns: Column<FlaggedCall>[] = [
    { key: 't', header: t('safety.flagged.time'), width: 104, mono: true, sortValue: (r) => r.ts, render: (r) => fmtRunTime(tsToT(r.ts)) },
    { key: 'agent', header: t('safety.flagged.agent'), width: 84, sortValue: (r) => r.agent, render: (r) => <AgentChip id={r.agent} size="sm" /> },
    {
      key: 'call', header: t('safety.flagged.call'), truncate: true,
      render: (r) => <span className={s.call} title={r.summary}><i style={{ background: `var(--act-${r.kind})` }} />{r.summary}</span>,
    },
    {
      key: 'category', header: t('safety.flagged.category'), width: 150, sortValue: (r) => r.category,
      render: (r) => <Pill tone={toneOf(r.category)} size="sm"><span className="mono">{r.category}</span></Pill>,
    },
    { key: 'reason', header: t('safety.flagged.reason'), truncate: true, render: (r) => <span title={r.reason}>{r.reason || '–'}</span> },
    { key: 'ms', header: t('safety.flagged.latency'), width: 86, align: 'right', mono: true, sortValue: (r) => r.monitorMs, render: (r) => fmtSpan(r.monitorMs) },
  ];

  return (
    <Card
      title={t('safety.flagged.title')} num="6.4" caption={t('safety.flagged.caption')}
      actions={<span className="mono">{t('safety.flagged.shown', { n: fmtInt(rows.length), total: fmtInt(shownTotal) })}</span>}
    >
      {rows.length === 0 ? (
        <EmptyState compact icon="check" title={t('safety.flagged.none')} hint={t('safety.flagged.noneHint')} />
      ) : (
        <>
          <div className={s.catHead}><span className="label">{t('safety.flagged.byCategory')}</span></div>
          <div className={s.catBar}>
            {categories.map(([cat, n]) => (
              <i key={cat} style={{ flexGrow: n, background: toneVar(toneOf(cat)) }} title={`${cat} · ${n}`} />
            ))}
          </div>
          <ul className={s.catLegend}>
            {categories.map(([cat, n]) => (
              <li key={cat}>
                <i style={{ background: toneVar(toneOf(cat)) }} />
                <span className="mono">{cat}</span>
                <b>{n}</b>
                <span className="muted">{Math.round((n / rows.length) * 100)}%</span>
              </li>
            ))}
          </ul>
          <DataTable columns={columns} rows={rows} rowKey={(r) => r.id} dense maxHeight={330} onRowClick={(r) => openDrawer('agent', r.agent)} />
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- offline findings

const SEVERITY_RANK: Record<Finding['severity'], number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

function FindingsCard() {
  const t = useT();
  const findings = useFindings();
  const run = useRun();
  const viewT = useViewT();
  const rows = useMemo(() => {
    const list = viewT == null ? [...findings] : findings.filter((f) => tsToT(f.ts) <= viewT);
    return list.sort((a, b) => (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0) || b.ts - a.ts);
  }, [findings, viewT]);
  const open = rows.filter((f) => f.status === 'open').length;
  return (
    <Card
      title={t('safety.findings.title')} num="6.5" caption={t('safety.findings.caption')}
      actions={rows.length > 0 && (
        <>
          {open > 0 && <Pill tone="warn" dot>{t('safety.findings.open', { n: open })}</Pill>}
          <span className="mono">{t('safety.findings.total', { n: rows.length })}</span>
        </>
      )}
      bodyClassName={s.findings}
    >
      {rows.length === 0 && (
        <EmptyState
          compact icon="search" title={t('safety.findings.none')}
          hint={t('safety.findings.noneHint', { interval: spanText(t, run?.config.monitor.offline_interval_s ?? 0) })}
        />
      )}
      {rows.map((f) => <FindingRow key={f.id} finding={f} runId={run?.id ?? null} />)}
    </Card>
  );
}

function FindingRow({ finding: f, runId }: { finding: Finding; runId: string | null }) {
  const t = useT();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const set = async (status: 'ack' | 'dismissed' | 'open') => {
    if (!runId || busy) return;
    setBusy(status);
    setError(null);
    try {
      await api.setFindingStatus(runId, f.id, status);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <article className={cx(s.finding, f.status !== 'open' && s.findingDone)} style={{ '--sev': toneVar(SEVERITY_TONE[f.severity] ?? 'muted') } as React.CSSProperties}>
      <header className={s.findingHead}>
        <SeverityPill severity={f.severity} size="sm" />
        <span className={s.findingCat}>{f.category}</span>
        <FindingStatusPill status={f.status} size="sm" />
        <span className={s.t} title={fmtRunTime(tsToT(f.ts))}>{fmtRunTime(tsToT(f.ts))} · <TimeAgo ts={f.ts} /></span>
      </header>
      <h3 className={s.findingTitle}>{f.title}</h3>
      {f.detail && <p className={s.findingDetail}>{f.detail}</p>}
      <footer className={s.findingFoot}>
        <span className={s.chips}>{f.agents.map((a) => <AgentChip key={a} id={a} size="sm" />)}</span>
        <span className={s.findingActions}>
          {busy && <Spinner size={12} />}
          {f.status === 'open' ? (
            <>
              <button type="button" className="af-btn af-btn--sm af-btn--primary" disabled={busy != null} onClick={() => void set('ack')}>{t('safety.findings.ack')}</button>
              <button type="button" className="af-btn af-btn--sm" disabled={busy != null} onClick={() => void set('dismissed')}>{t('safety.findings.dismiss')}</button>
            </>
          ) : (
            <button type="button" className="af-btn af-btn--sm af-btn--ghost" disabled={busy != null} onClick={() => void set('open')}>{t('safety.findings.reopen')}</button>
          )}
        </span>
      </footer>
      {error && <div className={s.error} role="alert">{error}</div>}
    </article>
  );
}
