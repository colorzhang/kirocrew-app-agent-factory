import { Component, lazy, Suspense, useEffect, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { useT } from '../i18n';
import { closeDrawer, useDrawer, type DrawerKind } from '../store/view';
import s from './DrawerHost.module.css';

export interface DrawerProps {
  /** The id from the URL (?agent=h03 -> "h03"; numeric ids arrive as strings). */
  id: string;
  runId: string;
}
export type DrawerComponent = ComponentType<DrawerProps>;

const registry = new Map<DrawerKind, DrawerComponent>();
const listeners = new Set<() => void>();
let version = 0;

/**
 * Supply the content of a drawer kind. Two ways to plug in:
 *   1. (preferred, zero shared files) default-export a component from `src/drawers/<kind>/index.tsx`
 *      — it is discovered below and lazy-loaded the first time that drawer opens;
 *   2. call registerDrawer(kind, Component) from module scope that is loaded with the shell.
 * The component receives { id, runId } and renders everything under the drawer's title bar.
 */
export function registerDrawer(kind: DrawerKind, component: DrawerComponent) {
  registry.set(kind, component);
  version++;
  for (const l of listeners) l();
}

const discovered = import.meta.glob<{ default: DrawerComponent }>('../drawers/*/index.tsx');
for (const [path, load] of Object.entries(discovered)) {
  const kind = path.split('/')[2] as DrawerKind;
  if (!registry.has(kind)) registry.set(kind, lazy(load));
}

class Boundary extends Component<{ resetKey: string; fallback: (e: Error) => ReactNode; children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  override componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }
  override render() {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}

/** Right-hand drawer (480px). Open state lives in the URL query; Esc or the close button clears it. */
export function DrawerHost({ runId }: { runId: string }) {
  const t = useT();
  const drawer = useDrawer();
  useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => version);

  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      closeDrawer();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer]);

  if (!drawer) return null;
  const Content = registry.get(drawer.kind);
  const key = `${drawer.kind}:${drawer.id}`;
  return (
    <aside className={s.drawer} aria-label={t(`shell.drawer.${drawer.kind}`)} data-drawer={drawer.kind}>
      <header className={s.head}>
        <span className={s.kind}>{t(`shell.drawer.${drawer.kind}`)}</span>
        <span className={s.id}>{drawer.kind === 'mr' ? `!${drawer.id}` : drawer.kind === 'gate' || drawer.kind === 'block' ? `#${drawer.id}` : drawer.id}</span>
        <button type="button" className={s.close} onClick={closeDrawer} title={t('shell.drawer.close')} aria-label={t('shell.drawer.close')}>
          <Icon name="close" />
        </button>
      </header>
      <div className={s.body}>
        {Content ? (
          <Boundary resetKey={key} fallback={(e) => <EmptyState kind="error" title={t('shell.drawer.failed')} hint={e.message} />}>
            <Suspense fallback={<EmptyState kind="loading" title={t('common.state.loading')} />}>
              <Content key={key} id={drawer.id} runId={runId} />
            </Suspense>
          </Boundary>
        ) : (
          <EmptyState title={t('shell.drawer.missing')} hint={t('shell.drawer.missingHint', { kind: drawer.kind })} />
        )}
      </div>
    </aside>
  );
}
