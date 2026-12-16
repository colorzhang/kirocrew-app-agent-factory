import type { IconName } from '../components/Icon';

export type PageId = 'overview' | 'swarm' | 'coordination' | 'git' | 'sandboxes' | 'safety' | 'economics' | 'spec' | 'iterations';

export interface PageMeta {
  id: PageId;
  /** Chapter number shown in the nav rail and in front of the page title. */
  num: string;
  icon: IconName;
  /** i18n key of the page name. */
  labelKey: string;
  /** Section of docs/DASHBOARD.md that specifies the page. */
  section: string;
}

/** The run pages, in nav order. Routes are /r/:runId/<id>; each is lazy-loaded from src/pages/<id>/index.tsx. */
export const PAGES: readonly PageMeta[] = [
  { id: 'overview', num: '01', icon: 'overview', labelKey: 'common.nav.overview', section: '§3.1' },
  { id: 'swarm', num: '02', icon: 'swarm', labelKey: 'common.nav.swarm', section: '§3.2' },
  { id: 'coordination', num: '03', icon: 'coordination', labelKey: 'common.nav.coordination', section: '§3.3' },
  { id: 'git', num: '04', icon: 'git', labelKey: 'common.nav.git', section: '§3.4' },
  { id: 'sandboxes', num: '05', icon: 'sandboxes', labelKey: 'common.nav.sandboxes', section: '§3.5' },
  { id: 'safety', num: '06', icon: 'safety', labelKey: 'common.nav.safety', section: '§3.6' },
  { id: 'economics', num: '07', icon: 'economics', labelKey: 'common.nav.economics', section: '§3.7' },
  { id: 'spec', num: '08', icon: 'spec', labelKey: 'common.nav.spec', section: '§3.8' },
  { id: 'iterations', num: '09', icon: 'iterations', labelKey: 'common.nav.iterations', section: '§3.11' },
];

export function pageMeta(id: PageId): PageMeta {
  return PAGES.find((p) => p.id === id)!;
}

/** "/r/<runId>/<page>" with the run id escaped. */
export function runPath(runId: string, page: PageId = 'overview'): string {
  return `/r/${encodeURIComponent(runId)}/${page}`;
}
