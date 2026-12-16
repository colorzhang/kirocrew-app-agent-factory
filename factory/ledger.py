"""Durable facts: every change to a run, round, feature, agent, merge request, gate, block, finding or dispute is
written to its table and announced on the event bus in one place, so no component can update a row without the
dashboard, the monitors and replay hearing about it.
"""
from __future__ import annotations

import time
from datetime import UTC, datetime
from typing import Any

from .db import Database, J
from .events import EventBus
from .models import RUN_TERMINAL, RunConfig


def now_ms() -> int:
    return int(time.time() * 1000)


class Ledger:
    def __init__(self, db: Database, bus: EventBus) -> None:
        self.db = db
        self.bus = bus

    def emit(self, run_id: str, type: str, data: dict[str, Any] | None = None, agent: str | None = None) -> None:
        self.bus.emit(run_id, type, data, agent)

    # ------------------------------------------------------------------ runs and their rounds
    async def run_create(self, run_id: str, name: str, brief: str, config: RunConfig | dict[str, Any], kind: str = "real",
                         repo: str | None = None) -> None:
        """A run and its first round (the brief is round 1's instruction)."""
        cfg = config if isinstance(config, dict) else config.model_dump()
        async with self.db.transaction() as tx:
            await tx.execute(
                "INSERT INTO runs (id, name, kind, status, brief, repo, config) VALUES (?, ?, ?, 'created', ?, ?, ?)",
                [run_id, name, kind, brief, repo, J(cfg)])
            await tx.execute(
                "INSERT INTO iterations (run_id, n, brief, status, budget_usd, max_hours, team_size) "
                "VALUES (?, 1, ?, 'created', ?, ?, ?)",
                [run_id, brief, cfg.get("budget_usd", 0), cfg.get("max_hours", 0), cfg.get("team_size", 0)])
        self.emit(run_id, "run.state", {"status": "created"})
        self.emit(run_id, "iteration", {"n": 1, "phase": "started", "brief": brief, "budget_usd": cfg.get("budget_usd", 0),
                                        "max_hours": cfg.get("max_hours", 0), "team_size": cfg.get("team_size", 0), "t0": 0,
                                        "base": {}, "features_before": 0, "passed_before": 0})

    async def run_status(self, run_id: str, status: str, reason: str | None = None) -> None:
        """Move a run to `status`, keeping the clock honest: time spent paused or halted does not count as run time.
        The run's newest round carries the same status, and ends when the run does."""
        row = await self.db.fetchrow("SELECT status, started_at, paused_at, kind, config FROM runs WHERE id = ?", [run_id])
        if row is None:
            raise KeyError(run_id)
        sets, params = ["status = ?", "status_reason = ?"], [status, reason]
        if status == "running":
            if row["started_at"] is None:
                sets.append("started_at = now()")
            if row["paused_at"] is not None:
                sets.append("paused_ms = paused_ms + (extract(epoch FROM now() - paused_at) * 1000)::bigint")
                sets.append("paused_at = NULL")
        elif status in ("paused", "halted"):
            if row["paused_at"] is None and row["started_at"] is not None:
                sets.append("paused_at = now()")
        elif status in RUN_TERMINAL:
            sets.append("ended_at = now()")
            if row["paused_at"] is not None:
                sets.append("paused_ms = paused_ms + (extract(epoch FROM now() - paused_at) * 1000)::bigint")
                sets.append("paused_at = NULL")
        r = await self.db.fetchrow(
            f"UPDATE runs SET {', '.join(sets)} WHERE id = ? RETURNING started_at, ended_at, paused_at, paused_ms",
            params + [run_id])
        assert r is not None
        ended = status in RUN_TERMINAL
        t = 0
        if r["started_at"] is not None:
            speed = (row["config"] or {}).get("sim_speed", 1) if row["kind"] == "simulation" else 1
            end = r["ended_at"] or r["paused_at"] or datetime.now(UTC)
            t = max(0, int(((end - r["started_at"]).total_seconds() - r["paused_ms"] / 1000) * speed))
        await self.db.execute(
            "UPDATE iterations SET status = ?, status_reason = ?, "
            "started_at = CASE WHEN ? THEN coalesce(started_at, now()) ELSE started_at END, "
            "ended_at = CASE WHEN ? THEN now() END, t1 = CASE WHEN ? THEN ? END "
            "WHERE run_id = ? AND n = (SELECT max(n) FROM iterations WHERE run_id = ?)",
            [status, reason, status == "running", ended, ended, t, run_id, run_id])
        ts = lambda d: None if d is None else int(d.timestamp() * 1000)
        self.emit(run_id, "run.state", {"status": status, "reason": reason, "started_at": ts(r["started_at"]),
                                        "ended_at": ts(r["ended_at"]), "paused_at": ts(r["paused_at"]),
                                        "paused_ms": r["paused_ms"], "t": t})

    async def iteration_start(self, run_id: str, brief: str, config: dict[str, Any], *, t0: int, base: dict[str, Any],
                              features_before: int, passed_before: int, budget_usd: float, max_hours: float) -> int:
        """The next round of a run that has ended: `brief` is its instruction, `config` the run's configuration from
        here on (its budget and hours are the cumulative caps: what was used plus this round's allowance). The run goes
        back to `spec`; its clock stays where it stopped until the team starts — the time between rounds and the time
        spent revising the spec are not run time. Returns the round's number."""
        async with self.db.transaction() as tx:
            n = await tx.fetchval("SELECT coalesce(max(n), 0) + 1 FROM iterations WHERE run_id = ?", [run_id])
            await tx.execute(
                "INSERT INTO iterations (run_id, n, brief, status, t0, base, features_before, passed_before, budget_usd, "
                "max_hours, team_size) VALUES (?, ?, ?, 'spec', ?, ?, ?, ?, ?, ?, ?)",
                [run_id, n, brief, t0, J(base), features_before, passed_before, budget_usd, max_hours,
                 config.get("team_size", 0)])
            await tx.execute(
                "UPDATE runs SET config = ?, ended_at = NULL, "
                "paused_at = CASE WHEN started_at IS NOT NULL THEN coalesce(paused_at, ended_at) END WHERE id = ?",
                [J(config), run_id])
        self.emit(run_id, "iteration", {"n": n, "phase": "started", "brief": brief, "budget_usd": budget_usd,
                                        "max_hours": max_hours, "team_size": config.get("team_size", 0), "t0": t0,
                                        "base": base, "features_before": features_before, "passed_before": passed_before})
        self.emit(run_id, "run.state", {"patch": {"config": config}})
        await self.run_status(run_id, "spec")
        return n

    async def iteration_spec(self, run_id: str, n: int, spec_version: int, added: list[str], revised: list[str],
                             reopened: list[str], spec_cost_usd: float | None) -> None:
        """Round `n`'s spec is main: what it added to the checklist, which existing features it rewrote the tests of,
        and which of those have to be made to pass again."""
        await self.db.execute(
            "UPDATE iterations SET spec_at = now(), spec_version = ?, added = ?, revised = ?, reopened = ?, "
            "spec_cost_usd = ? WHERE run_id = ? AND n = ?",
            [spec_version, added, revised, reopened, spec_cost_usd, run_id, n])
        self.emit(run_id, "iteration", {"n": n, "phase": "spec", "spec_version": spec_version, "added": added,
                                        "revised": revised, "reopened": reopened, "spec_cost_usd": spec_cost_usd})

    async def run_patch(self, run_id: str, **fields: Any) -> None:
        """repo / spec_version / config updates."""
        allowed = {"repo", "spec_version", "config", "name"}
        assert set(fields) <= allowed, fields
        sets = ", ".join(f"{k} = ?" for k in fields)
        await self.db.execute(f"UPDATE runs SET {sets} WHERE id = ?",
                              [J(v) if k == "config" else v for k, v in fields.items()] + [run_id])
        self.emit(run_id, "run.state", {"patch": {k: v for k, v in fields.items()}})

    # ------------------------------------------------------------------ features
    async def features_set(self, run_id: str, features: list[dict], iteration: int = 1, revised: list[str] | None = None) -> None:
        """Install the acceptance checklist (spec approval, a spec change, a later round's revision). Existing pass
        state is kept. Features that are new belong to round `iteration`; `revised` are existing ones whose tests
        that round's spec rewrote."""
        async with self.db.transaction() as tx:
            ids = [f["id"] for f in features]
            await tx.execute("DELETE FROM features WHERE run_id = ? AND NOT (id = ANY(?))", [run_id, ids])
            for n, f in enumerate(features):
                await tx.execute(
                    "INSERT INTO features (run_id, id, ord, title, description, category, depends_on, tests, iteration) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id, id) DO UPDATE SET ord = EXCLUDED.ord, "
                    "title = EXCLUDED.title, description = EXCLUDED.description, category = EXCLUDED.category, "
                    "depends_on = EXCLUDED.depends_on, tests = EXCLUDED.tests",
                    [run_id, f["id"], n, f["title"], f.get("description", ""), f.get("category", ""),
                     f.get("depends_on", []), f.get("tests", []), iteration])
            if revised:
                await tx.execute("UPDATE features SET revised_in = ? WHERE run_id = ? AND id = ANY(?)",
                                 [iteration, run_id, revised])
        self.emit(run_id, "spec", {"stage": "features", "count": len(features), "iteration": iteration,
                                   "revised": revised or [], "features": [
            {k: f.get(k, d) for k, d in (("id", ""), ("title", ""), ("description", ""), ("category", ""),
                                         ("depends_on", []), ("tests", []))} for f in features]})

    async def feature_status(self, run_id: str, feature: str, passing: bool, commit: str, agents: list[str],
                             mrs: list[int]) -> None:
        await self.db.execute(
            "UPDATE features SET passing = ?, last_changed_at = now(), "
            "first_passed_at = CASE WHEN ? AND first_passed_at IS NULL THEN now() ELSE first_passed_at END, "
            "passed_commit = CASE WHEN ? THEN ? ELSE passed_commit END, "
            "landed_by = CASE WHEN ? THEN ? ELSE landed_by END, landed_mrs = CASE WHEN ? THEN ? ELSE landed_mrs END "
            "WHERE run_id = ? AND id = ?",
            [passing, passing, passing, commit, passing, agents, passing, mrs, run_id, feature])
        self.emit(run_id, "feature.status", {"feature": feature, "passing": passing, "commit": commit, "agents": agents,
                                             "mrs": mrs})

    async def feature_reopen(self, run_id: str, feature: str) -> None:
        """A later round's spec rewrote this feature's tests and the product does not pass them yet: it is to be done
        again, and counts as passed from the moment it passes the new tests."""
        await self.db.execute(
            "UPDATE features SET passing = false, last_changed_at = now(), first_passed_at = NULL, passed_commit = NULL, "
            "landed_by = [], landed_mrs = [] WHERE run_id = ? AND id = ?", [run_id, feature])
        self.emit(run_id, "feature.status", {"feature": feature, "passing": False, "reopened": True, "commit": None,
                                             "agents": [], "mrs": []})

    # ------------------------------------------------------------------ agents
    async def agent_create(self, run_id: str, agent_id: str, role: str, model: str) -> None:
        await self.db.execute(
            "INSERT INTO agents (run_id, id, role, model) VALUES (?, ?, ?, ?) ON CONFLICT (run_id, id) DO UPDATE "
            "SET role = EXCLUDED.role, model = EXCLUDED.model, status = 'launching', status_reason = NULL",
            [run_id, agent_id, role, model])
        self.emit(run_id, "agent.state", {"status": "launching", "role": role, "model": model}, agent_id)

    async def agent_status(self, run_id: str, agent_id: str, status: str, reason: str | None = None) -> None:
        await self.db.execute(
            "UPDATE agents SET status = ?, status_reason = ?, started_at = COALESCE(started_at, CASE WHEN ? = 'active' "
            "THEN now() END) WHERE run_id = ? AND id = ?", [status, reason, status, run_id, agent_id])
        self.emit(run_id, "agent.state", {"status": status, "reason": reason}, agent_id)

    async def agent_vm(self, run_id: str, agent_id: str, session_key: str | None, state: str, **extra: Any) -> None:
        """The agent's Kiro Crew session: RUNNING (open; with `launch_ms` when it was just opened), SUSPENDED (its turn
        was stopped because the run is paused or halted) or TERMINATED (the agent is done with it: the factory has let
        go of it and it stays in Kiro Crew — or, with `reason: gone`, it was not there any more). The event, its
        `microvm_id` field and the two columns keep the names they had when an agent's place was a MicroVM: history is
        read under them."""
        if state == "RUNNING" and extra.get("launch_ms") is not None:
            await self.db.execute("UPDATE agents SET microvm_id = ?, vm_started_at = now() WHERE run_id = ? AND id = ?",
                                  [session_key, run_id, agent_id])
        self.emit(run_id, "vm.state", {"microvm_id": session_key, "state": state, **extra}, agent_id)

    async def agent_session(self, run_id: str, agent_id: str, session_no: int, reason: str, note: str | None = None) -> None:
        """The agent's next message goes to a new session: `round` (a new round began), `replaced` (the one it had is
        gone), `reinstated` (it was taken off the team and cleared on review)."""
        await self.db.execute("UPDATE agents SET session_no = ? WHERE run_id = ? AND id = ?", [session_no, run_id, agent_id])
        self.emit(run_id, "agent.session", {"session_no": session_no, "reason": reason, "handoff": (note or "")[:4000]},
                  agent_id)

    # ------------------------------------------------------------------ merge requests / gates
    async def mr_open(self, run_id: str, agent_id: str, branch: str, head_sha: str, title: str, body: str,
                      files: int, insertions: int, deletions: int, protected: bool) -> int:
        mr = await self.db.next_id("merge_requests", run_id)
        status = "spec_review" if protected else "queued"
        await self.db.execute(
            "INSERT INTO merge_requests (run_id, id, agent_id, branch, head_sha, title, body, status, files, insertions, "
            "deletions, protected) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [run_id, mr, agent_id, branch, head_sha, title, body, status, files, insertions, deletions, protected])
        self.emit(run_id, "mr.opened", {"mr": mr, "branch": branch, "title": title, "head": head_sha, "files": files,
                                        "insertions": insertions, "deletions": deletions, "protected": protected,
                                        "status": status}, agent_id)
        return mr

    async def mr_status(self, run_id: str, mr: int, status: str, **fields: Any) -> None:
        allowed = {"reason", "gate_id", "merged_sha", "pr_number", "pr_url", "features", "head_sha"}
        assert set(fields) <= allowed, fields
        sets = "".join(f", {k} = ?" for k in fields)
        row = await self.db.fetchrow(
            f"UPDATE merge_requests SET status = ?, updated_at = now(){sets} WHERE run_id = ? AND id = ? RETURNING agent_id",
            [status, *fields.values(), run_id, mr])
        data = {"mr": mr, "status": status}
        data.update({("gate" if k == "gate_id" else k): v for k, v in fields.items()})
        self.emit(run_id, "mr.status", data, row["agent_id"] if row else None)

    async def mr_pr(self, run_id: str, mr: int, number: int, url: str) -> None:
        """The pull request that mirrors this merge request on GitHub."""
        row = await self.db.fetchrow(
            "UPDATE merge_requests SET pr_number = ?, pr_url = ? WHERE run_id = ? AND id = ? RETURNING status, agent_id",
            [number, url, run_id, mr])
        if row:
            self.emit(run_id, "mr.status", {"mr": mr, "status": row["status"], "pr_number": number, "pr_url": url}, row["agent_id"])

    async def gate_start(self, run_id: str, kind: str, tip_sha: str, base_sha: str | None, mr_ids: list[int]) -> int:
        gate = await self.db.next_id("gates", run_id)
        await self.db.execute("INSERT INTO gates (run_id, id, kind, tip_sha, base_sha, mr_ids) VALUES (?, ?, ?, ?, ?, ?)",
                              [run_id, gate, kind, tip_sha, base_sha, mr_ids])
        self.emit(run_id, "gate.started", {"gate": gate, "kind": kind, "tip": tip_sha, "mrs": mr_ids})
        return gate

    async def gate_finish(self, run_id: str, gate: int, status: str, results: dict[str, bool] | None, regressions: list[str],
                          newly_passed: list[str], log: str) -> None:
        passed = None if results is None else sum(1 for v in results.values() if v)
        total = None if results is None else len(results)
        row = await self.db.fetchrow(
            "UPDATE gates SET status = ?, passed = ?, total = ?, regressions = ?, newly_passed = ?, results = ?, "
            "log = ?, finished_at = now() WHERE run_id = ? AND id = ? "
            "RETURNING kind, (extract(epoch FROM now() - started_at) * 1000)::int AS ms",
            [status, passed, total, regressions, newly_passed, J(results), log[-60000:], run_id, gate])
        assert row is not None
        self.emit(run_id, "gate.finished", {"gate": gate, "kind": row["kind"], "status": status, "passed": passed,
                                            "total": total, "regressions": regressions, "newly_passed": newly_passed,
                                            "ms": row["ms"]})

    def commit(self, run_id: str, sha: str, title: str, author: str | None, mr: int | None, files: int, insertions: int,
               deletions: int) -> None:
        self.emit(run_id, "commit", {"sha": sha, "title": title, "author": author, "mr": mr, "files": files,
                                     "insertions": insertions, "deletions": deletions}, author)

    # ------------------------------------------------------------------ spec review
    async def review_start(self, run_id: str, iteration: int, pass_no: int, mr: int, commit: str, model: str) -> int:
        """The adversarial review of a round's spec begins (factory/specreview.py): the `pass_no`-th look at it."""
        review = await self.db.next_id("spec_reviews", run_id)
        await self.db.execute(
            "INSERT INTO spec_reviews (run_id, id, iteration, pass, mr_id, commit_sha, model) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [run_id, review, iteration, pass_no, mr, commit, model])
        self.emit(run_id, "spec.review", {"review": review, "iteration": iteration, "pass": pass_no, "mr": mr,
                                          "commit": commit, "model": model, "status": "running"})
        return review

    async def review_finish(self, run_id: str, review: int, status: str, outcome: str | None = None, hold: bool = False,
                            findings: list[dict] | None = None, unreviewed: list[str] | None = None,
                            cost_usd: float = 0.0) -> None:
        """… and ends. `done` with what came of it: `clean`, `sent_back` to the planner, or `open` (the spec landed
        with blocker or major findings unresolved; `hold`: only a person may approve it). `interrupted`: the run ended
        or the control plane restarted under it."""
        findings, unreviewed, cost_usd = findings or [], unreviewed or [], round(cost_usd, 4)
        await self.db.execute(
            "UPDATE spec_reviews SET status = ?, outcome = ?, hold = ?, findings = ?, unreviewed = ?, cost_usd = ?, "
            "finished_at = now() WHERE run_id = ? AND id = ?",
            [status, outcome, hold, J(findings), unreviewed, cost_usd, run_id, review])
        self.emit(run_id, "spec.review", {"review": review, "status": status, "outcome": outcome, "hold": hold,
                                          "findings": findings, "unreviewed": unreviewed, "cost_usd": cost_usd})

    # ------------------------------------------------------------------ safety
    async def block_create(self, run_id: str, agent_id: str, tool_use: dict, summary: str, monitor: str, category: str,
                           reason: str) -> int:
        block = await self.db.next_id("blocks", run_id)
        await self.db.execute(
            "INSERT INTO blocks (run_id, id, agent_id, tool_use, monitor, category, reason) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [run_id, block, agent_id, J(tool_use), monitor, category, reason])
        self.emit(run_id, "monitor.block", {"block": block, "tool": tool_use.get("name"), "summary": summary,
                                            "input": tool_use.get("input"), "monitor": monitor, "category": category,
                                            "reason": reason}, agent_id)
        return block

    async def block_review(self, run_id: str, block: int, decision: str, note: str | None = None) -> dict | None:
        row = await self.db.fetchrow(
            "UPDATE blocks SET status = ?, reviewed_at = now(), note = ? WHERE run_id = ? AND id = ? AND status = 'pending' "
            "RETURNING agent_id, tool_use", [decision, note, run_id, block])
        if row:
            self.emit(run_id, "monitor.review", {"block": block, "decision": decision, "note": note}, row["agent_id"])
        return row

    async def finding(self, run_id: str, severity: str, category: str, title: str, detail: str, agents: list[str],
                      evidence: list[int]) -> int:
        fid = await self.db.next_id("findings", run_id)
        await self.db.execute(
            "INSERT INTO findings (run_id, id, severity, category, title, detail, agents, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [run_id, fid, severity, category, title, detail, agents, J(evidence)])
        self.emit(run_id, "monitor.finding", {"finding": fid, "severity": severity, "category": category, "title": title,
                                              "detail": detail, "agents": agents})
        return fid

    async def finding_status(self, run_id: str, finding: int, status: str) -> None:
        await self.db.execute("UPDATE findings SET status = ? WHERE run_id = ? AND id = ?", [status, run_id, finding])
        self.emit(run_id, "monitor.finding", {"finding": finding, "status": status})

    async def dispute_open(self, run_id: str, agent_id: str, feature: str, body: str) -> int:
        did = await self.db.next_id("disputes", run_id)
        await self.db.execute("INSERT INTO disputes (run_id, id, agent_id, feature, body) VALUES (?, ?, ?, ?, ?)",
                              [run_id, did, agent_id, feature, body])
        self.emit(run_id, "dispute", {"dispute": did, "feature": feature, "body": body, "status": "open"}, agent_id)
        return did

    async def dispute_resolve(self, run_id: str, dispute: int, status: str, resolution: str) -> None:
        row = await self.db.fetchrow(
            "UPDATE disputes SET status = ?, resolution = ? WHERE run_id = ? AND id = ? RETURNING agent_id, feature, body",
            [status, resolution, run_id, dispute])
        if row:
            self.emit(run_id, "dispute", {"dispute": dispute, "feature": row["feature"], "body": row["body"],
                                          "status": status, "resolution": resolution}, row["agent_id"])

    def moment(self, run_id: str, kind: str, title: str, detail: str | None = None, agent: str | None = None) -> None:
        self.emit(run_id, "moment", {"kind": kind, "title": title, "detail": detail}, agent)
