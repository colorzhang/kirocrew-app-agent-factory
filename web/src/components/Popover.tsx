import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cx } from '../lib/format';
import s from './Popover.module.css';

export interface PopoverProps {
  /** The trigger button's content and props. */
  trigger: ReactNode;
  triggerClassName?: string;
  triggerTitle?: string;
  'aria-label'?: string;
  align?: 'left' | 'right';
  /** Panel content; receives `close` so menu items can dismiss the panel. */
  children: (close: () => void) => ReactNode;
  /** Called when the panel opens (lazy-load its data). */
  onOpen?: () => void;
  panelClassName?: string;
  disabled?: boolean;
}

/** Button + anchored dropdown panel. Closes on outside click, Esc, and when `close()` is called. */
export function Popover({ trigger, triggerClassName, triggerTitle, align = 'left', children, onOpen, panelClassName, disabled, ...aria }: PopoverProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);
  return (
    <div ref={root} className={s.root}>
      <button
        type="button" className={triggerClassName} title={triggerTitle} aria-label={aria['aria-label']} aria-haspopup="menu" aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((o) => { if (!o) onOpen?.(); return !o; })}
      >
        {trigger}
      </button>
      {open && <div className={cx(s.panel, align === 'right' && s.right, panelClassName)} role="menu">{children(() => setOpen(false))}</div>}
    </div>
  );
}

export interface MenuItemProps {
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  /** Muted text on the right (shortcut, state). */
  hint?: ReactNode;
  children: ReactNode;
}

export function MenuItem({ onClick, danger, disabled, icon, hint, children }: MenuItemProps) {
  return (
    <button type="button" role="menuitem" className={cx(s.item, danger && s.danger)} onClick={onClick} disabled={disabled}>
      {icon != null && <span className={s.icon}>{icon}</span>}
      <span className={s.itemLabel}>{children}</span>
      {hint != null && <span className={s.hint}>{hint}</span>}
    </button>
  );
}

export function MenuSeparator() {
  return <hr className={s.sep} />;
}
