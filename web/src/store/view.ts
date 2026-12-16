// View state shared by the whole dashboard: replay cursor, playback, theme, language and the drawer.
// Theme and language persist in localStorage (index.html applies them before first paint with the same keys).
import { createStore, useStore } from '../lib/createStore';

export type Theme = 'dark' | 'light';
export type Lang = 'zh' | 'en';
export type DrawerKind = 'agent' | 'feature' | 'mr' | 'gate' | 'block';
export interface DrawerState { kind: DrawerKind; id: string }
export const DRAWER_KINDS: readonly DrawerKind[] = ['agent', 'feature', 'mr', 'gate', 'block'];
export const PLAY_SPEEDS = [1, 2, 4, 8, 16] as const;
export type PlaySpeed = (typeof PLAY_SPEEDS)[number];

export interface ViewState {
  /** Replay cursor in run-time seconds; null = live. Committed a few times a second during playback (see getViewT). */
  viewT: number | null;
  /** In replay: whether the cursor is advancing. Live mode is always "playing". */
  playing: boolean;
  /** Timeline steps (normally 60 s of run time) per wall-clock second. */
  speed: PlaySpeed;
  theme: Theme;
  lang: Lang;
  /** Mirrors the URL query (?agent=h03 …). Set through openDrawer / closeDrawer, never directly. */
  drawer: DrawerState | null;
}

const THEME_KEY = 'af.theme';
// What the person chose with the 中 / EN switch; nothing stored reads as Chinese. Not `af.lang`: the Kiro Crew entry
// used to write Kiro Crew's language there on every visit, and what it left behind was nobody's choice.
const LANG_KEY = 'af.language';

function readLs(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeLs(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* private mode: keep in memory only */ }
}

export function parseDrawer(search: string): DrawerState | null {
  const q = new URLSearchParams(search);
  for (const kind of DRAWER_KINDS) {
    const id = q.get(kind);
    if (id) return { kind, id };
  }
  return null;
}

/** The query string (with leading "?" or empty) for `search` with the drawer replaced by `drawer`. */
export function drawerSearch(search: string, drawer: DrawerState | null): string {
  const q = new URLSearchParams(search);
  for (const kind of DRAWER_KINDS) q.delete(kind);
  if (drawer) q.set(drawer.kind, drawer.id);
  const s = q.toString();
  return s ? `?${s}` : '';
}

export const viewStore = createStore<ViewState>({
  viewT: null,
  playing: true,
  speed: 1,
  theme: readLs(THEME_KEY) === 'light' ? 'light' : 'dark',
  lang: readLs(LANG_KEY) === 'en' ? 'en' : 'zh',
  drawer: typeof location === 'undefined' ? null : parseDrawer(location.search),
});

// ---------------------------------------------------------------- theme / language

function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
}
function applyLang(lang: Lang) {
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
}
applyTheme(viewStore.get().theme);
applyLang(viewStore.get().lang);

export function setTheme(theme: Theme) {
  writeLs(THEME_KEY, theme);
  applyTheme(theme);
  viewStore.set({ theme });
}
export function toggleTheme() {
  setTheme(viewStore.get().theme === 'dark' ? 'light' : 'dark');
}
export function setLang(lang: Lang) {
  writeLs(LANG_KEY, lang);
  applyLang(lang);
  viewStore.set({ lang });
}
export function toggleLang() {
  setLang(viewStore.get().lang === 'zh' ? 'en' : 'zh');
}

// ---------------------------------------------------------------- replay cursor

let preciseViewT: number | null = null;
let lastCommit = 0;
const COMMIT_MS = 200;

/** Exact replay cursor for canvas loops (updated every animation frame while playing). null = live. */
export function getViewT(): number | null {
  return preciseViewT;
}
export function getViewState(): ViewState {
  return viewStore.get();
}

/** Jump the cursor. `null` returns to live. Scrubbing keeps the current play/pause state. */
export function setViewT(t: number | null) {
  preciseViewT = t == null ? null : Math.max(0, t);
  lastCommit = performance.now();
  viewStore.set(t == null ? { viewT: null, playing: true } : { viewT: preciseViewT });
}
export function goLive() {
  setViewT(null);
}
export function setPlaying(playing: boolean) {
  viewStore.set({ playing });
}
export function setSpeed(speed: PlaySpeed) {
  viewStore.set({ speed });
}

/**
 * Play / pause button. Live -> freeze at `liveT` (enter replay, paused). Replay paused -> play. Replay playing -> pause.
 */
export function togglePlay(liveT: number) {
  const s = viewStore.get();
  if (s.viewT == null) {
    setViewT(liveT);
    viewStore.set({ playing: false });
  } else {
    viewStore.set({ playing: !s.playing });
  }
}

/**
 * Advance the cursor by `dtSec` of wall time (called once per frame by the TimelineDock). Reaching `liveT` (the
 * live edge, or the end of a finished run) switches back to live. React subscribers are notified at most every 200 ms; canvases read getViewT() each frame.
 */
export function advancePlayback(dtSec: number, stepS: number, liveT: number) {
  const s = viewStore.get();
  if (preciseViewT == null || !s.playing) return;
  const next = preciseViewT + dtSec * s.speed * stepS;
  if (next >= liveT) { goLive(); return; }
  preciseViewT = next;
  const now = performance.now();
  if (now - lastCommit >= COMMIT_MS) {
    lastCommit = now;
    viewStore.set({ viewT: next });
  }
}

// ---------------------------------------------------------------- drawer (URL is the source of truth)

type DrawerNavigator = (search: string, replace: boolean) => void;
let drawerNavigator: DrawerNavigator = (search, replace) => {
  const url = `${location.pathname}${search}${location.hash}`;
  if (replace) history.replaceState(history.state, '', url); else history.pushState(history.state, '', url);
  syncDrawerFromUrl(search);
};

/** App wires the router in here so drawer changes go through react-router navigation. */
export function bindDrawerNavigator(fn: DrawerNavigator) {
  drawerNavigator = fn;
}

/** Called by the shell on every location change. */
export function syncDrawerFromUrl(search: string) {
  const next = parseDrawer(search);
  const cur = viewStore.get().drawer;
  if (cur?.kind === next?.kind && cur?.id === next?.id) return;
  viewStore.set({ drawer: next });
}

/** Open the right-hand drawer. Safe to call from anywhere (canvas click handlers included). */
export function openDrawer(kind: DrawerKind, id: string | number) {
  const cur = viewStore.get().drawer;
  // Drawer -> drawer navigation replaces the history entry so Back closes the drawer instead of walking through it.
  drawerNavigator(drawerSearch(location.search, { kind, id: String(id) }), cur != null);
}
export function closeDrawer() {
  if (viewStore.get().drawer == null) return;
  drawerNavigator(drawerSearch(location.search, null), false);
}

// ---------------------------------------------------------------- hooks

export const useViewT = () => useStore(viewStore, (s) => s.viewT);
export const useIsLive = () => useStore(viewStore, (s) => s.viewT == null);
export const usePlaying = () => useStore(viewStore, (s) => s.playing);
export const useSpeed = () => useStore(viewStore, (s) => s.speed);
export const useTheme = () => useStore(viewStore, (s) => s.theme);
export const useLang = () => useStore(viewStore, (s) => s.lang);
export const useDrawer = () => useStore(viewStore, (s) => s.drawer);
