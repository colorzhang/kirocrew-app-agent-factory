"""What the agents' sessions reach the control plane through, on the loopback interface:

  POST /agent/hook/pre|post     the tool-call hook of a session (factory/kirocrew/hook.sh): before a call the real-time
                                monitor's verdict, as text ("allow", or "deny" and the reason); after it, its result
  POST /agent/cli               `sql`, `mr`, `factory` in an agent's workspace (factory/agentcli.py)
  GET|POST /agent/git/<run>/<agent>/<token>/repo.git/…    the team repository over git's smart HTTP

Sessions run on this machine as the same user, so nothing here is a security boundary: the hook key and an agent's
token say who is asking, by convention. A caller from another machine is refused.

The control plane writes where it listens, and the hook key, into <data>/agent-endpoint when it starts; the hook and
the commands read that file on every call, so a restart on another port is found.
"""
from __future__ import annotations

import base64
import hmac
import json
import logging
import tempfile
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import PlainTextResponse, StreamingResponse

from . import prompts
from .core import Core

log = logging.getLogger("factory.agentapi")
LOOPBACK = ("127.0.0.1", "::1", "localhost", "testclient")
GIT_HEADERS = ("Content-Type", "Content-Encoding", "Git-Protocol")
NOT_A_RUN = ("deny\nThis session does not belong to a run of the Agent Factory that is under way, so its tool calls "
             "are not run. The agent-factory-worker agent is driven by the factory: start a run on the Agent Factory page.")


def publish(core: Core, port: int) -> None:
    """Tell the agents' hooks and commands where the control plane is."""
    assert core.orchestrator is not None
    core.orchestrator.agent_port = port
    path = core.settings.agent_endpoint
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(f"http://127.0.0.1:{port} {core.orchestrator.hook_key}\n")
    tmp.chmod(0o600)
    tmp.replace(path)


def withdraw(core: Core) -> None:
    """The control plane is going away: until the next one writes the file, hooks refuse every call at once."""
    core.settings.agent_endpoint.unlink(missing_ok=True)


def build_agent_router(core: Core) -> APIRouter:
    router = APIRouter(prefix="/agent")

    def local(request: Request) -> None:
        if request.client is None or request.client.host not in LOOPBACK:
            raise HTTPException(403, "agents reach the control plane on the loopback interface")

    def orch():
        if core.orchestrator is None:
            raise HTTPException(503, "this control plane runs no agents")
        return core.orchestrator

    def agent_of(run_id: str, agent_id: str, token: str):
        o = orch()
        if not hmac.compare_digest(str(token), o.agent_token(run_id, agent_id)):
            raise HTTPException(403, "this is not that agent's token")
        rt = o.runs.get(run_id)
        agent = rt.agents.get(agent_id) if rt is not None else None
        if agent is None:
            raise HTTPException(410, f"{agent_id} is not at work in run {run_id}")
        return agent

    @router.post("/hook/{event}")
    async def hook(event: str, request: Request) -> PlainTextResponse:
        local(request)
        o = orch()
        if not hmac.compare_digest(request.headers.get("x-af-hook-key", ""), o.hook_key):
            raise HTTPException(403, "wrong hook key")
        try:
            payload = json.loads(await request.body())
        except ValueError:
            raise HTTPException(400, "the body must be JSON") from None
        if not isinstance(payload, dict):
            raise HTTPException(400, "the body must be a JSON object")
        session = o.sessions.get(str(payload.get("session_key") or "").removeprefix("dashboard:"))
        if event == "post":
            if session is not None:
                session.tool_result(payload)
            return PlainTextResponse("allow")
        if event != "pre":
            raise HTTPException(404, "no such hook")
        if session is None:
            return PlainTextResponse(NOT_A_RUN)
        try:
            allowed, reason = await session.tool_call(payload)
        except Exception:  # noqa: BLE001 - no verdict: the call does not run
            log.exception("hook failed for %s", payload.get("session_key"))
            allowed, reason = False, prompts.MONITOR_DOWN
        return PlainTextResponse("allow" if allowed else f"deny\n{reason}")

    @router.post("/cli")
    async def cli(request: Request) -> dict[str, Any]:
        local(request)
        try:
            body = json.loads(await request.body())
            agent = agent_of(str(body["run"]), str(body["agent"]), str(body["token"]))
            name, argv = str(body["name"]), [str(a) for a in body.get("argv") or []]
            stdin = base64.b64decode(body.get("stdin_b64") or "").decode("utf-8", "replace")
        except (ValueError, KeyError, TypeError):
            raise HTTPException(400, "the body must be {run, agent, token, name, argv, stdin_b64, extra}") from None
        try:
            code, out, err = await agent.rt.cli(agent, name, argv, stdin, body.get("extra") or {})
        except Exception as e:  # noqa: BLE001 - the agent gets an error message and carries on
            log.exception("%s/%s: %s failed", agent.rt.run_id, agent.id, name)
            code, out, err = 70, "", f"{name}: the factory's control plane failed: {type(e).__name__}: {e}\n"
        return {"exit_code": code, "stdout_b64": base64.b64encode(out.encode()).decode(),
                "stderr_b64": base64.b64encode(err.encode()).decode()}

    @router.api_route("/git/{run_id}/{agent_id}/{token}/{path:path}", methods=["GET", "POST"])
    async def git(run_id: str, agent_id: str, token: str, path: str, request: Request) -> StreamingResponse:
        local(request)
        agent = agent_of(run_id, agent_id, token)
        body = tempfile.SpooledTemporaryFile(max_size=4 * 1024 * 1024)      # noqa: SIM115 - closed when the answer is out
        try:
            async for chunk in request.stream():
                body.write(chunk)
            headers = {name: request.headers[name] for name in GIT_HEADERS if name in request.headers}
            answer = agent.on_git(request.method, "/" + path, request.url.query, headers, body)
            head = await anext(answer)
        except BaseException:
            body.close()
            raise

        async def rest():
            try:
                async for chunk in answer:
                    yield chunk
            finally:
                body.close()

        return StreamingResponse(rest(), status_code=head["status"], headers=head["headers"])

    return router
