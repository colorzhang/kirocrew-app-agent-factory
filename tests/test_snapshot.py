"""`python -m factory snapshot` (factory/snapshot.py), and what a control plane that only looks — no orchestrator —
shows of the data directory it is handed (factory/history.py)."""
from __future__ import annotations

import json

import httpx
from fastapi import FastAPI

from factory import auth, config
from factory.api import build_router
from factory.core import Core
from factory.gateway.git import GitRepo
from factory.gateway.sql import TeamDatabase
from factory.models import SPEC_FILE, RunConfig
from factory.snapshot import snapshot


async def a_run(core: Core, run_id: str) -> TeamDatabase:
    """A run with a merge request, a notice, a spec on main and a row in a table of its team's. Its team database is
    returned open: what was written to it is still in its write-ahead log."""
    L, s = core.ledger, core.settings
    await L.run_create(run_id, run_id, "a product", RunConfig())
    await L.run_status(run_id, "running")
    await L.mr_open(run_id, "lead", "agent/lead/work", "a" * 40, "F001", "", 1, 10, 0, False)
    L.emit(run_id, "notice", {"to": "lead", "kind": "nudge", "text": "ship the small one first"})
    repo = GitRepo(s.repos_dir / f"{run_id}.git")
    await repo.init()
    blob = (await repo.git("hash-object", "-w", "--stdin", stdin=f"# the spec of {run_id}\n".encode())).strip()
    tree = (await repo.git("mktree", stdin=f"100644 blob {blob}\t{SPEC_FILE}\n".encode())).strip()
    commit = await repo.commit_tree(tree, [], "spec")
    await repo.update_ref("refs/heads/main", commit)
    await core.db.kv_set(f"spec:{run_id}", commit)
    team = TeamDatabase(s.teamdb_path(run_id), RunConfig().team_db_max_bytes)
    await team.open()
    assert (await team.run("lead", "create table plan (title text); insert into plan values ('signup')")).ok
    return team


async def test_a_snapshot_taken_while_the_control_plane_runs_is_what_another_one_shows_of_the_runs_that_ended(
        control_db, tmp_path, monkeypatch):
    """The databases are open while they are copied — their last rows are only in the write-ahead logs. The copy
    holds the run that has ended and nothing of the one at work, nor what is this control plane's own: the agents'
    key, the config of this machine. A control plane without an orchestrator, started on the copy, answers the
    dashboard's drill-downs of that run from its repository and its team database, and steers nothing."""
    core = Core()
    await core.start(with_orchestrator=False)
    teams = []
    dest = tmp_path / "handed-on"
    try:
        for run_id in ("ended", "at-work"):
            teams.append(await a_run(core, run_id))
        await core.ledger.run_status("ended", "completed", "all acceptance features pass on main")
        await core.db.kv_set("agent:key", "what the agents' tokens are derived from")
        (core.settings.data_dir / "config.json").write_text(
            json.dumps({"mode": "factory", "aws_profile": "mine", "env_file": "/home/me/env.sh", "credit_usd": 0.05}))
        await core.bus.flush()
        assert snapshot(dest) == 0
    finally:
        for team in teams:
            await team.close()
        await core.stop()

    assert sorted(p.name for p in dest.iterdir()) == ["config.json", "factory.duckdb", "repos", "teamdb"]
    assert [p.name for p in (dest / "repos").iterdir()] == ["ended.git"]
    assert [p.name for p in (dest / "teamdb").iterdir()] == ["ended.duckdb"]
    assert json.loads((dest / "config.json").read_text()) == {"mode": "demo", "credit_usd": 0.05}

    monkeypatch.setenv("AF_DATA_DIR", str(dest))
    config.settings.cache_clear()
    viewer = Core()
    await viewer.start(with_orchestrator=False)
    app = FastAPI()
    app.include_router(build_router(viewer))
    app.dependency_overrides[auth.require_session] = lambda: None       # signed in
    http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://factory.test")
    try:
        assert [r["id"] for r in (await http.get("/api/runs")).json()] == ["ended"]
        db = viewer.db
        assert await db.fetchval("SELECT count(*) FROM events WHERE run_id = 'at-work'") == 0
        assert await db.fetchval("SELECT count(*) FROM events WHERE run_id = 'ended' AND type = 'notice'") == 1
        assert await db.kv_get("agent:key") is None
        assert await db.next_id("merge_requests", "ended") == 2         # the copy counts on from where the run stood

        spec = (await http.get("/api/runs/ended/spec")).json()
        assert spec["spec_md"] == "# the spec of ended\n"
        git = (await http.get("/api/runs/ended/git")).json()
        assert git["main"] == spec["commit"] and [c["sha"] for c in git["graph"]] == [spec["commit"]]
        assert (await http.get("/api/runs/ended/tables/plan")).json() == {"columns": ["title"], "rows": [["signup"]],
                                                                          "total": 1}
        assert (await http.get("/api/runs/ended/mrs/1")).json()["mr"]["branch"] == "agent/lead/work"
        # looking, not steering: a next round has nobody here to carry it out
        assert (await http.post("/api/runs/ended/iterate", json={"brief": "one more feature, please"})).status_code == 503
    finally:
        await http.aclose()
        await viewer.stop()


async def test_a_snapshot_is_a_directory_of_its_own_or_nothing(control_db, tmp_path):
    core = Core()
    await core.start(with_orchestrator=False)
    await core.stop()
    taken = tmp_path / "taken"
    taken.mkdir()
    (taken / "notes.txt").write_text("someone's")
    assert snapshot(taken) == 1 and [p.name for p in taken.iterdir()] == ["notes.txt"]
    assert snapshot(tmp_path / "empty") == 0                            # no runs yet: an empty history is one too
    assert sorted(p.name for p in tmp_path.iterdir()) == ["data", "empty", "taken"]     # and nothing left beside it
