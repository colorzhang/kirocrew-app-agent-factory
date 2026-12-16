# Agent Factory 控制室 (web)

React 19 + Vite 7 + TypeScript 5.9. Design contract: `docs/DASHBOARD.md`; API: `docs/API.md`; data shapes: `src/api/types.ts` (do not edit).

## Run

```bash
npm install
npm run dev      # http://127.0.0.1:5180, proxies /api -> http://127.0.0.1:8101 (SSE streams through)
npm run build    # tsc -b && vite build  (strict; noUnusedLocals, noUncheckedIndexedAccess)
npm run preview
```

Dev backend password: `dev`. On `/runs`, **启动模拟运行** (dev mode only) starts a synthetic run; pick 300 / 1000 helpers to check scale.
In the browser console `__af.run()` returns the run state, `__af.dropStream()` kills the SSE connection (the store reconnects and resyncs from a fresh snapshot), `__af.reconnect()` reconnects immediately.

## Folder map

```
src/
  main.tsx, App.tsx        entry; routes: /login, /runs, /r/:runId/<page>, / -> newest run
  api/types.ts             data contract (read-only)
  api/client.ts            `api.*` typed fetch helpers for every endpoint, ApiError, errorMessage()
  store/run.ts             live run state (SSE snapshot/patch/ev), hooks, getRunState(), onEvent()
  store/timeline.ts        /timeline loader + sampleAt(t), useSample()
  store/view.ts            viewT / play / speed / theme / lang / drawer (URL query)
  i18n/index.ts            useT(), registerMessages(), translate(); i18n/common.ts = `common.*`
  theme/tokens.css         design tokens (DASHBOARD.md §1.1)   theme/base.css  reset + .af-btn/.af-input utilities
  theme/colors.ts          themeColors() for canvas/charts, withAlpha(), mixColor(), ACTIVITIES
  lib/format.ts            fmtInt, fmtCompact, fmtUsd, fmtPct, fmtHms, fmtRunTime, fmtTimer, fmtSpan, fmtClock, fmtDateTime, fmtBytes, shortModel, clamp, cx
  lib/launch.ts            launchOf(): where a round is between its instruction and the team being at work (steps, planner, spec MR / gate)
  lib/createStore.ts       tiny external store (createStore, useStore)
  components/              shared components, one file + one CSS module each (no barrel: import by path)
  layout/                  Shell, TopBar, LaunchBand, NavRail, TimelineDock, DrawerHost, Controls (Brand/LangToggle/ThemeToggle), nav.ts (PAGES, runPath)
  pages/<page>/index.tsx   default-exported page, lazy-loaded. login + runs are built; the other eight are placeholders
  drawers/<kind>/index.tsx (create) default-exported drawer content, auto-discovered — see "Drawer"
```

Rules: CSS Modules per component/page; colors only via the CSS variables; pages never import each other; each page keeps its own
`messages.ts` and registers it on import.

## Writing a page

```tsx
// src/pages/swarm/messages.ts
registerMessages('swarm', { zh: { title: '蜂群', berth: { idle: '空闲' } }, en: { title: 'Swarm', berth: { idle: 'Idle' } } });

// src/pages/swarm/index.tsx
import './messages';
const meta = pageMeta('swarm');                       // { num: '02', labelKey, section }
export default function SwarmPage() {
  const t = useT();
  return (
    <Page num={meta.num} title={t(meta.labelKey)}>   {/* 12-column grid */}
      <Card span={8} title={t('swarm.title')} caption={t('swarm.caption')}>…</Card>
      <Card span={4} title="…">…</Card>
    </Page>
  );
}
```

The page is rendered only after the first snapshot has arrived (`ready`), inside the shell's scroll area, under an error boundary.

## i18n — `src/i18n`

| | |
| --- | --- |
| `registerMessages(ns, { zh, en })` | nested objects; keys become `ns.a.b`. Dev build warns about keys missing in one language. |
| `useT()` → `t(key, vars?)` | `{name}` placeholders. Re-renders on language switch. |
| `translate(key, vars?)` | same, outside React (canvas). `translateOr(key, fallback)` / `hasMessage(key)` for server enums. |
| `useLang()` | `'zh' \| 'en'` |

`common.*` has: `nav.*`, `runStatus.*`, `agentStatus.*`, `activity.*`, `activityHint.*`, `mrStatus.*`, `gateStatus.*`, `gateKind.*`,
`blockStatus.*`, `findingStatus.*`, `disputeStatus.*`, `taskStatus.*`, `verdict.*`, `severity.*`, `vmState.*`, `feature.*`, `conn.*`,
`units.*`, `time.*`, `actions.*`, `state.*`, `table.*`.

## Data — `src/store/run.ts`

One run at a time; the shell connects it. Every slice keeps its reference until a patch touches it, so subscribe to the narrowest hook.

| Hook | Returns |
| --- | --- |
| `useRun()` | `Run \| null` (new object every patch: `elapsed_ms`) · `useRunStatus()` · `useRunId()` · `useRunReady()` |
| `useCounters()` / `useCounter(key)` | `Counters` / one number (re-renders only when it changes) |
| `useAgents()` / `useAgent(id)` | `Agent[]` / `Agent \| undefined` |
| `useFeatures()` / `useFeature(id)` | `Feature[]` (checklist order) / one |
| `useTables()` `useLens()` `useMrs()` `useGates()` `useBlocks()` `useFindings()` `useDisputes()` `useCommits()` `useMoments()` | the snapshot slices (mrs/gates/blocks/findings newest first, commits newest first, moments oldest first) |
| `usePassed()` | `[featureId, t][]` in pass order (kept up to date from patches) |
| `useEvents()` | ring of ≤ 2,000 `FactoryEvent`, oldest first, refreshed ≤ 4×/s |
| `useConnection()` | `{ conn: 'idle'\|'connecting'\|'live'\|'reconnecting'\|'error', error }` |
| `useLiveT(intervalMs = 1000)` | live run time in seconds, ticking |
| `useServerNow(active, intervalMs = 1000)` | server-clock "now" in epoch ms, ticking while `active` (wall-clock timers) |
| `useRunStore(selector)` | any other slice; the selector must return a stable reference / primitive |

Non-React: `getRunState()` (whole state incl. `agentById`, `featureById` maps — read it inside canvas loops), `onEvent(cb)` /
`onEvent(type | types[], cb)` → unsubscribe (fires per event, up to ~60/s; do not setState in it), `getLiveT()`, `getElapsedMs()`,
`tsToT(ts)` (epoch ms → run seconds), `serverNow()`, `isRunLive(status)`, `runTimeRate(run)` (1, or `sim_speed`), `reconnectNow()`.

Reconnect: backoff 1 s → 2 s → 5 s; each reconnect starts with a fresh `snapshot` that replaces the state. A 404 stops retrying (`conn = 'error'`), a 401 goes to `/login`.

## Replay — `src/store/timeline.ts`, `src/store/view.ts`

| | |
| --- | --- |
| `useViewT()` | replay cursor in run seconds, `null` = live (committed ≤ 5×/s while playing) · `useIsLive()` |
| `getViewT()` | exact cursor, updated every frame — use in canvas loops |
| `useSample()` | `TimelineSample \| null` at the cursor (`null` when live → use the run store) |
| `sampleAt(t, timeline?)` | `{ t, i0, i1, frac, nearest, series: Record<TimelineSeries, number>` (lerped)`, passedCount` (exact)`, agents, activityCodes, focusRow, features, activityOf(agentId), focusOf(agentId), tables: { names, reads_lead[], reads_helpers[], writes_lead[], writes_helpers[] }` (lerped, cumulative) `}`; memoised per `t` |
| `useTimeline()` / `getTimeline()` | raw `Timeline` · `momentsUntil(t)` · `TIMELINE_SERIES` |
| `setViewT(t \| null)`, `goLive()`, `togglePlay(liveT)`, `setPlaying`, `setSpeed`, `usePlaying()`, `useSpeed()`, `PLAY_SPEEDS` | playback |
| `useTheme()`, `toggleTheme()`, `setTheme()`, `useLang()`, `toggleLang()`, `setLang()` | persisted in localStorage (`af.theme`, `af.language`) |
| `useDrawer()`, `openDrawer(kind, id)`, `closeDrawer()` | drawer state = URL query (`?agent=h03`, `?feature=F001`, `?mr=41`, `?gate=3`, `?block=2`) |

Typical page pattern: `const sample = useSample(); const activity = sample ? sample.activityOf(id) : agent.activity;`

## Drawer — `src/layout/DrawerHost.tsx`

Open with `openDrawer('agent', 'h03')` (or `AgentChip` / `FeatureChip` / `MrChip` / `GateChip`). Supply contents by default-exporting a
component from `src/drawers/<kind>/index.tsx` (`kind` = agent | feature | mr | gate | block) — it is discovered with `import.meta.glob`
and lazy-loaded; or call `registerDrawer(kind, Component)`. Props: `DrawerProps = { id: string; runId: string }`. The host renders the
title bar (kind + id + close), a scroll body, Suspense and an error boundary; Esc closes.

## Components — `src/components/*`

| Import | Props (→ = default) |
| --- | --- |
| `Page` | `num, title, sub, actions, banner, grid → true` — page header + 12-col grid |
| `Card` | `title, num, eyebrow, actions, caption, span, rowSpan, flush, fill, className, bodyClassName` |
| `Stat` | `label, value (number tweens), format, suffix, sub, delta {value, format, goodWhen, label}, size sm\|md\|lg\|xl, tone, align` |
| `NumberTween` | `value, format → fmtInt, duration → 400` |
| `Pill` (`Pill.tsx`) | `tone, dot, pulse, variant outline\|solid\|plain, size`. Chips: `RunStatusPill{status}` `AgentStatusPill` `MrStatusPill` `GateStatusPill` `VerdictPill{verdict}` `SeverityPill{severity}` `BlockStatusPill` `FindingStatusPill` `VmStatePill{state}` `FeatureStatePill{passing}`. Tone tables `RUN_STATUS_TONE` … and `toneVar(tone)` |
| `ActivityDot`, `ActivityLegend` (`Activity.tsx`) | dot: `activity, size → 8, pulse, label`; legend: `activities, counts, bars, layout row\|column`; also `activityVar(a)`, `BUSY_ACTIVITIES` |
| `AgentChip`, `FeatureChip`, `MrChip`, `GateChip` (`Chips.tsx`) | `id, size, inert`; `FeatureChip.showTitle`, `AgentChip.dot`. Click opens the drawer |
| `Tabs` | `tabs [{id,label,badge,disabled}], value, onChange, variant underline\|segmented` |
| `Tooltip`, `FloatingTip` (`Tooltip.tsx`) | `Tooltip{content, placement, delay}` wraps one element; `FloatingTip{x, y, placement}` at viewport coords for canvas hover |
| `DataTable<T>` | `columns [{key, header, render, sortValue, align, width, mono, truncate}], rows, rowKey, onRowClick, selectedKey, initialSort, maxHeight, empty, dense, rowClassName` |
| `EmptyState`, `Spinner` (`EmptyState.tsx`) | `title, hint, icon, action, kind empty\|loading\|error, compact` |
| `ProgressBar`, `RingProgress` (`Progress.tsx`) | bar: `value, max → 1, tone, warnAt, badAt, height, segments, parts [{value,color}]`; ring: `value, max, size → 96, stroke → 8, tone, children` |
| `Sparkline` | `data, width, height → 28, color (ThemeColors key), fill, step, min, max, dot` |
| `TimeAgo`, `Duration` (`Time.tsx`) | `TimeAgo{ts}`; `Duration{seconds \| ms, format clock ("T+hh:mm:ss") \| plain \| span}` |
| `Confirm` | `open, title, body, confirmLabel, cancelLabel, danger, input {label, placeholder, required, multiline}, onConfirm(inputValue) (may be async; errors are shown), onClose` |
| `CodeBlock` | `code (string \| object → JSON), label, maxLines → 12, defaultOpen, wrap, copy, tone` |
| `Markdown` | `children: string, compact` (GFM, no raw HTML) |
| `EChart` | `option, height → 260, notMerge, onEvents, onChart`; themed from CSS variables, re-inits on theme switch; `buildEChartTheme(colors)`. Bundled: line, bar, pie, scatter, grid, tooltip, legend, dataset, markLine/Point/Area, dataZoom, title |
| `CanvasStage`, `useCanvasStage` | `draw(frame), mode always\|demand, autoClear → true, height, stageRef` + any canvas attribute/handler. `frame = { ctx (pre-scaled: draw in CSS px), width, height, dpr, now, dt, colors, reducedMotion, resized, themeChanged }`. Pauses off-screen |
| `Popover`, `MenuItem`, `MenuSeparator` (`Popover.tsx`) | dropdown menus |
| `Icon` | `name, size → 16` |

Global classes from `base.css`: `.af-btn` (`--primary`, `--danger`, `--ghost`, `--sm`), `.af-input`, `.af-select`, `.af-textarea`, `.label`
(11px mono caps), `.mono`, `.num`, `.muted`, `.secondary`, `.truncate`; keyframes `af-pulse` (1.6 s breathing), `af-blink`, `af-spin`.

Canvas colors: `themeColors()` → `{ bg, surface, line, ink, muted, accent, accent2, ok, warn, bad, violet, blue, pink, dbWrite, dbRead, act: Record<Activity, string>, sans, serif, mono, v(name) }`; the object is rebuilt after a theme switch (`frame.themeChanged`).
