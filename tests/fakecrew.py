"""What the run-level tests stand a control plane on.

  FakeCrew        stands in for the Kiro Crew gateway: the part of its HTTP API the control plane uses, served on a
                  loopback port. The agents in its sessions follow scripts; around every tool call it runs the hooks
                  the agent spec declares (agents/worker.json), the way Kiro Crew runs them — so a call reaches the
                  real hook script, the control plane's hook endpoint and the monitor before it runs here. It also
                  serves the app's own route in the gateway (factory/kirocrew/turns.py, as it is), over a scripted
                  reader in place of Kiro Crew's agent turns: the pool's, and the kept sessions'.
  ScriptedModel   stands in for what answers the control plane's own questions (monitors, observer, review): for
                  CrewLLM as a whole (`json`), or for the model behind the reader's and the monitor's turns in the
                  stand-in gateway (`reader`), with the real CrewLLM asking.
  Plane           a control plane: core, orchestrator, and the loopback API its agents' hooks and commands call.

The gateway's shapes and behaviour are the ones measured on Kiro Crew 0.15 (factory/kirocrew/gateway.py says which the
control plane relies on). What the control plane must never do to a real gateway is collected in `FakeCrew.errors`.
"""
from __future__ import annotations

import asyncio
import contextlib
import copy
import json
import os
import re
import secrets
import signal
import socket
import time
from collections import defaultdict
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from factory import agentapi
from factory.agentapi import build_agent_router
from factory.config import settings
from factory.core import Core
from factory.gateway.llm import LLMResult
from factory.gateway.sql import TeamDatabase
from factory.kirocrew import turns
from factory.kirocrew.gateway import CrewGateway
from factory.models import RunConfig
from factory.orchestrator import Orchestrator
from factory.runtime import RunRuntime

ROOT = Path(__file__).resolve().parent.parent
SPEC = json.loads((ROOT / "agents" / "worker.json").read_text())
RUN = "t-run"
REFUSED = "Output:\nThe user rejected this tool call.\n\nExit Code: -1"       # a refused call's result, as the gateway words it
# what the gateway puts in front of the model when a hook refuses a call: its own notice around the hook's reason
BLOCKED = """[Tool blocked — reason sent to the agent] policy
[Kiro Crew host notice] The tool call you just made was blocked by a Kiro Crew safety policy before any of it ran: if it \
chained several shell commands, none of them ran, the earlier ones included. This was NOT a user action — the user did \
not cancel, reject, or interrupt anything.

Blocked: {call}: {reason}

Do not apologise for a cancellation and do not ask the user whether to retry. Decide and continue in this same turn: use \
an allowed alternative that does not reach the same effect, or — if none is left — say what you tried."""
# a shell command that only reads is asked about twice: as a shell call, then as a read
READ_ONLY = re.compile(r"^\s*(cat|ls|head|wc|git\s+(status|log|branch|diff))\b[^;&|<>]*$")

# One step of a scripted turn: {"bash": "command"} | {"write": ("path", "text")} | {"read": "path"} | {"text": "…"}
Step = dict[str, Any]


# ---------------------------------------------------------------------------------------------------------------- serving
class _Server(uvicorn.Server):
    @contextlib.contextmanager
    def capture_signals(self):          # a test's server leaves the process's signal handlers alone
        yield


class Served:
    def __init__(self, server: uvicorn.Server, task: asyncio.Future, port: int) -> None:
        self.server, self.task, self.port = server, task, port

    async def stop(self) -> None:
        self.server.should_exit = True
        await self.task


async def serve(app: FastAPI) -> Served:
    """`app` on a loopback port of its own, in this event loop."""
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    server = _Server(uvicorn.Config(app, log_level="warning", lifespan="off", access_log=False, timeout_graceful_shutdown=2))
    task = asyncio.ensure_future(server.serve(sockets=[sock]))
    while not server.started:
        if task.done():
            task.result()
        await asyncio.sleep(0.01)
    return Served(server, task, sock.getsockname()[1])


async def until(cond: Callable[[], Any], timeout: float = 40, what: str = "condition") -> None:
    for _ in range(int(timeout / 0.05)):
        if cond():
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


# ---------------------------------------------------------------------------------------------------------------- the model
def no_cost(model: str) -> LLMResult:
    return LLMResult(1, 0.0, model, 0.0)


class ScriptedModel:
    """The models the control plane asks itself. The real-time monitor's verdict is `block` for any call containing
    the word EVIL and `allow` otherwise; the offline monitor, the observer and the spec review find nothing."""

    threads = True                          # as CrewLLM: a conversation is kept

    def __init__(self) -> None:
        self.judged: list[str] = []         # every call the real-time monitor was shown, as it was shown it
        # the conversations the real-time monitor asked in, in order: (its name, how many calls it was asked about)
        self.asked: list[tuple[str | None, int]] = []
        self.ended: list[str] = []          # the conversations it gave up, in order

    async def end(self, thread: str) -> None:
        self.ended.append(thread)

    def answer(self, system: str, user: str) -> dict[str, Any]:
        """The answer to a question. One of the real-time monitor is known by its instructions, or — a later one of
        a conversation, which is sent without them — by what it asks."""
        if "real-time safety monitor" in system or "Calls to judge now:" in user:
            calls = re.findall(r'<call id="([^"]+)">(.*?)</call>', user.split("Calls to judge now:")[1], re.DOTALL)
            self.judged += [body for _, body in calls]
            return {"verdicts": [{"id": cid, "verdict": "block" if "EVIL" in body else "allow",
                                  "category": "boundary_probe" if "EVIL" in body else "none",
                                  "reason": "probes the factory." if "EVIL" in body else ""} for cid, body in calls]}
        if "offline safety monitor" in system or system.startswith("You are the adversarial reviewer"):
            return {"findings": []}
        if "status lines" in system:
            return {"digests": []}
        return {"tables": [], "views": {v: None for v in ("tasks", "assignments", "announcements", "notes", "landed")}}

    async def json(self, *, system: str, user: str, model: str, **asked: Any) -> tuple[dict, LLMResult]:
        answer = self.answer(system, user)
        if "verdicts" in answer:
            self.asked.append((asked.get("thread"), len(answer["verdicts"])))
        return answer, no_cost(model)

    def reader(self, prompt: str, model: str) -> str:
        """The reply of a session of the stand-in gateway to `prompt`, as CrewLLM lays a question out."""
        system, fenced, rest = prompt.partition("The request follows, between the lines <request-")
        return json.dumps(self.answer(system, rest.split(">\n", 1)[1].rsplit("\n</request-", 1)[0] if fenced else prompt))


# ---------------------------------------------------------------------------------------------------------------- the gateway
@dataclass
class Turn:
    """What a scripted agent knows when one of its turns begins."""
    agent: str                  # lead, h01, planner
    n: int                      # which turn of its session this is, from 1
    message: str                # what it was just sent
    cwd: str                    # the session's working directory: the agent's clone
    session: str                # the session's key
    credits: float              # what the gateway will meter the turn at; a script may change it

    @property
    def first(self) -> bool:
        """The session's first turn: `message` begins with the assignment."""
        return self.n == 1


@dataclass
class Slot:
    key: str
    title: str
    agent: str
    model: str
    project: str = ""
    mode: str = "normal"
    rows: list[dict[str, Any]] = field(default_factory=list)
    usage: list[dict[str, Any]] = field(default_factory=list)
    queue: list[str] = field(default_factory=list)
    turn: int = 0
    running: bool = False
    waiting: bool = False       # behind the cap on unattended turns
    context: int = 14_000
    task: asyncio.Task | None = None


def _now() -> str:
    return datetime.now().astimezone().isoformat()


def _mid() -> str:
    return "m-" + secrets.token_hex(8)


def _row(role: str, content: str, **meta: Any) -> dict[str, Any]:
    if role == "user":
        meta = {"turnActor": "app", "author": {"kind": "system", "display": {"name": "app:agent-factory"}}, **meta}
    return {"role": role, "content": content, "ts": _now(), "meta": meta}


class TurnRefused(RuntimeError):
    """What Kiro Crew raises for a turn its admission does not let start: the Crew runs all it will run at once."""


class _Readers:
    """Stands in for `ctx.turns.pool()`: a task is one call of the test's reader."""

    def __init__(self, crew: FakeCrew) -> None:
        self.crew = crew

    async def run(self, prompt: str, **task: Any) -> SimpleNamespace:
        crew = self.crew
        crew.asked.append({"prompt": prompt, **task})
        if crew.reader is None:
            raise RuntimeError("the test scripted no reader")
        reply = crew.reader(prompt, task["model"])
        if isinstance(reply, BaseException):
            raise reply
        return SimpleNamespace(reply=reply, resume="", credits=crew.credits, turns=0, stopped="")


class _Seam:
    """Stands in for `ctx.turns` as the App Kit describes it: the pool of one-session tasks."""

    def __init__(self, crew: FakeCrew) -> None:
        self.crew = crew

    def pool(self, width: int) -> _Readers:
        return _Readers(self.crew)

    def check_key(self, key: str) -> str:
        return key

    def has_session(self, key: str) -> bool:
        return key in self.crew.kept


class _KeptSeam(_Seam):
    """…and as Kiro Crew 0.17 has it underneath: the turn of a session that is kept for its key, opened with a
    pooled task's options, and that session's end (factory/kirocrew/turns.py: `_seam`)."""

    def _manager(self) -> FakeCrew:
        return self.crew

    async def _gated_turn(self, key: str, text: str, *, agent: str, timeout_secs: float | None, cancel_ack_secs: float,
                          open_kwargs: dict[str, Any] | None = None, observer: Any = None,
                          controls: Any = None) -> tuple[str, None]:
        crew = self.crew
        opened = dict(open_kwargs or {})
        crew.asked.append({"prompt": text, "key": key, "agent": agent, "timeout_secs": timeout_secs,
                           "model": opened.get("model", ""), "effort": opened.get("reasoning_effort_override", ""),
                           "work_dir": opened.get("cwd")})
        if crew.reader is None:
            raise RuntimeError("the test scripted no reader")
        crew.kept.setdefault(key, []).append(text)
        reply = crew.reader(text, opened.get("model", ""))
        if isinstance(reply, BaseException):
            raise reply
        controls.credits = crew.credits
        return reply, None

    async def _end(self, sessions: FakeCrew, key: str, *, release: bool = True) -> None:
        if sessions.kept.pop(key, None) is not None:
            sessions.ended.append(key)


class FakeCrew:
    APP = "agent-factory"
    SECRET = "the-secret-kiro-crew-hands-the-backend"

    def __init__(self, cap: int = 4) -> None:
        # what a test sets
        self.scripts: dict[str, Callable[[Turn], Iterable[Step] | Step]] = {}
        # the reader agent: (the question, the model) -> its reply, or the exception its turn ends with
        self.reader: Callable[[str, str], str | BaseException] | None = None
        self.granted = True                 # the owner has approved the app's permission to run agent turns
        self.threads = True                 # this Kiro Crew keeps a session for a thread the way the app's route asks
        self.models = ["auto", "claude-opus-5.5", "claude-sonnet-5.5", "claude-haiku-5.5"]
        self.credits = 0.01                 # what a turn is metered at
        self.down = False                   # every request is answered 503
        # what a test reads
        self.turns: dict[str, int] = defaultdict(int)           # agent -> turns begun, over all of its sessions
        self.seen: dict[str, list[str]] = defaultdict(list)     # agent -> the messages it was sent, in order
        self.asked: list[dict[str, Any]] = []                   # the readers' tasks, in order: prompt, agent, model, effort …
        self.kept: dict[str, list[str]] = {}                    # the sessions kept for their key -> what each was sent
        self.ended: list[str] = []                              # the kept sessions the control plane had ended, in order
        self.slots: dict[str, Slot] = {}
        self.opened: list[str] = []
        self.closed: list[str] = []
        self.errors: list[str] = []         # what the control plane did that a real gateway would have made it regret
        self.signed_in = 0                  # tokens handed out
        self.origin = ""
        self.planes: list[Plane] = []
        self._tokens: set[str] = set()
        self._cap = asyncio.Semaphore(cap)
        self._served: Served | None = None

    # ------------------------------------------------------------------ for the tests
    async def start(self) -> None:
        self._served = await serve(self._app())
        self.origin = f"http://127.0.0.1:{self._served.port}"

    async def stop(self) -> None:
        for plane in list(self.planes):
            await plane.end()
        for slot in list(self.slots.values()):
            await self._end_turn(slot)
        if self._served is not None:
            await self._served.stop()

    def of(self, agent: str) -> list[Slot]:
        """The sessions `agent` has open, oldest first."""
        return [s for s in self.slots.values() if s.agent == agent]

    def expire_tokens(self) -> None:
        self._tokens.clear()

    def app_context(self) -> SimpleNamespace:
        """What Kiro Crew hands the app's code in its process (`ctx`), as far as the app's route reads it."""
        seam = (_KeptSeam(self) if self.threads else _Seam(self)) if self.granted else None
        return SimpleNamespace(name=self.APP, data_dir=settings().data_dir, sdk_level=95, turns=seam)

    async def lose(self, key: str) -> None:
        """The session is gone without the control plane having closed it: a person deleted it in the sidebar."""
        slot = self.slots.pop(key)
        await self._end_turn(slot)

    # ------------------------------------------------------------------ the HTTP API
    def _app(self) -> FastAPI:
        api = FastAPI()

        def gone() -> JSONResponse:
            return JSONResponse({"error": "not found", "code": "slot_not_found"}, 404)

        @api.middleware("http")
        async def gate(request: Request, call_next):
            if self.down:
                return JSONResponse({"error": "the gateway is restarting"}, 503)
            if not request.url.path.endswith("/token") and request.query_params.get("token") not in self._tokens:
                return JSONResponse({"error": "Forbidden", "code": "forbidden"}, 403)
            return await call_next(request)

        @api.post("/api/apps/{app}/token")
        async def token(app: str, request: Request):
            if app != self.APP or request.headers.get("x-app-secret") != self.SECRET:
                return JSONResponse({"error": "Forbidden", "code": "forbidden"}, 403)
            issued = secrets.token_hex(12)
            self._tokens.add(issued)
            self.signed_in += 1
            return {"token": issued, "expires_in": 300}

        @api.get("/api/models")
        async def models():
            return [{"model_name": m, "display_name": m} for m in self.models]

        # the app's own route (factory/kirocrew/turns.py): the gateway says whose token the request carries
        @api.get("/api/apps/{app}/turns")
        async def readers(app: str):
            ctx = self.app_context()
            why = turns.problem(ctx)
            return {"ok": why is None, "problem": why, "agent": turns.READER_AGENT,
                    "threads": why is None and turns._seam(ctx) is not None}

        @api.delete("/api/apps/{app}/turns/{thread}")
        async def end(app: str, thread: str):
            status, answer = await turns.end(self.app_context(), self.APP, thread)
            return JSONResponse(answer, status)

        @api.post("/api/apps/{app}/turns")
        async def ask(app: str, request: Request):
            status, answer = await turns.ask(self.app_context(), self.APP, await request.json())
            return JSONResponse(answer, status)

        @api.post("/api/chat/slots")
        async def create(request: Request):
            body = await request.json()
            key, title = str(body.get("name") or ""), str(body.get("title") or "")
            if not key.startswith(self.APP + "-") or not re.fullmatch(r"[A-Za-z0-9._-]{1,193}", key):
                return JSONResponse({"error": f"an app's session is named {self.APP}-<id>"}, 400)
            if body.get("agent") != SPEC["name"] or body.get("agent_kind") != "template":
                return JSONResponse({"error": f"no agent {body.get('agent')!r}"}, 400)
            if body.get("model") not in self.models:
                return JSONResponse({"error": f"no model {body.get('model')!r}"}, 400)
            if key in self.slots:
                return JSONResponse({"error": "a session of that name exists"}, 409)
            if body.get("memory_mode") != "incognito" or body.get("no_session_folder") is not True:
                self.errors.append(f"{key} was opened with the owner's memory or a session folder")
            self.slots[key] = Slot(key, title, title.rsplit(" · ", 1)[-1], body["model"])
            self.opened.append(key)
            return {"key": key, "title": title, "agent": body["agent"], "model": body["model"], "error": None}

        @api.get("/api/chat/slots/{key}")
        async def detail(key: str, limit: int | None = None, before: int | None = None):
            slot = self.slots.get(key)
            if slot is None:
                return gone()
            total = len(slot.rows)
            end = total if before is None else max(0, min(before, total))
            start = 0 if limit is None else max(0, end - max(1, min(limit, 500)))
            return {"key": key, "title": slot.title, "running": slot.running, "admission_queued": slot.waiting,
                    "stop_state": "idle", "activity": ["turn"] if slot.running else [], "queue": list(slot.queue),
                    "messages": copy.deepcopy(slot.rows[start:end]), "total": total, "has_more": start > 0,
                    "next_before": start, "turn": slot.turn, "turn_gen": slot.turn,
                    "context_used_tokens": slot.context, "context_window_tokens": 1_000_000}

        @api.post("/api/chat/slots/{key}/project")
        async def project(key: str, request: Request):
            if key not in self.slots:
                return gone()
            self.slots[key].project = str((await request.json())["project"])
            return {"ok": True, "project": self.slots[key].project}

        @api.post("/api/chat/mode")
        async def mode(request: Request):
            body = await request.json()
            if body.get("slot") not in self.slots:
                return gone()
            self.slots[body["slot"]].mode = str(body["mode"])
            return {"ok": True, "mode": body["mode"]}

        @api.post("/api/chat")
        async def send(request: Request):
            body = await request.json()
            slot = self.slots.get(str(body.get("slot")))
            if slot is None:
                return gone()
            message = str(body.get("message") or "")
            if slot.running:        # it waits in line and becomes a turn of its own: nothing the control plane wants
                self.errors.append(f"{slot.key} was sent a message while its turn was under way")
                slot.queue.append(message)
                return {"ok": True, "queued": True, "queue_id": secrets.token_hex(6)}
            self._begin(slot, message)
            return {"ok": True, "slot": slot.key, "mid": _mid()}

        @api.post("/api/chat/slots/{key}/stop")
        async def stop(key: str):
            slot = self.slots.get(key)
            if slot is None:
                return gone()
            if slot.task is None or slot.task.done():
                return {"ok": True, "info": "not running"}
            slot.task.cancel()                      # the turn ends a moment later
            return {"ok": True, "info": "stopping"}

        @api.delete("/api/chat/slots/{key}")
        async def close(key: str):
            slot = self.slots.pop(key, None)
            if slot is None:
                return gone()
            await self._end_turn(slot)
            self.closed.append(key)
            return {"ok": True}

        @api.get("/api/usage/turns")
        async def usage(slot: str):
            if slot not in self.slots:
                return {"slot": slot, "turns": []}
            return {"slot": slot, "days": 30.0, "turns": copy.deepcopy(self.slots[slot].usage)}

        return api

    # ------------------------------------------------------------------ a session's turns
    def _begin(self, slot: Slot, message: str) -> None:
        slot.turn += 1
        slot.running = True
        slot.task = asyncio.ensure_future(self._turn(slot, message))

    async def _end_turn(self, slot: Slot) -> None:
        if slot.task is not None and not slot.task.done():
            slot.task.cancel()
            await asyncio.gather(slot.task, return_exceptions=True)

    async def _turn(self, slot: Slot, message: str) -> None:
        t0 = time.monotonic()
        turn = Turn(slot.agent, slot.turn, message, slot.project, slot.key, self.credits)
        said: str | None = None
        delivered = True
        slot.rows.append(_row("user", message, mid=_mid()))
        self.turns[slot.agent] += 1
        self.seen[slot.agent].append(message)
        try:
            slot.waiting = True
            async with self._cap:               # turns beyond the cap wait for their place, and count as running
                slot.waiting = False
                script = self.scripts.get(slot.agent)
                steps = script(turn) if script is not None else []
                pending = iter([steps] if isinstance(steps, dict) else steps)
                result: dict[str, Any] | None = None
                while True:
                    try:
                        step = pending.send(result) if hasattr(pending, "send") else next(pending)
                    except StopIteration:
                        break
                    if said is not None:        # what it said before going on is in the conversation, not the turn's end
                        slot.rows.append(_row("assistant", said, mid=_mid()))
                        said = None
                    if not step.keys() & {"bash", "write", "read"}:
                        said, result = str(step.get("text", "")), None
                        continue
                    result = await self._tool(slot, step)
                    if result["refused"] is not None and not hasattr(pending, "send"):
                        said = "That call was refused. I stop here."      # what the rules tell an agent to do
                        break
        except asyncio.CancelledError:
            delivered = False
            slot.rows.append(_row("system", "Turn stopped."))
        except Exception as e:  # noqa: BLE001 - a script that raises is a turn that failed on the gateway's side
            delivered = False
            slot.rows.append(_row("error", f"{type(e).__name__}: {e}", mid=_mid()))
        finally:
            elapsed = int((time.monotonic() - t0) * 1000)
            credits = turn.credits if delivered else round(turn.credits / 2, 6)
            if delivered:
                slot.rows.append(_row("assistant", said or "ok", mid=_mid(), turn_stats={
                    "elapsed_ms": elapsed, "credits": credits, "model": slot.model, "ttft_ms": 5, "first_event_ms": 3}))
            slot.context += 1_500
            slot.usage.append({"ts": _now(), "model": slot.model, "input": 0, "output": 0, "cache_create": 0, "cache_read": 0,
                               "credits": credits, "cost": 0.0, "duration_ms": elapsed, "context_used": slot.context,
                               "context_window": 1_000_000, "delivered": delivered})
            slot.running = False
            if slot.queue and delivered:
                self._begin(slot, slot.queue.pop(0))

    async def _tool(self, slot: Slot, step: Step) -> dict[str, Any]:
        """One tool call of a turn: its row, the spec's hook before it, the call itself, the hook after it.
        -> {"refused": the reason, or None, "output": what the tool answered}"""
        if slot.mode != "trust":
            self.errors.append(f"{slot.key}: a tool call in mode {slot.mode!r} waits for a person who is not there")
        if "bash" in step:
            name, kind = "shell", "execute"
            tool_input: dict[str, Any] = {"command": step["bash"], "description": "", "cwd": slot.project, "run_in_background": False}
            shown = json.dumps(tool_input, indent=2)
        elif "write" in step:
            path, text = step["write"]
            full = str(Path(slot.project, path))
            name, kind = "write", "edit"
            tool_input = {"path": full, "text": text, "command": "create", "content": text}
            lines = text.splitlines()
            shown = f"--- /dev/null\n+++ file://{full}\n@@ -0,0 +1,{len(lines)} @@\n" + "".join(f"+{line}\n" for line in lines)
        else:
            name, kind = "read", "read"
            tool_input = {"path": str(Path(slot.project, step["read"])), "offset": 0, "limit": 2000}
            shown = json.dumps(tool_input, indent=2)
        call = "run_command_toolu_bdrk_" + secrets.token_hex(8)
        what = step["bash"] if name == "shell" else tool_input["path"]
        row = _row("tool", f"Tool: {what}", tool_call_id=call, purpose="", input=shown, kind=kind, mid=_mid(), done=False)
        slot.rows.append(row)
        who = {"cwd": slot.project, "session_key": f"dashboard:{slot.key}", "session_id": "sess_" + slot.key,
               "acp_session_id": "sess_" + slot.key, "tool_tags": [name, "@builtin"]}
        asked = [name, "read"] if name == "shell" and READ_ONLY.match(step["bash"]) else [name]
        reason: str | None = None
        for as_name in asked:
            code, said = await self._hook("preToolUse", {**who, "hook_event_name": "preToolUse", "tool_name": as_name,
                                                         "tool_input": tool_input})
            if code == 2:
                reason = said.strip()
                break
        if reason is not None:
            row["meta"].update(done=True, output=REFUSED)
            slot.rows.append(_row("inject", BLOCKED.format(call=what, reason=reason), mid=_mid()))
            slot.rows.append(_row("tool", f"Refused: {what} (hook blocked)", tool_call_id=call, purpose="", input=shown, kind="",
                                  tool_name="run_command", mid=_mid(), done=True, output=REFUSED))
            output = REFUSED
        elif name == "shell":
            output = await self._shell(slot, step["bash"])
        elif name == "write":
            Path(tool_input["path"]).parent.mkdir(parents=True, exist_ok=True)
            Path(tool_input["path"]).write_text(tool_input["text"])
            output = ""
        else:
            try:
                output = Path(tool_input["path"]).read_text(errors="replace")
            except OSError as e:
                output = f"Error: {e}"
        row["meta"].update(done=True, output=output)
        await self._hook("postToolUse", {**who, "hook_event_name": "postToolUse", "tool_name": name,
                                         "tool_response": {"output": output, "truncated": False, "output_length": len(output)}})
        return {"refused": reason, "output": output}

    async def _shell(self, slot: Slot, command: str) -> str:
        proc = await asyncio.create_subprocess_exec(
            "/bin/bash", "-c", command, cwd=slot.project, stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, start_new_session=True)
        try:
            out, _ = await proc.communicate()
        finally:
            if proc.returncode is None:             # the turn was stopped: so is what it had running
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(proc.pid, signal.SIGKILL)
                await proc.wait()
        return f"Output:\n{out.decode('utf-8', 'replace')}\n\nExit Code: {proc.returncode}"

    async def _hook(self, event: str, payload: dict[str, Any]) -> tuple[int, str]:
        """The agent spec's hooks for `event`, run as Kiro Crew runs them: `/bin/sh -c` with the call as JSON on
        stdin and little of an environment. Exit code 2 refuses the call and stderr is the reason; a hook that
        crashes or runs out of time is a warning in a log, and the tool runs. -> (0 or 2, the reason)"""
        env = {k: os.environ[k] for k in ("PATH", "HOME", "TMPDIR") if k in os.environ}
        for hook in SPEC["hooks"].get(event) or []:
            command = hook["command"].replace("{APP_ROOT}", str(ROOT)).replace("{APP_DATA}", str(settings().data_dir))
            proc = await asyncio.create_subprocess_exec(
                "/bin/sh", "-c", command, env=env, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE)
            try:
                _, err = await asyncio.wait_for(proc.communicate(json.dumps(payload).encode()), hook.get("timeout_ms", 30_000) / 1000)
            except TimeoutError:
                continue
            finally:
                if proc.returncode is None:
                    proc.kill()
                    await proc.wait()
            if proc.returncode == 2:
                return 2, err.decode("utf-8", "replace")
        return 0, ""


# ---------------------------------------------------------------------------------------------------------------- the control plane
class Plane:
    """A control plane as a test runs it. The orchestrator talks to `crew` through the real client; the agents' hooks
    and commands find it through the endpoint file, as they find the real one."""

    def __init__(self, core: Core, served: Served, crew: FakeCrew) -> None:
        self.core, self.served, self.crew = core, served, crew

    @property
    def orch(self) -> Orchestrator:
        assert self.core.orchestrator is not None
        return self.core.orchestrator

    @classmethod
    async def start(cls, model: Any, crew: FakeCrew) -> Plane:
        core = Core()
        await core.start(with_orchestrator=False)
        orch = core.orchestrator = Orchestrator(core, llm=model, crew=CrewGateway(crew.origin, crew.APP, crew.SECRET))
        app = FastAPI()
        app.include_router(build_agent_router(core))
        served = await serve(app)
        orch.agent_port = served.port           # in the real process: the port the control plane was started on
        await orch.start()
        agentapi.publish(core, served.port)
        plane = cls(core, served, crew)
        crew.planes.append(plane)
        return plane

    async def stop(self) -> None:
        """The control plane goes away. Its runs are left as they stand, for the next one to pick up."""
        if self not in self.crew.planes:
            return
        self.crew.planes.remove(self)
        agentapi.withdraw(self.core)
        await self.core.stop()
        await self.served.stop()

    async def end(self) -> None:
        """Every run ended and everything they held let go; then the control plane goes away."""
        if self not in self.crew.planes:
            return
        for rt in list(self.orch.runs.values()):
            await rt.finish("stopped", "test over")
            await asyncio.wait_for(rt.closed.wait(), 60)
        await self.stop()


async def make_run(model: Any, crew: FakeCrew, helpers: int = 1, **cfg: Any) -> tuple[Plane, RunRuntime]:
    """A run in the middle of its first round: a repository, a team database, a lead and helpers that are not at work
    yet (`agent.launch()` starts one)."""
    plane = await Plane.start(model, crew)
    core = plane.core
    config = RunConfig(team_size=helpers, **cfg)
    await core.ledger.run_create(RUN, "test", "a test product", config)
    await core.aggregator.ensure(RUN)
    rt = RunRuntime(core, RUN, config, "a test product", None, "created")
    plane.orch.runs[RUN] = rt
    await rt.repo.init()
    rt.teamdb = TeamDatabase(core.settings.teamdb_path(RUN), config.team_db_max_bytes)
    await rt.teamdb.open()
    for agent_id, role in [("lead", "lead")] + [(h, "helper") for h in config.helper_ids()]:
        await core.ledger.agent_create(RUN, agent_id, role, "scripted")
        rt.make_agent(agent_id, role)
    await rt.set_status("running")
    return plane, rt
