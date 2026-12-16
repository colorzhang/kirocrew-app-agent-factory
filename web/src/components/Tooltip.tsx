import { cloneElement, useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import s from './Tooltip.module.css';

export interface FloatingTipProps {
  /** Viewport coordinates of the anchor point (e.g. the mouse over a canvas). null hides the tip. */
  x: number | null;
  y: number | null;
  /** Preferred side of the anchor. The tip flips / shifts to stay inside the viewport. */
  placement?: 'top' | 'bottom';
  children?: ReactNode;
}

/** A tooltip at explicit viewport coordinates — use it for canvas hover (track the hit in state, render this). */
export function FloatingTip({ x, y, placement = 'top', children }: FloatingTipProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<CSSProperties>({ left: -9999, top: -9999 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || x == null || y == null) return;
    const { width, height } = el.getBoundingClientRect();
    const gap = 10;
    let top = placement === 'top' ? y - height - gap : y + gap;
    if (top < 4) top = y + gap;
    if (top + height > innerHeight - 4) top = Math.max(4, y - height - gap);
    const left = Math.min(Math.max(4, x - width / 2), innerWidth - width - 4);
    setPos({ left, top });
  }, [x, y, placement, children]);
  if (x == null || y == null || children == null || children === false) return null;
  return createPortal(<div ref={ref} className={s.tip} style={pos} role="tooltip">{children}</div>, document.body);
}

export interface TooltipProps {
  /** Tip content; null / undefined disables the tooltip. */
  content: ReactNode;
  placement?: 'top' | 'bottom';
  /** ms before showing, default 250 */
  delay?: number;
  /** A single element that accepts mouse / focus handlers. */
  children: ReactElement<Record<string, unknown>>;
}

/** Hover / focus tooltip around one element. */
export function Tooltip({ content, placement = 'top', delay = 250, children }: TooltipProps) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const show = useCallback((el: Element) => {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const r = el.getBoundingClientRect();
      setAt({ x: r.left + r.width / 2, y: placement === 'top' ? r.top : r.bottom });
    }, delay);
  }, [delay, placement]);
  const hide = useCallback(() => {
    clearTimeout(timer.current);
    setAt(null);
  }, []);
  if (content == null || content === false || content === '') return children;
  const call = (name: string, e: unknown) => {
    const fn = children.props[name];
    if (typeof fn === 'function') (fn as (ev: unknown) => void)(e);
  };
  return (
    <>
      {cloneElement(children, {
        onMouseEnter: (e: React.MouseEvent) => { show(e.currentTarget); call('onMouseEnter', e); },
        onMouseLeave: (e: React.MouseEvent) => { hide(); call('onMouseLeave', e); },
        onFocus: (e: React.FocusEvent) => { show(e.currentTarget); call('onFocus', e); },
        onBlur: (e: React.FocusEvent) => { hide(); call('onBlur', e); },
      })}
      {at && <FloatingTip x={at.x} y={at.y} placement={placement}>{content}</FloatingTip>}
    </>
  );
}
