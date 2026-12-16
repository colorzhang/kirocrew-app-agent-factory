import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { api, ApiError, type AuthMe } from '../../api/client';
import { Spinner } from '../../components/EmptyState';
import { useT } from '../../i18n';
import { Brand, LangToggle, ThemeToggle } from '../../layout/Controls';
import { requestKiroCrewSignIn } from '../../lib/edge';
import './messages';
import s from './login.module.css';

/** Only same-origin paths may be used as the post-login target. */
function safeNext(next: string | null): string {
  return next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/login') ? next : '/';
}

export default function LoginPage() {
  const t = useT();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'wrong' | 'tooMany' | 'unreachable' | string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  // Where the dashboard is opened from; null while asking. Already signed in (e.g. opened /login by hand): go straight
  // through. Opened from Kiro Crew: there is no password — the page that frames the dashboard signs it in again.
  const [edge, setEdge] = useState<AuthMe['edge'] | null>(null);
  useEffect(() => {
    let alive = true;
    api.me().then((me) => {
      if (!alive) return;
      if (me.authenticated) {
        navigate(next, { replace: true });
        return;
      }
      setEdge(me.edge);
      if (me.edge === 'kirocrew') requestKiroCrewSignIn(next);
    }, () => { if (alive) setEdge('cloudfront'); });
    return () => { alive = false; };
  }, [navigate, next]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError(null);
    try {
      await api.login(password);
      navigate(next, { replace: true });
    } catch (err) {
      const status = err instanceof ApiError ? err.status : -1;
      setError(status === 401 ? 'wrong' : status === 429 ? 'tooMany' : status === 0 || status >= 502 ? 'unreachable' : err instanceof Error ? err.message : String(err));
      setBusy(false);
      setPassword('');
      input.current?.focus();
    }
  };

  const known = error === 'wrong' || error === 'tooMany' || error === 'unreachable';
  return (
    <div className={s.page}>
      <header className={s.top}>
        <Brand to="/login" sub />
        <span className={s.spacer} />
        <LangToggle />
        <ThemeToggle />
      </header>
      <main className={s.main}>
        {edge === 'kirocrew' ? (
          <div className={s.card}>
            <div className={s.eyebrow}>AGENT FACTORY</div>
            <h1 className={s.title}>{t('login.kiroTitle')}</h1>
            <p className={s.sub}>{t('login.kiroBody')}</p>
          </div>
        ) : edge === null ? (
          <div className={s.card}><Spinner size={14} /></div>
        ) : (
          <form className={s.card} onSubmit={submit}>
            <div className={s.eyebrow}>AGENT FACTORY</div>
            <h1 className={s.title}>{t('login.title')}</h1>
            <p className={s.sub}>{t('login.sub')}</p>
            <label className={s.field}>
              <span className="label">{t('login.password')}</span>
              <input
                ref={input} className="af-input" type="password" autoComplete="current-password" autoFocus
                placeholder={t('login.placeholder')} value={password} onChange={(e) => setPassword(e.target.value)}
                aria-invalid={error != null} disabled={busy}
              />
            </label>
            {error && <div className={s.error} role="alert">{known ? t(`login.${error}`) : error}</div>}
            <button type="submit" className="af-btn af-btn--primary" disabled={busy || !password} style={{ height: 38 }}>
              {busy && <Spinner size={12} />}
              {t(busy ? 'login.submitting' : 'login.submit')}
            </button>
            <p className={s.hint}>{t('login.hint')}</p>
          </form>
        )}
      </main>
    </div>
  );
}
