import { useCallback, useEffect, useRef, useState } from 'react'
import {
  activeLocale, appWebOriginStatus, useAppApi, useAppInfo, useChatLauncher, useTheme,
  type AppWebOriginReason,
} from '@kirocrew/app-sdk'
import { Badge, Btn, Card, CardTitle, PageHeader } from '@kirocrew/app-sdk/ui'

/**
 * The Agent Factory's control room ("big screen") as this app's page.
 *
 * The dashboard is the single-page app the app's backend (the factory's control plane) serves. It runs in an iframe on
 * the app's web origin (backend.webOrigin in app.json: http://agent-factory.apps.localhost:<dashboard port>), where
 * its event streams and routing work as they do anywhere else. It signs in with a one-time ticket this page fetches
 * through the gateway's API proxy, which only the dashboard owner gets (factory/kirocrew/routes.py).
 */

/** Declared in agents/operator.json; registered when the app is enabled. */
const OPERATOR = 'agent-factory-operator'
/** Posted by the framed dashboard when it has no session (its login page, an expired entry link). */
const SIGN_IN = 'agent-factory:signin'
/** Posted by the framed dashboard to have one of the agents' sessions opened in Kiro Crew's chat. */
const OPEN_SESSION = 'agent-factory:open-session'
/** What a session key is made of. An app's own sessions are keyed `<app>-<id>`. */
const SESSION_KEY = /^[A-Za-z0-9._-]{1,200}$/
const POLL_MS = 3000
const ENTRY_WINDOW_MS = 30_000
const ENTRIES_PER_WINDOW = 3
/** The width a narrower panel lays the dashboard out at, scaled down to fit: the widest of its compact layout
 *  (web/src/layout/TopBar.module.css, max-width: 1360px), where the English top bar of a simulated run still fits — at
 *  the dashboard's 1280 minimum it does not. */
const DESIGN_WIDTH = 1360

interface SetupStep { text: string; command?: string }
interface Status {
  ready: boolean
  mode: 'demo' | 'factory'
  simulations?: boolean
  problem?: string
  steps?: SetupStep[]
  config_file?: string
}
interface RunSummary {
  id: string; name: string; kind: string; status: string; features_passed: number; features_total: number; cost_usd: number
}

const TEXT = {
  en: {
    subtitle: { demo: 'Demo mode: simulated runs only', factory: 'Factory mode: real runs on AWS' },
    operator: 'Ask the operator', operatorDraft: 'What is the Agent Factory doing right now?', newTab: 'Open in a tab',
    starting: 'Starting the control plane…',
    startingHint: 'Its first start installs the Python packages it needs, which takes a minute or two.',
    setup: 'Set up the control plane',
    setupHint: (file: string) => `Config: ${file}. This page checks again every few seconds and opens the control room once everything is in place.`,
    frameError: 'The control room did not open', retry: 'Try again', loop: 'The control room keeps asking to sign in again.',
    remote: 'The control room opens on this machine only',
    remoteHint: (reason: AppWebOriginReason) => reason === 'remote-front-door'
      ? 'This dashboard came through a tunnel, a relay or a published address, which has no app origin to frame. Open Kiro Crew on its own machine (http://localhost) to see the control room here.'
      : 'This dashboard address cannot frame app pages (IPv6 loopback, or an app name that is not a host name). Open Kiro Crew at http://localhost instead.',
    runs: 'Runs',
  },
  zh: {
    subtitle: { demo: '演示模式：只有模拟运行', factory: '工厂模式：在 AWS 上真实运行' },
    operator: '问 Operator', operatorDraft: 'Agent Factory 现在在做什么？', newTab: '在新标签页打开',
    starting: '控制面启动中…', startingHint: '第一次启动要先装好它的 Python 依赖，大约一两分钟。',
    setup: '配置控制面',
    setupHint: (file: string) => `配置文件：${file}。本页每隔几秒重新检查一次，一切就绪后自动打开控制室。`,
    frameError: '控制室没能打开', retry: '重试', loop: '控制室反复要求重新登录。',
    remote: '控制室只能在本机打开',
    remoteHint: (reason: AppWebOriginReason) => reason === 'remote-front-door'
      ? '这个 Dashboard 是经隧道、中继或公开地址打开的，没有可以内嵌 app 页面的本机来源。请在运行 Kiro Crew 的这台机器上用 http://localhost 打开，就能在这里看到控制室。'
      : '这个 Dashboard 地址无法内嵌 app 页面（IPv6 回环地址，或 app 名不是合法主机名）。请改用 http://localhost 打开 Kiro Crew。',
    runs: '运行',
  },
}

/** What to show for anything an AppApi call or a fetch threw: the server's `detail` (or `error`) when it sent one. */
function errorText(e: unknown): string {
  if (e && typeof e === 'object' && 'status' in e && 'body' in e && typeof e.status === 'number' && typeof e.body === 'string') {
    const status = e.status
    const body = e.body
    try {
      const j: unknown = JSON.parse(body)
      if (j && typeof j === 'object') {
        const detail = 'detail' in j ? j.detail : 'error' in j ? j.error : undefined
        if (typeof detail === 'string') return `${status}: ${detail}`
      }
    } catch { /* not JSON */ }
    return body ? `${status}: ${body.slice(0, 300)}` : `HTTP ${status}`
  }
  return e instanceof Error ? e.message : String(e)
}

export default function AgentFactory() {
  const api = useAppApi()
  const info = useAppInfo()
  const theme = useTheme()
  const { openChat } = useChatLauncher()
  const lang = activeLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const t = TEXT[lang]
  const base = `/apps/${info.name}/api`
  const web = appWebOriginStatus(info.name)

  const [status, setStatus] = useState<Status | null>(null)
  const [unreachable, setUnreachable] = useState<string | null>(null)
  const [src, setSrc] = useState<string | null>(null)
  const [frameError, setFrameError] = useState<string | null>(null)
  const [runs, setRuns] = useState<RunSummary[] | null>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const entries = useRef<number[]>([])
  const themeMode = useRef(theme.mode)
  themeMode.current = theme.mode

  // The panel's size: one narrower than the dashboard's layout shows all of it, scaled to fit, instead of a part of it.
  const [panel, setPanel] = useState({ width: 0, height: 0 })
  const watch = useRef<ResizeObserver | null>(null)
  const measure = useCallback((el: HTMLDivElement | null) => {
    watch.current?.disconnect()
    watch.current = null
    if (!el) return
    watch.current = new ResizeObserver(([entry]) => {
      setPanel({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    watch.current.observe(el)
  }, [])
  const scale = panel.width > 0 && panel.width < DESIGN_WIDTH ? panel.width / DESIGN_WIDTH : 1

  // The control plane's state, polled until it is up and configured: a first start installs packages, and the setup
  // page waits until the config is complete and the database file is free.
  useEffect(() => {
    let alive = true
    let timer: number | undefined
    const poll = async () => {
      try {
        const s = await api.get<Status>(`${base}/kirocrew/status`)
        if (!alive) return
        setStatus(s)
        setUnreachable(null)
        if (s.ready) return
      } catch (e) {
        if (!alive) return
        setUnreachable(errorText(e))
      }
      timer = window.setTimeout(poll, POLL_MS)
    }
    void poll()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [api, base])

  const entryUrl = useCallback(async (next: string) => {
    const { ticket } = await api.post<{ ticket: string }>(`${base}/kirocrew/ticket`, {})
    return `${web.origin}/kirocrew/enter?${new URLSearchParams({ ticket, next, theme: themeMode.current })}`
  }, [api, base, web.origin])

  // Into the frame with a fresh ticket. Bounded, so a dashboard that cannot keep its session does not loop.
  const enter = useCallback(async (next: string) => {
    if (!web.origin) return
    const now = Date.now()
    entries.current = entries.current.filter((at) => now - at < ENTRY_WINDOW_MS)
    if (entries.current.length >= ENTRIES_PER_WINDOW) {
      setFrameError(t.loop)
      return
    }
    entries.current.push(now)
    try {
      await fetch(new URL('/api/health', web.origin), { mode: 'no-cors', cache: 'no-store' })   // the origin answers
      const url = await entryUrl(next)
      setFrameError(null)
      setSrc(url)
    } catch (e) {
      setFrameError(errorText(e))
    }
  }, [entryUrl, web.origin, t.loop])

  const ready = status?.ready === true
  const enterRef = useRef(enter)
  enterRef.current = enter
  useEffect(() => {
    if (ready && web.origin) void enterRef.current('/')
  }, [ready, web.origin])

  // The framed dashboard asks for a new session when it has none, and for an agent's session to be opened in Kiro
  // Crew's chat (which navigates away from this page). Only this app's own sessions: their keys are `<app>-<id>`.
  const openChatRef = useRef(openChat)
  openChatRef.current = openChat
  useEffect(() => {
    if (!web.origin) return
    const origin = new URL(web.origin).origin
    const own = `${info.name}-`
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== origin || e.source !== frame.current?.contentWindow) return
      const data: unknown = e.data
      if (!data || typeof data !== 'object' || !('type' in data)) return
      if (data.type === SIGN_IN) {
        const next = 'next' in data && typeof data.next === 'string' && data.next.startsWith('/') ? data.next : '/'
        void enterRef.current(next)
      } else if (data.type === OPEN_SESSION && 'key' in data && typeof data.key === 'string'
                 && data.key.startsWith(own) && SESSION_KEY.test(data.key)) {
        openChatRef.current({ slotKey: data.key })
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [web.origin, info.name])

  // No app origin here (a remote front door): the runs, through the API proxy.
  useEffect(() => {
    if (!ready || web.origin) return
    api.get<RunSummary[]>(`${base}/runs`).then(setRuns, (e) => setFrameError(errorText(e)))
  }, [ready, web.origin, api, base])

  const openTab = async () => {
    const tab = window.open('about:blank', '_blank')   // inside the click, so it is not a blocked popup
    if (tab) tab.opener = null
    try {
      const url = await entryUrl('/')
      if (tab) tab.location.href = url
      else window.open(url, '_blank', 'noopener')
    } catch (e) {
      tab?.close()
      setFrameError(errorText(e))
    }
  }

  const header = (
    <PageHeader
      title="Agent Factory"
      subtitle={ready && status ? t.subtitle[status.mode] : undefined}
      actions={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {ready && status && <Badge variant={status.mode === 'factory' ? 'aim' : 'muted'}>{status.mode}</Badge>}
          <Btn onClick={() => openChat({ agent: OPERATOR, message: t.operatorDraft, autoSend: false })}>{t.operator}</Btn>
          {ready && web.origin && <Btn onClick={() => void openTab()}>{t.newTab}</Btn>}
        </div>
      }
    />
  )
  const body = { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' as const, gap: 12, padding: '0 24px 24px' }
  const pre = { margin: '6px 0 0', padding: '8px 10px', borderRadius: 6, background: 'rgba(127,127,127,.14)',
                whiteSpace: 'pre-wrap' as const, wordBreak: 'break-all' as const, fontSize: 12 }

  if (!status || !status.ready) {
    return (
      <>
        {header}
        <div style={body}>
          {!status ? (
            <Card>
              <CardTitle>{t.starting}</CardTitle>
              <p className="text-sm text-muted">{t.startingHint}</p>
              {unreachable && <p className="text-sm text-muted">{unreachable}</p>}
            </Card>
          ) : (
            <Card>
              <CardTitle>{t.setup}</CardTitle>
              <p className="text-sm">{status.problem}</p>
              <ol style={{ margin: '8px 0', paddingLeft: 20 }}>
                {(status.steps ?? []).map((s, i) => (
                  <li key={i} className="text-sm" style={{ marginTop: 6 }}>
                    {s.text}
                    {s.command && <pre style={pre}>{s.command}</pre>}
                  </li>
                ))}
              </ol>
              {status.config_file && <p className="text-sm text-muted">{t.setupHint(status.config_file)}</p>}
            </Card>
          )}
        </div>
      </>
    )
  }

  if (!web.origin) {
    return (
      <>
        {header}
        <div style={body}>
          <Card>
            <CardTitle>{t.remote}</CardTitle>
            <p className="text-sm text-muted">{t.remoteHint(web.reason)}</p>
          </Card>
          {runs && runs.length > 0 && (
            <Card>
              <CardTitle>{t.runs}</CardTitle>
              <table className="text-sm" style={{ width: '100%', borderCollapse: 'collapse', marginTop: 8 }}>
                <tbody>
                  {runs.slice(0, 20).map((r) => (
                    <tr key={r.id}>
                      <td style={{ padding: '4px 8px 4px 0' }}>{r.name}{r.kind === 'simulation' ? ' (sim)' : ''}</td>
                      <td style={{ padding: '4px 8px' }}>{r.status}</td>
                      <td style={{ padding: '4px 8px' }}>{r.features_passed}/{r.features_total}</td>
                      <td style={{ padding: '4px 0 4px 8px', textAlign: 'right' }}>${r.cost_usd.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}
          {frameError && <p className="text-sm text-muted">{frameError}</p>}
        </div>
      </>
    )
  }

  return (
    <>
      {header}
      <div style={body}>
        {frameError && (
          <Card>
            <CardTitle>{t.frameError}</CardTitle>
            <p className="text-sm text-muted">{frameError}</p>
            <Btn onClick={() => { entries.current = []; void enter('/') }}>{t.retry}</Btn>
          </Card>
        )}
        {src && (
          <div
            ref={measure}
            style={{ flex: 1, minHeight: 0, position: 'relative', overflow: 'hidden',
                     border: '1px solid rgba(127,127,127,.25)', borderRadius: 10 }}
          >
            <iframe
              ref={frame}
              src={src}
              title="Agent Factory"
              allow="clipboard-write"
              style={{ position: 'absolute', top: 0, left: 0, border: 0,
                       ...(scale < 1
                         ? { width: DESIGN_WIDTH, height: panel.height / scale, transform: `scale(${scale})`,
                             transformOrigin: '0 0' }
                         : { width: '100%', height: '100%' }) }}
            />
          </div>
        )}
      </div>
    </>
  )
}
