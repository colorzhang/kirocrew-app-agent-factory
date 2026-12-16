import { useEffect, useId, useState } from 'react';
import { api } from '../../api/client';
import type { SystemStatus } from '../../api/types';
import { CodeBlock } from '../../components/CodeBlock';
import { Confirm } from '../../components/Confirm';
import { useT } from '../../i18n';
import { cx } from '../../lib/format';
import { useRun } from '../../store/run';
import s from './git.module.css';

type Storage = 'local' | 'github';

/** A path as one word of a shell command. */
function shellWord(path: string): string {
  return /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`;
}

export interface StorageDialogProps {
  open: boolean;
  /** The repository on the control plane's host (GET /git `path`); null while unknown. */
  path: string | null;
  onClose: () => void;
}

/**
 * "存放设置": where the run's repository is kept — on the control plane's host only, or in a GitHub repository as
 * well (POST /repo). The team works on the control plane's mirror either way; saving a GitHub repository pushes
 * everything there right away, so saving the one the run already has is "push again".
 */
export function StorageDialog({ open, path, onClose }: StorageDialogProps) {
  const t = useT();
  const run = useRun();
  const localId = useId();
  const githubId = useId();
  const [storage, setStorage] = useState<Storage>('local');
  const [repo, setRepo] = useState('');
  const [github, setGithub] = useState<SystemStatus['github'] | null>(null);

  useEffect(() => {
    if (!open || !run) return;
    setStorage(run.repo ? 'github' : 'local');
    setRepo(run.repo ?? '');
    const ctl = new AbortController();
    // is there a token to push with? A control plane with no orchestrator to ask (demo mode) leaves the line out
    api.system(ctl.signal).then((sys) => setGithub(sys.github), () => {});
    return () => ctl.abort();
    // the form is filled when the dialog opens, not on every patch of the run
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!run) return null;

  const save = async () => {
    if (storage === 'local') {
      await api.setRepo(run.id, { storage });
    } else {
      if (!repo.trim()) throw new Error(t('git.store.repoRequired'));
      await api.setRepo(run.id, { storage, repo: repo.trim() });
    }
  };

  const body = (
    <div className={s.store}>
      <p>{t('git.store.lede')}</p>
      <div className={cx(s.storeOpt, storage === 'local' && s.storeSel)} onClick={() => setStorage('local')}>
        <input id={localId} type="radio" name="af-repo-storage" checked={storage === 'local'} onChange={() => setStorage('local')} />
        <div className={s.storeText}>
          <label htmlFor={localId}>{t('git.store.local')}</label>
          <span>{t('git.store.localHint')}</span>
          {path && <CodeBlock code={`git clone ${shellWord(path)}`} label={t('git.store.clone')} maxLines={0} />}
        </div>
      </div>
      <div className={cx(s.storeOpt, storage === 'github' && s.storeSel)} onClick={() => setStorage('github')}>
        <input id={githubId} type="radio" name="af-repo-storage" checked={storage === 'github'} onChange={() => setStorage('github')} />
        <div className={s.storeText}>
          <label htmlFor={githubId}>{t('git.store.github')}</label>
          <span>{t('git.store.githubHint')}</span>
          <input
            className="af-input mono" value={repo} placeholder="owner/name" maxLength={200} spellCheck={false} autoComplete="off"
            aria-label={t('git.store.repo')} name="repo"
            onChange={(e) => { setRepo(e.target.value); setStorage('github'); }}     // naming a repository is choosing GitHub
          />
          {github && (
            <span className={github.token_present ? s.storeOk : s.storeWarn}>
              {!github.token_present ? t('git.store.tokenMissing')
                : github.login ? t('git.store.tokenLogin', { login: github.login }) : t('git.store.tokenOk')}
            </span>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <Confirm
      open={open} title={t('git.store.title')} body={body} confirmLabel={t('common.actions.save')}
      onConfirm={save} onClose={onClose}
    />
  );
}
