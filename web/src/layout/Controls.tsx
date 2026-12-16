import { Link } from 'react-router';
import { Icon } from '../components/Icon';
import { useT } from '../i18n';
import { cx } from '../lib/format';
import { toggleLang, toggleTheme, useLang, useTheme } from '../store/view';
import s from './Controls.module.css';

/** ▣ AGENT FACTORY wordmark; links to the runs list. */
export function Brand({ to = '/runs', sub }: { to?: string; sub?: boolean }) {
  const t = useT();
  return (
    <Link to={to} className={s.brand} aria-label={t('common.app.name')}>
      <span className={s.mark} aria-hidden><i /></span>
      <span className={s.word}>AGENT FACTORY</span>
      {sub && <span className={s.sub}>{t('common.app.room')}</span>}
    </Link>
  );
}

/** 中 / EN switch (persists in localStorage). */
export function LangToggle({ className }: { className?: string }) {
  const t = useT();
  const lang = useLang();
  return (
    <button type="button" className={cx(s.toggle, s.lang, className)} onClick={toggleLang} title={t('common.lang.toggle')} aria-label={t('common.lang.toggle')}>
      <span className={cx(lang === 'zh' && s.on)}>中</span>
      <span className={s.slash}>/</span>
      <span className={cx(lang === 'en' && s.on)}>EN</span>
    </button>
  );
}

/** Dark / light switch (persists in localStorage). */
export function ThemeToggle({ className }: { className?: string }) {
  const t = useT();
  const theme = useTheme();
  return (
    <button type="button" className={cx(s.toggle, s.iconBtn, className)} onClick={toggleTheme} title={t('common.theme.toggle')} aria-label={t('common.theme.toggle')}>
      <Icon name={theme === 'dark' ? 'moon' : 'sun'} />
    </button>
  );
}
