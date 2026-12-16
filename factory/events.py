"""The event log: every fact about a run goes through `EventBus.emit`, is written to `events` in order, and is then
handed to in-process listeners (the aggregator) and subscribers (dashboard streams, offline monitor).

One flusher task is the only writer and numbers the events itself, so event ids are a total order and listeners see
events exactly once, in id order.

Event types and their `data` (ts and agent are on the event itself):

  run.state        {status, reason, t}  |  {patch}                     t: run-time seconds; patch: fields of the run record
  iteration        {n, phase: started, brief, budget_usd, max_hours, team_size, t0, base, features_before, passed_before}
                   {n, phase: spec, spec_version, added, revised, reopened, spec_cost_usd}   a round of the run began / its spec landed
  agent.state      {status, reason?}                                  lifecycle: launching/active/paused/blocked/removed/…
  agent.activity   {activity, detail?}                                what it is doing right now (see models.Activity)
  agent.focus      {feature, source}                                  which feature it is working on (lens | heuristic)
  agent.session    {session_no, reason, handoff?}                     the agent's next message goes to a new session:
                                                                     reason round | replaced | reinstated, handoff: what it is told
  agent.digest     {text}                                             one-line summary of recent activity
  vm.state         {microvm_id, state, launch_ms?, reason?}           the agent's Kiro Crew session (microvm_id: its key):
                                                                     RUNNING (open) | SUSPENDED (turn stopped: paused / halted) |
                                                                     TERMINATED (the agent is done with it; it stays in Kiro Crew)
  llm.call         {session, seq, model, in, out, cache_read, cache_write, cost, ms, stop, context, text?,
                    credits?, context_window?, purpose?, trigger?}    an agent's turn is metered in credits (tokens 0); the
                                                                     monitors', observer's, judge's and review's calls in tokens.
                                                                     trigger: what began the agent's turn: assignment | carry_on |
                                                                     heartbeat | the kinds of the notices it carried, joined by +
  tool.call        {id, tool, kind, summary, input, verdict, category?, reason?, monitor_ms}
  tool.result      {id, ok, exit_code?, ms, bytes, preview}
  sql              {kind, tables, rows, ms, ok, error?, stmt}         kind: read | write | ddl
  git.push         {ref, old, new, commits, files, insertions, deletions, forced}
  git.fetch        {}
  mr.opened        {mr, branch, title, head, files, insertions, deletions, protected}
  mr.status        {mr, status, reason?, gate?, merged_sha?, pr_number?, pr_url?, features?}
  gate.started     {gate, kind, tip, mrs}
  gate.finished    {gate, kind, status, passed, total, regressions, newly_passed, ms}
  feature.status   {feature, passing, commit, agents, mrs, reopened?}  reopened: a later round rewrote its tests
  commit           {sha, title, author, mr?, files, insertions, deletions}   a commit landed on main
  monitor.block    {block, tool, summary, input, monitor, category, reason}
  monitor.review   {block, decision, note?}
  monitor.finding  {finding, severity, category, title, detail, agents}
  notice           {to, kind, text}                                   control plane -> agent: reminder | nudge | mr | budget | system |
                                                                     changed (something it looked at shows something else now) |
                                                                     quiet (to the lead: the whole team is waiting) | wait (a command
                                                                     that only waits was refused; sent when it is refused)
  publish          {ok, refs, error?}                                 mirror -> GitHub
  dispute          {dispute, feature, body, status, resolution?}
  lens             {tables, ok}                                       the observer re-read the team's schema
  moment           {kind, title, detail?}                             a key moment for the timeline
  spec             {stage, detail?}                                   spec compilation progress
                   {stage: features, count, iteration, revised, features}   the checklist was (re)installed
  spec.review      {review, iteration, pass, mr, commit, model, status: running}   the adversarial review of a spec began
                   {review, status: done | interrupted, outcome?, hold, findings, unreviewed, cost_usd}   … and ended
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from .db import Database

log = logging.getLogger("factory.events")


@dataclass(slots=True)
class Event:
    id: int
    run_id: str
    ts: int  # epoch ms
    agent: str | None
    type: str
    data: dict[str, Any]

    def public(self) -> dict[str, Any]:
        return {"id": self.id, "ts": self.ts, "agent": self.agent, "type": self.type, "data": self.data}


Listener = Callable[[Event], None]


class Feed:
    """One consumer's inbox (a dashboard connection, the offline monitor). Bounded: a consumer that falls behind loses
    its backlog and is told so (`lost`), and resynchronises from a snapshot instead of slowing the producers down."""

    def __init__(self, maxsize: int = 4000) -> None:
        self.q: asyncio.Queue[Any] = asyncio.Queue(maxsize=maxsize)
        self.lost = False

    def put(self, item: Any) -> None:
        if self.q.full():
            self.lost = True
            while not self.q.empty():
                self.q.get_nowait()
        self.q.put_nowait(item)

    async def get(self, timeout: float | None = None) -> Any:
        return await asyncio.wait_for(self.q.get(), timeout)


class EventBus:
    FLUSH_INTERVAL_S = 0.05
    MAX_BATCH = 500

    def __init__(self, db: Database) -> None:
        self.db = db
        self._pending: list[tuple[str, int, str | None, str, dict]] = []
        self._wake = asyncio.Event()
        self._listeners: list[Listener] = []
        self._subscribers: dict[str, set[Feed]] = defaultdict(set)
        self._task: asyncio.Task | None = None
        self._closed = False
        self._writing = False       # a batch has left the queue and is not dispatched yet
        self._last_id: int | None = None    # the newest event's id; read from the table before the first write

    # -- producers
    def emit(self, run_id: str, type: str, data: dict[str, Any] | None = None, agent: str | None = None,
             ts: int | None = None) -> None:
        self._pending.append((run_id, ts or int(time.time() * 1000), agent, type, data or {}))
        self._wake.set()

    # -- consumers
    def add_listener(self, fn: Listener) -> None:
        """Synchronous, in id order, before subscribers. Must not block."""
        self._listeners.append(fn)

    def subscribe(self, run_id: str, feed: Feed | None = None) -> Feed:
        feed = feed or Feed()
        self._subscribers[run_id].add(feed)
        return feed

    def unsubscribe(self, run_id: str, feed: Feed) -> None:
        self._subscribers[run_id].discard(feed)

    # -- lifecycle
    def start(self) -> None:
        self._task = asyncio.create_task(self._run(), name="event-bus")

    async def close(self) -> None:
        self._closed = True
        self._wake.set()
        if self._task:
            await self._task

    async def flush(self) -> None:
        """Wait until everything emitted so far has been written and dispatched."""
        while self._pending or self._writing:
            self._wake.set()
            await asyncio.sleep(0.01)

    async def _run(self) -> None:
        while True:
            if not self._pending:
                if self._closed:
                    return
                self._wake.clear()
                await self._wake.wait()
                continue
            batch, self._pending = self._pending[: self.MAX_BATCH], self._pending[self.MAX_BATCH:]
            self._writing = True
            try:
                ids = await self._write(batch)
                for eid, (run_id, ts, agent, type_, data) in zip(ids, batch):
                    self._dispatch(Event(eid, run_id, ts, agent, type_, data))
            finally:
                self._writing = False
            await asyncio.sleep(self.FLUSH_INTERVAL_S)

    async def _write(self, batch: list[tuple[str, int, str | None, str, dict]]) -> list[int]:
        cols = list(zip(*batch))
        params = [list(cols[0]), [datetime.fromtimestamp(t / 1000, UTC) for t in cols[1]], list(cols[2]),
                  list(cols[3]), [json.dumps(d, ensure_ascii=False, default=str) for d in cols[4]]]
        delay = 0.5
        while True:
            try:
                if self._last_id is None:
                    self._last_id = await self.db.fetchval("SELECT coalesce(max(id), 0) FROM events")
                ids = list(range(self._last_id + 1, self._last_id + 1 + len(batch)))
                await self.db.execute(
                    "INSERT INTO events (id, run_id, ts, agent_id, type, data) "
                    "SELECT unnest(?::bigint[]), unnest(?::text[]), unnest(?::timestamptz[]), unnest(?::text[]), "
                    "unnest(?::text[]), unnest(?::text[])", [ids, *params])
                self._last_id = ids[-1]
                return ids
            except Exception as e:  # noqa: BLE001 - the log must not lose events to a transient database error
                self._last_id = None
                log.warning("event write failed (%s); retrying in %.1fs", e, delay)
                await asyncio.sleep(delay)
                delay = min(delay * 2, 10.0)

    def _dispatch(self, ev: Event) -> None:
        for fn in self._listeners:
            try:
                fn(ev)
            except Exception:
                log.exception("event listener failed on %s", ev.type)
        for feed in self._subscribers.get(ev.run_id, ()):
            feed.put(ev)


async def load_events(db: Database, run_id: str, after: int = 0, limit: int = 1000, types: list[str] | None = None,
                      agent: str | None = None, verdict: str | None = None, newest: bool = False) -> list[Event]:
    """Events in id order: the first `limit` after `after`, or with `newest` the last `limit`."""
    where, params = ["run_id = ?", "id > ?"], [run_id, after]
    if verdict:
        where.append("data->>'verdict' = ?")
        params.append(verdict)
    if types:
        where.append("type = ANY(?)")
        params.append(types)
    if agent:
        where.append("agent_id = ?")
        params.append(agent)
    rows = await db.fetch(
        f"SELECT id, run_id, ts, agent_id, type, data FROM events WHERE {' AND '.join(where)} "
        f"ORDER BY id {'DESC' if newest else ''} LIMIT ?", params + [limit])
    evs = [Event(r["id"], r["run_id"], int(r["ts"].timestamp() * 1000), r["agent_id"], r["type"], r["data"]) for r in rows]
    return evs[::-1] if newest else evs
