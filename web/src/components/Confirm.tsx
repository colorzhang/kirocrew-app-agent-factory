import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { errorMessage } from '../api/client';
import { useT } from '../i18n';
import { cx } from '../lib/format';
import { Spinner } from './EmptyState';
import s from './Confirm.module.css';

export interface ConfirmProps {
  open: boolean;
  title: ReactNode;
  /** What will happen, in plain words. */
  body?: ReactNode;
  confirmLabel?: ReactNode;
  cancelLabel?: ReactNode;
  /** Red confirm button for destructive / irreversible actions. */
  danger?: boolean;
  /** Adds a text field (pause reason, review note …); its value is passed to onConfirm. */
  input?: { label: ReactNode; placeholder?: string; required?: boolean; multiline?: boolean };
  /**
   * Runs the action. May return a promise: the dialog shows a busy state, stays open on rejection and shows the
   * error (`{detail}` from the API), and calls onClose after it resolves.
   */
  onConfirm: (inputValue: string) => void | Promise<unknown>;
  /** Cancel, Esc, backdrop click, and after a successful confirm. */
  onClose: () => void;
}

/** Modal confirmation for every state-changing control (DASHBOARD.md: 都要二次确认). */
export function Confirm({ open, title, body, confirmLabel, cancelLabel, danger, input, onConfirm, onClose }: ConfirmProps) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [value, setValue] = useState('');
  const titleId = useId();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) return;
    setBusy(false);
    setError(null);
    setValue('');
    const prev = document.activeElement as HTMLElement | null;
    (inputRef.current ?? confirmRef.current)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      prev?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const submit = async () => {
    if (busy || (input?.required && !value.trim())) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(value.trim());
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  const Field = input?.multiline ? 'textarea' : 'input';
  return createPortal(
    <div className={s.backdrop} onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <form className={s.dialog} role="alertdialog" aria-modal="true" aria-labelledby={titleId} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <h2 id={titleId} className={s.title}>{title}</h2>
        {body != null && <div className={s.body}>{body}</div>}
        {input && (
          <label className={s.field}>
            <span className="label">{input.label}</span>
            <Field
              ref={inputRef} className={input.multiline ? 'af-textarea' : 'af-input'} value={value} placeholder={input.placeholder}
              onChange={(e) => setValue(e.target.value)} disabled={busy}
            />
          </label>
        )}
        {error && <div className={s.error} role="alert">{error}</div>}
        <div className={s.buttons}>
          <button type="button" className="af-btn af-btn--ghost" onClick={onClose} disabled={busy}>{cancelLabel ?? t('common.actions.cancel')}</button>
          <button ref={confirmRef} type="submit" className={cx('af-btn', danger ? 'af-btn--danger' : 'af-btn--primary')} disabled={busy || (input?.required && !value.trim())}>
            {busy && <Spinner size={12} />}
            {confirmLabel ?? t('common.actions.confirm')}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
