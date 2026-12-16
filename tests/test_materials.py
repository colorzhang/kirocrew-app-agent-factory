"""Reference material that comes with a brief (RunConfig.materials): files a person puts on the control-plane host
are in the planner's workspace when it starts, reach main with the spec, and the planner and the spec reviewer are
told about them: the one copy everybody — planner, team, grader — works from.

The first tests need only git and a database; the last is a whole spec phase with a scripted planner in a session of
the stand-in Kiro Crew gateway (tests/fakecrew.py)."""
from __future__ import annotations

import asyncio
import subprocess
from pathlib import Path
from typing import Any

import pytest
from fakecrew import Plane, ScriptedModel, no_cost
from fastapi import HTTPException
from test_rounds import FIRST_SPEC

from factory import prompts
from factory.config import settings
from factory.gateway.git import GitRepo
from factory.gateway.llm import LLMResult
from factory.models import RunConfig
from factory.workspace import Place

README = "# The book\n\nen/ holds the chapters; the answer to GET /hello is in en/ch01.md.\n"
CHAPTER = "GET /hello answers hello.\n"
PICTURE = bytes(range(256)) * 4


def book(root: Path) -> Path:
    src = root / "book"
    (src / "en").mkdir(parents=True)
    (src / "images").mkdir()
    (src / "README.md").write_text(README)
    (src / "en" / "ch01.md").write_text(CHAPTER)
    (src / "images" / "p-001-1.png").write_bytes(PICTURE)
    return src


async def test_a_directory_becomes_a_commit_with_its_files_under_one_path(tmp_path):
    repo = GitRepo(tmp_path / "repo.git")
    await repo.init()
    commit = await repo.import_dir(book(tmp_path), "materials", "materials: book")
    assert await repo.ls(commit) == ["materials/README.md", "materials/en/ch01.md", "materials/images/p-001-1.png"]
    assert await repo.show(commit, "materials/en/ch01.md") == CHAPTER
    blob = subprocess.run(["git", "--git-dir", str(repo.path), "show", f"{commit}:materials/images/p-001-1.png"],
                          capture_output=True, check=True).stdout
    assert blob == PICTURE                                          # binary files arrive byte for byte
    assert (await repo.git("rev-list", "--count", commit)).strip() == "1"       # a commit with no parent
    assert await repo.refs() == {}                                  # and nothing points at it until the caller says so


async def test_a_run_cannot_be_given_material_that_is_not_there(crew):
    plane = await Plane.start(ScriptedModel(), crew)
    with pytest.raises(HTTPException) as refused:
        await plane.orch.create_run("t book", "Translate the book.", RunConfig(materials="no-such-book"))
    assert refused.value.status_code == 422 and "no-such-book" in refused.value.detail
    assert await plane.core.db.fetchval("SELECT count(*) FROM runs") == 0 and not crew.opened


class Reviewed(ScriptedModel):
    """The scripted model of the run-flow tests, with a reviewer that finds nothing; what it was shown is kept."""

    def __init__(self) -> None:
        super().__init__()
        self.shown: list[str] = []

    async def json(self, *, system: str, user: str, model: str, **kw: Any) -> tuple[dict, LLMResult]:
        if not system.startswith("You are the adversarial reviewer"):
            return await super().json(system=system, user=user, model=model, **kw)
        self.shown.append(system)
        return {"findings": []}, no_cost(model)


async def test_material_given_with_the_brief_is_in_the_planners_workspace_and_lands_on_main_with_the_spec(crew):
    book(settings().materials_dir)
    model = Reviewed()
    # the planner reads the material before it writes: its spec exists only if the chapter is in its clone
    read_first = "set -e\ngrep -qx 'GET /hello answers hello.' materials/en/ch01.md\n"
    crew.scripts["planner"] = lambda t: {"bash": read_first + FIRST_SPEC if t.first else "sleep 0.5; ../bin/mr status"}
    plane = await Plane.start(model, crew)
    core, orch = plane.core, plane.orch
    run_id = await orch.create_run("t book", "A greeter that answers what the book says.", RunConfig(
        team_size=1, feature_target=2, auto_approve_spec=False, gate_timeout_s=300, materials="book"))
    for _ in range(480):
        run = await core.db.fetchrow("SELECT status, status_reason FROM runs WHERE id = ?", [run_id])
        if run["status"] not in ("created", "spec"):
            break
        await asyncio.sleep(0.5)
    mrs = await core.db.fetch("SELECT id, status, reason FROM merge_requests WHERE run_id = ? ORDER BY id", [run_id])
    assert run["status"] == "awaiting_approval", (dict(run), [dict(m) for m in mrs])
    assert [m["status"] for m in mrs] == ["merged"]
    repo = orch._repo(run_id)
    main = await repo.ls("refs/heads/main")
    # main is the planner's spec on top of the material: the team's clones and the grader's checkout get both
    assert {"materials/README.md", "materials/en/ch01.md", "materials/images/p-001-1.png", "SPEC.md", "features.json"} <= set(main)
    assert await repo.show("refs/heads/main", "materials/en/ch01.md") == CHAPTER
    assert (await repo.git("log", "--format=%s", "refs/heads/main")).split("\n")[-2] == "materials: book"
    assert "## Reference material" in crew.seen["planner"][0] and "materials/README.md" in crew.seen["planner"][0]
    # the reviewer is told what the material is (its files and its README), so it does not take it for a guess
    assert model.shown and all("3 files under `materials/`" in s and "materials/en/ch01.md" in s and README.strip() in s
                               for s in model.shown)
    moments = await core.db.fetch("SELECT data FROM events WHERE run_id = ? AND type = 'moment'", [run_id])
    assert any("reference material is in the repository: 3 files" in m["data"]["title"] for m in moments)


def test_a_run_without_material_tells_the_planner_nothing_about_it(tmp_path):
    place = Place(tmp_path, (20000, 20099), "macOS 26.0 (arm64). On PATH: git 2.54.0.", "Python 3.14.8 with pytest")
    rounds = [{"n": 1, "brief": "A greeter.", "max_hours": 1}]
    plain = prompts.planner_assignment(RunConfig(), rounds, 0, place)
    assert "Reference material" not in plain and "> A greeter.\n\n## What you produce" in plain
    with_it = prompts.planner_assignment(RunConfig(materials="book"), rounds, 0, place)
    assert "> A greeter.\n\n## Reference material\n" in with_it and "\n\n## What you produce" in with_it
