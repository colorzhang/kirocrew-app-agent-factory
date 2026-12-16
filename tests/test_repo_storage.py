"""Where a run's repository is kept (POST /api/runs/:id/repo): on the control plane's host only, or in a GitHub
repository as well. GitHub is a directory of bare repositories here, so nothing leaves the machine."""
from __future__ import annotations

import asyncio
from pathlib import Path

import httpx
import pytest
from fakecrew import Plane, ScriptedModel, until
from fastapi import FastAPI

from factory import auth, config
from factory.api import build_router
from factory.core import Core
from factory.gateway import git
from factory.gateway.git import GitRepo, Publisher
from factory.github import GitHub
from factory.models import RunConfig
from factory.orchestrator import Orchestrator
from factory.runtime import RunRuntime


@pytest.fixture
def hub(control_db, tmp_path, monkeypatch) -> Path:
    """GitHub: a repository `owner/name` is the bare repository hub/owner/name.git, created when the factory asks for
    it. A token is at hand, and a push is not held back for seconds."""
    root = tmp_path / "hub"

    async def ensure_repo(self: GitHub, slug: str, description: str) -> str:
        path = root / f"{slug}.git"
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            await GitRepo(path).git("init", "--bare", "--initial-branch=main", str(path), cwd=path.parent)
        return f"https://github.com/{slug}"

    monkeypatch.setattr(git, "GITHUB", str(root))
    monkeypatch.setattr(GitHub, "ensure_repo", ensure_repo)
    monkeypatch.setattr(Orchestrator, "github_token", lambda self: "t0ken")
    monkeypatch.setattr(Publisher, "DEBOUNCE_S", 0.05)
    return root


@pytest.fixture
async def core(hub):
    """A control plane with an orchestrator and no agents: where a repository is kept does not take a team."""
    core = Core()
    await core.start(with_orchestrator=False)
    core.orchestrator = Orchestrator(core, llm=ScriptedModel())
    try:
        yield core
    finally:
        await core.stop()


async def commit_on_main(repo: GitRepo, text: str) -> str:
    blob = (await repo.git("hash-object", "-w", "--stdin", stdin=text.encode())).strip()
    tree = (await repo.git("mktree", stdin=f"100644 blob {blob}\tREADME.md\n".encode())).strip()
    parent = await repo.rev("refs/heads/main")
    commit = await repo.commit_tree(tree, [parent] if parent else [], text)
    await repo.update_ref("refs/heads/main", commit)
    return commit


async def a_run(core: Core, run_id: str, *, at_work: bool) -> GitRepo:
    """A run whose repository is kept on this host only, with one commit on main. At work: with a runtime whose
    publisher is started, as a round's is."""
    await core.ledger.run_create(run_id, run_id, "a product", RunConfig())
    await core.ledger.run_status(run_id, "running" if at_work else "completed")
    await core.aggregator.ensure(run_id)
    repo = GitRepo(core.settings.repos_dir / f"{run_id}.git")
    await repo.init()
    await commit_on_main(repo, "one")
    if at_work:
        rt = core.orchestrator.runs[run_id] = RunRuntime(core, run_id, RunConfig(), "a product", None, "running")
        rt.publisher.start()
    return repo


def shown(core: Core, run_id: str) -> dict:
    """The run as the dashboard has it."""
    return core.aggregator.states[run_id].run_public()


async def test_a_run_at_work_moves_to_a_github_repository_then_to_another_and_back_to_this_host(core, hub, monkeypatch):
    orch = core.orchestrator
    repo = await a_run(core, "t-run", at_work=True)
    rt = orch.runs["t-run"]
    one = await repo.rev("refs/heads/main")

    await orch.set_repo("t-run", "me/product")
    await until(lambda: (shown(core, "t-run").get("publish") or {}).get("ok"), what="the first push to be reported")
    first = GitRepo(hub / "me" / "product.git")
    assert await first.rev("refs/heads/main") == one
    assert (shown(core, "t-run")["repo"], shown(core, "t-run")["repo_url"]) == ("me/product", "https://github.com/me/product")
    assert await core.db.fetchval("SELECT repo FROM runs WHERE id = 't-run'") == "me/product"

    # what the run does next follows it there ...
    two = await commit_on_main(repo, "two")
    rt.publish()
    for _ in range(100):
        if await first.rev("refs/heads/main") == two:
            break
        await asyncio.sleep(0.05)
    assert await first.rev("refs/heads/main") == two

    # ... until it is given another repository: that one gets everything, the one it left gets nothing more, and a
    # pull request opened in the one it left is not commented on in the new one, where its number is someone else's
    commented: list[tuple[str, int]] = []

    async def comment(self: GitHub, slug: str, number: int, body: str) -> None:
        commented.append((slug, number))

    monkeypatch.setattr(GitHub, "comment", comment)
    await orch.set_repo("t-run", "team/elsewhere")
    await core.bus.flush()                  # how the push to the repository it left went says nothing from here on
    await until(lambda: (shown(core, "t-run").get("publish") or {}).get("ok"), what="the push to the new repository")
    second = GitRepo(hub / "team" / "elsewhere.git")
    assert await second.rev("refs/heads/main") == two
    await rt.github_comment({"pr_number": 3, "pr_url": "https://github.com/me/product/pull/3"}, "merged")
    await rt.github_comment({"pr_number": 1, "pr_url": "https://github.com/Team/Elsewhere/pull/1"}, "merged")
    assert commented == [("team/elsewhere", 1)]

    # back on this host only: a push that was on its way is not made, nothing is pushed any more, and how the last
    # push went says nothing now
    monkeypatch.setattr(Publisher, "DEBOUNCE_S", 1.0)
    three = await commit_on_main(repo, "three")
    rt.publish()
    await orch.set_repo("t-run", None)
    rt.publish()
    await asyncio.sleep(1.3)
    await core.bus.flush()
    assert await second.rev("refs/heads/main") == two != three and await first.rev("refs/heads/main") == two
    assert shown(core, "t-run")["repo"] is None and shown(core, "t-run")["repo_url"] is None and "publish" not in shown(core, "t-run")
    assert await core.db.fetchval("SELECT repo FROM runs WHERE id = 't-run'") is None
    moments = await core.db.fetch("SELECT data->>'title' AS t FROM events WHERE run_id = 't-run' AND type = 'moment' ORDER BY id")
    assert [m["t"] for m in moments if "repository" in m["t"]] == [
        "the repository goes to GitHub: me/product", "the repository goes to GitHub: team/elsewhere",
        "the repository stays on this host only"]


async def test_a_run_that_has_ended_is_pushed_once_to_the_repository_it_is_given_and_what_is_no_repository_is_refused(core, hub):
    repo = await a_run(core, "ended", at_work=False)
    await core.ledger.run_create("sim", "sim", "a simulated product", RunConfig(), kind="simulation", repo="demo/af-sim")
    app = FastAPI()
    app.include_router(build_router(core))
    app.dependency_overrides[auth.require_session] = lambda: None       # signed in
    http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://factory.test")
    try:
        git_info = (await http.get("/api/runs/ended/git")).json()
        assert Path(git_info["path"]) == repo.path.resolve()            # where the code is while it is kept here only

        # a person pastes the repository's address: it is the repository all the same
        r = await http.post("/api/runs/ended/repo", json={"storage": "github", "repo": " https://github.com/me/ended.git "})
        assert (r.status_code, r.json()) == (200, {"ok": True, "repo": "me/ended"})
        await until(lambda: (shown(core, "ended").get("publish") or {}).get("ok"), what="the push to be reported")
        assert await GitRepo(hub / "me" / "ended.git").rev("refs/heads/main") == await repo.rev("refs/heads/main")
        assert shown(core, "ended")["repo"] == "me/ended" and shown(core, "ended")["publish"]["refs"] == 1

        for body in ({"storage": "github"}, {"storage": "github", "repo": "no slash"}, {"storage": "github", "repo": "me/.."},
                     {"storage": "github", "repo": "https://gitlab.com/me/ended"}, {"storage": "elsewhere"}):
            assert (await http.post("/api/runs/ended/repo", json=body)).status_code == 422, body
        assert (await http.post("/api/runs/nope/repo", json={"storage": "local"})).status_code == 404
        refused = await http.post("/api/runs/sim/repo", json={"storage": "local"})
        assert refused.status_code == 409 and "simulation" in refused.json()["detail"]
        assert await core.db.fetchval("SELECT repo FROM runs WHERE id = 'ended'") == "me/ended"     # none of that changed it

        assert (await http.post("/api/runs/ended/repo", json={"storage": "local"})).json() == {"ok": True, "repo": None}
        await core.bus.flush()
        assert shown(core, "ended")["repo"] is None and "publish" not in shown(core, "ended")
    finally:
        await http.aclose()


@pytest.mark.parametrize("owner", ["", "acme"])
async def test_a_new_run_has_a_github_repository_only_when_the_factory_has_an_owner_to_create_it_under(crew, monkeypatch, owner):
    monkeypatch.setenv("AF_GITHUB_OWNER", owner)
    config.settings.cache_clear()
    crew.scripts["planner"] = lambda t: {"bash": "sleep 0.5"}
    plane = await Plane.start(ScriptedModel(), crew)
    run_id = await plane.orch.create_run("t repo", "A greeter: GET /hello answers hello.", RunConfig(team_size=1))
    repo = f"{owner}/af-{run_id}" if owner else None        # with none, the repository is kept on this host only
    assert await plane.core.db.fetchval("SELECT repo FROM runs WHERE id = ?", [run_id]) == repo
    assert plane.orch.runs[run_id].remote == repo and shown(plane.core, run_id)["repo"] == repo
    await until(lambda: crew.turns["planner"], what="the planner to start")     # the run is whole before it is ended
