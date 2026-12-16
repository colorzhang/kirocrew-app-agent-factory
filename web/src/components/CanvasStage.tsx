import { useEffect, useImperativeHandle, useRef, type CanvasHTMLAttributes, type CSSProperties, type Ref, type RefObject } from 'react';
import { themeColors, type ThemeColors } from '../theme/colors';

export interface StageFrame {
  ctx: CanvasRenderingContext2D;
  /** Canvas size in CSS pixels. The context is already scaled by `dpr`: draw in CSS pixels. */
  width: number;
  height: number;
  dpr: number;
  /** performance.now() of this frame and ms since the previous one (capped at 100 ms after a pause). */
  now: number;
  dt: number;
  /** Resolved CSS-variable colors for the current theme. */
  colors: ThemeColors;
  /** prefers-reduced-motion: skip particles, pulses and position tweens. */
  reducedMotion: boolean;
  /** True on the first frame and on the first frame after a resize / theme change (rebuild cached layout then). */
  resized: boolean;
  themeChanged: boolean;
}

export interface StageOptions {
  /**
   * 'always' (default): draw every animation frame while the canvas is on screen and the tab is visible.
   * 'demand': draw only after a resize, a theme change, or invalidate().
   */
  mode?: 'always' | 'demand';
  /** Clear the canvas before each draw (default true). */
  autoClear?: boolean;
}

export interface CanvasStageHandle {
  canvas: HTMLCanvasElement | null;
  /** Request one redraw ('demand' mode). */
  invalidate(): void;
  /** Current colors — same object the frame receives; refreshed on theme change. */
  colors(): ThemeColors;
}

/**
 * Canvas plumbing shared by every canvas view: devicePixelRatio scaling, ResizeObserver, a requestAnimationFrame
 * loop that pauses off-screen, reduced-motion detection and theme-aware colors. `draw` is always the latest
 * closure (kept in a ref), and should read data from getRunState() / sampleAt() rather than React state.
 */
export function useCanvasStage(draw: (frame: StageFrame) => void, options: StageOptions = {}): { ref: RefObject<HTMLCanvasElement | null>; invalidate: () => void; colors: () => ThemeColors } {
  const ref = useRef<HTMLCanvasElement>(null);
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const invalidateRef = useRef<() => void>(() => {});
  const { mode = 'always', autoClear = true } = options;

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = 0, height = 0, dpr = 1;
    let raf = 0;
    let last = 0;
    let visible = true;
    let dirty = true;
    let resized = true;
    let themeChanged = true;
    let disposed = false;
    const motion = matchMedia('(prefers-reduced-motion: reduce)');

    const measure = () => {
      const w = canvas.clientWidth, h = canvas.clientHeight;
      const d = Math.min(window.devicePixelRatio || 1, 3);
      if (w === width && h === height && d === dpr) return;
      width = w; height = h; dpr = d;
      canvas.width = Math.max(1, Math.round(w * d));
      canvas.height = Math.max(1, Math.round(h * d));
      resized = true;
      request();
    };

    const frame = (now: number) => {
      raf = 0;
      if (disposed) return;
      if (width > 0 && height > 0 && (mode === 'always' || dirty)) {
        const dt = last ? Math.min(100, now - last) : 16;
        last = now;
        dirty = false;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        if (autoClear) ctx.clearRect(0, 0, width, height);
        const f: StageFrame = { ctx, width, height, dpr, now, dt, colors: themeColors(), reducedMotion: motion.matches, resized, themeChanged };
        resized = false;
        themeChanged = false;
        drawRef.current(f);
      }
      if (mode === 'always' && visible) raf = requestAnimationFrame(frame);
    };
    const request = () => {
      dirty = true;
      if (!raf && !disposed && (visible || mode === 'demand')) raf = requestAnimationFrame(frame);
    };
    invalidateRef.current = request;

    const ro = new ResizeObserver(measure);
    ro.observe(canvas);
    const io = new IntersectionObserver((entries) => {
      visible = entries[entries.length - 1]?.isIntersecting ?? true;
      if (visible) { last = 0; request(); }
    });
    io.observe(canvas);
    // Theme switches flip data-theme on <html>; DPR changes when the window moves between screens.
    const mo = new MutationObserver(() => { themeChanged = true; request(); });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const onMotion = () => request();
    motion.addEventListener('change', onMotion);
    window.addEventListener('resize', measure);

    measure();
    request();
    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      mo.disconnect();
      motion.removeEventListener('change', onMotion);
      window.removeEventListener('resize', measure);
      invalidateRef.current = () => {};
    };
  }, [mode, autoClear]);

  return { ref, invalidate: () => invalidateRef.current(), colors: themeColors };
}

export interface CanvasStageProps extends StageOptions, Omit<CanvasHTMLAttributes<HTMLCanvasElement>, 'height' | 'width' | 'ref'> {
  draw: (frame: StageFrame) => void;
  /** CSS height (the width always fills the parent). Default '100%'. */
  height?: number | string;
  stageRef?: Ref<CanvasStageHandle>;
  style?: CSSProperties;
}

/**
 * <CanvasStage draw={(f) => …} height={460} onPointerMove={…} onClick={…} />
 * Pointer handlers and other canvas attributes pass through. For hit-testing use e.nativeEvent.offsetX / offsetY
 * (CSS pixels — the same space `draw` uses).
 */
export function CanvasStage({ draw, mode, autoClear, height = '100%', stageRef, style, ...rest }: CanvasStageProps) {
  const { ref, invalidate, colors } = useCanvasStage(draw, { mode, autoClear });
  useImperativeHandle(stageRef, () => ({ get canvas() { return ref.current; }, invalidate, colors }), [ref, invalidate, colors]);
  return <canvas ref={ref} style={{ display: 'block', width: '100%', height, ...style }} {...rest} />;
}
