"""HTTP API for the dashboard (docs/API.md). Reads come from the aggregator and the control database; every control
action goes through the orchestrator."""
from __future__ import annotations

import asyncio
import json
import time
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from . import auth
from .core import Core
from .db import ms
from .events import Event, Feed, load_events
from .github import slug_of
from .models import Instruction, RunConfig

# Raw events a dashboard connection receives. State already travels in patches, so these only drive animation and the
# ticker; the chatty ones are sampled when a run produces more than a browser can usefully draw.
STREAM_SKIP = {"agent.activity", "agent.focus", "agent.digest", "msg"}
STREAM_LOW = {"llm.call", "tool.call", "tool.result", "sql", "git.fetch"}
STREAM_LOW_PER_S = 60
HEARTBEAT_S = 15.0
TOOL_RESULT_CAP = 20_000
# Counters a run's summary carries: what the runs page divides its factory metrics from (docs/DASHBOARD.md §3.9)
SUMMARY_COUNTERS = ("mrs_merged", "mrs_rejected", "mrs_conflict", "monitor_checked", "monitor_flagged", "monitor_blocked",
                    "findings", "nudges")


def sse(event: str, data: Any) -> bytes:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, separators=(',', ':'), default=str)}\n\n".encode()


class LoginBody(BaseModel):
    password: str


class CreateRunBody(BaseModel):
    name: str = Field(min_length=2, max_length=60)
    brief: str = Field(min_length=10, max_length=8000)
    config: RunConfig = RunConfig()


class NudgeBody(BaseModel):
    text: str = Field(min_length=1, max_length=4000)


class ReviewBody(BaseModel):
    decision: str = Field(pattern="^(approved|denied|removed)$")
    note: str | None = None


class DisputeBody(BaseModel):
    status: str = Field(pattern="^(accepted|rejected)$")
    resolution: str = ""


class ReasonBody(BaseModel):
    reason: str | None = None


class RepoBody(BaseModel):
    storage: str = Field(pattern="^(local|github)$")
    repo: str | None = Field(None, max_length=200)      # storage = github: owner/name, or the repository's address


def remote_of(body: RepoBody) -> str | None:
    """The GitHub repository `body` names (None: the repository is kept on this host only), or the HTTP error."""
    if body.storage == "local":
        return None
    try:
        return slug_of(body.repo or "")
    except ValueError as e:
        raise HTTPException(422, str(e)) from e


def orchestrator_missing(core: Core) -> HTTPException:
    """Why a control action has no orchestrator to go to: this process serves the history and simulations only."""
    if core.settings.edge == "kirocrew":
        return HTTPException(503, "this Agent Factory runs in demo mode, which plays simulations only: for real runs set "
                                  "the Kiro Crew app's mode to factory (kirocrew app config agent-factory set mode factory)")
    return HTTPException(503, "orchestrator is not running")


async def list_runs(core: Core) -> list[dict]:
    """`RunSummary[]`, newest first (GET /api/runs)."""
    rows = await core.db.fetch(
        "SELECT r.id, r.name, r.kind, r.status, r.brief, r.repo, r.config, r.created_at, r.started_at, r.ended_at, "
        "(SELECT count(*) FROM features f WHERE f.run_id = r.id) AS features_total, "
        "(SELECT count(*) FROM features f WHERE f.run_id = r.id AND f.passing) AS features_passed, "
        "(SELECT count(*) FROM iterations i WHERE i.run_id = r.id) AS iterations, "
        # the newest keyframe's counters; a run that ended before its team started (spec phase) has no keyframes
        "(SELECT k.data->'c' FROM keyframes k WHERE k.run_id = r.id AND k.t = "
        "(SELECT max(n.t) FROM keyframes n WHERE n.run_id = r.id)) AS counters, "
        "(SELECT sum((e.data->>'cost')::double) FROM events e WHERE e.run_id = r.id AND e.type = 'llm.call') AS spent, "
        # what the factory metrics are divided from: the merge requests that were merged and the seconds they took
        # from opened to merged, the rounds that ended green and the seconds they took from their instruction
        "(SELECT count(*) FROM merge_requests m WHERE m.run_id = r.id AND m.status = 'merged') AS lead_mrs, "
        "(SELECT sum(extract(epoch FROM m.updated_at - m.created_at)) FROM merge_requests m "
        "WHERE m.run_id = r.id AND m.status = 'merged') AS lead_s, "
        "(SELECT count(*) FROM iterations i WHERE i.run_id = r.id AND i.status = 'completed') AS cycle_rounds, "
        "(SELECT sum(extract(epoch FROM i.ended_at - i.created_at)) FROM iterations i "
        "WHERE i.run_id = r.id AND i.status = 'completed') AS cycle_s, "
        "(SELECT count(*) FROM disputes d WHERE d.run_id = r.id) AS disputes, "
        "CASE WHEN r.started_at IS NULL THEN 0 ELSE ((extract(epoch FROM coalesce(r.ended_at, r.paused_at, now()) - r.started_at) "
        "* 1000 - r.paused_ms) * coalesce((r.config->>'sim_speed')::double, 1))::bigint END AS elapsed_ms "
        "FROM runs r ORDER BY r.created_at DESC LIMIT 200")
    out = []
    for r in rows:
        live = core.aggregator.states.get(r["id"])
        counters = live.full_counters() if live else r["counters"]
        cost = counters.get("cost_usd") if counters else None
        # counted from when the team starts: a run keeps keyframes only from then on, and whether the control plane
        # happens to hold an earlier one in memory must not change the numbers
        counted = counters is not None and r["started_at"] is not None
        # a simulation's clock runs faster than the wall: its wall-clock spans count the way its run time does
        to_ms = 1000 * (r["config"].get("sim_speed") or 1)
        out.append({"id": r["id"], "name": r["name"], "kind": r["kind"], "status": r["status"], "brief": r["brief"],
                    "repo": r["repo"], "team_size": r["config"].get("team_size"), "created_at": ms(r["created_at"]),
                    "started_at": ms(r["started_at"]), "ended_at": ms(r["ended_at"]),
                    "features_total": r["features_total"], "features_passed": r["features_passed"],
                    "iterations": r["iterations"],
                    "cost_usd": cost if cost is not None else (r["spent"] or 0.0),
                    "elapsed_ms": live.elapsed_ms() if live else max(0, r["elapsed_ms"]),
                    "metrics": {
                        "counters": {k: counters.get(k, 0) for k in SUMMARY_COUNTERS} if counted else None,
                        "disputes": r["disputes"],
                        "lead": {"mrs": r["lead_mrs"], "total_ms": round((r["lead_s"] or 0) * to_ms)},
                        "cycle": {"rounds": r["cycle_rounds"], "total_ms": round((r["cycle_s"] or 0) * to_ms)},
                    }})
    return out


def message_public(row: dict) -> dict:
    """One row of `messages` as a `TranscriptItem`: no signatures, tool results capped."""
    blocks = []
    for b in row["content"] if isinstance(row["content"], list) else [{"type": "text", "text": str(row["content"])}]:
        b = dict(b)
        b.pop("signature", None)
        b.pop("cache_control", None)
        if b.get("type") == "tool_result":
            content = b.get("content")
            text = content if isinstance(content, str) else "\n".join(
                c.get("text", "") for c in (content or []) if isinstance(c, dict))
            if len(text) > TOOL_RESULT_CAP:
                text = text[:TOOL_RESULT_CAP] + f"\n… [{len(text) - TOOL_RESULT_CAP} more characters]"
            b["content"] = text
        blocks.append(b)
    return {"session_no": row["session_no"], "seq": row["seq"], "role": row["role"], "ts": ms(row["ts"]),
            "blocks": blocks, "meta": row["meta"]}


def build_router(core: Core) -> APIRouter:  # noqa: C901 - one flat list of endpoints
    root = APIRouter(prefix="/api")
    public = APIRouter()
    api = APIRouter(dependencies=[Depends(auth.require_session)])

    def orch():
        if core.orchestrator is None:
            raise orchestrator_missing(core)
        return core.orchestrator

    def views(run_id: str):
        """What answers a run's drill-downs: its simulation, else the orchestrator — and where there is none, what
        the run left on disk (factory/history.py)."""
        return core.views.get(run_id) or core.orchestrator or core.history

    async def state(run_id: str):
        st = await core.aggregator.ensure(run_id)
        if st is None:
            raise HTTPException(404, f"no run {run_id}")
        return st

    # ------------------------------------------------------------------ session
    @public.get("/health")
    async def health() -> dict:
        return {"ok": True, "time": int(time.time() * 1000)}

    @public.post("/auth/login", dependencies=[Depends(auth.check_origin)])
    async def login(body: LoginBody, request: Request, response: Response) -> dict:
        auth.login(request, response, body.password)
        return {"ok": True}

    @public.post("/auth/logout", dependencies=[Depends(auth.check_origin)])
    async def logout(response: Response) -> dict:
        auth.logout(response)
        return {"ok": True}

    @public.get("/auth/me", dependencies=[Depends(auth.check_origin)])
    async def me(request: Request) -> dict:
        return {"authenticated": await auth.is_authenticated(request), "dev": core.settings.dev,
                "edge": core.settings.edge}

    # ------------------------------------------------------------------ runs
    @api.get("/runs")
    async def runs() -> list[dict]:
        return await list_runs(core)

    @api.post("/runs")
    async def create_run(body: CreateRunBody) -> dict:
        return {"id": await orch().create_run(body.name, body.brief, body.config)}

    @api.get("/runs/{run_id}/snapshot")
    async def snapshot(run_id: str) -> dict:
        return (await state(run_id)).snapshot()

    @api.get("/runs/{run_id}/timeline")
    async def timeline(run_id: str) -> dict:
        tl = await core.aggregator.timeline(run_id)
        if tl is None:
            raise HTTPException(404, f"no run {run_id}")
        return tl

    @api.get("/runs/{run_id}/events")
    async def events(run_id: str, after: int = 0, limit: int = 500, types: str | None = None, agent: str | None = None,
                     verdict: str | None = None) -> list[dict]:
        evs = await load_events(core.db, run_id, after, min(limit, 5000), types.split(",") if types else None, agent, verdict)
        return [e.public() for e in evs]

    @api.get("/runs/{run_id}/stream")
    async def stream(run_id: str, request: Request) -> StreamingResponse:
        st = await state(run_id)
        feed = Feed()
        # no await between these three lines: the snapshot and the subscriptions describe the same instant
        first = st.snapshot()
        core.bus.subscribe(run_id, feed)
        core.aggregator.subscribe_patches(run_id, feed)

        async def gen():
            try:
                yield sse("snapshot", first)
                window, low = int(time.monotonic()), 0
                while not await request.is_disconnected():
                    try:
                        item = await feed.get(HEARTBEAT_S)
                    except asyncio.TimeoutError:
                        yield b": hb\n\n"
                        continue
                    if feed.lost:  # fell behind: start over from a consistent picture
                        feed.lost = False
                        yield sse("snapshot", st.snapshot())
                        continue
                    if isinstance(item, Event):
                        if item.type in STREAM_SKIP:
                            continue
                        if item.type in STREAM_LOW:
                            now = int(time.monotonic())
                            if now != window:
                                window, low = now, 0
                            low += 1
                            if low > STREAM_LOW_PER_S:
                                continue
                        yield sse("ev", item.public())
                    else:
                        yield sse("patch", item)
            finally:
                core.bus.unsubscribe(run_id, feed)
                core.aggregator.unsubscribe_patches(run_id, feed)

        return StreamingResponse(gen(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})

    # ------------------------------------------------------------------ agents
    @api.get("/runs/{run_id}/agents/{agent_id}/transcript")
    async def transcript(run_id: str, agent_id: str, before: str | None = None, limit: int = 40) -> dict:
        """Newest first. `before` is the `next` cursor of the previous page ("<session>.<seq>")."""
        params: list[Any] = [run_id, agent_id]
        cond = ""
        if before:
            s_no, _, seq = before.partition(".")
            cond = "AND (session_no, seq) < (?, ?)"
            params += [int(s_no), int(seq)]
        rows = await core.db.fetch(
            f"SELECT session_no, seq, role, content, meta, ts FROM messages WHERE run_id = ? AND agent_id = ? {cond} "
            "ORDER BY session_no DESC, seq DESC LIMIT ?", params + [min(limit, 200)])
        items = [message_public(r) for r in rows]
        nxt = f"{rows[-1]['session_no']}.{rows[-1]['seq']}" if len(rows) == min(limit, 200) else None
        return {"items": items, "next": nxt}

    @api.get("/runs/{run_id}/agents/{agent_id}/stream")
    async def agent_stream(run_id: str, agent_id: str, request: Request) -> StreamingResponse:
        await state(run_id)
        feed = core.bus.subscribe(run_id)

        async def gen():
            try:
                while not await request.is_disconnected():
                    try:
                        ev = await feed.get(HEARTBEAT_S)
                    except asyncio.TimeoutError:
                        yield b": hb\n\n"
                        continue
                    if not isinstance(ev, Event) or ev.agent != agent_id:
                        continue
                    if ev.type == "msg":
                        row = await core.db.fetchrow(
                            "SELECT session_no, seq, role, content, meta, ts FROM messages WHERE run_id = ? AND agent_id = ? "
                            "AND session_no = ? AND seq = ?", [run_id, agent_id, ev.data["session"], ev.data["seq"]])
                        if row:
                            yield sse("msg", message_public(row))
                    elif ev.type in ("tool.call", "tool.result", "agent.activity", "llm.call", "notice"):
                        yield sse("ev", ev.public())
            finally:
                core.bus.unsubscribe(run_id, feed)

        return StreamingResponse(gen(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})

    # ------------------------------------------------------------------ drill-downs
    @api.get("/runs/{run_id}/tables/{table}")
    async def table_rows(run_id: str, table: str, limit: int = 50) -> dict:
        return await views(run_id).team_table_rows(run_id, table, min(limit, 500))

    @api.get("/runs/{run_id}/spec")
    async def spec(run_id: str) -> dict:
        return await views(run_id).spec_view(run_id)

    @api.get("/runs/{run_id}/features/{feature_id}")
    async def feature(run_id: str, feature_id: str) -> dict:
        return await views(run_id).feature_detail(run_id, feature_id)

    @api.get("/runs/{run_id}/gates/{gate_id}")
    async def gate(run_id: str, gate_id: int) -> dict:
        row = await core.db.fetchrow("SELECT * FROM gates WHERE run_id = ? AND id = ?", [run_id, gate_id])
        if row is None:
            raise HTTPException(404, "no such gate")
        return {"id": row["id"], "kind": row["kind"], "status": row["status"], "tip": row["tip_sha"], "base": row["base_sha"],
                "mrs": row["mr_ids"], "passed": row["passed"], "total": row["total"], "regressions": row["regressions"],
                "newly_passed": row["newly_passed"], "results": row["results"], "log": row["log"],
                "started_at": ms(row["started_at"]), "finished_at": ms(row["finished_at"])}

    @api.get("/runs/{run_id}/mrs/{mr_id}")
    async def merge_request(run_id: str, mr_id: int) -> dict:
        return await views(run_id).mr_detail(run_id, mr_id)

    @api.get("/runs/{run_id}/git")
    async def git(run_id: str) -> dict:
        return await views(run_id).git_overview(run_id)

    # ------------------------------------------------------------------ controls
    @api.post("/runs/{run_id}/approve")
    async def approve(run_id: str) -> dict:
        await orch().approve_spec(run_id)
        return {"ok": True}

    @api.post("/runs/{run_id}/pause")
    async def pause(run_id: str, body: ReasonBody) -> dict:
        await orch().pause(run_id, body.reason or "paused by operator")
        return {"ok": True}

    @api.post("/runs/{run_id}/resume")
    async def resume(run_id: str) -> dict:
        await orch().resume(run_id)
        return {"ok": True}

    @api.post("/runs/{run_id}/stop")
    async def stop(run_id: str, body: ReasonBody) -> dict:
        await orch().stop_run(run_id, body.reason or "stopped by operator")
        return {"ok": True}

    @api.post("/runs/{run_id}/agents/{agent_id}/stop")
    async def stop_agent(run_id: str, agent_id: str, body: ReasonBody) -> dict:
        """One helper, for good (its turn is stopped, its session stays in Kiro Crew); the run goes on without it."""
        await orch().stop_agent(run_id, agent_id, body.reason or "stopped by operator")
        return {"ok": True}

    @api.post("/runs/{run_id}/nudge")
    async def nudge(run_id: str, body: NudgeBody) -> dict:
        await orch().nudge(run_id, body.text)
        return {"ok": True}

    @api.post("/runs/{run_id}/iterate")
    async def iterate(run_id: str, body: Instruction) -> dict:
        """The next round of a run that has ended: a new instruction, carried out on top of the main it has."""
        return {"iteration": await (core.views.get(run_id) or orch()).iterate(run_id, body)}

    @api.post("/runs/{run_id}/repo")
    async def repo(run_id: str, body: RepoBody) -> dict:
        """Where the run's repository is kept: on the control plane's host only, or in a GitHub repository as well."""
        o, remote = orch(), remote_of(body)
        await o.set_repo(run_id, remote)
        return {"ok": True, "repo": remote}

    @api.post("/runs/{run_id}/blocks/{block_id}/review")
    async def review(run_id: str, block_id: int, body: ReviewBody) -> dict:
        await orch().review_block(run_id, block_id, body.decision, body.note)
        return {"ok": True}

    @api.post("/runs/{run_id}/findings/{finding_id}/{status}")
    async def finding_status(run_id: str, finding_id: int, status: str) -> dict:
        if status not in ("ack", "dismissed", "open"):
            raise HTTPException(400, "status must be ack, dismissed or open")
        await core.ledger.finding_status(run_id, finding_id, status)
        return {"ok": True}

    @api.post("/runs/{run_id}/disputes/{dispute_id}/resolve")
    async def dispute(run_id: str, dispute_id: int, body: DisputeBody) -> dict:
        await orch().resolve_dispute(run_id, dispute_id, body.status, body.resolution)
        return {"ok": True}

    @api.get("/system")
    async def system() -> dict:
        provider = core.orchestrator or next(iter(core.views.values()), None)
        if provider is None:
            raise HTTPException(503, "orchestrator is not running")
        return await provider.system_status()

    root.include_router(public)
    root.include_router(api)
    return root
