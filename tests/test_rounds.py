"""A run goes on after it has ended: another instruction starts its next round, on the main, the database and the
counters the earlier rounds left.

The first test drives the ledger and the aggregator alone; the second is a whole run with scripted agents in the
sessions of a stand-in Kiro Crew gateway (tests/fakecrew.py), the real merge job and the real grader: the planner
writes a spec, the lead makes it pass, the run completes — and a second instruction takes it through all of that again."""
from __future__ import annotations

import asyncio

import pytest
from fakecrew import Plane, ScriptedModel, Turn
from fastapi import HTTPException
from test_grader import feature

from factory.aggregator import COUNTERS, Aggregator
from factory.db import Database
from factory.events import EventBus
from factory.ledger import Ledger
from factory.models import Instruction, RunConfig


async def test_a_second_round_counts_from_where_the_first_ended_and_survives_a_restart(control_db):
    db = Database()
    await db.open()
    await db.migrate()
    bus = EventBus(db)
    bus.start()
    L, agg = Ledger(db, bus), Aggregator(db, bus)
    cfg = RunConfig(team_size=1)
    try:
        await L.run_create("r", "greeter", "build a greeter", cfg)
        st = await agg.ensure("r")
        await L.run_status("r", "spec")
        await L.features_set("r", [feature(1), feature(2)])
        await L.iteration_spec("r", 1, 1, ["F001", "F002"], [], [], 0.5)
        await L.run_status("r", "running")
        bus.emit("r", "llm.call", {"cost": 2.0, "in": 10, "out": 5})
        for fid in ("F001", "F002"):
            await L.feature_status("r", fid, True, "c1", ["lead"], [1])
        await L.run_status("r", "completed", "all features pass")
        await bus.flush()
        await agg._write_keyframe("r", st)
        assert [p[0] for p in st.passed] == ["F001", "F002"] and st.run_public()["iteration"] == 1

        # the next instruction: one feature more, and F001 is to behave differently
        n = await L.iteration_start("r", "say hi instead of hello; add a goodbye", cfg.model_dump(), t0=st.elapsed_ms() // 1000,
                                    base={k: st.counters[k] for k in COUNTERS}, features_before=2, passed_before=2,
                                    budget_usd=50, max_hours=1)
        await L.features_set("r", [feature(1), feature(2), feature(3)], n, ["F001"])
        await L.feature_reopen("r", "F001")
        await L.run_patch("r", spec_version=2)
        await L.iteration_spec("r", n, 2, ["F003"], ["F001"], ["F001"], 1.25)
        for _ in range(4):      # the planner works for a while; every tick of the aggregator finds something new
            bus.emit("r", "llm.call", {"cost": 0.25}, "planner")
            await bus.flush()
            await agg._write_keyframe("r", st)
        first, second = st.iterations
        assert n == 2 and st.run["status"] == "spec" and st.run_public()["iteration"] == 2
        assert (first["status"], first["t1"]) == ("completed", second["t0"]) and (second["status"], second["t1"]) == ("spec", None)
        assert (second["base"]["cost_usd"], second["features_before"], second["passed_before"]) == (2.0, 2, 2)
        assert (second["features_added"], second["features_revised"], second["features_reopened"]) == (["F003"], ["F001"], ["F001"])
        assert (second["budget_usd"], second["spec_version"], second["spec_cost_usd"]) == (50, 2, 1.25)
        # the reopened feature is to be done again; the one the round added belongs to it
        assert [p[0] for p in st.passed] == ["F002"] and st.round_progress() == (0, 2)
        f1, f3 = st.features["F001"], st.features["F003"]
        assert (f1["passing"], f1["passed_t"], f1["iteration"], f1["revised_in"]) == (False, None, 1, 2)
        assert (f3["iteration"], f3["revised_in"]) == (2, None)
        # revising the spec is not run time: the clock has not moved, and neither has the timeline
        assert st.elapsed_ms() // 1000 == second["t0"]
        assert len(await db.fetch("SELECT t FROM keyframes WHERE run_id = 'r'")) == 1

        await L.run_status("r", "running")
        for fid in ("F001", "F003"):
            await L.feature_status("r", fid, True, "c2", ["lead"], [2])
        await L.run_status("r", "completed", "all features pass")
        await bus.flush()
        assert [p[0] for p in st.passed] == ["F002", "F001", "F003"] and st.round_progress() == (2, 2)
        assert [m["title"] for m in st.moments if m["kind"] == "iteration"] == ["round 2 started", "round 2: spec v2 is main"]
        assert "round 2: all features accepted" in [m["title"] for m in st.moments]
        await agg.stop()

        later = Aggregator(db, EventBus(db))          # a later control plane, with nothing in memory
        st2 = await later.ensure("r")
        same = ("n", "brief", "status", "t0", "t1", "spec_version", "features_added", "features_revised", "features_reopened",
                "features_before", "passed_before", "budget_usd", "max_hours", "spec_cost_usd", "base")
        assert [{k: i[k] for k in same} for i in st2.iterations] == [{k: i[k] for k in same} for i in st.iterations]
        assert st2.passed == st.passed and st2.counters["cost_usd"] == st.counters["cost_usd"] == 3.0
        assert {k: (f["iteration"], f["revised_in"], f["passed_t"]) for k, f in st2.features.items()} == \
               {k: (f["iteration"], f["revised_in"], f["passed_t"]) for k, f in st.features.items()}
    finally:
        await bus.close()
        await db.close()


APP = '''import os
from http.server import BaseHTTPRequestHandler, HTTPServer

ROUTES = {"/health": b"ok"}


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = ROUTES.get(self.path)
        self.send_response(200 if body is not None else 404)
        self.end_headers()
        self.wfile.write(body or b"")

    def log_message(self, *args):
        pass


HTTPServer(("127.0.0.1", int(os.environ["PORT"])), Handler).serve_forever()
'''
TEST = '''import os
import urllib.request


def test_it():
    assert urllib.request.urlopen(os.environ["BASE_URL"] + "{path}", timeout=5).read() == b"{body}"
'''


def entry(n: int, slug: str, description: str) -> str:
    return (f'{{"id": "F{n:03d}", "title": "{slug}", "description": "{description}", "category": "core", "depends_on": [], '
            f'"tests": ["acceptance/test_f{n:03d}_{slug}.py"]}}')


def write(path: str, text: str) -> str:
    return f"cat > {path} <<'EOF'\n{text.rstrip()}\nEOF\n"


def routes(text: str) -> str:
    """The scaffold, answering what `text` lists."""
    return APP.replace('ROUTES = {"/health": b"ok"}', 'ROUTES = {"/health": b"ok", ' + text + "}")


# Round 1: a greeter with two features. Round 2 changes what the first one answers and adds a third; the second is
# left alone and has to keep passing through the revision and the team's work. Every command starts in the agent's
# clone, where the factory's commands are `../bin/…`.
FIRST_SPEC = ("set -e\nmkdir -p acceptance\n" + write("app.py", APP)
              + write("factory.yaml", 'stack: python standard library\nsetup: "true"\nstart: python3 app.py\nhealth: /health')
              + write("features.json", f"[{entry(1, 'hello', 'GET /hello answers hello')},\n {entry(2, 'version', 'GET /version answers 1')}]")
              + write("acceptance/test_f001_hello.py", TEST.format(path="/hello", body="hello"))
              + write("acceptance/test_f002_version.py", TEST.format(path="/version", body="1"))
              + write("SPEC.md", "# Greeter\n\nGET /hello answers `hello`. GET /version answers `1`.")
              + write("acceptance/README.md", "pytest acceptance")
              + "git add -A && git commit -qm spec && git push -q origin HEAD && ../bin/mr create --title spec")
FIRST_WORK = ("set -e\n" + write("app.py", routes('"/hello": b"hello", "/version": b"1"'))
              + "git commit -qam 'F001 F002 hello and version' && git push -q origin HEAD && "
                "../bin/mr create --title 'F001 F002 hello and version'")
SECOND_SPEC = ("set -e\n"
               + write("features.json", f"[{entry(1, 'hello', 'GET /hello answers hi')},\n {entry(2, 'version', 'GET /version answers 1')},\n"
                                        f" {entry(3, 'bye', 'GET /bye answers bye')}]")
               + write("acceptance/test_f001_hello.py", TEST.format(path="/hello", body="hi"))
               + write("acceptance/test_f003_bye.py", TEST.format(path="/bye", body="bye"))
               + write("SPEC.md", "# Greeter\n\nGET /hello answers `hi`. GET /version answers `1`. GET /bye answers `bye`.")
               + "git add -A && git commit -qm 'spec: round 2' && git push -q origin HEAD && ../bin/mr create --title 'spec: round 2'")
SECOND_WORK = ("set -e\n" + write("app.py", routes('"/hello": b"hi", "/bye": b"bye", "/version": b"1"'))
               + "git commit -qam 'F001 F003' && git push -q origin HEAD && ../bin/mr create --title 'F001 F003 hi and bye'")


async def test_a_finished_run_takes_another_instruction_and_builds_on_what_it_has(crew):
    def by_round(first: str, later: str):
        """The work in a session's first turn (which of the two: the assignment says the round), then waiting."""
        def script(t: Turn) -> dict:
            if not t.first:
                return {"bash": "sleep 0.5; ../bin/mr status"}
            return {"bash": later if "round 2" in t.message else first}
        return script

    crew.scripts["planner"] = by_round(FIRST_SPEC, SECOND_SPEC)
    crew.scripts["lead"] = by_round(FIRST_WORK, SECOND_WORK)
    crew.scripts["h01"] = lambda t: {"bash": "sleep 1; echo idle"}
    plane = await Plane.start(ScriptedModel(), crew)
    core, orch = plane.core, plane.orch
    run_id = await orch.create_run("t rounds", "A greeter: GET /hello answers hello.",
                                   RunConfig(team_size=1, feature_target=2, auto_approve_spec=True, gate_timeout_s=300))

    async def round_is(n: int, status: str, timeout: float = 240) -> dict:
        for _ in range(int(timeout / 0.5)):
            row = await core.db.fetchrow("SELECT * FROM iterations WHERE run_id = ? AND n = ?", [run_id, n])
            if row and row["status"] == status:
                return row
            if row and row["status"] in ("failed", "stopped", "time_exhausted", "budget_exhausted"):
                break
            await asyncio.sleep(0.5)
        mrs = await core.db.fetch("SELECT id, agent_id, status, reason FROM merge_requests WHERE run_id = ? ORDER BY id", [run_id])
        raise AssertionError(f"round {n} did not become {status}: {dict(row) if row else None}\n{[dict(m) for m in mrs]}")

    first = await round_is(1, "completed")
    assert (first["added"], first["spec_version"], first["t1"] is not None) == (["F001", "F002"], 1, True)

    # the run has ended; another instruction is its second round (sent while the first is still shutting down)
    n = await orch.iterate(run_id, Instruction(brief="Say hi instead of hello, and add /bye that answers bye.",
                                               budget_usd=50, max_hours=1, feature_target=2))
    assert n == 2
    with pytest.raises(HTTPException) as refused:      # ... and nothing more until that round has ended
        await orch.iterate(run_id, Instruction(brief="one more thing before this one is done"))
    assert refused.value.status_code == 409
    second = await round_is(2, "completed")

    assert (second["brief"], second["features_before"], second["passed_before"]) == \
           ("Say hi instead of hello, and add /bye that answers bye.", 2, 2)
    assert (second["added"], second["revised"], second["reopened"], second["spec_version"]) == (["F003"], ["F001"], ["F001"], 2)
    # the clock did not run between the rounds or while the spec was revised
    assert second["t0"] == first["t1"] and second["t1"] >= second["t0"]
    run = await core.db.fetchrow("SELECT status, spec_version, config FROM runs WHERE id = ?", [run_id])
    assert (run["status"], run["spec_version"], run["config"]["feature_target"]) == ("completed", 2, 2)
    feats = await core.db.fetch("SELECT id, iteration, revised_in, passing FROM features WHERE run_id = ? ORDER BY ord", [run_id])
    assert [tuple(f.values()) for f in feats] == [("F001", 1, 2, True), ("F002", 1, None, True), ("F003", 2, None, True)]

    # main is the first round's product with the second round on top of it
    repo = orch._repo(run_id)
    assert b'"/hello": b"hi", "/bye": b"bye"' in (await repo.show("refs/heads/main", "app.py")).encode()
    titles = [c["title"] for c in await repo.log("refs/heads/main", 20)]
    assert any("spec: round 2" in t for t in titles) and any("hello and version" in t for t in titles)
    assert sorted(await repo.refs("refs/heads/agent/")) == [
        "refs/heads/agent/lead/r2", "refs/heads/agent/lead/work", "refs/heads/agent/planner/spec", "refs/heads/agent/planner/spec-r2"]

    # each agent started the round in a new session, told what came before and what is still to do
    opening = [m for m in crew.seen["lead"] if m.startswith("You are the lead of a team")][-1]
    assert "This is round 2 of an ongoing project" in opening and "> A greeter: GET /hello answers hello." in opening
    assert "> Say hi instead of hello, and add /bye that answers bye." in opening
    assert "Not passing on main yet (2)" in opening and "- F001 [core] hello" in opening and "- F003 [core] bye" in opening
    assert "Passing on main (1; they must keep passing): F002" in opening
    revision = [m for m in crew.seen["planner"] if m.startswith("You are the planner")][-1]
    assert "you revise the spec" in revision and "agent/planner/spec-r2" in revision
    sessions = await core.db.fetch("SELECT agent_id, max(session_no) AS s FROM messages WHERE run_id = ? "
                                   "AND agent_id IN ('lead', 'planner') GROUP BY 1 ORDER BY 1", [run_id])
    assert {r["agent_id"]: r["s"] for r in sessions} == {"lead": 1, "planner": 1}
    # ... and every session of both rounds is still there when its agent is done, with no turn under way
    ended = orch.runs.get(run_id)
    if ended is not None:
        await asyncio.wait_for(ended.closed.wait(), 60)
    assert not crew.closed and sorted(crew.slots) == sorted(crew.opened) and not any(s.running for s in crew.slots.values())
    assert sorted(key.rsplit("-", 2)[0].removeprefix(f"agent-factory-{run_id}-") for key in crew.opened) == [
        "h01", "h01", "lead", "lead", "planner", "planner"]

    # what the dashboard shows
    st = await core.aggregator.ensure(run_id)
    assert [(i["n"], i["status"]) for i in st.iterations] == [(1, "completed"), (2, "completed")]
    assert sorted(p[0] for p in st.passed) == ["F001", "F002", "F003"] and st.features["F001"]["passed_t"] >= second["t0"]
    keys = [r["t"] for r in await core.db.fetch("SELECT t FROM keyframes WHERE run_id = ?", [run_id])]
    assert max(keys) <= second["t1"] + 1
    assert st.counters["credits"] > 0 and st.counters["vm_launched"] == 6
