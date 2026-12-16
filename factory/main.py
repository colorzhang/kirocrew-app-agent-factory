"""Control-plane process: `uvicorn factory.main:app`. Serves the API, the dashboard build (web/dist), what the agents'
sessions reach it through (factory/agentapi.py), and runs every background service (orchestrator, merge job,
monitors) in this one event loop."""
from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from . import agentapi, auth
from .api import build_router
from .config import ROOT
from .core import Core

logging.basicConfig(level=os.environ.get("AF_LOG_LEVEL", "INFO").upper(),
                    format="%(asctime)s %(levelname)-7s %(name)s  %(message)s")
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("botocore").setLevel(logging.WARNING)

core = Core()
DIST = Path(os.environ.get("AF_WEB_DIST", str(ROOT / "web" / "dist")))


@asynccontextmanager
async def lifespan(_: FastAPI):
    # AF_ROLE=viewer serves the API and dashboard only (no orchestrator): history and simulations. It needs a data
    # directory of its own — one process at a time has the database open
    await core.start(with_orchestrator=os.environ.get("AF_ROLE", "all") != "viewer")
    if core.orchestrator is not None:
        agentapi.publish(core, core.settings.port)      # from here on the agents' hooks and commands find this process
    if core.settings.dev:   # simulations die with the process that drove them — and their current round with them
        dead = "r.kind = 'simulation' AND r.status NOT IN ('completed', 'stopped', 'failed', 'budget_exhausted', 'time_exhausted')"
        await core.db.execute(
            "UPDATE iterations i SET status = 'stopped', status_reason = 'simulation ended with its process', ended_at = now(), "
            "t1 = CASE WHEN r.started_at IS NULL THEN 0 ELSE greatest(i.t0, ((extract(epoch FROM coalesce(r.paused_at, now()) "
            "- r.started_at) * 1000 - r.paused_ms) / 1000 * coalesce((r.config->>'sim_speed')::double, 1))::int) END "
            f"FROM runs r WHERE r.id = i.run_id AND i.ended_at IS NULL AND {dead}")
        await core.db.execute(
            "UPDATE runs r SET status = 'stopped', status_reason = 'simulation ended with its process', ended_at = now(), "
            "paused_ms = paused_ms + CASE WHEN paused_at IS NULL THEN 0 ELSE (extract(epoch FROM now() - paused_at) * 1000)::bigint END, "
            f"paused_at = NULL WHERE {dead}")
    try:
        yield
    finally:
        if core.orchestrator is not None:
            agentapi.withdraw(core)
        await core.stop()


app = FastAPI(title="Agent Factory", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.include_router(build_router(core))
app.include_router(agentapi.build_agent_router(core))

if core.settings.edge == "kirocrew":   # a Kiro Crew app backend (factory/kirocrew)
    from .kirocrew.routes import build_kirocrew_router

    app.include_router(build_kirocrew_router(core))

if core.settings.dev:
    from .devsim import build_dev_router

    app.include_router(build_dev_router(core))

if (DIST / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")


@app.get("/{path:path}", include_in_schema=False)
async def spa(path: str, request: Request) -> FileResponse:
    """The dashboard is a single-page app: any non-API path gets index.html (or a real file from the build)."""
    auth.check_origin(request)
    if path.startswith("api/"):
        raise HTTPException(404, "no such endpoint")
    index = DIST / "index.html"
    if not index.is_file():
        raise HTTPException(503, "dashboard is not built (cd web && npm run build)")
    target = (DIST / path).resolve()
    if path and target.is_file() and DIST.resolve() in target.parents:
        return FileResponse(target)
    return FileResponse(index, headers={"Cache-Control": "no-cache"})
