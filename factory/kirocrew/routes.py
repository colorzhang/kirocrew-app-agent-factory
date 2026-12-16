"""The Kiro Crew app's own routes, mounted when settings.edge == "kirocrew" (factory/main.py).

  GET  /api/kirocrew/status   what the app's page needs before it frames the dashboard
  POST /api/kirocrew/ticket   a one-time ticket for the frame: only for the dashboard owner, through the API proxy
  GET  /kirocrew/enter        the frame redeems the ticket for a session cookie, takes Kiro Crew's theme, and goes on
                              to the dashboard
  POST /api/agent-tools       an agent's call of one of the agentTools app.json declares, relayed by the gateway
"""
from __future__ import annotations

import json
import re

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import HTMLResponse

from .. import auth
from ..core import Core
from . import edge, tools

SIGN_IN_MESSAGE = "agent-factory:signin"   # asks the app's page for a fresh ticket (ui/src/App.tsx)

_ENTER = """<!doctype html>
<html><head><meta charset="utf-8"><title>Agent Factory</title></head><body><script>
try { var prefs = __PREFS__; for (var k in prefs) localStorage.setItem(k, prefs[k]); } catch (e) {}
location.replace(__TARGET__);
</script></body></html>
"""

_EXPIRED = """<!doctype html>
<html><head><meta charset="utf-8"><meta name="color-scheme" content="dark light"><title>Agent Factory</title>
<style>body{font:14px/1.6 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh}
main{max-width:30rem;padding:2rem}</style></head><body><main><h1>Agent Factory</h1>
<p>This entry link has expired or was used already: reopen the Agent Factory page in Kiro Crew.</p>
<p>入口链接已过期或已用过：请在 Kiro Crew 里重新打开 Agent Factory 页面。</p></main>
<script>try { parent.postMessage({type: __SIGN_IN__, next: "/"}, "*"); } catch (e) {}</script>
</body></html>
"""


def _script_json(value: object) -> str:
    """JSON that cannot close the <script> element it is written into."""
    return json.dumps(value).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")


def safe_next(path: str) -> str:
    """Where the frame may go after signing in: a path of this origin. A backslash or whitespace would let the URL
    parser turn "/\\host" into "//host", another site."""
    ok = re.fullmatch(r"/(?![/\\])[^\s\\]{0,2000}", path) is not None and not path.startswith("/kirocrew/")
    return path if ok else "/"


def build_kirocrew_router(core: Core) -> APIRouter:
    router = APIRouter()

    @router.get("/api/kirocrew/status", dependencies=[Depends(auth.require_session)])
    async def status() -> dict:
        s = core.settings
        return {"ready": True, "mode": "factory" if core.orchestrator else "demo", "simulations": s.dev,
                "data_dir": str(s.data_dir), "region": s.region}

    @router.post("/api/kirocrew/ticket")
    async def ticket(request: Request) -> dict:
        if await edge.principal(request) != edge.OWNER:
            raise HTTPException(403, "only the Kiro Crew dashboard's owner opens the control room")
        return {"ticket": edge.mint_ticket(), "expires_in": edge.TICKET_S}

    @router.get("/kirocrew/enter", include_in_schema=False)
    async def enter(ticket: str = "", next_: str = Query("/", alias="next"), theme: str = "") -> HTMLResponse:
        headers = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
        if not edge.redeem_ticket(ticket):
            return HTMLResponse(_EXPIRED.replace("__SIGN_IN__", _script_json(SIGN_IN_MESSAGE)), 403, headers)
        # the dashboard reads this before its first paint (web/index.html); the frame's storage is its own. Its
        # language is not Kiro Crew's to set: what the person chose there with its own switch, Chinese until they do
        prefs = {"af.theme": theme} if theme in ("dark", "light") else {}
        page = _ENTER.replace("__PREFS__", _script_json(prefs)).replace("__TARGET__", _script_json(safe_next(next_)))
        response = HTMLResponse(page, headers=headers)
        auth.start_session(response)
        return response

    @router.post("/api/agent-tools")
    async def agent_tools(request: Request) -> dict:
        kind = await edge.principal(request)
        if kind != edge.AGENT_TOOL:
            raise HTTPException(401 if kind in (None, edge.INVALID) else 403,
                                "agent tools are called through Kiro Crew's gateway")
        try:
            body = json.loads(await request.body())
        except ValueError:
            raise HTTPException(400, "the body must be JSON") from None
        if not isinstance(body, dict) or not isinstance(body.get("tool"), str) or not isinstance(body.get("arguments"), dict):
            raise HTTPException(400, "the body must be {tool, arguments}")
        return await tools.call(core, body["tool"], body["arguments"])

    return router
