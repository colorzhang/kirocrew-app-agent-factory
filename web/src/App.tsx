import { lazy, Suspense, useEffect, useState, type ComponentType, type LazyExoticComponent } from 'react';
import { createBrowserRouter, Navigate, RouterProvider, useNavigate, useParams } from 'react-router';
import { api, errorMessage, setUnauthorizedHandler } from './api/client';
import { EmptyState } from './components/EmptyState';
import { useT } from './i18n';
import { PAGES, runPath, type PageId } from './layout/nav';
import { Shell } from './layout/Shell';
import { bindDrawerNavigator } from './store/view';

// Each run page is its own chunk: src/pages/<id>/index.tsx, default export.
const pageModules: Record<PageId, LazyExoticComponent<ComponentType>> = {
  overview: lazy(() => import('./pages/overview')),
  swarm: lazy(() => import('./pages/swarm')),
  coordination: lazy(() => import('./pages/coordination')),
  git: lazy(() => import('./pages/git')),
  sandboxes: lazy(() => import('./pages/sandboxes')),
  safety: lazy(() => import('./pages/safety')),
  economics: lazy(() => import('./pages/economics')),
  spec: lazy(() => import('./pages/spec')),
  iterations: lazy(() => import('./pages/iterations')),
};
const Login = lazy(() => import('./pages/login'));
const Runs = lazy(() => import('./pages/runs'));

function Loading() {
  const t = useT();
  return <div style={{ height: '100vh' }}><EmptyState kind="loading" title={t('common.state.loading')} /></div>;
}

/** "/" -> the newest run's overview, or the runs list when there is none. */
function Home() {
  const navigate = useNavigate();
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    api.runs(ctl.signal).then(
      (runs) => navigate(runs[0] ? runPath(runs[0].id) : '/runs', { replace: true }),
      (e) => { if (!ctl.signal.aborted) setError(errorMessage(e)); },
    );
    return () => ctl.abort();
  }, [navigate]);
  if (error) return <div style={{ height: '100vh' }}><EmptyState kind="error" title={t('common.state.error')} hint={error} /></div>;
  return <Loading />;
}

function RunIndex() {
  const { runId = '' } = useParams();
  return <Navigate to={runPath(runId)} replace />;
}

const router = createBrowserRouter([
  { path: '/', element: <Home /> },
  { path: '/login', element: <Suspense fallback={<Loading />}><Login /></Suspense> },
  { path: '/runs', element: <Suspense fallback={<Loading />}><Runs /></Suspense> },
  {
    path: '/r/:runId',
    element: <Shell />,
    children: [
      { index: true, element: <RunIndex /> },
      ...PAGES.map((p) => {
        const PageComponent = pageModules[p.id];
        return { path: p.id, element: <PageComponent /> };
      }),
      { path: '*', element: <RunIndex /> },
    ],
  },
  { path: '*', element: <Navigate to="/" replace /> },
]);

// Non-React code (stores, the API client) navigates through the router.
bindDrawerNavigator((search, replace) => {
  void router.navigate({ pathname: router.state.location.pathname, search, hash: router.state.location.hash }, { replace });
});
setUnauthorizedHandler((next) => {
  void router.navigate(`/login?next=${encodeURIComponent(next)}`, { replace: true });
});

export function App() {
  return <RouterProvider router={router} />;
}
