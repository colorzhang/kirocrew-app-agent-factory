import { useMemo, useState, type ReactNode } from 'react';
import { useT } from '../i18n';
import { cx } from '../lib/format';
import s from './CodeBlock.module.css';

export interface CodeBlockProps {
  /** Text to show. Objects are pretty-printed as JSON. */
  code: unknown;
  /** Small label in the header (file path, "bash", "stdout" …). */
  label?: ReactNode;
  /** Collapse to this many lines with a "show more" toggle; 0 = never collapse. Default 12. */
  maxLines?: number;
  /** Start expanded. */
  defaultOpen?: boolean;
  /** Soft-wrap long lines (default) or scroll horizontally. */
  wrap?: boolean;
  /** Copy button (default true). */
  copy?: boolean;
  tone?: 'default' | 'bad' | 'warn';
  className?: string;
}

/** Mono block for commands, tool input / output, SQL, logs, diffs. Collapsible and copyable. */
export function CodeBlock({ code, label, maxLines = 12, defaultOpen = false, wrap = true, copy = true, tone = 'default', className }: CodeBlockProps) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const [copied, setCopied] = useState(false);
  const text = useMemo(() => {
    if (typeof code === 'string') return code;
    if (code == null) return '';
    try { return JSON.stringify(code, null, 2); } catch { return String(code); }
  }, [code]);
  const lines = useMemo(() => text.split('\n'), [text]);
  const collapsible = maxLines > 0 && lines.length > maxLines;
  const shown = collapsible && !open ? lines.slice(0, maxLines).join('\n') : text;

  const doCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch { /* clipboard unavailable (insecure context): ignore */ }
  };

  return (
    <div className={cx(s.block, s[tone], className)}>
      {(label != null || copy) && (
        <div className={s.head}>
          <span className={s.label}>{label}</span>
          {copy && text && <button type="button" className={s.btn} onClick={doCopy}>{t(copied ? 'common.actions.copied' : 'common.actions.copy')}</button>}
        </div>
      )}
      <pre className={cx(s.pre, wrap && s.wrap)}>{shown || ' '}</pre>
      {collapsible && (
        <button type="button" className={s.more} onClick={() => setOpen((o) => !o)}>
          {open ? t('common.actions.collapse') : `${t('common.actions.expand')} · +${lines.length - maxLines}`}
        </button>
      )}
    </div>
  );
}
