import { Component, Suspense, useEffect, type ReactNode } from 'react';
import { Link, Outlet, useLocation, useParams } from 'react-router';
import { EmptyState } from '../components/EmptyState';
import { useT } from '../i18n';
import { cx } from '../lib/format';
import { connectRun, disconnectRun, useConnection, useRunReady } from '../store/run';
import { clearTimeline, useTimelineSync } from '../store/timeline';
import { goLive, syncDrawerFromUrl, useDrawer } from '../store/view';
import { DrawerHost } from './DrawerHost';
import { LaunchBand } from './LaunchBand';
import './messages';
import { NavRail } from './NavRail';
import { TimelineDock } from './TimelineDock';
import { TopBar } from './TopBar';
import s from './Shell.module.css';

class PageBoundary extends Component<{ resetKey: string; children: ReactNode; render: (e: Error) => ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  override componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }
  override render() {
    return this.state.error ? this.props.render(this.state.error) : this.props.children;
  }
}

/** Frame for /r/:runId/*: owns the run stream + timeline for that run and lays out top bar, nav, main, drawer, dock. */
export function Shell() {
  const t = useT();
  const { runId = '' } = useParams();
  const location = useLocation();
  const ready = useRunReady();
  const { conn, error } = useConnection();
  const drawer = useDrawer();

  useEffect(() => {
    goLive();
    connectRun(runId);
    return () => {
      disconnectRun();
      clearTimeline();
    };
  }, [runId]);
  useTimelineSync(runId);
  useEffect(() => { syncDrawerFromUrl(location.search); }, [location.search]);

  let main: ReactNode;
  if (conn === 'error') {
    main = (
      <EmptyState
        kind="error" title={t('shell.state.notFound')} hint={<>{t('shell.state.notFoundHint')}<br /><span className="mono">{error}</span></>}
        action={<Link className="af-btn" to="/runs">{t('shell.state.toRuns')}</Link>}
      />
    );
  } else if (!ready) {
    main = <EmptyState kind="loading" title={t('shell.state.connecting', { id: runId })} />;
  } else {
    main = (
      <PageBoundary
        resetKey={location.pathname}
        render={(e) => (
          <EmptyState
            kind="error" title={t('shell.state.pageError')} hint={<span className="mono">{e.message}</span>}
            action={<button type="button" className="af-btn" onClick={() => window.location.reload()}>{t('shell.state.reload')}</button>}
          />
        )}
      >
        <Suspense fallback={<EmptyState kind="loading" title={t('shell.state.pageLoading')} />}>
          <Outlet />
        </Suspense>
      </PageBoundary>
    );
  }

  return (
    <div className={cx(s.shell, drawer && s.withDrawer)}>
      <TopBar />
      <NavRail />
      {ready && conn !== 'error' && <LaunchBand />}
      <main className={s.main} id="main">{main}</main>
      <DrawerHost runId={runId} />
      <TimelineDock />
    </div>
  );
}
