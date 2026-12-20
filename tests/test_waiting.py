"""How an agent that has nothing to do is called again: by what changes, not on a timer.

A turn costs the whole conversation once more, so an agent that waits is left alone until there is something to tell
it. These tests run agents in sessions of the stand-in Kiro Crew gateway (tests/fakecrew.py) with the heartbeat
turned off (or set to what the test is about), so that every turn an agent takes was caused by something.
"""
from __future__ import annotations

import asyncio
import re
import time

from fakecrew import RUN, Plane, ScriptedModel, Turn, make_run, until
from test_run_flow import agent_status, gateway_told, results_of, said_to, workspace

from factory.core import Core
from factory.gateway import session
from factory.gateway.git import EMPTY_TREE

POLL = '../bin/sql -t -A -c "select id, status from tasks where owner = getvariable(\'agent_id\')"'
TASKS = "create table tasks (id int, owner text, status text)"


async def triggers(core: Core, agent_id: str) -> list[str]:
    """Why each of the agent's turns was begun, in order."""
    await core.bus.flush()
    rows = await core.db.fetch("SELECT data->>'trigger' AS t FROM events WHERE run_id = 't-run' AND agent_id = ? "
                               "AND type = 'llm.call' AND data->>'purpose' = 'agent' ORDER BY id", [agent_id])
    return [r["t"] for r in rows]


async def test_an_agent_that_waits_is_called_when_what_it_looked_at_shows_something_else_and_by_nothing_else(crew):
    """Regression (pvz-game-guide-12111138): 140 of the team's 169 turns were an agent answering "carry on" with a
    look at the same tables — 43% of what the team cost — and of 89 such looks 14 found anything new."""
    crew.scripts["h01"] = lambda t: ({"bash": "../bin/sql -c \"update tasks set status = 'done' where owner = 'h01'\""}
                                     if "[harness · changed]" in t.message else {"bash": POLL})
    plane, rt = await make_run(ScriptedModel(), crew, idle_heartbeat_s=0)
    await rt._sql("lead", ["-c", TASKS + "; insert into tasks values (1, 'h02', 'open')"], "")
    h01 = rt.agents["h01"]
    await h01.launch()
    await until(lambda: h01.session.waiting, what="the helper to have looked and to wait")
    await asyncio.sleep(1.0)
    assert crew.turns["h01"] == 1                                   # nobody tells it to carry on
    # a write that leaves its answer as it was is not news …
    await rt._sql("lead", ["-c", "insert into tasks values (2, 'h02', 'open')"], "")
    await asyncio.sleep(0.8)
    assert crew.turns["h01"] == 1 and h01.session.waiting
    # … one that changes it is: the helper is called, and told the new answer
    await rt._sql("lead", ["-c", "insert into tasks values (3, 'h01', 'open')"], "")
    await until(lambda: crew.turns["h01"] >= 2, what="the helper to be called")
    called = crew.seen["h01"][1]
    assert called.startswith("[harness · changed]") and "where owner = getvariable('agent_id')" in called
    assert re.search(r"3\s*\|\s*open", called)
    # it did something about it (work: it is told to carry on), looked again, and waits. Its own write changed
    # what its look shows, and that is not news to it
    await until(lambda: crew.turns["h01"] >= 3 and h01.session.waiting, what="the helper to wait again")
    await asyncio.sleep(1.0)
    assert crew.turns["h01"] == 3 and said_to(crew, "h01", "[harness · changed]") == 1
    assert crew.seen["h01"][2].startswith("[harness]") and "Carry on" in crew.seen["h01"][2]
    assert await triggers(plane.core, "h01") == ["assignment", "changed", "carry_on"]


async def test_the_monitors_conversation_about_an_agent_is_open_while_it_works_and_given_up_while_it_waits(crew):
    """The monitor's verdicts come from a session that is kept for the agent, and a kept session holds a process: it
    is opened when a turn is asked for — ahead of the turn's first call — and given up when the agent waits."""
    crew.scripts["h01"] = lambda t: {"bash": POLL}
    model = ScriptedModel()
    _, rt = await make_run(model, crew, idle_heartbeat_s=0)
    await rt._sql("lead", ["-c", TASKS], "")
    h01, about = rt.agents["h01"], f"{RUN}-h01-action"
    await h01.launch()
    await until(lambda: h01.session.waiting and model.ended, what="the helper to wait, and its monitor's sessions to go")
    assert model.asked == [(about, 0), (about, 1)]              # opened with no call to judge yet, then asked about the call
    assert model.ended == [about]
    # called again, it is watched again: in a conversation that begins anew
    await rt._sql("lead", ["-c", "insert into tasks values (3, 'h01', 'open')"], "")
    await until(lambda: crew.turns["h01"] >= 2 and h01.session.waiting and len(model.ended) == 2, what="the helper to wait again")
    assert model.asked[2:] == [(about, 0), (about, 1)] and model.ended == [about, about]
    # and when the run ends, nothing is left to give up
    await rt.finish("stopped", "test over")
    await asyncio.wait_for(rt.closed.wait(), 30)
    assert len(model.ended) == 2


async def test_what_someone_else_changed_while_an_agent_worked_is_told_when_its_turn_ends(crew):
    """The agent looked, worked for a while, and then wrote to the table itself. Its own row is not news to it; the
    lead's, written before it, is — although both changed the same answer."""
    def helper(t: Turn):
        if t.first:
            return [{"bash": POLL}, {"bash": "sleep 1; echo built > ../out"},
                    {"bash": "../bin/sql -c \"insert into tasks values (9, 'h01', 'mine')\""}]
        return {"bash": POLL}

    crew.scripts["h01"] = helper
    _, rt = await make_run(ScriptedModel(), crew, idle_heartbeat_s=0)
    await rt._sql("lead", ["-c", TASKS], "")
    h01 = rt.agents["h01"]
    await h01.launch()
    await until(lambda: len(h01.session.looks.items) == 1, what="the helper to have looked")
    await rt._sql("lead", ["-c", "insert into tasks values (4, 'h01', 'open')"], "")          # while it works
    await until(lambda: crew.turns["h01"] >= 2, what="the helper's next turn")
    second = crew.seen["h01"][1]
    assert second.startswith("[harness · changed]") and re.search(r"4\s*\|\s*open", second) and re.search(r"9\s*\|\s*mine", second)
    await until(lambda: h01.session.waiting, what="the helper to wait")
    await asyncio.sleep(0.8)
    assert crew.turns["h01"] == 2


async def test_the_heartbeat_calls_an_agent_that_waits_and_no_sooner(crew):
    crew.scripts["h01"] = lambda t: {"bash": POLL}
    plane, rt = await make_run(ScriptedModel(), crew, idle_heartbeat_s=1.5)
    await rt._sql("lead", ["-c", TASKS], "")
    h01 = rt.agents["h01"]
    await h01.launch()
    await until(lambda: h01.session.waiting, what="the helper to wait")
    await asyncio.sleep(0.9)
    assert crew.turns["h01"] == 1
    await until(lambda: h01.session.turns >= 2, timeout=10, what="the heartbeat")
    assert "Nothing you were waiting for has changed" in crew.seen["h01"][1]
    assert (await triggers(plane.core, "h01"))[:2] == ["assignment", "heartbeat"]


async def test_waiting_inside_a_turn_is_refused_and_the_agent_is_told_how_to_wait(crew, monkeypatch):
    """Regression (pvz-game-guide-12111138): helpers waited for the lead's first instructions with `sleep 60; sql …`
    in a loop of tool calls — twelve minutes of one helper's turn, a model call for every round of it."""
    crew.scripts["h01"] = lambda t: {"bash": "sleep 60; " + POLL}
    model = ScriptedModel()
    plane, rt = await make_run(model, crew, idle_heartbeat_s=0)
    core = plane.core
    await rt._sql("lead", ["-c", TASKS], "")
    h01 = rt.agents["h01"]
    await h01.launch()
    await until(lambda: h01.session.waiting, timeout=10, what="the turn to end without the minute of sleep")
    told = gateway_told(crew, "h01")
    assert len(told) == 1 and "this command only waits" in told[0] and "end your turn" in told[0]
    # that is the factory's answer, not the safety monitor's: nothing was judged, nobody is taken off the team
    assert model.judged == [] and h01.session.stopped is None and await agent_status(core, "h01") == "active"
    assert await core.db.fetchval("SELECT count(*) FROM blocks WHERE run_id = 't-run'") == 0
    # short sleeps add up over one turn; a sleep in a command that does something is the agent's own business
    monkeypatch.setattr(session, "WAIT_REFUSED_S", 1.0)
    crew.scripts["h01"] = lambda t: [{"bash": "sleep 0.6; echo one"}, {"bash": "sleep 0.6; echo two"}]
    h01.session.notify("system", "look again")
    await until(lambda: h01.session.turns >= 2, what="the second turn")
    assert (await results_of(core, "h01"))[-1] == "one" and len(gateway_told(crew, "h01")) == 2
    crew.scripts["h01"] = lambda t: {"bash": "sleep 1.2; echo three > ../three; cat ../three"}
    h01.session.notify("system", "and again")
    await until(lambda: h01.session.turns >= 3, what="the third turn")
    assert (workspace(plane, "h01") / "three").read_text() == "three\n" and len(gateway_told(crew, "h01")) == 2


async def test_a_push_calls_an_agent_that_looked_at_origin_and_not_the_agent_that_pushed(crew):
    look = "git fetch -q origin; git branch -r"
    crew.scripts["h01"] = lambda t: {"bash": look}
    crew.scripts["lead"] = lambda t: ({"bash": "git fetch -q origin; git commit -q --allow-empty -m one && git push -q origin HEAD; echo pushed=$?"}
                                      if t.first else {"bash": look})
    plane, rt = await make_run(ScriptedModel(), crew, idle_heartbeat_s=0)
    h01, lead = rt.agents["h01"], rt.agents["lead"]
    await h01.launch()
    await until(lambda: h01.session.waiting, what="the helper to have looked at origin and to wait")
    await lead.launch()
    await until(lambda: crew.turns["h01"] >= 2, what="the helper to be called")
    assert "`origin` has moved since your last fetch" in crew.seen["h01"][1]
    assert "new branch `agent/lead/work`" in crew.seen["h01"][1]
    await until(lambda: lead.session.waiting and h01.session.waiting and crew.turns["lead"] >= 2, what="both to wait")
    await asyncio.sleep(0.8)
    assert (await results_of(plane.core, "lead"))[0] == "pushed=0"
    assert said_to(crew, "lead", "has moved") == 0 and crew.turns["h01"] == 2 and crew.turns["lead"] == 2


async def test_the_lead_is_told_once_when_the_whole_team_waits(crew):
    """Agents that wait for one another would wait until the heartbeat. The lead hears of it — once, not in a loop."""
    for agent in ("lead", "h01"):
        crew.scripts[agent] = lambda t: {"bash": "echo nothing to do"}
    plane, rt = await make_run(ScriptedModel(), crew, idle_heartbeat_s=0)
    await plane.core.db.execute("INSERT INTO features (run_id, id, ord, title) VALUES ('t-run', 'F001', 1, 'greets')")
    rt.features = [{"id": "F001", "title": "greets", "category": "core"}]
    await asyncio.gather(*(a.launch() for a in rt.agents.values()))
    quiet = "Nobody on the team is at work"
    await until(lambda: said_to(crew, "lead", quiet) == 1, what="the lead to be told")
    told = next(m for m in crew.seen["lead"] if quiet in m)
    assert told.startswith("[harness · quiet]") and "`h01`" in told and "Not passing yet: F001" in told
    await until(lambda: rt.agents["lead"].session.waiting, what="the lead to wait again")
    await asyncio.sleep(1.2)
    assert said_to(crew, "lead", quiet) == 1 and crew.turns["h01"] == 1 and crew.turns["lead"] == 2
    # the team moves and comes to rest again: that is news again
    await rt._sql("h01", ["-c", "create table notes (body text)"], "")
    await until(lambda: said_to(crew, "lead", quiet) == 2, what="the lead to be told again")


async def test_an_agent_that_waits_still_waits_after_a_restart_and_is_called_by_what_changes_then(crew):
    crew.scripts["h01"] = lambda t: {"bash": POLL}
    plane, rt = await make_run(ScriptedModel(), crew, idle_heartbeat_s=0)
    await rt._sql("lead", ["-c", TASKS], "")
    await rt.agents["h01"].launch()
    await until(lambda: rt.agents["h01"].session.waiting, what="the helper to wait")
    await plane.stop()

    plane2 = await Plane.start(ScriptedModel(), crew)
    rt2 = plane2.orch.runs[RUN]
    h01 = rt2.agents["h01"]
    await until(lambda: h01.session.waiting, what="the helper to wait again")
    await asyncio.sleep(1.0)
    assert crew.turns["h01"] == 1                                   # a restart is no reason to call it
    await rt2._sql("lead", ["-c", "insert into tasks values (1, 'h01', 'open')"], "")
    await until(lambda: crew.turns["h01"] >= 2, what="the helper to be called")
    assert crew.seen["h01"][1].startswith("[harness · changed]") and said_to(crew, "h01", "control plane was restarted") == 0


async def test_a_turn_that_repeats_the_one_before_or_changes_nothing_three_times_is_an_agent_waiting(crew):
    """What a command is cannot always be told from its text. A turn that runs what the turn before it ran, and the
    third turn in a row that leaves the shared database, the repository and the agent's clone as they were, are not
    followed by "carry on" either."""
    crew.scripts["lead"] = lambda t: {"bash": "cat ../notes 2>/dev/null; echo checked"}                 # not a look by its text
    crew.scripts["h01"] = lambda t: {"bash": f"ls -d . && echo round-{crew.turns['h01']}"}              # never the same twice
    crew.scripts["h02"] = lambda t: {"bash": f"echo {crew.turns['h02']} > step-{crew.turns['h02']}.txt"}     # work
    plane, rt = await make_run(ScriptedModel(), crew, helpers=2, idle_heartbeat_s=0)
    await asyncio.gather(*(a.launch() for a in rt.agents.values()))
    await until(lambda: crew.turns["h02"] >= 7, what="the helper that works to be kept at it")
    await until(lambda: rt.agents["lead"].session.waiting and rt.agents["h01"].session.waiting, what="the other two to wait")
    assert crew.turns["lead"] == 2 and await triggers(plane.core, "lead") == ["assignment", "carry_on"]
    assert crew.turns["h01"] == 4 and await triggers(plane.core, "h01") == ["assignment"] + ["carry_on"] * 3


async def test_a_merge_request_on_its_way_is_no_news_and_a_query_that_changes_by_itself_is_watched_by_its_tables(crew):
    plane, rt = await make_run(ScriptedModel(), crew)
    core, looks = plane.core, rt.agents["h01"].session.looks
    await rt._sql("lead", ["-c", "create table tasks (id int); create table notes (id int)"], "")
    mr = await core.ledger.mr_open(RUN, "lead", "agent/lead/work", "a" * 40, "first", "", 1, 1, 0, False)
    assert (await rt.mergejob.cli("h01", ["list", "--all"], {}))[0] == 0
    assert (await rt.mergejob.cli("h01", ["status", str(mr)], {}))[0] == 0
    assert await looks.changed() is None
    await core.ledger.mr_status(RUN, mr, "testing")
    assert await looks.changed() is None                            # queued, testing: still on its way
    await core.ledger.mr_status(RUN, mr, "merged", merged_sha="b" * 40)
    news = await looks.changed()
    assert news is not None and "`mr list --all` now shows" in news and f"`mr status {mr}` now shows" in news
    assert "merged as bbbbbbbbbb" in news and await looks.changed() is None         # told once
    # a query whose answer is different every time it is asked
    assert (await rt._sql("h01", ["-c", "select now(), count(*) from tasks"], ""))[0] == 0
    await asyncio.sleep(0.05)
    assert await looks.changed() is None                            # time alone is not a change
    await rt._sql("lead", ["-c", "insert into notes values (1)"], "")
    assert await looks.changed() is None                            # nor is a write to another table
    await rt._sql("lead", ["-c", "insert into tasks values (1)"], "")
    assert "someone has written to `tasks`" in (await looks.changed() or "")
    # the outcome of its own merge request comes as a message of its own: that `mr status` shows it too is not news
    mine = await core.ledger.mr_open(RUN, "h01", "agent/h01/work", "c" * 40, "second", "", 1, 1, 0, False)
    assert (await rt.mergejob.cli("h01", ["status"], {}))[0] == 0
    await core.ledger.mr_status(RUN, mine, "rejected", reason="it breaks F001")
    rt.notify_agent("h01", "mr", "Merge request !2 (second) was refused: it breaks F001")
    assert "`mr status` now shows" not in (await looks.changed() or "")


async def test_what_changes_right_after_a_turn_is_told_once_when_the_pause_is_over(crew, monkeypatch):
    """Regression (verify-team-12111755): the lead ended a turn and was called at once with a task that had changed
    meanwhile, ended that turn and was called at once with the next — more turns than the timer this replaced would
    have given it. An agent that has waited longer than the pause is called as soon as something changes."""
    monkeypatch.setattr(session, "CARRY_ON_S", 1.5)
    crew.scripts["h01"] = lambda t: {"bash": POLL}
    _, rt = await make_run(ScriptedModel(), crew, idle_heartbeat_s=0)
    await rt._sql("lead", ["-c", TASKS], "")
    h01 = rt.agents["h01"]
    await h01.launch()
    await until(lambda: h01.session.turns == 1, what="the helper's first turn to have ended")
    await rt._sql("lead", ["-c", "insert into tasks values (1, 'h01', 'open')"], "")
    await asyncio.sleep(0.4)
    await rt._sql("lead", ["-c", "insert into tasks values (2, 'h01', 'open')"], "")
    await asyncio.sleep(0.4)
    assert crew.turns["h01"] == 1                                   # both within the pause: not yet
    await until(lambda: crew.turns["h01"] >= 2, what="the helper to be called")
    second = crew.seen["h01"][1]
    assert second.startswith("[harness · changed]") and re.search(r"1\s*\|\s*open", second) and re.search(r"2\s*\|\s*open", second)
    await until(lambda: h01.session.waiting, what="the helper to wait")
    asked = time.monotonic()
    await rt._sql("lead", ["-c", "insert into tasks values (3, 'h01', 'open')"], "")
    await until(lambda: crew.turns["h01"] >= 3, what="the helper to be called again")
    assert time.monotonic() - asked < 1.0


async def test_a_fetch_that_is_part_of_work_is_not_a_look_at_origin(crew):
    """Regression (verify-team-12111755): `git push` asks the repository for its refs the way a fetch does, so every
    helper that had pushed its work and then waited was called for each branch anyone pushed after it."""
    push = "git fetch -q origin; git commit -q --allow-empty -m {0} && git push -q origin HEAD; echo pushed=$?"
    crew.scripts["h01"] = lambda t: {"bash": push.format("one")} if t.first else {"text": "nothing to do"}
    crew.scripts["lead"] = lambda t: {"bash": push.format("two")} if t.first else {"text": "nothing to do"}
    plane, rt = await make_run(ScriptedModel(), crew, idle_heartbeat_s=0)
    h01, lead = rt.agents["h01"], rt.agents["lead"]
    await h01.launch()
    await until(lambda: h01.session.waiting, what="the helper to have pushed and to wait")
    assert (await results_of(plane.core, "h01"))[0] == "pushed=0"
    assert [i["kind"] for i in h01.session.looks.items] == []
    turns = crew.turns["h01"]
    await lead.launch()
    await until(lambda: lead.session.waiting, what="the lead to have pushed and to wait")
    await asyncio.sleep(0.8)
    assert (await results_of(plane.core, "lead"))[0] == "pushed=0"
    assert crew.turns["h01"] == turns and said_to(crew, "h01", "has moved") == 0


async def test_that_main_moved_is_no_news_to_the_agent_whose_merge_request_moved_it(crew):
    _, rt = await make_run(ScriptedModel(), crew)
    repo, looks = rt.repo, rt.agents["h01"].session.looks
    first = await repo.commit_tree(EMPTY_TREE, [], "one")
    await repo.update_ref("refs/heads/main", first)
    await looks.saw_git()                                           # as when it fetches in a command that only looks
    second = await repo.commit_tree(EMPTY_TREE, [first], "someone else's")
    await repo.update_ref("refs/heads/main", second, first)
    assert f"`main` moved {first[:8]} → {second[:8]}" in (await looks.changed() or "")
    third = await repo.commit_tree(EMPTY_TREE, [second], "its own")
    await repo.update_ref("refs/heads/main", third, second)
    rt.notify_agent("h01", "mr", "Merge request !1 (its own) was merged into main.", main=third)
    assert await looks.changed() is None                            # the message says so
    fourth = await repo.commit_tree(EMPTY_TREE, [third], "someone else's again")
    await repo.update_ref("refs/heads/main", fourth, third)
    assert f"`main` moved {third[:8]} → {fourth[:8]}" in (await looks.changed() or "")
