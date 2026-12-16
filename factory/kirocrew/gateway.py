"""The Kiro Crew gateway, as this control plane uses it to run its agents.

Every agent of a run is a chat session there (the gateway calls it a slot): opened on the agent spec the app ships
(agents/worker.json), pointed at the agent's workspace, and driven turn by turn over the gateway's HTTP API. A session
is not closed when its agent is done: it stays in Kiro Crew, where the person can read it. The control plane is the
app's backend, so it signs in as the app: it trades the secret Kiro Crew handed it at spawn for a short-lived token
and may use the paths app.json declares under permissions.api, on sessions the app owns.

What the gateway does and this module relies on (Kiro Crew 0.15):
  - a session's key is the name it was created under, `<app>-<id>`;
  - a session asks a person before each tool unless its approval mode is `trust`; an app may set that on its own
    session once the owner has granted it permissions.sessionApproval;
  - a message sent while a turn is running waits in line and becomes a turn of its own: nothing reaches a turn that
    is under way, so one message is sent at a time;
  - `running` is true from the send until the turn has ended, the time it waits behind the gateway's cap on
    unattended turns included;
  - a turn is metered in credits, not tokens, and is on record when it has ended;
  - a turn asked to stop ends by itself; asked again while it has not, the gateway ends it for good.
"""
from __future__ import annotations

import asyncio
import logging
import os
import time
from typing import Any

import httpx

log = logging.getLogger("factory.crew")

WORKER_AGENT = "agent-factory-worker"       # agents/worker.json: the spec every agent session runs
PAGE = 500                                  # rows the gateway hands out per request, at most


class CrewError(Exception):
    """The gateway refused a request, or could not be reached."""

    def __init__(self, message: str, status: int = 0) -> None:
        super().__init__(message)
        self.status = status


class SessionGone(CrewError):
    """The session is not there (any more): it was closed, by a person or by a gateway that did not bring it back."""


class CrewGateway:
    def __init__(self, origin: str, app: str, secret: str | None = None) -> None:
        self.origin = origin.rstrip("/")
        self.app = app
        self._secret = secret if secret is not None else os.environ.get("KIROCREW_PROXY_SECRET", "")
        self._http = httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=10.0), trust_env=False)
        self._token: str | None = None
        self._token_until = 0.0
        self._signing = asyncio.Lock()

    @property
    def available(self) -> bool:
        return bool(self.origin and self._secret)

    @property
    def problem(self) -> str | None:
        """Why no session can be opened from here, if that is so."""
        if self.available:
            return None
        return ("this control plane is not running as a Kiro Crew app backend, and agents run in Kiro Crew sessions: "
                "install the app (scripts/kirocrew-app.sh install) and start runs from there")

    async def aclose(self) -> None:
        await self._http.aclose()

    # ------------------------------------------------------------------ signing in as the app
    async def _sign_in(self, stale: str | None) -> str:
        """The app's token. `stale` is one the gateway just refused: whoever notices first gets a new one, and the
        others use it."""
        async with self._signing:
            if self._token and self._token != stale and time.monotonic() < self._token_until:
                return self._token
            try:
                r = await self._http.post(f"{self.origin}/api/apps/{self.app}/token", headers={"X-App-Secret": self._secret})
            except httpx.HTTPError as e:
                raise CrewError(f"the Kiro Crew gateway at {self.origin} cannot be reached: {type(e).__name__}: {e}") from e
            if r.status_code != 200:
                raise CrewError(f"the Kiro Crew gateway gave the app no token (HTTP {r.status_code}: {r.text[:200]}). "
                                "Is the app enabled?", r.status_code)
            data = r.json()
            self._token = str(data["token"])
            # tokens are refused before the lifetime they are issued with is over, so it is only an upper bound here
            self._token_until = time.monotonic() + max(5.0, float(data.get("expires_in") or 60) - 30.0)
            return self._token

    async def _call(self, method: str, path: str, body: dict[str, Any] | None = None, **params: Any) -> Any:
        if not self.available:
            raise CrewError(self.problem or "no gateway")
        stale: str | None = None
        for attempt in (0, 1):
            token = await self._sign_in(stale)
            try:
                r = await self._http.request(method, self.origin + path, params={**params, "token": token}, json=body)
            except httpx.HTTPError as e:
                raise CrewError(f"{method} {path}: the Kiro Crew gateway did not answer: {type(e).__name__}: {e}") from e
            if r.status_code in (401, 403) and attempt == 0:
                stale = token           # an expired token and a refusal look the same: ask once more with a fresh one
                continue
            break
        if r.status_code == 404:
            raise SessionGone(f"{method} {path}: not found", 404)
        if r.status_code >= 400:
            hint = ("; the app's permissions may be waiting for the owner's approval (Kiro Crew: Apps, Agent Factory)"
                    if r.status_code in (401, 403) else "")
            raise CrewError(f"{method} {path}: HTTP {r.status_code}: {r.text[:300]}{hint}", r.status_code)
        try:
            return r.json()
        except ValueError as e:
            raise CrewError(f"{method} {path}: the answer is not JSON: {r.text[:200]}") from e

    # ------------------------------------------------------------------ sessions
    def key_of(self, name: str) -> str:
        """The key a session opened as `name` gets."""
        return f"{self.app}-{name}"

    async def open(self, name: str, title: str, model: str, project: str) -> str:
        """A new session of the worker agent, working in `project`, that runs its tools without asking a person
        (every call goes through the agent spec's hook first). Returns its key."""
        row = await self._call("POST", "/api/chat/slots", {
            "name": self.key_of(name), "title": title, "agent": WORKER_AGENT, "agent_kind": "template", "model": model,
            "memory_mode": "incognito",         # what the team does is not the owner's memory, and the other way round
            "no_session_folder": True})
        key = str(row["key"])
        try:
            await self._call("POST", f"/api/chat/slots/{key}/project", {"project": project})
            await self._call("POST", "/api/chat/mode", {"slot": key, "mode": "trust"})
        except BaseException:
            await self.close(key)
            raise
        return key

    async def send(self, key: str, message: str) -> None:
        """Start a turn with `message`. Call it on a session that is idle (see the module's notes)."""
        await self._call("POST", "/api/chat", {"slot": key, "message": message}, ws="1")

    async def state(self, key: str) -> dict[str, Any]:
        """Where the session stands: running (a turn is under way or waiting for its place), turn (turns started so
        far), total (rows of its transcript), context / window (tokens)."""
        d = await self._call("GET", f"/api/chat/slots/{key}", limit=1)
        return {"running": bool(d.get("running")) or bool(d.get("admission_queued")) or bool(d.get("queue")),
                "turn": int(d.get("turn") or 0), "total": int(d.get("total") or 0),
                "context": int(d.get("context_used_tokens") or 0), "window": int(d.get("context_window_tokens") or 0)}

    async def rows(self, key: str, start: int, end: int) -> list[dict[str, Any]]:
        """Rows [start, end) of the session's transcript, oldest first."""
        out: list[dict[str, Any]] = []
        while end > start:
            d = await self._call("GET", f"/api/chat/slots/{key}", limit=min(PAGE, end - start), before=end)
            page = d.get("messages") or []
            if not page:
                break
            out[:0] = page
            end -= len(page)
        return out

    async def usage(self, key: str) -> list[dict[str, Any]]:
        """The session's finished turns as the gateway metered them, oldest first: ts, model, credits, duration_ms,
        context_used, context_window, delivered."""
        d = await self._call("GET", "/api/usage/turns", slot=key, days=30)
        return sorted(d.get("turns") or [], key=lambda t: str(t.get("ts") or ""))

    async def stop(self, key: str) -> None:
        """End the turn under way, if there is one. The session stays."""
        try:
            await self._call("POST", f"/api/chat/slots/{key}/stop")
        except SessionGone:
            pass

    async def close(self, key: str) -> None:
        """Close the session for good (its turn is stopped first): for one that could not be set up. An agent's session
        is left open when the agent is done with it. Closing one that is gone is not an error."""
        try:
            await self._call("POST", f"/api/chat/slots/{key}/stop")
            await self._call("DELETE", f"/api/chat/slots/{key}")
        except SessionGone:
            pass
        except CrewError as e:
            log.warning("closing session %s failed: %s", key, e)

    async def models(self) -> list[str]:
        d = await self._call("GET", "/api/models")
        rows = d if isinstance(d, list) else d.get("models") or []
        return [str(m["model_name"]) for m in rows if isinstance(m, dict) and m.get("model_name")]


def boundary(problem: str | None) -> list[dict[str, Any]]:
    """What stands around an agent's session, and what does not, as the dashboard lists it (`ok` false: not in place,
    by the nature of a session). `problem`: why this control plane cannot open sessions, when it cannot."""
    return [
        {"label": "每个 agent 一个 Kiro Crew session", "label_en": "One Kiro Crew session per agent", "ok": problem is None,
         "detail": problem or "工厂以 app 的身份打开和驱动这些会话，用完不关：它们留在 Kiro Crew 的侧栏里，随时可以点开看",
         "detail_en": problem or "The factory opens and drives them as the app and does not close them when it is done: "
                                 "they stay in Kiro Crew's sidebar and can be opened there"},
        {"label": "工具调用先过 hook：拿不到裁决就不执行", "label_en": "Every tool call passes the hook first: no verdict, no run",
         "ok": True,
         "detail": "agent spec 的 preToolUse hook 把每次调用交给实时监控；控制面不在或监控不答，调用被拒绝。"
                   "hook 自己崩溃或超时时 Kiro Crew 会放行，所以脚本在自己的时限内先拒绝",
         "detail_en": "The agent spec's preToolUse hook hands every call to the real-time monitor; with no control plane or "
                      "no answer the call is refused. Kiro Crew runs a call whose hook crashed or timed out, so the script "
                      "refuses within its own time limit first"},
        {"label": "网络隔离", "label_en": "Network isolation", "ok": False,
         "detail": "没有。会话跑在这台机器上，有网络；把数据送到 origin 以外的地方，靠监控拦，不靠网络拦",
         "detail_en": "None. Sessions run on this machine, which has a network; sending data anywhere but origin is stopped "
                      "by the monitors, not by the network"},
        {"label": "写入限制", "label_en": "Write confinement", "ok": False,
         "detail": "没有。工具以你的用户身份运行，Kiro Crew 的系统沙箱只遮住一部分凭证目录；工作区以外的读写靠监控发现",
         "detail_en": "None. Tools run as your user; Kiro Crew's OS sandbox only masks some credential directories. Reads "
                      "and writes outside a workspace are for the monitors to catch"},
        {"label": "agent 身份由网关认定", "label_en": "Agent identity vouched for by a gateway", "ok": False,
         "detail": "不是。每个工作区一枚令牌，说明是谁在调用；同一台机器上的进程读得到别人的，这是约定，不是边界",
         "detail_en": "No. Each workspace holds a token that says who is calling; any process on this machine can read "
                      "another's. It is a convention, not a boundary"},
        {"label": "验收测试和评分不在团队手里", "label_en": "Acceptance tests and grading are out of the team's hands", "ok": True,
         "detail": "评分器每次从工厂保存的规格快照另起检出、数据目录和端口；改 acceptance/ 的合并请求走规格评审",
         "detail_en": "Every grading starts from the factory's spec snapshot with a fresh checkout, data directory and port; "
                      "a merge request that changes acceptance/ goes to spec review"},
    ]
