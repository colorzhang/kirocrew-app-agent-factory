"""The Agent Factory's own routes inside the Kiro Crew gateway (app.json: backend.hooks.routes) — the only code of the
factory that runs there. Kiro Crew loads this file by its path into the gateway's process, on the gateway's Python:
it imports nothing of the factory, and nothing the gateway does not have.

  POST   /api/apps/<app>/turns            one question of the control plane, answered by one turn of the reader agent
                                          — or, with `thread`, by the next turn of the monitor agent's kept session
  GET    /api/apps/<app>/turns            whether such turns can be run here — and why not, when they cannot
  DELETE /api/apps/<app>/turns/<thread>   end the session kept for a thread

What the control plane asks a model itself (the observer, the offline monitor, the spec judge, the spec review:
factory/gateway/llm.py) is not a conversation: one question, one answer, nothing kept. Kiro Crew's seam for that is
`ctx.turns.pool()` (app.json: permissions.agentTurns). Each task gets a session of its own, of one of the app's own
agents, that is gone when the task is. And tasks are admitted apart from the cap on unattended chat turns the team's
sessions run under, so a question never waits behind the agents it is about. The seam is handed to code in the
gateway's process only, and the control plane is a process of its own (backend.entryPoint): this route is the door
between the two. Only the app's own backend may use it — the gateway says whose token a request carries.

The real-time monitor's questions are different: every tool call of every agent waits for its verdict, and a
session of its own costs each verdict that session's start, ten seconds and more. A question with `thread` is the
next turn of the monitor agent on the session kept under that name instead: opened at the model and the effort the
thread's questions name, in the readers' directory, and ended when the control plane says so. The App Kit has no
seam for such a session. `ctx.turns.run()` keeps one, but at the agent's own model and the gateway's default effort
— at which a small model deliberates for half a minute over a call it ought to refuse — and it neither says what a
turn was billed nor ends the session, which then holds its process for an idle hour. The pool's tasks are that same
turn with exactly those options, so a thread's turn is run the way the pool runs a task's (`_seam`). None of that is
Kiro Crew's promise to apps: it is looked for, shape and all, and on a Kiro Crew that has it otherwise a thread is
answered 501 and the control plane asks in a session per question, as the other roles do — slower, nothing else.
"""
from __future__ import annotations

import asyncio
import inspect
import os
import re
from collections.abc import Callable
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any

READER_AGENT = "agent-factory-reader"   # agents/reader.json: no tools, and none of the owner's context
MONITOR_AGENT = "agent-factory-monitor"     # agents/monitor.json: the same, for a conversation that is kept
LABEL = "reader"                        # a task's session is <app>-reader-<hex>
KEPT = "monitor"                        # a thread's session is <app>-monitor-<thread>
THREAD_RE = re.compile(r"[A-Za-z0-9._-]{1,200}")
MODEL_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")      # what a thread's session may be opened at
EFFORTS = ("low", "medium", "high", "xhigh", "max")
# The sessions' directory, in the app's data directory. It stays empty: a session reads the context files of the
# directory it starts in, and a reader is to read nothing but its question.
WORK_DIR = "reader"
WIDTH = 16                              # tasks at once, of the 30 Kiro Crew allows an app: the spec review alone asks six
PROMPT_MAX = 4_000_000                  # characters
TIMEOUT_MAX_S = 3600.0

OLD = "this Kiro Crew is older than 0.15, which is the first to run an app's questions as agent turns: update Kiro Crew"
NOT_GRANTED = ("the app may not run agent turns here yet: approve its permissions on its page in Kiro Crew "
               "(Dashboard → Apps → Agent Factory), then disable and enable the app")
NO_THREADS = ("this Kiro Crew keeps no session for a thread the way the app's route asks for one: questions are asked "
              "in a session each")


@dataclass(frozen=True)
class Route:
    method: str
    path: str
    handler: Callable[..., Any]


def problem(ctx: Any) -> str | None:
    """Why this gateway cannot run a reader's turn for the app, if it cannot."""
    turns = getattr(ctx, "turns", None)
    if turns is None:           # the seam is there once the owner has approved permissions.agentTurns
        return OLD if getattr(ctx, "sdk_level", 0) < 43 else NOT_GRANTED
    if getattr(turns, "pool", None) is None or getattr(ctx, "sdk_level", 0) < 43:      # 43: a task reports its credits
        return OLD
    return None


def _seam(ctx: Any) -> Any:
    """What a thread's turn is run with (see the module's notes): `ctx.turns`' own gated turn, which takes the options
    a pooled task's session is opened with; the pool's account of what a turn was billed; the end of a session. None
    when this Kiro Crew does not have them in the shape they are called in here."""
    turns = ctx.turns
    try:
        from kiro_crew.apps.agent_turn_limits import TaskControls

        turn, end = set(inspect.signature(turns._gated_turn).parameters), set(inspect.signature(turns._end).parameters)
        sessions = turns._manager
    except Exception:  # noqa: BLE001 - whatever is missing or shaped otherwise, there are no threads here
        return None
    if not ({"agent", "timeout_secs", "cancel_ack_secs", "open_kwargs", "controls"} <= turn and "release" in end
            and callable(getattr(turns, "has_session", None))
            and all(hasattr(TaskControls, name) for name in ("build", "close", "credits"))):
        return None
    return SimpleNamespace(turn=turns._gated_turn, end=turns._end, sessions=sessions, controls=TaskControls)


def _question(body: Any) -> tuple[str, str, str, float, str] | str:
    """(prompt, model, effort, timeout, thread) of a request's body, or what is wrong with it."""
    if not isinstance(body, dict):
        return "the body must be a JSON object"
    prompt, model, effort, timeout = body.get("prompt"), body.get("model") or "", body.get("effort") or "", body.get("timeout_s")
    thread = body.get("thread") or ""
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > PROMPT_MAX:
        return f"prompt must be text of 1 to {PROMPT_MAX:,} characters"
    if not isinstance(model, str) or not isinstance(effort, str):
        return "model and effort must be text"
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not 0 < timeout <= TIMEOUT_MAX_S:
        return f"timeout_s must be a number of seconds above 0, {TIMEOUT_MAX_S:g} at most"
    if thread and (not isinstance(thread, str) or not THREAD_RE.fullmatch(thread)):
        return "thread must be 1 to 200 of A-Z a-z 0-9 . _ -"
    # a pooled task's model and effort are checked by the pool; a thread's session is opened by this route
    if thread and (model and not MODEL_RE.fullmatch(model) or effort and effort not in EFFORTS):
        return f"a thread's model is a model's name, and its effort one of {', '.join(EFFORTS)}"
    return prompt, model, effort, float(timeout), thread


async def _next(ctx: Any, seam: Any, thread: str, prompt: str, model: str, effort: str, timeout: float) -> dict[str, Any]:
    """The next turn of `thread`: its session is opened with this turn when Kiro Crew has none for it, at `model`
    and `effort` ("": the agent's own model, the gateway's default effort)."""
    key = ctx.turns.check_key(f"{ctx.name}-{KEPT}-{thread}")
    fresh = not ctx.turns.has_session(key)
    opened = {"cwd": os.path.realpath(ctx.data_dir / WORK_DIR), **({"model": model} if model else {}),
              **({"reasoning_effort_override": effort} if effort else {})}
    billed = seam.controls.build(ctx.name)
    try:
        reply, _ = await seam.turn(key, prompt, agent=MONITOR_AGENT, timeout_secs=timeout, cancel_ack_secs=5.0,
                                   open_kwargs=opened, controls=billed)
    finally:
        await billed.close()
    return {"reply": str(reply or ""), "credits": float(billed.credits or 0.0), "fresh": fresh}


async def ask(ctx: Any, caller: Any, body: Any) -> tuple[int, dict[str, Any]]:
    """One question, from `caller` (the app whose token the request carries): the HTTP status and the answer.

    200 {reply, credits, fresh}; 400 a question the gateway does not take; 403 not the app's own backend; 409 Kiro
    Crew refuses to run the agent (its spawn policy, the harness); 501 a thread, where Kiro Crew keeps none; 502 the
    turn failed; 503 no turn can be run now (the seam is not there, or the Crew is busy); 504 the turn outlasted its
    time and was stopped.

    `fresh`: the session began with this turn. In a thread that is news: the session that answered remembers nothing
    of the conversation so far."""
    if caller != ctx.name:
        return 403, {"code": "forbidden", "error": "only the app's own backend asks here"}
    why = problem(ctx)
    if why is not None:
        return 503, {"code": "unavailable", "error": why}
    question = _question(body)
    if isinstance(question, str):
        return 400, {"code": "invalid", "error": question}
    prompt, model, effort, timeout, thread = question
    seam = _seam(ctx) if thread else None
    if thread and seam is None:
        return 501, {"code": "no_threads", "error": NO_THREADS}
    try:
        os.makedirs(ctx.data_dir / WORK_DIR, exist_ok=True)
    except OSError as e:
        return 502, {"code": "failed", "error": f"the readers' directory cannot be made: {e}"[:500]}
    try:
        if thread:
            return 200, await _next(ctx, seam, thread, prompt, model, effort, timeout)
        done = await ctx.turns.pool(WIDTH).run(prompt, agent=READER_AGENT, label=LABEL, work_dir=WORK_DIR, model=model,
                                               effort=effort, timeout_secs=timeout)
    except asyncio.CancelledError:
        raise
    except TimeoutError:
        return 504, {"code": "timeout", "error": f"the turn had not ended after {timeout:g} s and was stopped"}
    except PermissionError as e:        # AgentTurnRefused
        return 409, {"code": "refused", "error": str(e)[:500]}
    except ValueError as e:             # a model or an effort Kiro Crew does not take
        return 400, {"code": "invalid", "error": str(e)[:500]}
    except Exception as e:  # noqa: BLE001 - whatever it was, the control plane is told: it decides what to do about it
        busy = type(e).__name__ == "TurnRefused"        # admission: the Crew runs all it will run at once
        return (503 if busy else 502), {"code": "busy" if busy else "failed", "error": f"{type(e).__name__}: {e}"[:500]}
    return 200, {"reply": str(done.reply or ""), "credits": float(getattr(done, "credits", 0.0) or 0.0), "fresh": True}


async def end(ctx: Any, caller: Any, thread: Any) -> tuple[int, dict[str, Any]]:
    """End the session kept for `thread`: 200 {ended}, false when there was none."""
    if caller != ctx.name:
        return 403, {"code": "forbidden", "error": "only the app's own backend asks here"}
    if not isinstance(thread, str) or not THREAD_RE.fullmatch(thread):
        return 400, {"code": "invalid", "error": "thread must be 1 to 200 of A-Z a-z 0-9 . _ -"}
    seam = _seam(ctx) if problem(ctx) is None else None
    key = f"{ctx.name}-{KEPT}-{thread}"
    if seam is None or not ctx.turns.has_session(key):
        return 200, {"ended": False}
    await seam.end(seam.sessions(), key, release=False)         # it never raises: a session that will not end is logged
    return 200, {"ended": True}


async def _post(request: Any, ctx: Any) -> Any:
    from aiohttp import web

    try:
        body = await request.json()
    except ValueError:
        body = None
    status, answer = await ask(ctx, request.get("app"), body)
    return web.json_response(answer, status=status)


async def _get(request: Any, ctx: Any) -> Any:
    from aiohttp import web

    if request.get("app") != ctx.name:
        return web.json_response({"code": "forbidden", "error": "only the app's own backend asks here"}, status=403)
    why = problem(ctx)
    return web.json_response({"ok": why is None, "problem": why, "agent": READER_AGENT,
                              "threads": why is None and _seam(ctx) is not None})


async def _delete(request: Any, ctx: Any) -> Any:
    from aiohttp import web

    status, answer = await end(ctx, request.get("app"), request.match_info.get("thread"))
    return web.json_response(answer, status=status)


def register_routes(ctx: Any) -> list[Route]:
    return [Route("POST", "/turns", _post), Route("GET", "/turns", _get), Route("DELETE", "/turns/{thread}", _delete)]
