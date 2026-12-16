import type { SystemStatus } from '../../api/types';
import { EmptyState } from '../../components/EmptyState';
import { Icon } from '../../components/Icon';
import { Pill } from '../../components/Pill';
import { useLang, useT } from '../../i18n';
import { cx, fmtCreditRate, fmtInt } from '../../lib/format';
import { useRun } from '../../store/run';
import type { SystemLoad } from './model';
import s from './sandboxes.module.css';

function Badge({ x, y, n }: { x: number; y: number; n: number }) {
  return (
    <g>
      <circle cx={x} cy={y} r={10} className={s.dgBadge} />
      <text x={x} y={y + 4} textAnchor="middle" className={s.dgBadgeText}>{n}</text>
    </g>
  );
}

/** Static explanatory figure of the session boundary. Text is i18n'd; colors are CSS variables so both themes work. */
function BoundaryDiagram() {
  const t = useT();
  return (
    <svg className={s.diagram} viewBox="0 0 980 330" role="img" aria-label={t('sandboxes.iso.diagram')}>
      <defs>
        <marker id="sbx-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto">
          <path d="M0 0L10 5L0 10z" className={s.dgArrowHead} />
        </marker>
        <marker id="sbx-arrow-open" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto">
          <path d="M0 0L10 5L0 10z" className={s.dgOpenHead} />
        </marker>
      </defs>

      {/* the real-time monitor, in the control plane */}
      <rect x={16} y={112} width={150} height={96} rx={6} className={s.dgBox} />
      <text x={91} y={150} textAnchor="middle" className={s.dgTitle}>{t('sandboxes.iso.monitor')}</text>
      <text x={91} y={174} textAnchor="middle" className={s.dgSub}>{t('sandboxes.iso.monitorSub')}</text>

      {/* the hook: every tool call asks the monitor before it runs */}
      <line x1={340} y1={160} x2={168} y2={160} className={s.dgOk} markerEnd="url(#sbx-arrow)" />
      <text x={252} y={146} textAnchor="middle" className={s.dgLabel}>{t('sandboxes.iso.hook')}</text>
      <text x={252} y={180} textAnchor="middle" className={s.dgSub}>{t('sandboxes.iso.hookSub')}</text>
      <Badge x={252} y={118} n={2} />

      {/* the session */}
      <rect x={340} y={34} width={300} height={262} rx={8} className={s.dgVm} />
      <text x={356} y={58} className={s.dgTitle}>{t('sandboxes.iso.session')}</text>
      <rect x={358} y={76} width={264} height={84} rx={5} className={s.dgInner} />
      <text x={374} y={106} className={s.dgLabel}>{t('sandboxes.iso.tools')}</text>
      <text x={374} y={132} className={s.dgSub}>{t('sandboxes.iso.toolsSub')}</text>
      <Badge x={600} y={98} n={3} />
      <rect x={358} y={178} width={264} height={84} rx={5} className={s.dgInner} />
      <text x={374} y={208} className={s.dgLabel}>{t('sandboxes.iso.workspace')}</text>
      <text x={374} y={234} className={s.dgSub}>{t('sandboxes.iso.workspaceSub')}</text>
      <Badge x={600} y={200} n={1} />

      {/* nothing stands between the tools and the network */}
      <line x1={640} y1={104} x2={788} y2={104} className={s.dgOpen} markerEnd="url(#sbx-arrow-open)" />
      <rect x={790} y={80} width={170} height={48} rx={6} className={s.dgBox} />
      <text x={875} y={109} textAnchor="middle" className={s.dgLabelSm}>{t('sandboxes.iso.internet')}</text>
      <text x={875} y={150} textAnchor="middle" className={s.dgSub}>{t('sandboxes.iso.internetSub')}</text>

      {/* … nor between them and the rest of the machine */}
      <line x1={640} y1={222} x2={788} y2={222} className={s.dgOpen} markerEnd="url(#sbx-arrow-open)" />
      <rect x={790} y={198} width={170} height={48} rx={6} className={s.dgBox} />
      <text x={875} y={227} textAnchor="middle" className={s.dgLabelSm}>{t('sandboxes.iso.machine')}</text>
      <text x={875} y={268} textAnchor="middle" className={s.dgSub}>{t('sandboxes.iso.machineSub')}</text>
      <Badge x={715} y={194} n={4} />
    </svg>
  );
}

export function Isolation({ system }: { system: SystemLoad }) {
  const t = useT();
  const run = useRun();
  const en = useLang() === 'en';
  const posture = system.state === 'ok' ? system.data.posture : [];
  const okCount = posture.filter((p) => p.ok).length;
  return (
    <div className={s.iso}>
      <div className={s.isoFigure}>
        <BoundaryDiagram />
        <ol className={s.controls}>
          {[1, 2, 3, 4].map((n) => (
            <li key={n}>
              <span className={s.controlNum}>{n}</span>
              <div><b>{t(`sandboxes.iso.c${n}`)}</b><p>{t(`sandboxes.iso.c${n}d`)}</p></div>
            </li>
          ))}
        </ol>
      </div>
      <div className={s.isoList}>
        <div className={s.isoHead}>
          {posture.length > 0 && (
            <>
              <Pill tone={okCount === posture.length ? 'ok' : 'warn'} variant="outline" dot>
                {okCount === posture.length ? t('sandboxes.iso.allOk') : t('sandboxes.iso.missing', { n: posture.length - okCount })}
              </Pill>
              <span className={s.isoCount}>{t('sandboxes.iso.inPlace', { a: okCount, b: posture.length })}</span>
            </>
          )}
        </div>
        {system.state === 'loading' && <EmptyState compact kind="loading" title={t('sandboxes.kiro.loading')} />}
        {system.state === 'error' && <EmptyState compact kind="error" title={t('sandboxes.iso.loadFail')} hint={system.message} />}
        {system.state === 'ok' && posture.length === 0 && <EmptyState compact icon="safety" title={t('sandboxes.iso.empty')} hint={t('sandboxes.iso.emptyHint')} />}
        <ul className={s.checks}>
          {posture.map((p) => (
            <li key={p.label} className={cx(s.check, !p.ok && s.checkBad)}>
              <span className={s.checkMark}><Icon name={p.ok ? 'check' : 'close'} size={13} /></span>
              <div className={s.checkText}><b>{(en && p.label_en) || p.label}</b><p>{(en && p.detail_en) || p.detail}</p></div>
            </li>
          ))}
        </ul>
        {run?.kind === 'simulation' && posture.length > 0 && <p className={s.simNote}><Icon name="flask" size={12} />{t('sandboxes.iso.simNote')}</p>}
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className={s.qRow}><dt>{label}</dt><dd>{children}</dd></div>;
}

function KiroCrewBody({ sys }: { sys: SystemStatus }) {
  const t = useT();
  const ses = sys.sessions;
  return (
    <div className={s.quota}>
      <div className={s.kiroHead}>
        <Pill tone={ses.available ? 'ok' : 'bad'} variant={ses.available ? 'outline' : 'solid'} dot>
          {t(ses.available ? 'sandboxes.kiro.available' : 'sandboxes.kiro.unavailable')}
        </Pill>
        {!ses.available && <p className={s.kiroProblem}>{ses.problem ?? t('sandboxes.kiro.noReason')}</p>}
      </div>
      <dl className={s.qList}>
        <Row label={t('sandboxes.kiro.gateway')}><span className={cx(s.mono, 'truncate')} title={ses.gateway ?? undefined}>{ses.gateway ?? '–'}</span></Row>
        <Row label={t('sandboxes.kiro.agent')}><span className={cx(s.mono, 'truncate')} title={ses.agent}>{ses.agent}</span></Row>
        <Row label={t('sandboxes.kiro.open')}><span className={s.mono}>{fmtInt(ses.open)}</span></Row>
        <Row label={t('sandboxes.kiro.models')}><span className={s.mono} title={ses.models.join('\n') || undefined}>{t('sandboxes.kiro.modelsCount', { n: ses.models.length })}</span></Row>
        <Row label={t('sandboxes.kiro.credit')}><span className={s.mono}>{t('sandboxes.kiro.creditValue', { usd: fmtCreditRate(ses.credit_usd) })}</span></Row>
      </dl>
      <p className={s.kiroNote}>{t('sandboxes.kiro.queue')}</p>
    </div>
  );
}

/** What this control plane can ask of Kiro Crew: whether it can open sessions, where, with which agent and models. */
export function KiroCrew({ system }: { system: SystemLoad }) {
  const t = useT();
  if (system.state === 'loading') return <EmptyState compact kind="loading" title={t('sandboxes.kiro.loading')} />;
  if (system.state === 'error') return <EmptyState compact kind="error" title={t('sandboxes.kiro.loadFail')} hint={system.message} />;
  return <KiroCrewBody sys={system.data} />;
}
