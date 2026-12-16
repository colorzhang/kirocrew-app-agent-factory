"""The Kiro Crew app's door (factory/kirocrew): the gateway's signatures are the only way in without a session, the
framed dashboard's ticket opens one session once, its cookie crosses sites but not origins, and every agent tool the
manifest declares has a handler. Signatures are made here exactly as Kiro Crew's gateway makes them
(kiro_crew/apps/proxy_auth.py)."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import secrets
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
from fastapi import FastAPI, HTTPException

from factory.kirocrew import edge

ROOT = Path(__file__).resolve().parent.parent
SECRET = "test-app-secret"


def sign(method: str, target: str, body: bytes = b"", kind: str = edge.OWNER, *, key: str = SECRET,
         now: float | None = None) -> dict[str, str]:
    """The headers Kiro Crew's API proxy adds to a request it forwards (v2 signature, nonce, principal claim)."""
    ts = int(time.time() if now is None else now)
    nonce, digest = secrets.token_hex(16), hashlib.sha256(body).hexdigest()
    v2 = hmac.new(key.encode(), f"v2:{ts}:{nonce}:{method}:{target}:{digest}".encode(), hashlib.sha256).hexdigest()
    claim = {"version": 1, "kind": kind, "ownerId": "owner-1" if kind == edge.OWNER else "", "issuedAt": ts,
             "requestId": secrets.token_hex(16)}
    encoded = base64.urlsafe_b64encode(json.dumps(claim, sort_keys=True, separators=(",", ":")).encode()).decode().rstrip("=")
    message = "\n".join(("kirocrew-proxy-principal-v1", str(ts), method, target, digest, encoded))
    mac = hmac.new(key.encode(), message.encode(), hashlib.sha256).hexdigest()
    return {"X-KiroCrew-Proxy-V2": f"{ts}:{v2}", "X-KiroCrew-Proxy-Nonce": nonce, "X-KiroCrew-Principal": f"{encoded}.{mac}"}


def verify(headers: dict[str, str], method: str, target: str, body: bytes = b"", now: float | None = None,
           cache: edge.ReplayCache | None = None) -> bool:
    return edge.verify_request(headers["X-KiroCrew-Proxy-V2"], headers["X-KiroCrew-Proxy-Nonce"], method=method,
                               target=target, body=body, key=SECRET, now=time.time() if now is None else now,
                               nonces=cache or edge.ReplayCache())


def test_a_signed_request_verifies_once_and_only_as_sent():
    h = sign("POST", "/api/runs?x=1", b'{"a":1}')
    cache = edge.ReplayCache()
    assert verify(h, "POST", "/api/runs?x=1", b'{"a":1}', cache=cache)
    assert not verify(h, "POST", "/api/runs?x=1", b'{"a":1}', cache=cache)          # the nonce is spent
    assert not verify(h, "POST", "/api/runs?x=1", b'{"a":2}')                       # another body
    assert not verify(h, "POST", "/api/runs?x=2", b'{"a":1}')                       # another target
    assert not verify(h, "GET", "/api/runs?x=1", b'{"a":1}')                        # another method
    assert not verify(sign("POST", "/api/runs", key="other"), "POST", "/api/runs")  # another app's secret
    assert not verify(sign("GET", "/api/runs", now=time.time() - 120), "GET", "/api/runs")


def test_the_principal_claim_names_who_the_gateway_authenticated():
    for kind in (edge.OWNER, edge.AGENT_TOOL, "none"):
        h = sign("GET", "/api/runs", kind=kind)
        ids = edge.ReplayCache()
        got = edge.verify_principal(h["X-KiroCrew-Principal"], method="GET", target="/api/runs", body=b"", key=SECRET,
                                    now=time.time(), ids=ids)
        assert got == kind
        assert edge.verify_principal(h["X-KiroCrew-Principal"], method="GET", target="/api/runs", body=b"",
                                     key=SECRET, now=time.time(), ids=ids) is None        # replayed
    h = sign("GET", "/api/runs")
    assert edge.verify_principal(h["X-KiroCrew-Principal"], method="GET", target="/api/system", body=b"", key=SECRET,
                                 now=time.time(), ids=edge.ReplayCache()) is None         # bound to its target


def test_a_ticket_opens_one_session_in_time(monkeypatch):
    monkeypatch.setenv(edge.SECRET_ENV, SECRET)
    ticket = edge.mint_ticket()
    assert edge.redeem_ticket(ticket)
    assert not edge.redeem_ticket(ticket)                                          # used up
    assert not edge.redeem_ticket(edge.mint_ticket(now=time.time() - edge.TICKET_S - 1))
    payload, _, mac = edge.mint_ticket().rpartition(".")
    assert not edge.redeem_ticket(f"{payload}.{'0' * len(mac)}")                    # forged
    stale = edge.mint_ticket()
    monkeypatch.setenv(edge.SECRET_ENV, "rotated")
    assert not edge.redeem_ticket(stale)                                           # the app's secret changed


def test_every_declared_agent_tool_has_a_handler_and_the_operator_mounts_it():
    from factory.kirocrew.tools import TOOLS

    manifest = json.loads((ROOT / "app.json").read_text())
    declared = {t["name"] for t in manifest["agentTools"]["tools"]}
    assert declared == set(TOOLS)
    operator = json.loads((ROOT / "agents" / "operator.json").read_text())
    assert {f"@kirocrew-core/{name}" for name in declared} <= set(operator["tools"])


async def test_an_action_that_outlasts_the_gateway_answers_in_time_and_carries_on(monkeypatch):
    from factory.kirocrew import tools

    monkeypatch.setattr(tools, "ANSWER_S", 0.05)
    suspended = asyncio.Event()

    class Orchestrator:
        async def pause(self, run_id: str, reason: str) -> None:
            await asyncio.sleep(0.3)                   # stopping every agent's turn takes its time
            suspended.set()

        async def resume(self, run_id: str) -> None:
            raise HTTPException(409, "cannot resume a run that is running")

    core = SimpleNamespace(orchestrator=Orchestrator())
    reply = await tools.call(core, "agent_factory_control", {"run_id": "r", "action": "pause"})
    assert reply["pending"] and not suspended.is_set()
    await asyncio.wait_for(suspended.wait(), 3)         # answered, and still carried out
    assert await tools.call(core, "agent_factory_control", {"run_id": "r", "action": "resume"}) == {
        "error": "cannot resume a run that is running", "status": 409}


async def test_the_dashboard_and_agent_tools_through_kiro_crew(control_db, monkeypatch):
    monkeypatch.setenv("AF_EDGE", "kirocrew")
    monkeypatch.setenv(edge.SECRET_ENV, SECRET)
    from factory import config, devsim
    from factory.api import build_router
    from factory.core import Core
    from factory.kirocrew.routes import build_kirocrew_router

    config.settings.cache_clear()
    core = Core()
    await core.start(with_orchestrator=False)       # demo mode: simulations only
    app = FastAPI()
    app.include_router(build_router(core))
    app.include_router(build_kirocrew_router(core))
    app.include_router(devsim.build_dev_router(core))
    here = "http://agent-factory.apps.localhost:5476"
    http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=here)

    async def signed_post(path: str, payload: dict, kind: str = edge.OWNER) -> httpx.Response:
        body = json.dumps(payload).encode()
        return await http.post(path, content=body, headers={"content-type": "application/json",
                                                            **sign("POST", path, body, kind)})

    async def new_ticket() -> str:
        return (await signed_post("/api/kirocrew/ticket", {})).json()["ticket"]

    async def tool(name: str, arguments: dict, kind: str = edge.AGENT_TOOL) -> httpx.Response:
        return await signed_post("/api/agent-tools", {"tool": name, "arguments": arguments}, kind)

    try:
        assert (await http.get("/api/runs")).status_code == 401                                    # nobody
        assert (await http.get("/api/runs", headers=sign("GET", "/api/runs"))).status_code == 200  # the owner
        assert (await http.get("/api/runs", headers=sign("GET", "/api/runs", kind=edge.AGENT_TOOL))).status_code == 403
        assert (await http.get("/api/runs", headers=sign("GET", "/api/runs", key="other"))).status_code == 401

        # the app's page gets a ticket; the frame trades it for a session, once
        assert (await http.post("/api/kirocrew/ticket", json={})).status_code == 403
        ticket = await new_ticket()
        entry = await http.get("/kirocrew/enter", params={"ticket": ticket, "next": "/runs", "theme": "light"})
        assert entry.status_code == 200
        assert '"af.theme": "light"' in entry.text and 'location.replace("/runs")' in entry.text
        cookie = entry.headers["set-cookie"]
        assert all(attr in cookie for attr in ("HttpOnly", "Secure", "SameSite=None", "Partitioned"))
        session = {"Cookie": cookie.split(";", 1)[0]}
        assert (await http.get("/kirocrew/enter", params={"ticket": ticket})).status_code == 403    # used up
        away = await http.get("/kirocrew/enter", params={"ticket": await new_ticket(), "next": "/\\evil.example"})
        assert 'location.replace("/")' in away.text                                                # stays on the origin

        # the session reads anywhere, and changes state only from the dashboard's own origin
        assert (await http.get("/api/runs", headers=session)).status_code == 200
        assert (await http.get("/api/auth/me", headers=session)).json() == {"authenticated": True, "dev": True,
                                                                            "edge": "kirocrew"}
        assert (await http.post("/api/dev/sim", json={"speed": 50}, headers=session)).status_code == 403
        other_app = {**session, "Origin": "http://another-app.apps.localhost:5476"}
        assert (await http.post("/api/dev/sim", json={"speed": 50}, headers=other_app)).status_code == 403
        sim = await http.post("/api/dev/sim", json={"speed": 50}, headers={**session, "Origin": here})
        assert sim.status_code == 200
        run_id = sim.json()["id"]
        assert (await http.post("/api/auth/login", json={"password": "x"})).status_code == 403   # no password here

        # an agent, through its tools
        assert (await tool("agent_factory_list_runs", {}, kind=edge.OWNER)).status_code == 403
        listed = (await tool("agent_factory_list_runs", {"limit": 5})).json()
        assert listed["mode"] == "demo" and [r["id"] for r in listed["runs"]] == [run_id]
        status = (await tool("agent_factory_run_status", {"run_id": run_id})).json()
        assert status["run"]["id"] == run_id and status["run"]["kind"] == "simulation"
        assert "waiting_for_a_person" in status and status["next_steps"]
        assert "no run" in (await tool("agent_factory_run_status", {"run_id": "nope"})).json()["error"]
        refused = (await tool("agent_factory_create_run", {"name": "todo", "brief": "a todo REST service"})).json()
        assert "demo mode" in refused["error"]
        assert "no tool" in (await tool("agent_factory_nothing", {})).json()["error"]
        await asyncio.sleep(1.1)                     # simulation ids are made of the second they start in
        started = (await tool("agent_factory_start_simulation", {"speed": 50, "rounds": 1})).json()
        assert started["run_id"].startswith("sim-") and started["run_id"] != run_id
    finally:
        await http.aclose()
        tasks = list(devsim._SIM_TASKS)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await core.stop()
        config.settings.cache_clear()
