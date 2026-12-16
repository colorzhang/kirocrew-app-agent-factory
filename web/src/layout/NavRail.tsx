import { NavLink, useParams } from 'react-router';
import { Icon } from '../components/Icon';
import { useT } from '../i18n';
import { cx } from '../lib/format';
import { useCounter } from '../store/run';
import { PAGES, runPath } from './nav';
import s from './NavRail.module.css';

export function NavRail() {
  const t = useT();
  const { runId = '' } = useParams();
  const pending = useCounter('blocks_pending');
  return (
    <nav className={s.rail} aria-label="pages">
      {PAGES.map((p) => (
        <NavLink key={p.id} to={runPath(runId, p.id)} className={({ isActive }) => cx(s.link, isActive && s.active)}>
          <span className={s.num}>{p.num}</span>
          <Icon name={p.icon} size={18} />
          <span className={s.label}>{t(p.labelKey)}</span>
          {p.id === 'safety' && pending > 0 && <span className={s.badge}>{pending}</span>}
        </NavLink>
      ))}
      <span className={s.spacer} />
      <NavLink to="/runs" className={s.link}>
        <Icon name="runs" size={18} />
        <span className={s.label}>{t('common.nav.runs')}</span>
      </NavLink>
    </nav>
  );
}
