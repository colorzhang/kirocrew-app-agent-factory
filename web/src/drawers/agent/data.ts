// Data plumbing of the agent drawer: the paged transcript (newest page first, older pages on demand, live turns
// upserted from the agent stream) and the agent's own SSE stream with reconnect.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { FactoryEvent, TranscriptItem } from '../../api/types';

const PAGE = 30;

export const itemKey = (it: TranscriptItem) => `${it.session_no}.${it.seq}`;

/** Merge `incoming` into the ascending list `cur`: same (session, seq) replaces, anything else is inserted in order. */
function upsert(cur: TranscriptItem[], incoming: TranscriptItem[]): TranscriptItem[] {
  if (incoming.length === 0) return cur;
  const byKey = new Map(cur.map((it) => [itemKey(it), it]));
  for (const it of incoming) byKey.set(itemKey(it), it);
  return [...byKey.values()].sort((a, b) => a.session_no - b.session_no || a.seq - b.seq);
}

export interface TranscriptState {
  /** Oldest first. */
  items: TranscriptItem[];
  phase: 'loading' | 'ready' | 'error';
  error: string | null;
  /** Cursor of the next older page; null = the start of the transcript is loaded. */
  next: string | null;
  loadingOlder: boolean;
}

export function useTranscript(runId: string, agentId: string) {
  const [state, setState] = useState<TranscriptState>({ items: [], phase: 'loading', error: null, next: null, loadingOlder: false });
  const ref = useRef(state);
  ref.current = state;

  const loadFirst = useCallback((signal?: AbortSignal) => {
    setState((st) => ({ ...st, phase: 'loading', error: null }));
    api.transcript(runId, agentId, { limit: PAGE }, signal).then(
      (page) => setState((st) => ({ ...st, items: upsert(st.items, page.items), next: page.next, phase: 'ready' })),
      (e: unknown) => { if (!signal?.aborted) setState((st) => ({ ...st, phase: 'error', error: errorMessage(e) })); },
    );
  }, [runId, agentId]);

  useEffect(() => {
    const ctl = new AbortController();
    loadFirst(ctl.signal);
    return () => ctl.abort();
  }, [loadFirst]);

  const loadOlder = useCallback(() => {
    const cur = ref.current;
    if (cur.phase !== 'ready' || cur.loadingOlder || cur.next == null) return;
    setState((st) => ({ ...st, loadingOlder: true }));
    api.transcript(runId, agentId, { before: cur.next, limit: PAGE }).then(
      (page) => setState((st) => ({ ...st, items: upsert(st.items, page.items), next: page.next, loadingOlder: false })),
      (e: unknown) => setState((st) => ({ ...st, loadingOlder: false, error: errorMessage(e) })),
    );
  }, [runId, agentId]);

  const push = useCallback((item: TranscriptItem) => setState((st) => ({ ...st, items: upsert(st.items, [item]) })), []);

  return { ...state, loadOlder, push, retry: loadFirst };
}

export type StreamStatus = 'off' | 'connecting' | 'open' | 'retrying';

/**
 * The agent's SSE stream (`msg` transcript items, `ev` tool / llm events) while `enabled`. Handlers are
 * read through a ref, so they may change every render. Reconnects 3 s after a drop.
 */
export function useAgentStream(
  runId: string, agentId: string, enabled: boolean,
  handlers: { onMsg: (item: TranscriptItem) => void; onEv: (ev: FactoryEvent) => void },
): StreamStatus {
  const [status, setStatus] = useState<StreamStatus>('off');
  const h = useRef(handlers);
  h.current = handlers;
  useEffect(() => {
    if (!enabled) { setStatus('off'); return; }
    let es: EventSource | null = null;
    let timer: number | undefined;
    let closed = false;
    const open = () => {
      setStatus((s) => (s === 'retrying' ? s : 'connecting'));
      const source = new EventSource(api.agentStreamUrl(runId, agentId), { withCredentials: true });
      es = source;
      source.onopen = () => setStatus('open');
      source.addEventListener('msg', (e) => {
        try { h.current.onMsg(JSON.parse((e as MessageEvent<string>).data) as TranscriptItem); } catch { /* malformed frame: skip */ }
      });
      source.addEventListener('ev', (e) => {
        try { h.current.onEv(JSON.parse((e as MessageEvent<string>).data) as FactoryEvent); } catch { /* malformed frame: skip */ }
      });
      source.onerror = () => {
        source.close();
        if (closed) return;
        setStatus('retrying');
        timer = window.setTimeout(open, 3000);
      };
    };
    open();
    return () => {
      closed = true;
      es?.close();
      clearTimeout(timer);
    };
  }, [runId, agentId, enabled]);
  return status;
}
