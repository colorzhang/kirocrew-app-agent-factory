"""Kiro Crew's backend entry point for the Agent Factory app (app.json: backend.entryPoint, type "python").

Kiro Crew runs this script from the app's folder with its own Python and the packages of requirements.txt, on a
loopback port of its choosing ($PORT). It reads the app's config, $KIROCREW_HOME/apps/<app>/data/config.json, which
`kirocrew app config agent-factory set <key> <value>` writes:

  mode           "demo" (the default): the dashboard, what the runs in the data directory left behind, and simulated
                 runs; nothing is spent anywhere.
                 "factory": the whole control plane, real runs included. Their agents are sessions of this Kiro Crew
                 (factory/kirocrew/gateway.py), and what the control plane asks a model itself — the monitors, the
                 observer, the judge, the spec review — is asked there too: all paid for in Kiro credits.
  env_file       factory mode: a shell file exporting AF_* settings (AF_GITHUB_OWNER, AF_REGION, …); the default is
                 set-env-factory.sh in the app's folder, when there is one. AWS_PROFILE and PATH may be set there.
  aws_profile    factory mode: the AWS profile the GitHub token is read with, from SSM Parameter Store (over the env
                 file's, and the default chain). Nothing else of the factory uses AWS, and the token may be given in
                 the env file instead (AF_SECRET_AGENT_FACTORY_GITHUB_TOKEN)
  region         factory mode: the AWS region that parameter is in (over the env file's AF_REGION)
  credit_usd     what one Kiro credit counts as in a run's budget, in dollars (default 0.04)

Then it serves the control plane (factory.main) with AF_EDGE=kirocrew, its data — the DuckDB databases included — in
the app's data directory. Until the config is complete and the control database can be opened (one process at a time
has it: an earlier backend may still be shutting down), it serves a setup page instead (and the status the app's page
reads), checks again every few seconds, and re-executes itself into the control plane once both are so.
"""
from __future__ import annotations

import asyncio
import html
import json
import logging
import os
import subprocess
import sys
from contextlib import asynccontextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:   # Kiro Crew starts Python in safe-path mode: the app's folder is not on the path
    sys.path.insert(0, str(ROOT))

# after the path above
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse

from factory.kirocrew import edge

log = logging.getLogger("factory.kirocrew")
MODES = ("demo", "factory")
RECHECK_S = 3.0
_SHELL_ONLY = {"PWD", "OLDPWD", "SHLVL", "_", "PORT"}
_DUMP_ENV = "import json, os, sys; sys.stdout.write(json.dumps(dict(os.environ)))"


class SetupNeeded(Exception):
    """What keeps the control plane from starting, and the steps that fix it."""

    def __init__(self, problem: str, steps: list[dict[str, str]] | None = None, mode: str = "demo") -> None:
        super().__init__(problem)
        self.problem, self.steps, self.mode = problem, steps or [], mode


def app_name() -> str:
    return os.environ.get("KIROCREW_APP_NAME") or "agent-factory"


def data_dir() -> Path:
    home = os.environ.get("KIROCREW_HOME")
    return Path(home) / "apps" / app_name() / "data" if home else ROOT / "data"


def config_file() -> Path:
    return data_dir() / "config.json"


def _set(key: str, value: str, text: str) -> dict[str, str]:
    return {"text": text, "command": f"kirocrew app config {app_name()} set {key} {value}"}


def read_config() -> dict:
    path = config_file()
    try:
        cfg = json.loads(path.read_text())
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as e:
        raise SetupNeeded(f"{path} cannot be read: {e}") from None
    if not isinstance(cfg, dict):
        raise SetupNeeded(f"{path} must hold a JSON object")
    return cfg


def sourced(path: Path) -> dict[str, str]:
    """What a shell file exports, read the way start-factory.sh reads set-env-factory.sh: bash sources it."""
    script = 'set -a; . "$1" >/dev/null || exit $?; exec "$2" -c "$3"'
    try:
        out = subprocess.run(["/bin/bash", "-c", script, "env_file", str(path), sys.executable, _DUMP_ENV],
                             capture_output=True, timeout=20, check=False)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise SetupNeeded(f"env_file {path} could not be read: {e}") from None
    if out.returncode != 0:
        raise SetupNeeded(f"env_file {path} failed: {out.stderr.decode(errors='replace').strip()[:300]}")
    env = json.loads(out.stdout)
    return {k: v for k, v in env.items() if os.environ.get(k) != v and k not in _SHELL_ONLY and not k.startswith("KIROCREW_")}


def environment(cfg: dict, port: int) -> dict[str, str]:
    """The control plane's environment for this config, or SetupNeeded."""
    mode = cfg.get("mode") or "demo"
    if mode not in MODES:
        raise SetupNeeded(f"mode must be demo or factory, not {mode!r}",
                          [_set("mode", "demo", "Simulations only, nothing spent:"),
                           _set("mode", "factory", "Real runs: agents and monitors in Kiro Crew sessions, paid for in Kiro credits:")])
    env: dict[str, str] = {}
    if mode == "factory":
        given = cfg.get("env_file")
        env_file = Path(given).expanduser() if given else ROOT / "set-env-factory.sh"
        if given and not env_file.is_file():
            raise SetupNeeded(f"env_file {env_file} does not exist", [], mode)
        if env_file.is_file():
            env.update(sourced(env_file))
        if cfg.get("aws_profile"):
            env["AWS_PROFILE"] = str(cfg["aws_profile"])
        if cfg.get("region"):
            env["AF_REGION"] = str(cfg["region"])
    if cfg.get("credit_usd") is not None:
        try:
            rate = float(cfg["credit_usd"])
        except (TypeError, ValueError):
            rate = -1.0
        if rate <= 0:
            raise SetupNeeded(f"credit_usd must be a number above 0 (dollars per Kiro credit), not {cfg['credit_usd']!r}",
                              [_set("credit_usd", "0.04", "What one Kiro credit counts as in a run's budget:")], mode)
        env["AF_CREDIT_USD"] = str(rate)
    env.update({
        "AF_EDGE": "kirocrew", "AF_HOST": "127.0.0.1", "AF_PORT": str(port), "AF_DATA_DIR": str(data_dir()),
        "AF_PUBLIC_URL": "",                                    # the env file's CloudFront address is not this dashboard's
        "AF_DEV": "1",                                          # simulated runs, in either mode
        "AF_ROLE": "all" if mode == "factory" else "viewer",    # viewer: no orchestrator, so no sessions and no models
    })
    return env


def database_problem(env: dict[str, str]) -> str | None:
    """What keeps the control database from being opened, if anything does."""
    import duckdb

    from factory.config import Settings
    from factory.db import CONFIG

    path = Settings(data_dir=Path(env["AF_DATA_DIR"])).database_path
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        duckdb.connect(str(path), config=CONFIG).close()
    except Exception as e:  # noqa: BLE001 - whatever it is, it is what the setup page shows
        first = (str(e).strip().splitlines() or [""])[0]
        return f"{type(e).__name__}: {first[:300]}"
    return None


def prepare(port: int) -> dict[str, str]:
    """The control plane's environment once the config is complete and the database can be opened; else SetupNeeded."""
    cfg = read_config()
    env = environment(cfg, port)
    problem = database_problem(env)
    if problem:
        raise SetupNeeded(f"the control database in {env['AF_DATA_DIR']} cannot be opened ({problem}).",
                          [{"text": "One process at a time can have it open. An earlier Agent Factory backend that is "
                                    "still shutting down lets go of it by itself; otherwise stop the process the "
                                    "message names."}],
                          cfg.get("mode") or "demo")
    return env


def setup_page(need: SetupNeeded) -> str:
    steps = "".join(
        "<li>" + html.escape(s["text"]) + (f"<pre>{html.escape(s['command'])}</pre>" if s.get("command") else "") + "</li>"
        for s in need.steps)
    return f"""<!doctype html>
<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5"><meta name="color-scheme" content="dark light">
<title>Agent Factory · setup</title>
<style>body{{font:14px/1.6 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh}}
main{{max-width:46rem;padding:2rem}}pre{{padding:.6rem .8rem;border-radius:6px;background:rgba(127,127,127,.15);
white-space:pre-wrap;word-break:break-all}}</style></head>
<body><main><h1>Agent Factory is not running yet</h1><p>{html.escape(need.problem)}</p><ol>{steps}</ol>
<p>Config: <code>{html.escape(str(config_file()))}</code>. This page checks again every few seconds; the control room
starts by itself once everything is in place.</p></main></body></html>
"""


def setup_app(need: SetupNeeded, port: int) -> FastAPI:
    """Health, the status the app's page reads, and the setup page — while prepare() keeps failing."""

    async def recheck() -> None:
        while True:
            await asyncio.sleep(RECHECK_S)
            try:
                await asyncio.to_thread(prepare, port)
            except SetupNeeded as again:
                need.problem, need.steps, need.mode = again.problem, again.steps, again.mode
                continue
            log.info("the config is complete and the database can be opened: starting the control plane")
            os.execv(sys.executable, sys.orig_argv)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        task = asyncio.create_task(recheck())
        try:
            yield
        finally:
            task.cancel()

    app = FastAPI(title="Agent Factory (setup)", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/api/health")
    async def health() -> dict:
        return {"ok": True, "setup": True}

    @app.get("/api/kirocrew/status")
    async def status(request: Request) -> dict:
        if await edge.principal(request) != edge.OWNER:
            raise HTTPException(403, "only the Kiro Crew dashboard's owner reads this")
        return {"ready": False, "mode": need.mode, "problem": need.problem, "steps": need.steps,
                "config_file": str(config_file())}

    @app.get("/{path:path}", include_in_schema=False)
    async def page(path: str) -> HTMLResponse:
        return HTMLResponse(setup_page(need), status_code=503, headers={"Cache-Control": "no-store"})

    return app


def main() -> None:
    logging.basicConfig(level=os.environ.get("AF_LOG_LEVEL", "INFO").upper(),
                        format="%(asctime)s %(levelname)-7s %(name)s  %(message)s")
    import uvicorn

    port = int(os.environ.get("PORT") or 8100)
    try:
        env = prepare(port)
    except SetupNeeded as need:
        log.warning("not starting the control plane yet: %s", need.problem)
        app = setup_app(need, port)
    else:
        os.environ.update(env)
        log.info("control plane: %s mode, data in %s", "factory" if env["AF_ROLE"] == "all" else "demo", env["AF_DATA_DIR"])
        from factory.main import app
    # An open dashboard holds an event stream that never ends: without a limit uvicorn waits for it for ever and the
    # shutdown that stops the agents' turns and writes queued events never runs. Kiro Crew gives a backend five seconds
    # between asking it to stop and killing it, so the wait for open connections is short and the shutdown has the rest.
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning", timeout_keep_alive=75,
                timeout_graceful_shutdown=1, server_header=False)


if __name__ == "__main__":
    main()
