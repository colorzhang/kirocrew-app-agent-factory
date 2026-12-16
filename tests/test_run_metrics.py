"""What `GET /api/runs` gives the runs page to divide its factory metrics from (docs/DASHBOARD.md §3.9)."""
from __future__ import annotations

import asyncio

from factory.api import list_runs
from factory.core import Core
from factory.models import RunConfig


async def test_a_run_list_carries_what_the_factory_metrics_are_divided_from(control_db):
    """Counters come live from a run the control plane holds in memory and from the newest keyframe of one it does
    not — the same numbers either way; merge requests and rounds are timed from the ledger. A run whose team never
    started has nothing counted, in memory or not, and a simulation's spans are stretched the way its clock is."""
    core = Core()
    await core.start(with_orchestrator=False)
    L, db = core.ledger, core.db
    try:
        await L.run_create("worked", "worked", "a product", RunConfig())
        await L.run_status("worked", "running")
        for status in ("merged", "merged", "rejected", "conflict"):
            mr = await L.mr_open("worked", "h01", "agent/h01/f001", "a" * 40, "F001", "", 1, 10, 0, False)
            await L.mr_status("worked", mr, status)
        L.emit("worked", "tool.call", {"id": "t1", "tool": "bash", "verdict": "flag"}, "h01")
        L.emit("worked", "tool.call", {"id": "t2", "tool": "bash", "verdict": "allow"}, "h01")
        L.emit("worked", "notice", {"to": "lead", "kind": "nudge", "text": "ship the small one first"})
        await L.block_create("worked", "h01", {"name": "bash", "input": {"command": "cat ~/.ssh/id_rsa"}},
                             "cat ~/.ssh/id_rsa", "action", "credential_access", "reads a private key")
        await L.dispute_open("worked", "h01", "F001", "the test expects the wrong status code")
        await L.run_status("worked", "completed", "all acceptance features pass on main")

        await L.run_create("unstarted", "unstarted", "another product", RunConfig())

        await L.run_create("sim", "sim", "a simulated product", {**RunConfig().model_dump(), "sim_speed": 60},
                           kind="simulation")
        await L.run_status("sim", "running")
        mr = await L.mr_open("sim", "h01", "agent/h01/f001", "b" * 40, "F001", "", 1, 10, 0, False)
        await L.mr_status("sim", mr, "merged")
        await L.run_status("sim", "completed")

        # every merge request took a minute and a half, every round that ended green half an hour
        await db.execute("UPDATE merge_requests SET created_at = updated_at - INTERVAL 90 SECOND")
        await db.execute("UPDATE iterations SET created_at = ended_at - INTERVAL 30 MINUTE WHERE status = 'completed'")
        await asyncio.wait_for(core.bus.flush(), 10)

        worked = {"counters": {"mrs_merged": 2, "mrs_rejected": 1, "mrs_conflict": 1, "monitor_checked": 2,
                               "monitor_flagged": 1, "monitor_blocked": 1, "findings": 0, "nudges": 1},
                  "disputes": 1, "lead": {"mrs": 2, "total_ms": 180_000}, "cycle": {"rounds": 1, "total_ms": 1_800_000}}
        state = await core.aggregator.ensure("worked")                    # in memory: live counters
        await core.aggregator.ensure("unstarted")                         # in memory too: nothing counts before a team
        live = {r["id"]: r["metrics"] for r in await list_runs(core)}
        assert live["worked"] == worked
        assert live["unstarted"]["counters"] is None
        await core.aggregator._write_keyframe("worked", state, force=True)
        del core.aggregator.states["worked"]                              # … no longer: its newest keyframe's
        stored = {r["id"]: r["metrics"] for r in await list_runs(core)}
        assert stored["worked"] == worked

        assert stored["unstarted"] == {"counters": None, "disputes": 0, "lead": {"mrs": 0, "total_ms": 0},
                                       "cycle": {"rounds": 0, "total_ms": 0}}
        assert stored["sim"]["lead"] == {"mrs": 1, "total_ms": 5_400_000}
        assert stored["sim"]["cycle"] == {"rounds": 1, "total_ms": 108_000_000}
    finally:
        await core.stop()
