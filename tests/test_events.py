"""What agents produce is not always clean text: the event log and the stored conversations have to take it anyway.
And when the log loses events all the same, the dashboard still shows what the ledger knows."""
from __future__ import annotations

import asyncio

from factory.aggregator import Aggregator
from factory.db import Database, J
from factory.events import EventBus, load_events
from factory.ledger import Ledger
from factory.models import RunConfig

PNG = "\ufffdPNG\n\x1a\n\x00\x00\x00\rIHDR\x00\x00"        # the first bytes of a PNG as the file editor returns them


async def test_binary_tool_output_is_logged_and_the_events_behind_it_are_not_held_up(control_db):
    """An agent viewed a PNG: its output carries U+0000. (Under Postgres, whose jsonb cannot hold one, the single writer
    retried that batch for ever: the event log of every run stopped, the dashboard froze, and storing the tool result
    failed the agent's turn on every re-send.) The log and the conversations keep it as it came."""
    db = Database()
    await db.open()
    await db.migrate()
    bus = EventBus(db)
    bus.start()
    try:
        bus.emit("r", "tool.result", {"id": "t1", "ok": True, "preview": PNG}, "h03")
        bus.emit("r", "llm.call", {"cost": 0.01}, "lead")
        await asyncio.wait_for(bus.flush(), 10)
        events = await load_events(db, "r")
        assert [e.type for e in events] == ["tool.result", "llm.call"]
        assert events[0].data["preview"] == PNG

        content = [{"type": "tool_result", "tool_use_id": "t1", "content": PNG}]
        await db.execute("INSERT INTO messages (run_id, agent_id, session_no, seq, role, content) VALUES ('r', 'h03', 0, 0, 'user', ?)",
                         [J(content)])
        row = await db.fetchrow("SELECT content FROM messages WHERE run_id = 'r'")
        assert row["content"][0]["content"] == PNG
    finally:
        await bus.close()
        await db.close()


async def _ledgers():
    """A control database with a ledger whose events are written, and one whose events are lost on the way to the log
    (its writer never runs — as when the control plane dies with events still queued)."""
    db = Database()
    await db.open()
    await db.migrate()
    bus = EventBus(db)
    bus.start()
    return db, bus, Ledger(db, bus), Ledger(db, EventBus(db))


async def test_a_spec_that_landed_while_the_log_was_stuck_is_awaiting_approval_after_the_restart(control_db):
    """Regression: the writer was stuck (the test above) while a planner's spec was validated and merged, and the control
    plane was restarted. The tables said `awaiting_approval`; the dashboard replayed the log over them and showed the run
    compiling its spec for ever — planner at work, gate running, merge request in testing — with nothing to approve."""
    db, bus, L, lost = await _ledgers()
    try:
        await L.run_create("r", "r", "a report", RunConfig(), repo="o/af-r")
        await L.run_status("r", "spec")
        await L.agent_create("r", "planner", "planner", "m")
        await L.agent_vm("r", "planner", "vm-1", "RUNNING", image_version="1", launch_ms=2000)
        await L.agent_status("r", "planner", "active")
        L.emit("r", "agent.activity", {"activity": "git", "detail": "mr status 1"}, "planner")
        mr = await L.mr_open("r", "planner", "agent/planner/spec", "a" * 40, "spec", "", 72, 5060, 0, False)
        await L.mr_status("r", mr, "testing")
        gate = await L.gate_start("r", "spec", "a" * 40, None, [mr])
        await asyncio.wait_for(bus.flush(), 10)
        await lost.gate_finish("r", gate, "passed", {"F001": False}, [], [], "pytest …")
        await lost.features_set("r", [{"id": "F001", "title": "shell", "tests": ["acceptance/test_f001_shell.py"]}])
        await lost.mr_status("r", mr, "merged", merged_sha="a" * 40, gate_id=gate)
        await lost.agent_vm("r", "planner", "vm-1", "TERMINATED")
        await lost.agent_status("r", "planner", "stopped", "done")
        await lost.run_status("r", "awaiting_approval")

        snap = (await Aggregator(db, bus).ensure("r")).snapshot()
        assert snap["run"]["status"] == "awaiting_approval"
        assert [(m["status"], m["merged_sha"], m["gate"]) for m in snap["mrs"]] == [("merged", "a" * 40, gate)]
        assert [(g["status"], g["passed"], g["total"]) for g in snap["gates"]] == [("passed", 0, 1)]
        planner = snap["agents"][0]
        assert (planner["status"], planner["activity"], planner["vm"]["state"]) == ("stopped", "off", "TERMINATED")
        assert [f["id"] for f in snap["features"]] == ["F001"]
        assert (snap["counters"]["vm_running"], snap["counters"]["mrs_queued"]) == (0, 0)
        assert snap["counters"]["vm_launched"] == 1                     # what the log did see still counts
    finally:
        await bus.close()
        await db.close()


async def test_a_feature_that_passed_and_a_run_that_ended_show_after_a_restart_though_their_events_were_lost(control_db):
    db, bus, L, lost = await _ledgers()
    try:
        await L.run_create("r", "r", "a product", RunConfig(), repo="o/af-r")
        await L.features_set("r", [{"id": f, "title": f, "tests": []} for f in ("F001", "F002")])
        await L.agent_create("r", "lead", "lead", "m")
        await L.agent_status("r", "lead", "active")
        await L.run_status("r", "running")
        await L.feature_status("r", "F001", True, "c" * 40, ["lead"], [1])
        await asyncio.wait_for(bus.flush(), 10)
        first = Aggregator(db, bus)
        await first._write_keyframe("r", await first.ensure("r"), force=True)      # what a minute of run time leaves
        await lost.feature_status("r", "F002", True, "d" * 40, ["lead"], [2])
        await lost.agent_status("r", "lead", "stopped", "run ended")
        await lost.run_status("r", "completed", "all acceptance features pass on main")

        snap = (await Aggregator(db, bus).ensure("r")).snapshot()
        assert (snap["run"]["status"], snap["run"]["ended_at"] is not None) == ("completed", True)
        assert snap["counters"]["features_passed"] == 2
        assert [fid for fid, _ in snap["passed"]] == ["F001", "F002"]         # the burn-up chart has both
        assert snap["agents"][0]["status"] == "stopped"
    finally:
        await bus.close()
        await db.close()


def test_a_command_that_only_looks_is_waiting_however_it_is_written():
    """Regressions. guanheng-11232154: a query of the task table without a sleep in front of it counted as work.
    pvz-game-guide-12111138: so did a query with a `;` inside its quotes and one piped through `head` — three agents
    were asked to carry on every twenty seconds for half an hour."""
    from factory.models import classify_command, is_polling, waiting_seconds
    polls = {"sleep 60; sql -c 'select * from tasks'": 60,
             "sql -t -A -c \"select count(*) from tasks where assignee=getvariable('agent_id') and status<>'done'\"; "
             "sql -t -A -c \"select id,author,kind,left(body,200) from board where id>107\"": 0,
             "mr status 12": 0, "git fetch origin && git log -1 --oneline origin/main": 0, "date; mr list": 0,
             "sql -c \"select id, updated_at, created_at from tasks\"": 0,
             # by path, the way an agent's assignment names the factory's commands
             "../bin/sql -c 'select * from tasks'": 0, "sleep 30; ../bin/mr status": 30,
             "/data/work/r1/h01/bin/sql -t -A -c \"select id from board where id>107\"; ../bin/mr list": 0,
             # two statements in one pair of quotes; looks piped through filters; a look that is not a select
             "../bin/sql -c \"select * from messages where recipient in ('h05','all') and not read; "
             "select id,assignee,title,status,note from tasks where status<>'done'\" -A": 0,
             "../bin/sql -c \"select id from tasks where id='T4'\"; git fetch -q; git log --oneline origin/main | head -2; "
             "git ls-tree -r --name-only origin/main | grep '^guide'; git branch -r | grep h04": 0,
             "sleep 90; ../bin/sql -c \"show tables\"": 90, "../bin/factory status | head -8; ../bin/mr list --all 2>&1": 0,
             "sleep 2m; mr status": 120, "echo waiting": 0,
             # a loop that sleeps waits for as long as it takes
             "while ! ../bin/mr status | grep -q merged; do sleep 30; done": float("inf"),
             "for i in 1 2 3; do sleep 20; ../bin/mr status; done": float("inf")}
    work = ["sql -c \"update tasks set status='done' where id=3\"", "sql -c \"insert into board (body) values ('hi')\"",
            "sql -c 'select 1' | tee /tmp/out", "pytest acceptance -q", "git push origin HEAD", "mr create --title x",
            "sql -f schema.sql && echo ok > done.txt", "cat SPEC.md",
            "../bin/sql -c \"update tasks set status='done' where id=3\"", "../bin/python -m pytest acceptance -q",
            "../bin/mr create --title x",
            # waiting for something of its own, starting a server, changing the clone: not looks
            "sleep 20; cat tmp_pw.log | tail -3; git status --short", "sleep 1; curl -s localhost:28001/api/health",
            "git branch feature-x", "git branch -D old", "git checkout -q main && git pull -q", "ls -la",
            # what the text does not show for certain counts as work
            "../bin/sql <<'SQL'\nselect 1\nSQL", "echo $(date) > log", "git fetch -q & sleep 5", "sql -c \"select 1\" > out.txt",
            "(sleep 60; mr status)", "git log | sed -i s/a/b/ notes"]
    assert {c: waiting_seconds(c) for c in polls} == polls
    assert all(is_polling(c) and classify_command(c) == "idle" for c in polls)
    assert not any(is_polling(c) for c in work), [c for c in work if is_polling(c)]
    assert classify_command(work[0]) == "sql" and classify_command(work[3]) == "build" and classify_command(work[4]) == "git"
    assert [classify_command(c) for c in work[8:11]] == ["sql", "build", "git"]
    assert classify_command("sleep 5; npm test") == "build"
