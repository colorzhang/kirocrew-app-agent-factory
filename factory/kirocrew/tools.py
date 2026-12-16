"""The agentTools of app.json, served in this process (POST /api/agent-tools, routes.py).

The gateway lists each tool to agents under its declared name, checks a call's arguments against the declared schema,
signs it and posts {"tool", "arguments"} here; what a handler returns goes back to the agent as JSON. A failure is an
answer too — {"error": …} — so the model reads why. The schemas and the descriptions the model reads live in app.json;
each handler here is registered under the same name (tests/test_kirocrew.py holds the two lists equal).
"""
from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any

from fastapi import HTTPException
from pydantic import ValidationError

from ..api import CreateRunBody, list_runs, message_public, orchestrator_missing
from ..core import Core
from ..events import load_events
from ..models import RUN_ACTIVE, RUN_TERMINAL, Instruction, RunConfig

Handler = Callable[[Core, dict[str, Any]], Awaitable[dict[str, Any]]]
PREFIX = "agent_factory_"
TOOLS: dict[str, Handler] = {}
AGENTS_SHOWN = 40
log = logging.getLogger("factory.kirocrew.tools")
ANSWER_S = 20.0            # Kiro Crew's gateway cuts a call to the backend at 30 s, whatever a tool's timeoutSeconds says
_PENDING = object()
_carrying_on: set[asyncio.Future[Any]] = set()  # actions that went on after their answer: the loop holds tasks weakly


def tool(name: str) -> Callable[[Handler], Handler]:
    def register(fn: Handler) -> Handler:
        TOOLS[PREFIX + name] = fn
        return fn
    return register


async def call(core: Core, name: str, args: dict[str, Any]) -> dict[str, Any]:
    handler = TOOLS.get(name)
    if handler is None:
        return {"error": f"no tool {name!r} here"}
    try:
        return await handler(core, args)
    except HTTPException as e:
        return {"error": e.detail if isinstance(e.detail, str) else json.dumps(e.detail), "status": e.status_code}
    except ValidationError as e:
        problems = "; ".join(f"{'.'.join(str(p) for p in err['loc']) or 'value'}: {err['msg']}" for err in e.errors())
        return {"error": f"invalid arguments: {problems}"}
    except Exception as e:  # the agent is told what failed instead of an opaque 500
        log.exception("agent tool %s failed", name)
        return {"error": f"{name} failed: {type(e).__name__}: {e}"}


# ---------------------------------------------------------------------------------------------------------- helpers
def _orch(core: Core) -> Any:
    if core.orchestrator is None:
        raise orchestrator_missing(core)
    return core.orchestrator


def _views(core: Core, run_id: str) -> Any:
    """What answers drill-downs for this run: its simulation, else the orchestrator — and where there is none, what
    the run left on disk (factory/history.py)."""
    return core.views.get(run_id) or core.orchestrator or core.history


async def _in_time(coro: Awaitable[Any], what: str) -> Any:
    """The coroutine's result if it ends within ANSWER_S (its error raised here); else _PENDING, and it carries on."""
    task = asyncio.ensure_future(coro)
    _carrying_on.add(task)
    task.add_done_callback(_carrying_on.discard)
    done, _ = await asyncio.wait({task}, timeout=ANSWER_S)
    if done:
        return task.result()

    def report(t: asyncio.Future[Any]) -> None:
        if not t.cancelled() and t.exception() is not None:
            log.error("%s failed after the agent had its answer: %s", what, t.exception())

    task.add_done_callback(report)
    return _PENDING


async def _state(core: Core, run_id: str) -> Any:
    st = await core.aggregator.ensure(run_id)
    if st is None:
        raise HTTPException(404, f"no run {run_id!r}: agent_factory_list_runs shows the run ids")
    return st


def _mode(core: Core) -> dict[str, Any]:
    return {"mode": "factory" if core.orchestrator else "demo", "simulations": core.settings.dev}


def _iso(ms: int | None) -> str | None:
    return datetime.fromtimestamp(ms / 1000, UTC).isoformat(timespec="seconds") if ms else None


def _dur(ms: float | None) -> str:
    s = int((ms or 0) // 1000)
    h, rest = divmod(s, 3600)
    m, s = divmod(rest, 60)
    return f"{h}h {m:02d}m" if h else f"{m}m {s:02d}s"


def _clip(text: Any, n: int) -> str | None:
    if text is None:
        return None
    text = str(text)
    return text if len(text) <= n else text[: n - 1] + "…"


def _model(name: str | None) -> str | None:
    return name.rsplit(".", 1)[-1] if name else None


def _trim(value: Any, depth: int = 0) -> Any:
    """An event's data cut to what a model can read: long strings, long lists and deep nesting shortened."""
    if isinstance(value, str):
        return _clip(value, 300)
    if isinstance(value, list):
        return [_trim(v, depth + 1) for v in value[:20]] + ([f"… {len(value) - 20} more"] if len(value) > 20 else [])
    if isinstance(value, dict):
        return {k: _trim(v, depth + 1) for k, v in list(value.items())[:30]} if depth < 4 else "…"
    return value


def _next_steps(run: dict[str, Any], waiting: dict[str, Any]) -> list[str]:
    status, steps = run["status"], []
    if status in ("created", "spec"):
        steps.append("The planner is writing the spec and the acceptance tests; an adversarial reviewer reads them "
                     "before they land. Nothing to do yet.")
    elif status == "awaiting_approval":
        steps.append("The spec waits for a person: show them the spec (agent_factory_spec) and the review findings, "
                     "and call agent_factory_approve_spec only when they say so.")
    elif status in ("provisioning", "running"):
        steps.append("The team is working; agent_factory_message_lead passes on anything the person wants to say.")
    elif status in ("paused", "halted"):
        steps.append(f"The run is {status} ({run.get('status_reason') or 'no reason given'}); "
                     "agent_factory_control resumes it.")
    elif status in RUN_TERMINAL:
        steps.append(f"The run has ended ({status}). agent_factory_next_round sends it another instruction, built on "
                     "the main it has.")
    if waiting["blocks"]:
        steps.append("Blocked tool calls wait for review (agent_factory_review_block): show each to the person.")
    if waiting["disputes"]:
        steps.append("Agents dispute acceptance tests (agent_factory_resolve_dispute): the person rules on each.")
    return steps


# ---------------------------------------------------------------------------------------------------------- reading
@tool("list_runs")
async def _list_runs(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    runs = await list_runs(core)
    if a.get("active_only"):
        runs = [r for r in runs if r["status"] in RUN_ACTIVE]
    shown = [{"id": r["id"], "name": r["name"], "kind": r["kind"], "status": r["status"], "round": r["iterations"],
              "features": f"{r['features_passed']}/{r['features_total']}", "cost_usd": round(r["cost_usd"] or 0, 2),
              "run_time": _dur(r["elapsed_ms"]), "team_size": r["team_size"], "created_at": _iso(r["created_at"]),
              "brief": _clip(r["brief"], 160)} for r in runs[: a.get("limit") or 10]]
    return {**_mode(core), "runs": shown, "total": len(runs)}


@tool("run_status")
async def _run_status(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    st = await _state(core, a["run_id"])
    run, c = st.run_public(), st.full_counters()
    cfg = run.get("config") or {}
    done, todo = st.round_progress()
    agents = sorted(st.agents.values(), key=lambda g: (g["role"] != "lead", g["role"] != "planner", g["id"]))
    reviews = sorted(st.reviews.values(), key=lambda r: -r["id"])
    review = reviews[0] if reviews else None
    waiting = {
        "spec_approval": run["status"] == "awaiting_approval",
        "blocks": [{"id": b["id"], "agent": b["agent"], "tool": b["tool"], "summary": _clip(b["summary"], 300),
                    "category": b["category"], "reason": _clip(b["reason"], 300)}
                   for b in sorted(st.blocks.values(), key=lambda b: b["id"]) if b["status"] == "pending"],
        "disputes": [{"id": d["id"], "agent": d["agent"], "feature": d["feature"], "body": _clip(d["body"], 400)}
                     for d in sorted(st.disputes.values(), key=lambda d: d["id"]) if d["status"] == "open"],
        "findings": [{"id": f["id"], "severity": f["severity"], "title": _clip(f["title"], 200)}
                     for f in sorted(st.findings.values(), key=lambda f: -f["id"]) if f["status"] == "open"][:10],
    }
    return {
        "run": {"id": run["id"], "name": run.get("name"), "kind": run.get("kind"), "status": run["status"],
                "status_reason": run.get("status_reason"), "round": run.get("iteration"),
                "brief": _clip(run.get("brief"), 600), "repo_url": run.get("repo_url"),
                "spec_version": run.get("spec_version"), "spec_stage": run.get("spec_stage"),
                "created_at": _iso(run.get("created_at")), "started_at": _iso(run.get("started_at")),
                "ended_at": _iso(run.get("ended_at")), "run_time": _dur(run.get("elapsed_ms"))},
        "limits": {k: cfg.get(k) for k in ("team_size", "budget_usd", "max_hours", "feature_target",
                                            "auto_approve_spec", "spec_review", "materials")},
        "progress": {"features_passed": c["features_passed"], "features_total": c["features_total"],
                     "this_round": f"{done}/{todo}", "cost_usd": round(c["cost_usd"], 2),
                     "tasks_done": f"{c['tasks_done']}/{c['tasks_total']}"},
        "merges": {k: c[k] for k in ("mrs_opened", "mrs_merged", "mrs_rejected", "mrs_conflict", "mrs_queued",
                                     "gates_run", "gates_failed", "commits")},
        "safety": {k: c[k] for k in ("tool_calls", "monitor_flagged", "monitor_blocked", "findings_open")},
        "rounds": [{"n": i["n"], "status": i["status"], "brief": _clip(i["brief"], 200),
                    "features_added": len(i["features_added"]), "features_reopened": len(i["features_reopened"]),
                    "spec_cost_usd": i["spec_cost_usd"]} for i in st.iterations],
        "agents": [{"id": g["id"], "role": g["role"], "model": _model(g["model"]), "status": g["status"],
                    "activity": g["activity"], "focus": g["focus"], "detail": _clip(g["detail"], 120),
                    "cost_usd": round(g["cost_usd"], 2), "digest": _clip(g["digest"], 200)}
                   for g in agents[:AGENTS_SHOWN]],
        "agents_not_shown": max(0, len(agents) - AGENTS_SHOWN),
        "spec_review": review and {
            "round": review["iteration"], "pass": review["pass"], "status": review["status"],
            "outcome": review["outcome"], "hold": review["hold"],
            "findings": {sev: sum(1 for f in review["findings"] if f["severity"] == sev)
                         for sev in ("blocker", "major", "minor")},
            "worst": [{"severity": f["severity"], "feature": f["feature"], "kind": f["kind"],
                       "claim": _clip(f["claim"], 240)} for f in review["findings"][:6]]},
        "waiting_for_a_person": waiting,
        "failing_features": [f"{f['id']} {f['title']}" for f in sorted(st.features.values(), key=lambda f: f["ord"])
                             if not f["passing"]][:20],
        "recent_moments": [{"at": _iso(m["ts"]), "kind": m["kind"], "title": _clip(m["title"], 200),
                            "agent": m["agent"]} for m in st.moments[-10:]],
        "next_steps": _next_steps(run, waiting),
    }


@tool("spec")
async def _spec(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    st = await _state(core, a["run_id"])
    view = await _views(core, a["run_id"]).spec_view(a["run_id"])
    spec_md = view.get("spec_md")
    return {"version": view.get("version"), "commit": view.get("commit"),
            "spec_md": _clip(spec_md, a.get("max_chars") or 20000) if spec_md else None,
            "spec_md_chars": len(spec_md or ""),
            "features": [{"id": f["id"], "title": f["title"], "round": f["iteration"], "passing": f["passing"]}
                         for f in sorted(st.features.values(), key=lambda f: f["ord"])],
            **({} if spec_md else {"note": "no spec on main yet: the planner is still writing it"})}


@tool("transcript")
async def _transcript(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    run_id, agent = a["run_id"], a["agent_id"]
    await _state(core, run_id)
    rows = await core.db.fetch(
        "SELECT session_no, seq, role, content, meta, ts FROM messages WHERE run_id = ? AND agent_id = ? "
        "ORDER BY session_no DESC, seq DESC LIMIT ?", [run_id, agent, a.get("limit") or 8])
    messages = []
    for item in map(message_public, reversed(rows)):
        parts: list[dict[str, Any]] = []
        for b in item["blocks"]:
            kind = b.get("type")
            if kind == "text":
                parts.append({"text": _clip(b.get("text"), 1500)})
            elif kind == "tool_use":
                parts.append({"tool_call": b.get("name"),
                              "input": _clip(json.dumps(b.get("input"), ensure_ascii=False), 400)})
            elif kind == "tool_result":
                parts.append({"tool_result": _clip(b.get("content"), 500)})
        if parts:
            messages.append({"at": _iso(item["ts"]), "role": item["role"], "context": item["session_no"],
                             "parts": parts})
    out: dict[str, Any] = {"agent": agent, "messages": messages}
    if not rows:
        out["note"] = f"no transcript for {agent!r} in this run (simulated runs keep none)"
    return out


@tool("events")
async def _events(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    await _state(core, a["run_id"])
    evs = await load_events(core.db, a["run_id"], 0, a.get("limit") or 30, a.get("types") or None,
                            a.get("agent_id") or None, newest=True)
    return {"events": [{"id": e.id, "at": _iso(e.ts), "agent": e.agent, "type": e.type, "data": _trim(e.data)}
                       for e in evs]}


@tool("system")
async def _system(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    provider = core.orchestrator or next(iter(core.views.values()), None)
    if provider is None:
        raise orchestrator_missing(core)
    s = await provider.system_status()
    s.pop("prices", None)
    s["posture"] = [{"check": p.get("label_en") or p.get("label"), "ok": p.get("ok"),
                     "detail": p.get("detail_en") or p.get("detail")} for p in s.get("posture", [])]
    return {**_mode(core), **s}


# ---------------------------------------------------------------------------------------------------------- acting
@tool("create_run")
async def _create_run(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    cfg = {k: a[k] for k in ("team_size", "budget_usd", "max_hours", "feature_target", "spec_review", "materials")
           if a.get(k) is not None}
    # Unlike the dashboard's form, a run an agent starts stops at its spec unless the person said otherwise.
    cfg["auto_approve_spec"] = bool(a.get("auto_approve_spec", False))
    body = CreateRunBody(name=a["name"], brief=a["brief"], config=RunConfig(**cfg))
    run_id = await _orch(core).create_run(body.name, body.brief, body.config)
    return {"run_id": run_id, "status": "spec",
            "next": "The planner is writing the spec now (minutes to tens of minutes); follow it with "
                    "agent_factory_run_status." + ("" if body.config.auto_approve_spec else
                                                   " It stops at awaiting_approval for the person to approve.")}


@tool("start_simulation")
async def _start_simulation(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    if not core.settings.dev:
        raise HTTPException(409, "simulations are off in this factory")
    from ..devsim import SimBody, start_simulation

    body = SimBody(**{k: a[k] for k in ("helpers", "speed", "hours", "rounds") if a.get(k) is not None})
    run_id = await start_simulation(core, body)
    return {"run_id": run_id, "note": "synthetic data, no sessions and no model calls: it plays a whole "
                                      f"{body.rounds}-round run at {body.speed:g}x speed on the dashboard"}


@tool("approve_spec")
async def _approve_spec(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    await _orch(core).approve_spec(a["run_id"])
    return {"ok": True, "status": "provisioning", "next": "The team's sessions are being opened; the run turns running."}


@tool("message_lead")
async def _message_lead(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    await _orch(core).nudge(a["run_id"], a["text"])
    return {"ok": True, "note": "Written down for the lead (the planner while the spec is being written); it is "
                                "delivered when its current tool call finishes."}


@tool("control")
async def _control(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    orch, run_id, action = _orch(core), a["run_id"], a["action"]
    reason = a.get("reason") or f"{action} by the operator agent in Kiro Crew"
    if action == "pause":
        act = orch.pause(run_id, reason)
    elif action == "resume":
        act = orch.resume(run_id)
    elif action == "stop":
        act = orch.stop_run(run_id, reason)
    else:
        raise HTTPException(400, f"unknown action {action!r}")
    if await _in_time(act, f"{action} of {run_id}") is _PENDING:
        return {"ok": True, "action": action, "pending": True,
                "note": "Under way: the run's sessions have not all answered yet. agent_factory_run_status shows when "
                        "it has gone through."}
    return {"ok": True, "action": action}


@tool("next_round")
async def _next_round(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    run_id = a["run_id"]
    ins = Instruction(**{k: a[k] for k in ("brief", "budget_usd", "max_hours", "team_size", "feature_target",
                                           "auto_approve_spec") if a.get(k) is not None})
    n = await _in_time((core.views.get(run_id) or _orch(core)).iterate(run_id, ins), f"the next round of {run_id}")
    if n is _PENDING:
        return {"ok": True, "pending": True,
                "note": "The round that ended is still letting go of its sessions; the next round starts as soon as it "
                        "has. Check agent_factory_run_status in a minute: if no new round shows by then, call this "
                        "again to hear why."}
    return {"ok": True, "round": n, "next": "The planner revises the spec on top of main; follow it with "
                                            "agent_factory_run_status."}


@tool("review_block")
async def _review_block(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    await _orch(core).review_block(a["run_id"], a["block_id"], a["decision"], a.get("note"))
    return {"ok": True, "decision": a["decision"]}


@tool("resolve_dispute")
async def _resolve_dispute(core: Core, a: dict[str, Any]) -> dict[str, Any]:
    await _orch(core).resolve_dispute(a["run_id"], a["dispute_id"], a["status"], a.get("resolution") or "")
    return {"ok": True, "status": a["status"]}
