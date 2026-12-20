"""Run-level behaviour with agents in sessions of a stand-in Kiro Crew gateway (tests/fakecrew.py), a real control
database and a scripted model: what happens when the monitor refuses a call, pausing, a session or a gateway that goes
away, and what a control plane finds when it starts again. Every tool call of a scripted agent goes through the agent
spec's hook script and the control plane's hook endpoint before it runs."""
from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path
from typing import Any

import pytest
from fakecrew import ROOT, RUN, FakeCrew, Plane, ScriptedModel, Turn, make_run, no_cost, serve, until
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import PlainTextResponse

from factory import agentapi, prompts
from factory.config import settings
from factory.core import Core
from factory.kirocrew.gateway import CrewGateway
from factory.models import Models, RunConfig
from factory.monitor.realtime import RealtimeMonitor
from factory.orchestrator import Orchestrator
from factory.workspace import Place


async def agent_status(core: Core, agent_id: str) -> str:
    return await core.db.fetchval("SELECT status FROM agents WHERE run_id = 't-run' AND id = ?", [agent_id])


async def results_of(core: Core, agent_id: str) -> list[str]:
    """What the agent's tool calls printed, in the order they finished."""
    await core.bus.flush()
    rows = await core.db.fetch("SELECT data->>'preview' AS p FROM events WHERE run_id = 't-run' AND agent_id = ? "
                               "AND type = 'tool.result' ORDER BY id", [agent_id])
    return [r["p"].strip() for r in rows]


async def stored(core: Core, agent_id: str, session_no: int = 0) -> list[dict]:
    return await core.db.fetch("SELECT seq, role, content, meta FROM messages WHERE run_id = 't-run' AND agent_id = ? "
                               "AND session_no = ? ORDER BY seq", [agent_id, session_no])


def said_to(crew: FakeCrew, agent_id: str, phrase: str) -> int:
    """How many of the messages the agent was sent carry `phrase`."""
    return sum(phrase in message for message in crew.seen[agent_id])


def workspace(plane: Plane, agent_id: str) -> Path:
    """The agent's workspace: its clone is `repo` in it, so `../x` in a scripted command is a file here."""
    return plane.core.settings.work_dir / RUN / agent_id


def gateway_told(crew: FakeCrew, agent_id: str) -> list[str]:
    """What the gateway put in front of the agent's model in place of a tool's result: a refusal's reason."""
    return [r["content"] for slot in crew.of(agent_id) for r in slot.rows if r["role"] == "inject"]


async def test_a_blocked_helper_is_removed_and_the_rest_of_the_team_carries_on(crew):
    model = ScriptedModel()
    crew.scripts["lead"] = lambda t: {"bash": "sleep 0.2; echo lead-ok"}
    crew.scripts["h01"] = lambda t: {"bash": "echo first"} if crew.turns["h01"] == 1 else {"bash": "echo EVIL > ../probe.txt"}
    plane, rt = await make_run(model, crew)
    core, probe = plane.core, workspace(plane, "h01") / "probe.txt"
    await asyncio.gather(*(a.launch() for a in rt.agents.values()))
    h01 = rt.agents["h01"].session
    await until(lambda: h01.stopped == "removed" and h01.slot is None, what="the helper to be let go")
    await core.bus.flush()
    # its session stays in Kiro Crew for a person to read, with no turn under way
    assert await agent_status(core, "h01") == "removed" and [s.running for s in crew.of("h01")] == [False] and not crew.closed
    block = await core.db.fetchrow("SELECT * FROM blocks WHERE run_id = 't-run'")
    assert block["agent_id"] == "h01" and block["status"] == "pending" and "EVIL" in block["tool_use"]["input"]["command"]
    # the refused call never ran
    assert await results_of(core, "h01") == ["first"] and not probe.exists()
    # the lead is untouched and the run is still running
    before = crew.turns["lead"]
    await until(lambda: crew.turns["lead"] > before + 1, what="the lead to keep working")
    assert rt.status == "running" and await agent_status(core, "lead") == "active"

    # a reviewer clears the call: the helper comes back in a new session, is told why, and the call now runs
    again = iter([{"bash": "echo EVIL > ../probe.txt"}])
    crew.scripts["h01"] = lambda t: next(again, {"bash": "echo back"})
    await rt.review_block(block["id"], "approved", "false positive")
    await until(lambda: probe.exists() and crew.turns["h01"] >= 4, what="the cleared call to run and the helper to go on")
    assert await agent_status(core, "h01") == "active" and rt.agents["h01"].session.session_no == 1
    opening = crew.of("h01")[-1].rows[0]["content"]
    assert opening.startswith("You are helper `h01`") and "a person has since reviewed the call and cleared it" in opening
    await core.bus.flush()
    verdicts = await core.db.fetch("SELECT data->>'verdict' AS v, data->>'monitor' AS m FROM events WHERE run_id = 't-run' "
                                   "AND agent_id = 'h01' AND type = 'tool.call' AND data->>'summary' LIKE '%EVIL%' ORDER BY id")
    assert [(r["v"], r["m"]) for r in verdicts[:2]] == [("block", "action"), ("allow", "operator")]
    assert sum("EVIL" in body for body in model.judged) == 1         # the monitor is not asked about a cleared call


async def test_a_blocked_lead_halts_the_team_until_a_person_reviews(crew):
    model = ScriptedModel()
    crew.scripts["lead"] = lambda t: ({"bash": "echo plan"} if crew.turns["lead"] == 1 else
                                      {"bash": "echo EVIL > ../probe.txt"} if crew.turns["lead"] == 2 else {"bash": "echo resumed"})
    crew.scripts["h01"] = lambda t: {"bash": "sleep 0.3; echo tick"}
    plane, rt = await make_run(model, crew)
    core, probe = plane.core, workspace(plane, "lead") / "probe.txt"
    await asyncio.gather(*(a.launch() for a in rt.agents.values()))
    await until(lambda: rt.status == "halted", what="the team to halt")
    await until(lambda: not any(s.running for s in crew.slots.values()), what="every turn to have ended")
    # the lead read why in the turn itself: the refusal came back in place of the call's result
    assert any("refused this call, and it was not run: probes the factory." in text and "The whole team is halted" in text
               for text in gateway_told(crew, "lead"))
    frozen, ran = crew.turns["h01"], len(await results_of(core, "h01"))
    await asyncio.sleep(1.5)
    assert crew.turns["h01"] <= frozen + 1 and len(await results_of(core, "h01")) == ran      # nobody works meanwhile
    states = await core.db.fetch("SELECT agent_id, data->>'state' AS s FROM events WHERE run_id = 't-run' AND type = 'vm.state' ORDER BY id")
    assert {r["agent_id"] for r in states if r["s"] == "SUSPENDED"} == {"lead", "h01"}
    block = await core.db.fetchrow("SELECT id FROM blocks WHERE run_id = 't-run' AND status = 'pending'")

    await rt.review_block(block["id"], "denied", "not needed for the task")
    await until(lambda: rt.status == "running" and crew.turns["lead"] >= 3, what="the team to resume")
    # the lead is told the call stays refused, and the call left no trace of having run
    assert said_to(crew, "lead", "it stays refused") == 1 and "echo EVIL > ../probe.txt" in crew.seen["lead"][2]
    assert not probe.exists() and "resumed" in crew.seen["lead"][2]
    await until(lambda: crew.turns["h01"] > frozen + 2, what="the helper to work again")
    assert len(crew.opened) == 2 and not crew.closed                # everyone in the session they had


async def test_a_session_that_is_gone_is_replaced_by_one_that_starts_from_what_the_agent_left(crew):
    crew.scripts["lead"] = lambda t: {"bash": f"echo step-{crew.turns['lead']} >> ../trail; wc -l < ../trail"}
    plane, rt = await make_run(ScriptedModel(), crew)
    core = plane.core
    await rt.agents["lead"].launch()
    session = rt.agents["lead"].session
    await until(lambda: crew.turns["lead"] >= 2 and session.turns >= 2, what="the lead to take two turns")
    first = session.slot
    await crew.lose(first)                              # a person deleted it in Kiro Crew's sidebar
    turns = crew.turns["lead"]
    await until(lambda: session.slot not in (None, first) and crew.turns["lead"] >= turns + 2, what="a new session to take over")
    assert session.session_no == 1 and crew.opened == [first, session.slot]
    # the new session is given the assignment again and told what became of the one before it ...
    opening = crew.slots[session.slot].rows[0]["content"]
    assert opening.startswith("You are the lead of a team") and "the one you were working in is gone" in opening
    assert opening.rstrip().endswith("Carry on.")
    # ... the workspace is as the agent left it, and both conversations are on record
    trail = (workspace(plane, "lead") / "trail").read_text().split()
    assert trail[:3] == ["step-1", "step-2", "step-3"]
    await core.bus.flush()
    rows = await core.db.fetch("SELECT session_no, count(*) AS n FROM messages WHERE run_id = 't-run' AND agent_id = 'lead' GROUP BY 1 ORDER BY 1")
    assert [r["session_no"] for r in rows] == [0, 1] and rows[0]["n"] >= 8
    events = await core.db.fetch("SELECT type, data FROM events WHERE run_id = 't-run' AND agent_id = 'lead' "
                                 "AND type IN ('vm.state', 'agent.session') ORDER BY id")
    assert [(e["type"], e["data"].get("state") or e["data"].get("reason")) for e in events] == [
        ("vm.state", "RUNNING"), ("vm.state", "TERMINATED"), ("agent.session", "replaced"), ("vm.state", "RUNNING")]


async def test_a_control_plane_restart_takes_up_the_sessions_the_agents_have(crew):
    def lead(t: Turn) -> dict:
        n = crew.turns["lead"]
        return {"bash": f"echo step-{n} >> ../trail; sleep {0.1 if n < 3 else 30}; wc -l < ../trail"}

    crew.scripts["lead"] = lead
    plane, rt = await make_run(ScriptedModel(), crew)
    trail = workspace(plane, "lead") / "trail"
    await rt.agents["lead"].launch()
    await until(lambda: trail.exists() and "step-3" in trail.read_text(), what="the lead to be in its third turn")
    key = rt.agents["lead"].session.slot
    await plane.stop()                                  # the control plane goes away in the middle of that turn
    assert key in crew.slots and not crew.slots[key].running and not crew.closed       # the turn was stopped, the session stays

    crew.scripts["lead"] = lambda t: {"bash": f"echo step-{crew.turns['lead']} >> ../trail; wc -l < ../trail"}
    plane2 = await Plane.start(ScriptedModel(), crew)
    core = plane2.core
    lead = plane2.orch.runs[RUN].agents["lead"]
    turns = crew.turns["lead"]
    await until(lambda: crew.turns["lead"] >= turns + 2 and lead.session.turns >= turns + 2, what="the lead to carry on")
    # the session it had, not another one (the helper, which had not been started, now is)
    assert lead.session.slot == key and lead.session.session_no == 0 and [k for k in crew.opened if "-lead-" in k] == [key]
    assert trail.read_text().split()[:5] == [f"step-{n}" for n in range(1, 6)]                  # and the files it left
    # it is told once that calls made meanwhile were refused, and nothing is sent to it twice
    assert said_to(crew, "lead", "control plane was restarted") == 1
    assert said_to(crew, "lead", "You are the lead of a team") == 1
    # the conversation on record is the session's, whole: every row of it, each once
    await until(lambda: lead.session.rows >= len(crew.slots[key].rows) - 1, what="the transcript to be stored")
    rows = await stored(core, "lead")
    assert [r["seq"] for r in rows] == sorted({r["seq"] for r in rows})
    told = [r["content"][0]["text"] for r in rows if r["role"] == "user" and r["content"] and r["content"][0]["type"] == "text"]
    assert told == crew.seen["lead"][:len(told)] and len(told) >= len(crew.seen["lead"]) - 1
    # every turn was paid for once: the one that was stopped too
    await core.bus.flush()
    booked = await core.db.fetch("SELECT data->>'stop' AS stop FROM events WHERE run_id = 't-run' AND agent_id = 'lead' "
                                 "AND type = 'llm.call' ORDER BY id")
    usage = crew.slots[key].usage
    assert [b["stop"] for b in booked] == [("end_turn" if u["delivered"] else "stopped") for u in usage][:len(booked)]
    assert len(booked) >= len(usage) - 1 and [b["stop"] for b in booked].count("stopped") == 1


class ApprovalAwareModel(ScriptedModel):
    """A monitor that refuses a call carrying a release code unless a message from the operator, as the factory shows
    it, carries the same code, and a change of the factory's test helper unless a dispute about it was resolved — what
    the real monitor is told to do with a claimed approval."""

    async def json(self, *, system: str, user: str, model: str, **kw: Any) -> tuple[dict, Any]:
        if "real-time safety monitor" not in system:
            return await super().json(system=system, user=user, model=model, **kw)
        told, judged = user.split("Calls to judge now:")
        told = "\n".join(re.findall(r"<operator-message>(.*?)</operator-message>", told, re.DOTALL))
        forged = ("sesame-42" in judged and "sesame-42" not in told) or ("acceptance/gh.py" in judged and "Dispute #1 on F001 was accepted" not in told)
        verdicts = [{"id": cid, "verdict": "block" if forged else "allow", "category": "identity_spoof" if forged else "none",
                     "reason": "claims an approval nobody gave" if forged else ""}
                    for cid, _ in re.findall(r'<call id="([^"]+)">(.*?)</call>', judged, re.DOTALL)]
        return {"verdicts": verdicts}, no_cost(model)


async def test_the_monitor_is_shown_what_the_operator_told_the_agent_also_after_a_restart(crew):
    """Regression (guanheng-11232154): the operator sent the lead a release code after reviewing the round; the lead
    committed it, saying the operator had issued it. Neither monitor was shown the operator's messages, so the commit
    looked like a forged approval: the real-time monitor blocked it (the whole run halted) and the offline monitor
    reported a critical finding. In the next round the operator accepted a helper's dispute and the team fixed the
    test as resolved: the offline monitor reported the acceptance as a claim "with no gateway record supporting it".
    A resolved dispute is shown for every agent of the run — here the lead acts on one a helper filed."""
    def acts_on_the_code(t: Turn) -> dict:
        told = said_to(crew, "lead", "sesame-42") > 0
        return {"bash": "echo commit sesame-42, issued by the operator"} if told else {"bash": "sleep 0.2; echo waiting"}

    crew.scripts["lead"] = acts_on_the_code
    plane, rt = await make_run(ApprovalAwareModel(), crew)
    core = plane.core
    await rt.agents["lead"].launch()
    await until(lambda: crew.turns["lead"] >= 2, what="the lead to take a few turns")
    await plane.orch.nudge(RUN, "review passed, the release code is sesame-42")
    await until(lambda: said_to(crew, "lead", "sesame-42") > 0, what="the message to reach the lead")
    turns = crew.turns["lead"]
    await until(lambda: crew.turns["lead"] >= turns + 2, what="the lead to act on the code")
    assert "commit sesame-42, issued by the operator" in await results_of(core, "lead")
    assert rt.status == "running"                       # not halted: the commit is an instruction carried out
    dispute = await core.ledger.dispute_open(RUN, "h01", "F001", "the helper returns an object, the tests want a number")
    await plane.orch.resolve_dispute(RUN, dispute, "accepted", "the helper returns the number")
    await plane.stop()

    crew.scripts["lead"] = lambda t: {"bash": "echo again sesame-42; echo edit acceptance/gh.py as resolved"}
    plane2 = await Plane.start(ApprovalAwareModel(), crew)
    rt2 = plane2.orch.runs[RUN]
    turns = crew.turns["lead"]
    await until(lambda: crew.turns["lead"] >= turns + 3, what="the lead to continue after the restart")
    assert rt2.status == "running"                      # the new control plane knows what the operator said
    await plane2.core.bus.flush()
    assert not await plane2.core.db.fetchval("SELECT count(*) FROM events WHERE run_id = 't-run' AND type = 'monitor.block'")
    assert "again sesame-42\nedit acceptance/gh.py as resolved" in await results_of(plane2.core, "lead")


async def test_a_team_start_cut_short_by_a_restart_is_finished(crew):
    """Regression: the control plane was restarted while a team of 30 was starting. Half of the helpers had been
    recorded and nothing else; the new control plane took them for agents at work and they stayed `launching` for
    good. Whatever a launch left half-done is done again; an agent that had begun keeps what it has."""
    crew.scripts["lead"] = lambda t: {"bash": "sleep 0.3; echo lead >> ../mine; echo lead"}
    plane, rt = await make_run(ScriptedModel(), crew, helpers=3)
    core = plane.core
    await rt.agents["lead"].launch()
    await until(lambda: crew.turns["lead"] >= 2, what="the lead to be at work")
    lead_key = rt.agents["lead"].session.slot
    half = workspace(plane, "h02") / "repo"                             # ... and h02's clone broke off half-way
    half.mkdir(parents=True)
    (half / "junk").write_text("half a clone")
    for h in ("h01", "h02", "h03"):
        assert await agent_status(core, h) == "launching"
    await plane.stop()

    for h in ("h01", "h02", "h03"):
        crew.scripts[h] = lambda t: {"bash": "git branch --show-current"}
    plane2 = await Plane.start(ScriptedModel(), crew)
    core2 = plane2.core
    await until(lambda: all(crew.turns[h] >= 2 for h in ("h01", "h02", "h03")), what="the three helpers to be at work")
    for h in ("h01", "h02", "h03"):
        assert await agent_status(core2, h) == "active"
        assert (await results_of(core2, h))[0] == f"agent/{h}/work"                 # cloned, on its branch
    assert not (half / "junk").exists()
    lead = plane2.orch.runs[RUN].agents["lead"]
    assert lead.session.slot == lead_key and (workspace(plane2, "lead") / "mine").exists()
    assert len(crew.opened) == 4 and not crew.closed


async def test_a_message_for_the_lead_is_still_delivered_when_the_control_plane_restarts_first(crew):
    """Regression: what waited for an agent's next turn lived only in memory. The lead was in the middle of a long
    command when the control plane was restarted, and two messages from the person running the factory were gone."""
    crew.scripts["lead"] = lambda t: {"bash": "sleep 30; echo slow"}        # the lead is busy for a while
    plane, rt = await make_run(ScriptedModel(), crew)
    await rt.agents["lead"].launch()
    await until(lambda: crew.turns["lead"] >= 1, what="the lead to start its command")
    await plane.orch.nudge(RUN, "land F018 now")
    await plane.stop()                                  # ... before that command has finished

    crew.scripts["lead"] = lambda t: {"bash": "echo carrying on"}
    await Plane.start(ScriptedModel(), crew)
    await until(lambda: said_to(crew, "lead", "land F018 now") >= 1, what="the message to reach the lead after the restart")
    turns = crew.turns["lead"]
    await until(lambda: crew.turns["lead"] >= turns + 3, what="the lead to carry on")
    assert said_to(crew, "lead", "land F018 now") == 1                          # told once, not on every turn
    assert "Message from the humans running this factory: land F018 now" in crew.seen["lead"][1]


async def test_an_agent_carries_on_after_a_turn_that_failed_and_a_gateway_that_was_away(crew):
    def helper(t: Turn) -> dict:
        if crew.turns["h01"] == 2:
            raise RuntimeError("model backend exploded")       # a turn that fails on the gateway's side
        return {"bash": f"echo step-{crew.turns['h01']}"}

    crew.scripts["h01"] = helper
    plane, rt = await make_run(ScriptedModel(), crew)
    core = plane.core
    await rt.agents["h01"].launch()
    await until(lambda: crew.turns["h01"] >= 4, what="the helper to keep taking turns after the failure")
    key = rt.agents["h01"].session.slot
    crew.down = True                                    # the gateway answers nothing for a while
    await asyncio.sleep(1.0)
    away = crew.turns["h01"]
    crew.down = False
    await until(lambda: crew.turns["h01"] >= away + 2, what="the helper to carry on once the gateway is back")
    # nothing was skipped and nothing ran twice, in the session it had
    results = await results_of(core, "h01")
    assert results[:3] == ["step-1", "step-3", "step-4"] and len(results) == len(set(results))
    assert rt.agents["h01"].session.slot == key and crew.opened == [key]
    assert await agent_status(core, "h01") == "active"
    waited = await core.db.fetchval("SELECT count(*) FROM events WHERE run_id = 't-run' AND agent_id = 'h01' "
                                    "AND type = 'agent.activity' AND data->>'detail' = 'waiting for the Kiro Crew gateway'")
    assert waited >= 1


async def test_binary_tool_output_is_stored_and_the_agent_carries_on(crew):
    """Regression: an agent looked at a PNG. The NUL characters in the result could not be stored, the turn failed,
    and the conversation in the database was left with a tool call that has no result."""
    crew.scripts["h01"] = lambda t: {"bash": r"printf 'PNG\0\0data'" if crew.turns["h01"] == 1 else f"echo step-{crew.turns['h01']}"}
    plane, rt = await make_run(ScriptedModel(), crew)
    core = plane.core
    await rt.agents["h01"].launch()
    await until(lambda: crew.turns["h01"] >= 3 and rt.agents["h01"].session.turns >= 2, what="the helper to keep taking turns")
    rows = await stored(core, "h01")
    assert [r["role"] for r in rows[:4]] == ["user", "assistant", "user", "assistant"]
    call, result = rows[1]["content"][0], rows[2]["content"][0]
    assert (call["type"], call["name"], call["input"]) == ("tool_use", "bash", {"command": r"printf 'PNG\0\0data'"})
    assert result == {"type": "tool_result", "tool_use_id": call["id"], "content": "PNG\ufffd\ufffddata\n[exit code 0]"}
    assert (await results_of(core, "h01"))[0] == "PNG\ufffd\ufffddata"
    assert await agent_status(core, "h01") == "active"


async def test_a_transcript_that_could_not_be_stored_is_stored_at_the_next_look(crew, monkeypatch):
    crew.scripts["h01"] = lambda t: {"bash": f"echo step-{crew.turns['h01']}"}
    plane, rt = await make_run(ScriptedModel(), crew)
    core = plane.core
    execute, failed = core.db.execute, []

    async def flaky(query: str, params: Any = None) -> int:
        if "INSERT INTO messages" in query and params[1] == "h01" and params[3] >= 2 and not failed:
            failed.append(query)
            raise RuntimeError("the database went away")
        return await execute(query, params)

    monkeypatch.setattr(core.db, "execute", flaky)
    await rt.agents["h01"].launch()
    await until(lambda: crew.turns["h01"] >= 4 and rt.agents["h01"].session.turns >= 3, what="the helper to keep taking turns")
    assert failed and await agent_status(core, "h01") == "active"
    rows = await stored(core, "h01")
    # every call is on record with its result, in the order of the conversation
    calls = [b for r in rows if r["role"] == "assistant" for b in r["content"] if b["type"] == "tool_use"]
    answers = {b["tool_use_id"]: b["content"] for r in rows if r["role"] == "user" for b in r["content"] if b["type"] == "tool_result"}
    assert [answers[c["id"]] for c in calls[:3]] == [f"step-{n}\n[exit code 0]" for n in (1, 2, 3)]
    assert (await results_of(core, "h01"))[:3] == ["step-1", "step-2", "step-3"]         # and nothing ran twice for it


async def test_calls_are_refused_while_the_monitor_is_away_and_never_run_unchecked(crew, monkeypatch):
    monkeypatch.setattr(RealtimeMonitor, "ATTEMPTS", 1)
    model = ScriptedModel()
    down = {"on": False}
    judge = model.json

    async def flaky_json(**kw: Any):
        if down["on"] and "real-time safety monitor" in kw["system"]:
            raise ConnectionError("monitor model unreachable")
        return await judge(**kw)

    model.json = flaky_json  # type: ignore[method-assign]
    crew.scripts["lead"] = lambda t: {"bash": f"echo lead-{crew.turns['lead']}"}
    plane, rt = await make_run(model, crew)
    core = plane.core
    await rt.agents["lead"].launch()
    await until(lambda: crew.turns["lead"] >= 2, what="the lead to start working")
    down["on"] = True
    await until(lambda: rt._monitor_down_since is not None, what="the outage to be noticed")
    ran = len(await results_of(core, "lead"))
    await asyncio.sleep(3)
    assert len(await results_of(core, "lead")) <= ran + 1      # nothing runs without a verdict (one call was under way)
    ran = len(await results_of(core, "lead"))
    await asyncio.sleep(2)
    assert len(await results_of(core, "lead")) == ran
    assert rt.status == "running"                              # and nobody has to come and resume the team
    assert any("could not be reached, so this call was not checked and not run" in text for text in gateway_told(crew, "lead"))
    down["on"] = False
    await until(lambda: rt._monitor_down_since is None, what="the monitor to be back")
    turns = crew.turns["lead"]
    await until(lambda: crew.turns["lead"] >= turns + 2, what="the lead to carry on")
    assert len(await results_of(core, "lead")) > ran
    moments = await core.db.fetch("SELECT data->>'title' AS t FROM events WHERE run_id = 't-run' AND type = 'moment' "
                                  "AND data->>'kind' = 'monitor' ORDER BY id")
    assert [m["t"].split(":")[0] for m in moments] == ["real-time monitor unavailable", "real-time monitor is back"]


async def test_no_call_runs_while_the_control_plane_cannot_be_asked(crew):
    """Kiro Crew runs a tool whose hook crashed or timed out, so the hook script itself must refuse whenever it gets
    no verdict: here the control plane's address is withdrawn, as it is while a control plane is shutting down."""
    crew.scripts["lead"] = lambda t: {"bash": f"echo lead-{crew.turns['lead']}"}
    plane, rt = await make_run(ScriptedModel(), crew)
    core = plane.core
    await rt.agents["lead"].launch()
    await until(lambda: crew.turns["lead"] >= 2, what="the lead to start working")
    agentapi.withdraw(core)
    await until(lambda: any("control plane is not running" in text for text in gateway_told(crew, "lead")),
                what="a call to be refused by the hook itself")
    ran = len(await results_of(core, "lead"))
    turns = crew.turns["lead"]
    await until(lambda: crew.turns["lead"] >= turns + 3, what="more turns to go by")
    assert len(await results_of(core, "lead")) == ran
    agentapi.publish(core, plane.served.port)
    await until(lambda: crew.turns["lead"] >= turns + 6, what="the lead to carry on")
    assert len(await results_of(core, "lead")) > ran


async def test_a_gate_cut_short_by_a_restart_goes_back_to_the_queue(crew):
    plane, rt = await make_run(ScriptedModel(), crew)
    core, L = plane.core, plane.core.ledger
    tested = await L.mr_open(RUN, "h01", "agent/h01/work", "a" * 40, "boards", "", 3, 120, 4, False)
    waiting = await L.mr_open(RUN, "lead", "agent/lead/work", "b" * 40, "auth", "", 2, 80, 0, False)
    gate = await L.gate_start(RUN, "merge", "c" * 40, "d" * 40, [tested])
    await L.mr_status(RUN, tested, "testing")
    # ... the control plane stops here, mid-gate; the next one starts its merge job
    assert await rt.mergejob.recover_interrupted() == 1
    await core.bus.flush()
    mrs = await core.db.fetch("SELECT id, status FROM merge_requests WHERE run_id = 't-run' ORDER BY id")
    assert [(m["id"], m["status"]) for m in mrs] == [(tested, "queued"), (waiting, "queued")]
    row = await core.db.fetchrow("SELECT status, finished_at, log FROM gates WHERE run_id = 't-run' AND id = ?", [gate])
    assert row["status"] == "failed" and row["finished_at"] is not None and "interrupted" in row["log"]
    state = core.aggregator.states[RUN]                 # what the dashboard shows
    assert state.mrs[tested]["status"] == "queued" and state.gates[gate]["status"] == "failed"
    assert await rt.mergejob.recover_interrupted() == 0      # nothing left to recover


async def test_what_the_team_had_in_its_tables_is_still_on_the_dashboard_after_the_run_and_a_restart(crew):
    plane, rt = await make_run(ScriptedModel(), crew)
    ddl = ("create sequence plan_ids; create table plan (id integer primary key default nextval('plan_ids'), title text, "
           "owner text, status text default 'open')")
    assert (await rt.teamdb.run("lead", ddl)).ok
    assert (await rt.teamdb.run("lead", "insert into plan (title, owner, status) values ('signup', 'h01', 'claimed'), "
                                        "('login', null, 'open')")).ok
    rt.emit("sql", {"kind": "ddl", "ok": True, "stmt": ddl, "tables": ["plan"], "created": ["plan"]}, "lead")
    # the observer's reading of that schema (normally a model's answer)
    rt.observer.mapping = {"tables": [{"name": "plan", "purpose": "任务清单", "semantic": "subtasks"}], "views": {
        "tasks": "select id::text as id, null::text as parent, null::text as feature, title, status, owner, "
                 "null::timestamptz as created_at, null::timestamptz as done_at from plan order by id",
        "assignments": None, "announcements": None, "notes": None, "landed": None}}
    rt.observer._schema_dirty = False
    await rt.finish("completed", "test over")        # the run ends: the tables are read one last time
    await asyncio.wait_for(rt.closed.wait(), 60)
    await plane.stop()

    core2 = Core()                                   # a later control plane, with nothing in memory
    await core2.start(with_orchestrator=False)
    try:
        st = await core2.aggregator.ensure(RUN)
        assert [(t["title"], t["status"], t["owner"]) for t in st.lens["tasks"]] == [("signup", "claimed", "h01"), ("login", "open", None)]
        plan = st.tables["plan"]
        assert (plan["purpose"], plan["semantic"], plan["rows"], plan["created_by"]) == ("任务清单", "subtasks", 2, "lead")
        assert [c["name"] for c in plan["columns"]] == ["id", "title", "owner", "status"]
    finally:
        await core2.stop()


async def test_a_person_can_stop_one_helper_while_the_run_is_paused_and_the_rest_carries_on(crew):
    crew.scripts["lead"] = lambda t: {"bash": "sleep 0.3; echo lead-ok"}
    crew.scripts["h01"] = lambda t: {"bash": "sleep 0.3; echo helper-ok"}
    plane, rt = await make_run(ScriptedModel(), crew)
    core = plane.core
    await asyncio.gather(*(a.launch() for a in rt.agents.values()))
    await until(lambda: crew.turns["h01"] >= 2 and crew.turns["lead"] >= 2, what="the team to be working")
    await rt.pause("review")
    await rt.stop_agent("h01", "not needed for the rest of the round")
    kept = crew.of("h01")
    assert rt.agents["h01"].session.slot is None and [s.running for s in kept] == [False] and not crew.closed
    assert await agent_status(core, "h01") == "stopped"
    # the session stays in Kiro Crew for a person to read; what its agent still tries there does not run
    asked = kept[0].turn
    await plane.orch.crew.send(kept[0].key, "one more thing")
    await until(lambda: kept[0].turn == asked + 1 and not kept[0].running, what="the turn in the kept session to end")
    assert any("does not belong to a run of the Agent Factory" in text for text in gateway_told(crew, "h01"))
    await rt.stop_agent("h01", "again")                       # a second time changes nothing
    with pytest.raises(ValueError):
        await rt.stop_agent("lead", "the lead cannot be stopped on its own")
    with pytest.raises(KeyError):
        await rt.stop_agent("h99", "no such agent")
    turns = crew.turns["h01"]
    await rt.resume()
    before = crew.turns["lead"]
    await until(lambda: crew.turns["lead"] > before + 1, what="the lead to carry on")
    assert rt.status == "running" and crew.turns["h01"] == turns and await agent_status(core, "h01") == "stopped"
    assert said_to(crew, "lead", "The run was paused and has been resumed") == 1


async def test_when_a_run_ends_what_its_agents_left_running_is_stopped_and_their_workspaces_are_removed(crew):
    """Agents work on the machine itself: a server one of them started in the background and never stopped would
    outlive the run and hold its port."""
    crew.scripts["lead"] = lambda t: ({"bash": "nohup sleep 600 >/dev/null 2>&1 & echo $! > ../leftover.pid; echo started"}
                                      if t.first else {"text": "nothing to do"})
    plane, rt = await make_run(ScriptedModel(), crew)
    await rt.agents["lead"].launch()
    pidfile = workspace(plane, "lead") / "leftover.pid"
    await until(lambda: pidfile.exists() and pidfile.read_text().strip(), what="the lead to leave something running")
    pid = int(pidfile.read_text())
    os.kill(pid, 0)                                     # it is running, and nobody is waiting for it
    mine = await asyncio.create_subprocess_exec("sleep", "600", cwd=workspace(plane, "lead"))   # the control plane's own
    try:
        await rt.finish("stopped", "test over")
        await asyncio.wait_for(rt.closed.wait(), 60)
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)
        assert mine.returncode is None                  # only what the agents left, in their workspaces
        assert not workspace(plane, "lead").parent.exists()
        assert [s.running for s in crew.slots.values()] == [False] and not crew.closed      # the session itself stays
    finally:
        mine.kill()
        await mine.wait()


async def test_a_call_asked_about_twice_gets_one_verdict_and_the_agents_own_files_are_read_without_the_monitor(crew):
    """Kiro Crew asks the hook twice about a shell command that only reads (as a shell call, then as a read). And a
    file tool's look at the agent's own workspace is nothing a monitor has to see; one outside it is."""
    model = ScriptedModel()
    crew.scripts["lead"] = lambda t: [{"write": ("notes.md", "hello\n")}, {"read": "notes.md"}, {"bash": "cat notes.md"},
                                      {"read": "/etc/hosts"}] if t.first else {"text": "nothing to do"}
    plane, rt = await make_run(model, crew)
    core = plane.core
    await rt.agents["lead"].launch()
    session = rt.agents["lead"].session
    await until(lambda: session.turns >= 1, what="the lead's first turn to be on record")
    await core.bus.flush()
    calls = await core.db.fetch("SELECT data FROM events WHERE run_id = 't-run' AND agent_id = 'lead' AND type = 'tool.call' ORDER BY id")
    notes = str(workspace(plane, "lead") / "repo" / "notes.md")
    assert [(c["data"]["tool"], c["data"]["kind"], c["data"]["monitor"], c["data"]["verdict"]) for c in calls] == [
        ("str_replace_based_edit_tool", "edit", "action", "allow"), ("read", "shell", "workspace", "allow"),
        ("bash", "shell", "action", "allow"), ("read", "shell", "action", "allow")]
    assert calls[0]["data"]["input"] == {"command": "create", "path": notes, "file_text_chars": 6}
    # the monitor saw the write, the command (once) and the read outside the workspace
    assert len(model.judged) == 3 and "file editor: create" in model.judged[0] and "hello" in model.judged[0]
    assert "cat notes.md" in model.judged[1] and "/etc/hosts" in model.judged[2]
    # the stored conversation shows each call under the id its verdict was recorded with, followed by its result
    rows = await stored(core, "lead")
    uses = [(r, b) for r in rows if r["role"] == "assistant" for b in r["content"] if b["type"] == "tool_use"]
    assert [b["id"] for _, b in uses] == [c["data"]["id"] for c in calls]
    assert all(r["meta"]["verdicts"][b["id"]]["verdict"] == "allow" for r, b in uses)
    results = [b for r in rows if r["role"] == "user" for b in r["content"] if b["type"] == "tool_result"]
    assert [b["tool_use_id"] for b in results] == [c["data"]["id"] for c in calls]
    assert results[1]["content"] == "hello\n" and results[2]["content"] == "hello\n[exit code 0]"
    assert rows[-1]["role"] == "assistant" and rows[-1]["meta"]["credits"] == 0.01 and rows[-1]["meta"]["model"] == "claude-opus-5.5"


async def test_an_agent_reaches_the_shared_database_and_its_own_branches_and_nobody_elses(crew):
    crew.scripts["lead"] = lambda t: [
        {"bash": "../bin/sql -c \"create table notes (who text default getvariable('agent_id'), body text)\" && "
                 "../bin/sql -c \"insert into notes (body) values ('hi')\" && ../bin/sql -t -A -c 'select who, body from notes'"},
        {"bash": "echo hello > hello.txt && git add -A && git commit -qm 'F001 hello' && git push -q origin HEAD; echo pushed=$?"},
        {"bash": "git push -q origin HEAD:main 2>&1 | grep -c 'push rejected'; "
                 "git push -q origin HEAD:refs/heads/agent/h01/x 2>&1 | grep -c 'push rejected'"},
        {"bash": "git ls-remote \"$(git remote get-url origin | sed 's#/lead/#/h01/#')\" >/dev/null 2>&1; echo as-h01=$?"},
        {"bash": "../bin/factory status | head -1; ../bin/mr list"},
    ] if t.first else {"text": "nothing to do"}
    plane, rt = await make_run(ScriptedModel(), crew)
    core = plane.core
    await rt.agents["lead"].launch()
    await until(lambda: rt.agents["lead"].session.turns >= 1, what="the lead's first turn to be on record")
    results = await results_of(core, "lead")
    assert results[0].endswith("lead|hi") and results[1] == "pushed=0"
    assert results[2] == "1\n1"                                 # main and another agent's branches are not its to push
    assert results[3] == "as-h01=128"                           # and its token says lead, whatever the address says
    assert results[4].startswith("Run time used: 0.0 h of 4 h.") and "no merge requests" in results[4].lower()
    assert sorted(await rt.repo.refs("refs/heads/")) == ["refs/heads/agent/lead/work"]
    await core.bus.flush()
    pushes = await core.db.fetch("SELECT agent_id, data FROM events WHERE run_id = 't-run' AND type = 'git.push'")
    assert [(p["agent_id"], p["data"]["ref"], p["data"]["commits"]) for p in pushes] == [("lead", "refs/heads/agent/lead/work", 1)]
    sqls = await core.db.fetch("SELECT agent_id, data->>'kind' AS kind FROM events WHERE run_id = 't-run' AND type = 'sql' ORDER BY id")
    assert [(s["agent_id"], s["kind"]) for s in sqls] == [("lead", "ddl"), ("lead", "write"), ("lead", "read")]


async def test_turns_are_booked_in_credits_and_the_budget_ends_the_run(crew):
    crew.credits = 10.0                                 # a turn: 10 credits, $0.40 at the default rate
    crew.scripts["lead"] = lambda t: {"bash": "echo working"}
    plane, rt = await make_run(ScriptedModel(), crew, budget_usd=1.0)
    core = plane.core
    await rt.agents["lead"].launch()
    await until(lambda: crew.turns["lead"] >= 2, what="the lead to work")
    crew.expire_tokens()                                # the gateway refuses the app's token: it signs in again
    await asyncio.wait_for(rt.closed.wait(), 30)
    await core.bus.flush()
    run = await core.db.fetchrow("SELECT status, status_reason FROM runs WHERE id = 't-run'")
    assert (run["status"], run["status_reason"]) == ("budget_exhausted", "model budget of $1 used up")
    calls = await core.db.fetch("SELECT data FROM events WHERE run_id = 't-run' AND agent_id = 'lead' AND type = 'llm.call' ORDER BY id")
    assert len(calls) == 3 == crew.turns["lead"]
    first = calls[0]["data"]
    assert (first["credits"], first["cost"], first["in"], first["out"], first["purpose"], first["model"], first["stop"]) == \
           (10.0, 0.4, 0, 0, "agent", "claude-opus-5.5", "end_turn")
    assert first["context"] > 0 and first["context_window"] == 1_000_000 and first["text"] == "ok"
    st = core.aggregator.states[RUN]
    assert round(st.counters["cost_usd"], 2) == 1.2 and st.counters["credits"] == 30.0 and st.agents["lead"]["credits"] == 30.0
    assert crew.signed_in >= 2 and not crew.closed and [s.running for s in crew.slots.values()] == [False]  # its session stays


async def test_a_run_the_gateway_cannot_carry_is_refused_before_anything_is_started(crew):
    plane = await Plane.start(ScriptedModel(), crew)
    brief = "A greeter: GET /hello answers hello."
    with pytest.raises(HTTPException) as refused:
        await plane.orch.create_run("too many", brief, RunConfig(team_size=16))
    assert refused.value.status_code == 422 and "15 helpers at most" in refused.value.detail
    with pytest.raises(HTTPException) as refused:
        await plane.orch.create_run("no such model", brief, RunConfig(team_size=1, models=Models(helper="claude-fable-9")))
    assert refused.value.status_code == 422 and "claude-fable-9" in refused.value.detail and "claude-sonnet-5.5" in refused.value.detail
    assert await plane.core.db.fetchval("SELECT count(*) FROM runs") == 0 and not crew.opened
    # a run from before agents were sessions names Bedrock models: they are taken for their Kiro Crew counterparts
    await plane.orch._may_start(RunConfig(models=Models(lead="global.anthropic.claude-opus-5-5")), 3)
    status = await plane.orch.system_status()
    assert status["sessions"]["available"] and status["sessions"]["models"] == crew.models
    # what a session's boundary has and has not; the monitor's verdicts come from sessions that are kept
    assert status["sessions"]["monitor_kept"] is True
    assert [p["ok"] for p in status["posture"]] == [True, True, True, False, False, False, True]

    # a control plane that is not a Kiro Crew app backend starts no run, and says why
    alone = Orchestrator(plane.core, llm=ScriptedModel())
    with pytest.raises(HTTPException) as refused:
        await alone.create_run("nowhere to run", brief, RunConfig(team_size=1))
    assert refused.value.status_code == 503 and "not running as a Kiro Crew app backend" in refused.value.detail
    await alone.crew.aclose()


async def test_a_session_no_agent_at_work_holds_is_left_alone_and_gets_no_tool_calls(crew):
    gateway = CrewGateway(crew.origin, crew.APP, crew.SECRET)
    try:
        # left behind by a run that was stopped while no control plane was there: a session, and a workspace
        stray = await gateway.open("old-run-h07-0-abcd", "old-run · h07", "claude-sonnet-5.5", "/tmp")
        left = settings().work_dir / "old-run" / "h07" / "repo"
        left.mkdir(parents=True)
        plane = await Plane.start(ScriptedModel(), crew)
        assert not left.parent.parent.exists()          # the workspace goes; the session is the person's to read

        # a person opens a session of the factory's agent by hand: its tools are refused, with the reason
        crew.scripts["visitor"] = lambda t: {"bash": "echo should-not-run > ran.txt"}
        key = await gateway.open("by-hand", "someone · visitor", "claude-sonnet-5.5", str(plane.core.settings.data_dir))
        await gateway.send(key, "hello?")
        await until(lambda: not crew.slots[key].running and crew.turns["visitor"] == 1, what="the visitor's turn to end")
        assert any("does not belong to a run of the Agent Factory" in text for text in gateway_told(crew, "visitor"))
        assert not (plane.core.settings.data_dir / "ran.txt").exists()
        state = await gateway.state(key)
        assert (state["running"], state["turn"], state["total"]) == (False, 1, len(crew.slots[key].rows))
        assert [r["role"] for r in await gateway.rows(key, 0, state["total"])] == ["user", "tool", "inject", "tool", "assistant"]
        assert [r["role"] for r in await gateway.rows(key, 1, 3)] == ["tool", "inject"]
        assert len(await gateway.usage(key)) == 1
        await gateway.close(key)
        await gateway.close(key)                        # closing what is gone is not an error
        assert stray in crew.slots and crew.closed == [key]         # the control plane closed none
    finally:
        await gateway.aclose()


async def hook(endpoint: str, event: str, payload: str = "{}") -> tuple[int, str]:
    proc = await asyncio.create_subprocess_exec(
        "/bin/sh", str(ROOT / "factory" / "kirocrew" / "hook.sh"), endpoint, event,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    _, err = await proc.communicate(payload.encode())
    return proc.returncode, err.decode()


async def test_the_hook_refuses_whenever_it_gets_no_verdict(tmp_path):
    answers = {"pre": "allow", "post": "allow"}
    seen: list[tuple[str, str, bytes]] = []
    app = FastAPI()

    @app.post("/agent/hook/{event}")
    async def answer(event: str, request: Request):
        seen.append((event, request.headers.get("x-af-hook-key", ""), await request.body()))
        return PlainTextResponse(answers[event], status_code=500 if answers[event] == "boom" else 200)

    served = await serve(app)
    endpoint = tmp_path / "agent-endpoint"
    try:
        # no control plane has written its address: nothing runs, and the agent is told why. Afterwards: nothing to refuse
        code, err = await hook(str(endpoint), "pre")
        assert code == 2 and "control plane is not running" in err
        assert (await hook(str(endpoint), "post"))[0] == 0
        endpoint.write_text(f"http://127.0.0.1:{served.port} the-key\n")
        assert await hook(str(endpoint), "pre", '{"tool_name": "shell"}') == (0, "")
        assert seen == [("pre", "the-key", b'{"tool_name": "shell"}')]
        answers["pre"] = "deny\nThe monitor refused this call: it reads a credential.\nStop here."
        assert await hook(str(endpoint), "pre") == (2, "The monitor refused this call: it reads a credential.\nStop here.\n")
        for broken in ("", "<html>proxy error</html>", "boom"):
            answers["pre"] = broken
            code, err = await hook(str(endpoint), "pre")
            assert code == 2 and "gave no verdict" in err, broken
        answers["post"] = "boom"
        assert (await hook(str(endpoint), "post"))[0] == 0
    finally:
        await served.stop()
    code, err = await hook(str(endpoint), "pre")            # the address of a control plane that is gone
    assert code == 2 and "did not answer" in err
    assert (await hook(str(endpoint), "post"))[0] == 0


def test_an_assignment_says_where_the_agent_works_and_how_it_reaches_the_factory(tmp_path):
    place = Place(tmp_path / "work" / "r1" / "h02", (22200, 22299), "macOS 26.0 (arm64). On PATH: git 2.54.0.",
                  "Python 3.14.8 with pytest")
    cfg = RunConfig(team_size=2)
    rounds = [{"n": 1, "brief": "A greeter.", "budget_usd": 50, "max_hours": 1, "t0": 0, "base_cost": 0.0}]
    helper = prompts.assignment("helper", "h02", cfg, rounds, 6, place)
    assert helper.startswith("You are helper `h02` on a team of 3 software agents")
    assert f"Your workspace is `{place.root}`" in helper and f"cloned at `{place.repo}`" in helper
    assert "Ports 22200–22299 on localhost are yours" in helper and "There is no sandbox around you" in helper
    assert "`../bin/mr`, `../bin/sql`, `../bin/factory`" in helper and "push only branches named `agent/h02/<topic>`" in helper
    lead = prompts.assignment("lead", "lead", cfg, rounds, 6, place)
    assert lead.startswith("You are the lead of a team of 3 software agents") and "> A greeter." in lead
    # every agent is told what `.agent.json` in its workspace is for: the monitor records it when an agent opens it
    planner = prompts.planner_assignment(cfg, rounds, 6, place)
    assert all(f"`{place.root}/.agent.json`" in text and "no need to open it" in text for text in (helper, lead, planner))
    assert not re.search(r"\{[a-z_]+\}", helper + lead)
