"""The adversarial review of a spec before it becomes main (factory/specreview.py, MergeJob._reviewed): what it sends
back to the planner, what it lets through, and what it leaves to a person.

The first tests use a real control database and repository with the merge job and the ledger as they are; only the
reviewer model is scripted, and no agent is started. The last one is a whole spec phase with a scripted planner in a
session of the stand-in Kiro Crew gateway (tests/fakecrew.py): its spec is sent back, it answers, and the spec lands."""
from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Callable
from typing import Any

import pytest
from fakecrew import Plane, ScriptedModel, Turn
from test_rounds import FIRST_SPEC

from factory import specreview
from factory.aggregator import Aggregator
from factory.core import Core
from factory.events import EventBus
from factory.gateway.git import GitRepo
from factory.gateway.llm import AnswerCutOff, LLMResult
from factory.grader import Spec
from factory.models import RunConfig
from factory.orchestrator import Orchestrator
from factory.runtime import RunRuntime

BRIEF = "A greeter: GET /hello answers hello, GET /version answers 1."
TEST = 'import os, urllib.request\n\n\ndef test_it():\n    assert urllib.request.urlopen(os.environ["BASE_URL"] + "{path}").read() == b"{body}"\n'


def feature(n: int, slug: str) -> dict[str, Any]:
    return {"id": f"F{n:03d}", "title": slug, "description": f"GET /{slug}", "category": "core", "depends_on": [],
            "tests": [f"acceptance/test_f{n:03d}_{slug}.py"]}


def spec_files(hello: str = "hello!", names: tuple[str, ...] = ("hello", "version")) -> dict[str, str]:
    """A greeter spec. Its first test expects `hello!` where SPEC.md says `hello` — unless `hello` says otherwise."""
    features = [feature(n, slug) for n, slug in enumerate(names, 1)]
    files = {"SPEC.md": "# Greeter\n\nGET /hello answers `hello`. GET /version answers `1`.\n",
             "factory.yaml": 'setup: "true"\nstart: python3 app.py\nhealth: /health\n',
             "features.json": json.dumps(features), "acceptance/README.md": "pytest acceptance\n"}
    for f in features:
        files[f["tests"][0]] = TEST.format(path="/" + f["title"], body=hello if f["title"] == "hello" else f["title"])
    return files


def finding(feature_id: str, severity: str = "blocker", kind: str = "beyond_spec", earlier: int = 0) -> dict[str, Any]:
    return {"feature": feature_id, "kind": kind, "severity": severity, "earlier": earlier,
            "where": f"acceptance/test_{feature_id.lower()}_hello.py:5; SPEC.md: not stated",
            "claim": "The test expects `hello!`; SPEC.md says the answer is `hello`.",
            "evidence": "A product that answers `hello`, as SPEC.md says, fails the comparison on line 5.",
            "fix": "Expect b\"hello\" on line 5."}


def paid(cost: float = 0.25) -> LLMResult:
    return LLMResult([], {"input_tokens": 100, "output_tokens": 50, "cache_creation_input_tokens": 0,
                          "cache_read_input_tokens": 0}, "end_turn", 5, cost, "scripted")


def features_in(user: str) -> list[str]:
    """The features a call asks the reviewer to take through the attacks (none: the coverage review)."""
    return re.findall(r'<feature id="(F\d{3})">', user)


class Reviewer:
    """Stands in for the reviewer model: `script` is given what a call asks and answers with its findings."""

    def __init__(self, script: Callable[[str], list[dict[str, Any]]]) -> None:
        self.script = script
        self.asked: list[str] = []

    async def json(self, *, system: str, user: str, **_: Any) -> tuple[dict, LLMResult]:
        assert system.startswith("You are the adversarial reviewer") and BRIEF in system
        self.asked.append(user)
        return {"findings": self.script(user)}, paid()


async def commit(repo: GitRepo, files: dict[str, str], parent: str | None = None) -> str:
    env = {"GIT_INDEX_FILE": str(repo.path / "index.test")}
    await repo.git("read-tree", "--empty", env=env)
    for path, text in files.items():
        blob = (await repo.git("hash-object", "-w", "--stdin", stdin=text.encode())).strip()
        await repo.git("update-index", "--add", "--cacheinfo", f"100644,{blob},{path}", env=env)
    return await repo.commit_tree((await repo.git("write-tree", env=env)).strip(), [parent] if parent else [], "spec")


async def spec_round(model: Any, **cfg: Any) -> tuple[Core, RunRuntime]:
    """A run in the spec phase of its first round, with nothing running: no planner, no session."""
    core = Core()
    await core.start(with_orchestrator=False)
    core.orchestrator = Orchestrator(core, llm=model)
    await core.orchestrator.start()
    config = RunConfig(team_size=1, **cfg)
    await core.ledger.run_create("t-run", "test", BRIEF, config)
    await core.aggregator.ensure("t-run")
    await core.ledger.run_status("t-run", "spec")
    rt = RunRuntime(core, "t-run", config, BRIEF, None, "spec")
    core.orchestrator.runs["t-run"] = rt
    await rt.repo.init()
    return core, rt


async def submit(core: Core, rt: RunRuntime, files: dict[str, str], parent: str | None = None, body: str = "") -> tuple[bool, dict, str]:
    """The planner's merge request for `files` has passed validation: is it let through? (may it land, the request
    as the ledger has it afterwards, its commit)"""
    sha = await commit(rt.repo, files, parent)
    mr = await core.ledger.mr_open("t-run", "planner", "agent/planner/spec", sha, "spec", body, len(files), 10, 0, False)
    gate = await core.ledger.gate_start("t-run", "spec", sha, None, [mr])
    await core.ledger.gate_finish("t-run", gate, "passed", {"F001": False, "F002": False}, [], [], "")
    row = await core.db.fetchrow("SELECT * FROM merge_requests WHERE run_id = 't-run' AND id = ?", [mr])
    ok = await rt.mergejob._reviewed(row, sha, await rt.mergejob._spec_at(sha), None, gate)
    return ok, await core.db.fetchrow("SELECT * FROM merge_requests WHERE run_id = 't-run' AND id = ?", [mr]), sha


async def looks(core: Core) -> list[dict]:
    return await core.db.fetch("SELECT * FROM spec_reviews WHERE run_id = 't-run' ORDER BY id")


async def test_a_spec_the_reviewer_can_break_goes_back_with_the_proof_and_is_read_once_more(control_db):
    first = {"F001": [finding("F001")], "F002": [finding("F002", "minor")]}
    model = Reviewer(lambda user: [f for fid in features_in(user) for f in first[fid]])
    core, rt = await spec_round(model)
    try:
        ok, mr, sha = await submit(core, rt, spec_files())
        assert not ok and mr["status"] == "rejected"
        # what the planner reads: every finding with its number and proof, and what to do about them
        assert mr["reason"].startswith("the spec passed validation, and an independent review then found 1 blocker, 1 minor")
        assert "#1 [blocker · beyond_spec] F001 — acceptance/test_f001_hello.py:5" in mr["reason"]
        assert "Proof: A product that answers `hello`, as SPEC.md says, fails" in mr["reason"]
        assert "#2 [minor · beyond_spec] F002" in mr["reason"] and "answer it by its number in the body" in mr["reason"]
        assert "the checklist can take 73 more" in mr["reason"]     # 2 of the 75 that validation lets a 60-feature spec have
        assert [(r["pass"], r["outcome"], r["hold"]) for r in await looks(core)] == [(1, "sent_back", False)]
        assert rt.review_hold is None and rt.spent == pytest.approx(0.25 * len(model.asked))

        # the planner corrects the test and says so; the second look is at that, not at the whole spec again
        model.script, before = lambda user: [], len(model.asked)
        ok, mr, _ = await submit(core, rt, spec_files(hello="hello"), sha, body="#1: line 5 now expects hello, as SPEC.md says")
        assert ok and mr["status"] != "rejected" and rt.review_hold is None
        (again,) = model.asked[before:]                     # one call: the feature that had the finding (no coverage call)
        assert features_in(again) == ["F001"]               # ... and not F002, whose finding was minor and whose test is unchanged
        assert "#1 [blocker · beyond_spec] F001" in again and "#1: line 5 now expects hello, as SPEC.md says" in again
        assert "Files changed since that review: acceptance/test_f001_hello.py" in again
        assert 'b"hello"' in again and 'b"hello!"' not in again        # it is shown the spec as it is now

        # the dashboard has both looks, also after a restart of the control plane
        await core.bus.flush()
        shown = (await core.aggregator.ensure("t-run")).snapshot()["reviews"]
        assert [(r["pass"], r["status"], r["outcome"], len(r["findings"])) for r in shown] == [(2, "done", "clean", 0),
                                                                                              (1, "done", "sent_back", 2)]
        later = await Aggregator(core.db, EventBus(core.db)).ensure("t-run")
        clocks = ("started_at", "finished_at")      # the log's clock for the one, the table's for the other
        assert [{k: v for k, v in r.items() if k not in clocks} for r in later.snapshot()["reviews"]] == \
               [{k: v for k, v in r.items() if k not in clocks} for r in shown]
    finally:
        await core.stop()


async def test_a_refusal_carries_every_finding_however_many(control_db):
    """A 120-feature spec drew 69 findings; the planner was shown the first 14, and of the 12 major ones it never saw,
    7 were still open when the spec landed (guanheng-11232154)."""
    def many(fid: str) -> list[dict[str, Any]]:
        return [{**finding(fid, "major"), "where": f"acceptance/test_{fid.lower()}_hello.py:{i + 1}; SPEC.md: not stated",
                 "claim": f"{fid} point {i}: " + "c" * 260, "evidence": "e" * 280} for i in range(35)]

    model = Reviewer(lambda user: [f for fid in features_in(user) for f in many(fid)])
    core, rt = await spec_round(model)
    try:
        ok, mr, _ = await submit(core, rt, spec_files())
        assert not ok and mr["status"] == "rejected"
        reason = mr["reason"]
        assert "found 70 major" in reason and len(reason) > 40_000
        assert all(f"#{n} [major" in reason for n in range(1, 71)) and "more (the ones above" not in reason
        assert "answer it by its number in the body" in reason       # what to do with them comes after the list
    finally:
        await core.stop()


async def test_a_blocker_still_open_after_the_second_look_waits_for_a_person_on_a_run_that_approves_by_itself(control_db):
    model = Reviewer(lambda user: [finding(fid) for fid in features_in(user) if fid == "F001"])
    core, rt = await spec_round(model, auto_approve_spec=True)
    try:
        ok, _, sha = await submit(core, rt, spec_files())
        assert not ok
        # the planner disagrees and changes nothing but its answer; the reviewer holds to its finding
        model.script = lambda user: [finding(fid, earlier=1) for fid in features_in(user)]
        ok, mr, _ = await submit(core, rt, spec_files() | {"README.md": "greeter\n"}, sha, body="#1: SPEC.md means hello!")
        assert ok and mr["status"] != "rejected"            # a second refusal would never end: the spec lands as it is
        _, second = await looks(core)
        assert (second["pass"], second["outcome"], second["hold"]) == (2, "open", True)
        assert [(f["n"], f["severity"], f["earlier"]) for f in second["findings"]] == [(1, "blocker", 1)]

        await rt.on_spec_landed()                           # ... but the team does not start on it by itself
        run = await core.db.fetchrow("SELECT status, status_reason FROM runs WHERE id = 't-run'")
        assert run["status"] == "awaiting_approval" and "1 blocker finding(s) open" in run["status_reason"]
    finally:
        await core.stop()


async def test_a_reviewer_that_gives_no_answer_decides_nothing(control_db):
    class Broken:
        async def json(self, **_: Any):
            raise RuntimeError("the model is not there")

    core, rt = await spec_round(Broken(), auto_approve_spec=True)
    try:
        ok, mr, _ = await submit(core, rt, spec_files())
        assert ok and mr["status"] != "rejected"            # nothing was found, so nothing is sent back
        (look,) = await looks(core)
        assert (look["outcome"], look["hold"], look["findings"]) == ("open", True, [])
        assert look["unreviewed"] == ["coverage: RuntimeError", "F001–F002: RuntimeError"]
        await rt.on_spec_landed()                           # ... and nothing was read either: a person looks before the team starts
        run = await core.db.fetchrow("SELECT status, status_reason FROM runs WHERE id = 't-run'")
        assert run["status"] == "awaiting_approval" and "could not read all of the spec" in run["status_reason"]
    finally:
        await core.stop()


async def test_advise_records_what_it_finds_and_holds_nothing(control_db):
    model = Reviewer(lambda user: [finding(fid) for fid in features_in(user) if fid == "F001"])
    core, rt = await spec_round(model, spec_review="advise", auto_approve_spec=True)
    try:
        files = spec_files()
        ok, mr, sha = await submit(core, rt, files)
        assert ok and mr["status"] != "rejected" and rt.review_hold is None
        (look,) = await looks(core)
        assert (look["outcome"], look["hold"], [f["severity"] for f in look["findings"]]) == ("open", False, ["blocker"])
        # a landing that has to be tried again does not have the spec read (and paid for) again
        asked = len(model.asked)
        row = await core.db.fetchrow("SELECT * FROM merge_requests WHERE run_id = 't-run' AND id = ?", [mr["id"]])
        assert await rt.mergejob._reviewed(row, sha, await rt.mergejob._spec_at(sha), None, 1)
        assert len(model.asked) == asked and len(await looks(core)) == 1
    finally:
        await core.stop()


def greeter(names: tuple[str, ...]) -> Spec:
    files = spec_files(names=names)
    return Spec("c0ffee", json.loads(files["features.json"]), {"setup": "true"},
                {path: text.encode() for path, text in files.items() if path != "SPEC.md"})


async def test_an_answer_cut_off_at_the_output_limit_is_taken_again_in_two_and_is_paid_for():
    class Model:
        def __init__(self) -> None:
            self.groups: list[list[str]] = []

        async def json(self, *, user: str, **_: Any):
            ids = features_in(user)
            self.groups.append(ids)
            if len(ids) > 2:                # too much to say about four features in one answer
                raise AnswerCutOff("cut off", paid(1.0))
            return {"findings": [finding(fid, "minor") for fid in ids]}, paid(0.5)

    model = Model()
    review = await specreview.review(model, "m", briefs=[BRIEF], spec_md="# Greeter",
                                     spec=greeter(("hello", "version", "bye", "health")))
    assert model.groups == [[], ["F001", "F002", "F003", "F004"], ["F001", "F002"], ["F003", "F004"]]
    assert [f["feature"] for f in review.findings] == ["F001", "F002", "F003", "F004"] and review.unreviewed == []
    assert (review.calls, review.cost) == (4, 0.5 + 1.0 + 0.5 + 0.5)


async def test_a_later_rounds_revision_is_attacked_only_where_it_added_or_rewrote():
    asked: list[str] = []

    class Model:
        async def json(self, *, user: str, **_: Any):
            asked.append(user)
            return {"findings": []}, paid()

    await specreview.review(Model(), "m", briefs=[BRIEF, "Also say bye."], spec_md="# Greeter",
                            spec=greeter(("hello", "version", "bye")), scope=["F003", "F002"])
    coverage, group = asked
    assert features_in(group) == ["F002", "F003"]           # F001 is as the first round left it
    assert "- F001 [core] hello" in coverage and "- F002 * [core] version" in coverage and "- F003 * [core] bye" in coverage
    assert "this round's instruction" in coverage


class ReviewedRun(ScriptedModel):
    """The scripted model of the run-flow tests, with a reviewer that breaks the first spec it is shown (its F001 test)
    and has nothing to say against the second."""

    def __init__(self) -> None:
        super().__init__()
        self.looks: list[str] = []

    async def json(self, *, system: str, user: str, model: str, **kw: Any) -> tuple[dict, LLMResult]:
        if not system.startswith("You are the adversarial reviewer"):
            return await super().json(system=system, user=user, model=model, **kw)
        self.looks.append(user)
        second = "This spec was reviewed before" in user
        return {"findings": [finding("F001")] if "F001" in features_in(user) and not second else []}, paid(0.0)


ANSWER = ("set -e\necho 'The answer to GET /hello is exactly hello.' >> SPEC.md\n"
          "git commit -qam 'spec: answer the review' && git push -q origin HEAD && "
          "../bin/mr create --title spec --body '#1: SPEC.md now says it is exactly hello'")


async def test_a_spec_the_review_sends_back_is_answered_by_the_planner_and_lands(crew):
    model = ReviewedRun()
    answered = False

    def planner(t: Turn) -> dict:
        nonlocal answered
        if t.first:
            return {"bash": FIRST_SPEC}
        if "an independent review then found" in t.message and not answered:
            answered = True                 # told so by the factory when its merge request was refused
            return {"bash": ANSWER}
        return {"bash": "sleep 0.5; ../bin/mr status"}

    crew.scripts["planner"] = planner
    plane = await Plane.start(model, crew)
    core, orch = plane.core, plane.orch
    run_id = await orch.create_run("t review", BRIEF, RunConfig(team_size=1, feature_target=2, auto_approve_spec=False,
                                                                 gate_timeout_s=300))
    for _ in range(480):
        run = await core.db.fetchrow("SELECT status, status_reason FROM runs WHERE id = ?", [run_id])
        if run["status"] not in ("created", "spec"):
            break
        await asyncio.sleep(0.5)
    mrs = await core.db.fetch("SELECT id, status, reason, body FROM merge_requests WHERE run_id = ? ORDER BY id", [run_id])
    assert run["status"] == "awaiting_approval" and run["status_reason"] is None, (dict(run), [dict(m) for m in mrs])
    # the first request validated (every feature failed on the scaffold) and was refused by the review alone
    assert [m["status"] for m in mrs] == ["rejected", "merged"]
    assert "#1 [blocker · beyond_spec] F001" in mrs[0]["reason"] and mrs[1]["body"] == "#1: SPEC.md now says it is exactly hello"
    gates = await core.db.fetch("SELECT status FROM gates WHERE run_id = ? AND kind = 'spec' ORDER BY id", [run_id])
    assert [g["status"] for g in gates] == ["passed", "passed"]
    reviews = await core.db.fetch("SELECT pass, mr_id, outcome, hold FROM spec_reviews WHERE run_id = ? ORDER BY id", [run_id])
    assert [tuple(r.values()) for r in reviews] == [(1, mrs[0]["id"], "sent_back", False), (2, mrs[1]["id"], "clean", False)]
    # the second look had the planner's answer and what it changed in front of it
    assert "#1: SPEC.md now says it is exactly hello" in model.looks[-1] and "Files changed since that review: SPEC.md" in model.looks[-1]
    # main is the spec the planner answered with, and the checklist is installed from it
    repo = orch._repo(run_id)
    assert "exactly hello" in await repo.show("refs/heads/main", "SPEC.md")
    assert await core.db.fetchval("SELECT count(*) FROM features WHERE run_id = ?", [run_id]) == 2
    assert "independent reviewer" in crew.seen["planner"][0]            # the planner was told beforehand how this goes
