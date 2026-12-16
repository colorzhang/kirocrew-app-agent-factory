// Typed fetch helpers for every endpoint in docs/API.md. Cookies are always sent; a 401 on any non-auth call
// goes to /login; errors surface the server's `{detail}` as ApiError.message.
import type {
  Feature, FactoryEvent, Gate, MergeRequest, RunConfig, RunSummary, Snapshot, SystemStatus, Timeline, TranscriptItem,
  EventType,
} from './types';

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(detail);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** Message suitable for showing to the user from anything thrown by these helpers. */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

type UnauthorizedHandler = (next: string) => void;
let onUnauthorized: UnauthorizedHandler = (next) => {
  location.assign(`/login?next=${encodeURIComponent(next)}`);
};
/** App installs a router-based handler; the default does a full page navigation. */
export function setUnauthorizedHandler(fn: UnauthorizedHandler) {
  onUnauthorized = fn;
}
/** Send the user to the login page, remembering where they were. No-op when already there. */
export function redirectToLogin() {
  if (location.pathname === '/login') return;
  onUnauthorized(`${location.pathname}${location.search}`);
}

interface RequestOpts {
  method?: 'GET' | 'POST';
  body?: unknown;
  query?: Record<string, string | number | boolean | null | undefined>;
  signal?: AbortSignal;
  /** Auth endpoints handle 401 themselves (wrong password). */
  noAuthRedirect?: boolean;
}

export async function request<T>(path: string, opts: RequestOpts = {}): Promise<T> {
  let url = path;
  if (opts.query) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query)) if (v != null && v !== '') q.set(k, String(v));
    const s = q.toString();
    if (s) url += `?${s}`;
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? 'GET',
      credentials: 'include',
      headers: opts.body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    throw new ApiError(0, 'network error: the control plane is unreachable');
  }
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const j: unknown = await res.json();
      if (j && typeof j === 'object' && 'detail' in j) {
        const d = (j as { detail: unknown }).detail;
        detail = typeof d === 'string' ? d : JSON.stringify(d);
      }
    } catch { /* not JSON: keep the status line */ }
    if (res.status === 401 && !opts.noAuthRedirect) redirectToLogin();
    throw new ApiError(res.status, detail);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const run = (id: string) => `/api/runs/${encodeURIComponent(id)}`;
const post = <T>(path: string, body?: unknown) => request<T>(path, { method: 'POST', body: body ?? {} });

// ---- response shapes that are described in API.md but not named in types.ts

/** `edge`: 'kirocrew' when the dashboard is opened from Kiro Crew, which signs the person in (no password, no sign-out). */
export interface AuthMe { authenticated: boolean; dev: boolean; edge: 'cloudfront' | 'kirocrew' }
export interface TranscriptPage { items: TranscriptItem[]; next: string | null }
export interface TableRows { columns: string[]; rows: unknown[][]; total: number }
export interface SpecDoc { spec_md: string | null; factory_yaml: string | null; version: number; commit: string | null }  // null until the spec lands
export interface FeatureDetail {
  feature: Feature;
  tests: { path: string; source: string | null }[];
  history: { gate: number; ts: number; passing: boolean }[];
  mrs: MergeRequest[];
}
export interface GateDetail extends Gate { results: Record<string, boolean> | null; log: string | null }
export interface MrDetail {
  mr: MergeRequest;
  body: string | null;
  diffstat: { path: string; insertions: number; deletions: number }[];
  commits: { sha: string; title: string; ts: number }[];
}
export interface GitInfo {
  main: string | null;
  path: string | null;                     // the repository on the control plane's host (a bare mirror); a simulation has none
  branches: { name: string; agent: string | null; head: string; ahead: number; behind: number; updated_at: number | null }[];
  graph: { sha: string; parents: string[]; ts: number; author: string | null; title: string; refs: string[] }[];
}
/** Where a run's repository is kept: on the control plane's host only, or in a GitHub repository (owner/name, or its address) as well. */
export type RepoStorageBody = { storage: 'local' } | { storage: 'github'; repo: string };
export interface NewRunBody { name: string; brief: string; config?: DeepPartial<RunConfig> }
/** The next round of a finished run. Budget and hours are this round's allowance, on top of what is already spent. */
export interface IterateBody {
  brief: string;
  budget_usd?: number;
  max_hours?: number;
  team_size?: number;
  feature_target?: number;                 // upper bound on the features the planner may add
  auto_approve_spec?: boolean;
}
export interface SimBody { name?: string; helpers?: number; speed?: number; hours?: number; rounds?: number }
export type BlockDecision = 'approved' | 'denied' | 'removed';
export type FindingStatus = 'ack' | 'dismissed' | 'open';
type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

export const api = {
  // ---- session
  health: () => request<{ ok: boolean; time: number }>('/api/health', { noAuthRedirect: true }),
  login: (password: string) => request<{ ok: boolean }>('/api/auth/login', { method: 'POST', body: { password }, noAuthRedirect: true }),
  logout: () => request<unknown>('/api/auth/logout', { method: 'POST', body: {}, noAuthRedirect: true }),
  me: () => request<AuthMe>('/api/auth/me', { noAuthRedirect: true }),

  // ---- runs
  runs: (signal?: AbortSignal) => request<RunSummary[]>('/api/runs', { signal }),
  createRun: (body: NewRunBody) => post<{ id: string }>('/api/runs', body),
  snapshot: (id: string, signal?: AbortSignal) => request<Snapshot>(`${run(id)}/snapshot`, { signal }),
  timeline: (id: string, signal?: AbortSignal) => request<Timeline>(`${run(id)}/timeline`, { signal }),
  events: (id: string, q: { after?: number; limit?: number; types?: EventType[]; agent?: string; verdict?: 'flag' | 'block' } = {}, signal?: AbortSignal) =>
    request<FactoryEvent[]>(`${run(id)}/events`, { query: { after: q.after, limit: q.limit, types: q.types?.join(','), agent: q.agent, verdict: q.verdict }, signal }),
  transcript: (id: string, agent: string, q: { before?: string | null; limit?: number } = {}, signal?: AbortSignal) =>
    request<TranscriptPage>(`${run(id)}/agents/${encodeURIComponent(agent)}/transcript`, { query: { before: q.before, limit: q.limit }, signal }),
  table: (id: string, name: string, limit = 20, signal?: AbortSignal) =>
    request<TableRows>(`${run(id)}/tables/${encodeURIComponent(name)}`, { query: { limit }, signal }),
  spec: (id: string, signal?: AbortSignal) => request<SpecDoc>(`${run(id)}/spec`, { signal }),
  feature: (id: string, fid: string, signal?: AbortSignal) => request<FeatureDetail>(`${run(id)}/features/${encodeURIComponent(fid)}`, { signal }),
  gate: (id: string, gid: number | string, signal?: AbortSignal) => request<GateDetail>(`${run(id)}/gates/${gid}`, { signal }),
  mr: (id: string, mid: number | string, signal?: AbortSignal) => request<MrDetail>(`${run(id)}/mrs/${mid}`, { signal }),
  git: (id: string, signal?: AbortSignal) => request<GitInfo>(`${run(id)}/git`, { signal }),
  system: (signal?: AbortSignal) => request<SystemStatus>('/api/system', { signal }),

  // ---- control
  approve: (id: string) => post<unknown>(`${run(id)}/approve`),
  pause: (id: string, reason?: string) => post<unknown>(`${run(id)}/pause`, { reason }),
  resume: (id: string) => post<unknown>(`${run(id)}/resume`),
  stop: (id: string, reason?: string) => post<unknown>(`${run(id)}/stop`, { reason }),
  nudge: (id: string, text: string) => post<unknown>(`${run(id)}/nudge`, { text }),
  /** Send a finished run its next instruction: a new round starts on top of the `main` it has. */
  iterate: (id: string, body: IterateBody) => post<{ iteration: number }>(`${run(id)}/iterate`, body),
  /** Keep the run's repository on the control plane's host only, or publish it to a GitHub repository (pushed right away). */
  setRepo: (id: string, body: RepoStorageBody) => post<{ ok: boolean; repo: string | null }>(`${run(id)}/repo`, body),
  reviewBlock: (id: string, bid: number, decision: BlockDecision, note?: string) =>
    post<unknown>(`${run(id)}/blocks/${bid}/review`, { decision, note }),
  setFindingStatus: (id: string, fid: number, status: FindingStatus) => post<unknown>(`${run(id)}/findings/${fid}/${status}`),
  resolveDispute: (id: string, did: number, status: 'accepted' | 'rejected', resolution: string) =>
    post<unknown>(`${run(id)}/disputes/${did}/resolve`, { status, resolution }),

  // ---- dev only (AF_DEV=1)
  startSim: (body: SimBody = {}) => post<{ id: string }>('/api/dev/sim', body),

  // ---- SSE urls (use with EventSource; the run stream is owned by store/run.ts)
  runStreamUrl: (id: string) => `${run(id)}/stream`,
  agentStreamUrl: (id: string, agent: string) => `${run(id)}/agents/${encodeURIComponent(agent)}/stream`,
};
