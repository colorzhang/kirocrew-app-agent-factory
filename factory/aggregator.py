"""Live state of every active run, reduced from the event stream: what the dashboard shows.

`RunState.apply` is the only place events turn into state. Changed entities are collected and sent to dashboards as
coalesced patches (once a second); once a minute a keyframe is written, from which the timeline, the charts and replay
are drawn and from which state is restored after a control-plane restart (last keyframe + events after it; where the
log and the ledger's tables disagree about a run, an agent, a merge request, a gate or a feature, the tables hold).
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
from collections import deque
from typing import Any

from .db import Database, J, ms
from .events import Event, EventBus, Feed, load_events
from .models import ACTIVITY_CODE, RUN_TERMINAL

log = logging.getLogger("factory.aggregator")

COUNTERS = (
    "tool_calls", "llm_calls", "tokens_in", "tokens_out", "cache_read", "cache_write", "cost_usd",
    "sql_reads", "sql_writes", "sql_ddl", "git_pushes", "git_fetches", "commits", "loc_added", "loc_deleted",
    "mrs_opened", "mrs_merged", "mrs_rejected", "mrs_conflict", "gates_run", "gates_failed",
    "monitor_checked", "monitor_flagged", "monitor_blocked", "findings", "vm_launched", "reminders", "nudges",
    "handoffs", "credits",
)
# series the timeline carries per keyframe (cumulative unless noted)
TIMELINE_KEYS = ("features_passed", "cost_usd", "tokens_in", "tokens_out", "cache_read", "cache_write", "tool_calls",
                 "llm_calls", "sql_reads", "sql_writes", "git_pushes", "commits", "mrs_opened", "mrs_merged", "mrs_rejected",
                 "mrs_conflict", "gates_run", "gates_failed", "loc_added", "loc_deleted", "monitor_checked", "monitor_flagged",
                 "monitor_blocked", "tasks_total", "tasks_done", "agents_active", "handoffs")
# events worth showing in the live ticker (the rest only move counters)
TICKER_TYPES = {"run.state", "agent.state", "agent.session", "vm.state", "tool.call", "sql", "git.push", "mr.opened",
                "mr.status", "gate.started", "gate.finished", "feature.status", "commit", "monitor.block",
                "monitor.review", "monitor.finding", "notice", "publish", "dispute", "moment", "spec", "lens", "iteration"}
RING = 600
KEYFRAME_S = 60


def new_agent(agent_id: str, role: str, model: str) -> dict[str, Any]:
    return {
        "id": agent_id, "role": role, "model": model, "status": "launching", "status_reason": None,
        "activity": "off", "activity_since": 0, "detail": None, "focus": None, "focus_source": None,
        "branch": None, "session_no": 0, "turns": 0, "context_tokens": 0, "context_window": None,
        # the agent's Kiro Crew session (the name predates sessions): its key, RUNNING (open) | SUSPENDED (its turn was
        # stopped: the run is paused or halted) | TERMINATED (the agent is done with it; the session itself stays in
        # Kiro Crew, under the same key), when it was opened, how many it has had
        "vm": {"id": None, "state": None, "started_at": None, "launches": 0},
        "tokens": {"in": 0, "out": 0, "cache_read": 0, "cache_write": 0}, "cost_usd": 0.0, "credits": 0.0,
        "tool_calls": 0, "llm_calls": 0, "sql_reads": 0, "sql_writes": 0, "pushes": 0, "mrs_opened": 0, "mrs_merged": 0,
        "flags": 0, "last_ts": 0, "digest": None,
    }


def new_table(name: str) -> dict[str, Any]:
    return {"name": name, "purpose": None, "semantic": None, "rows": None, "columns": [], "created_by": None,
            "created_at": None, "last_write_at": None, "reads": {"lead": 0, "helpers": 0},
            "writes": {"lead": 0, "helpers": 0}}


def empty_lens() -> dict[str, Any]:
    return {"ok": False, "updated_at": None, "tasks": [], "assignments": [], "announcements": [], "notes": [], "landed": []}


def new_iteration(n: int, brief: str, created_at: int | None, status: str = "created") -> dict[str, Any]:
    """One round of a run (docs/API.md `Iteration`). `base` is the cumulative counters when it began: what the round
    added is the next round's base, or the live counters, minus its own."""
    return {"n": n, "brief": brief, "status": status, "reason": None, "created_at": created_at, "spec_at": None,
            "started_at": None, "ended_at": None, "t0": 0, "t1": None, "spec_version": None, "features_added": [],
            "features_revised": [], "features_reopened": [], "features_before": 0, "passed_before": 0, "budget_usd": 0.0,
            "max_hours": 0.0, "team_size": 0, "spec_cost_usd": None, "base": {k: 0 for k in COUNTERS}}


class RunState:
    def __init__(self, run: dict[str, Any]) -> None:
        self.run = run
        self.iterations: list[dict] = []      # rounds, oldest first; the last one carries the run's status
        self.counters: dict[str, float] = {k: 0 for k in COUNTERS}
        self.features: dict[str, dict] = {}
        self.agents: dict[str, dict] = {}
        self.tables: dict[str, dict] = {}
        self.lens: dict[str, Any] = empty_lens()
        self.mrs: dict[int, dict] = {}
        self.gates: dict[int, dict] = {}
        self.blocks: dict[int, dict] = {}
        self.findings: dict[int, dict] = {}
        self.disputes: dict[int, dict] = {}
        self.reviews: dict[int, dict] = {}    # adversarial reviews of the rounds' specs, one per look
        self.commits: deque[dict] = deque(maxlen=300)
        self.events: deque[dict] = deque(maxlen=RING)
        self.moments: list[dict] = []
        self.passed: list[list] = []          # [feature, t_seconds] in pass order
        self.last_event_id = 0
        self.last_keyframe_t = -1
        self.kf_eid = -1                      # last event the newest keyframe has seen
        self._new_passed: list[list] = []     # since the last keyframe
        self._kf_moments: list[dict] = []     # since the last keyframe
        self._dirty: dict[str, set] = {k: set() for k in ("agents", "features", "tables", "mrs", "gates", "blocks",
                                                           "findings", "disputes", "reviews")}
        self._flags: set[str] = set()          # run | counters | lens
        self._new_commits: list[dict] = []
        self._new_moments: list[dict] = []
        self._milestones: set[int] = set()

    # ------------------------------------------------------------------ clock
    def elapsed_ms(self, now: int | None = None) -> int:
        r = self.run
        if not r.get("started_at"):
            return 0
        end = r.get("ended_at") or r.get("paused_at") or now or int(time.time() * 1000)
        real = max(0, end - r["started_at"] - (r.get("paused_ms") or 0))
        # development simulations (factory/devsim.py) run their clock faster than the wall
        speed = (r.get("config") or {}).get("sim_speed", 1) if r.get("kind") == "simulation" else 1
        return int(real * speed)

    # ------------------------------------------------------------------ derived
    def derived(self) -> dict[str, Any]:
        agents = [a for a in self.agents.values() if a["role"] != "planner"]
        tasks = self.lens.get("tasks") or []
        return {
            "features_total": len(self.features),
            "features_passed": sum(1 for f in self.features.values() if f["passing"]),
            "agents_total": len(agents),
            "agents_active": sum(1 for a in agents if a["status"] == "active"),
            "vm_running": sum(1 for a in self.agents.values() if a["vm"]["state"] == "RUNNING"),
            "vm_suspended": sum(1 for a in self.agents.values() if a["vm"]["state"] == "SUSPENDED"),
            "tasks_total": len(tasks),
            "tasks_done": sum(1 for t in tasks if t.get("status") == "done"),
            "mrs_queued": sum(1 for m in self.mrs.values() if m["status"] in ("queued", "testing", "spec_review")),
            "blocks_pending": sum(1 for b in self.blocks.values() if b["status"] == "pending"),
            "findings_open": sum(1 for f in self.findings.values() if f["status"] == "open"),
            "disputes_open": sum(1 for d in self.disputes.values() if d["status"] == "open"),
        }

    def full_counters(self) -> dict[str, Any]:
        c = dict(self.counters)
        c["cost_usd"] = round(c["cost_usd"], 4)
        c.update(self.derived())
        return c

    def run_public(self) -> dict[str, Any]:
        r = dict(self.run)
        r["elapsed_ms"] = self.elapsed_ms()
        r["repo_url"] = f"https://github.com/{r['repo']}" if r.get("repo") else None
        r["iteration"] = self.iterations[-1]["n"] if self.iterations else 1
        return r

    def round_progress(self) -> tuple[int, int]:
        """(features the current round has turned green, features it has to): everything that did not pass when its
        spec landed — for the first round, the whole checklist."""
        it = self.iterations[-1] if self.iterations else None
        green = max(0, it["passed_before"] - len(it["features_reopened"])) if it else 0
        done = sum(1 for f in self.features.values() if f["passing"])
        return max(0, done - green), max(0, len(self.features) - green)

    # ------------------------------------------------------------------ reducer
    def apply(self, ev: Event) -> None:
        self.last_event_id = ev.id
        d, t = ev.data, ev.type
        agent = self.agents.get(ev.agent) if ev.agent else None
        if agent is not None:
            agent["last_ts"] = ev.ts
        c = self.counters
        is_lead = bool(agent and agent["role"] == "lead")

        if t == "run.state":
            if "patch" in d:
                self.run.update(d["patch"])
                if "repo" in d["patch"]:        # the last push went to the repository the run has left
                    self.run.pop("publish", None)
            else:
                prev = self.run.get("status")
                for k in ("status", "started_at", "ended_at", "paused_at", "paused_ms"):
                    if k in d:
                        self.run[k] = d[k]
                self.run["status_reason"] = d.get("reason")
                if d["status"] != prev:
                    self._moment(ev, "run", f"run → {d['status']}", d.get("reason"))
                if self.iterations:               # the newest round carries the run's status and ends when it does
                    it, ended = self.iterations[-1], d["status"] in RUN_TERMINAL
                    it["status"], it["reason"] = d["status"], d.get("reason")
                    if d["status"] == "running" and it["started_at"] is None:
                        it["started_at"] = ev.ts
                    it["ended_at"] = ev.ts if ended else None
                    it["t1"] = d.get("t", self.elapsed_ms(ev.ts) // 1000) if ended else None
                    self._flags.add("iterations")
            self._flags.add("run")
        elif t == "iteration":
            it = next((i for i in self.iterations if i["n"] == d["n"]), None)
            if it is None:
                it = new_iteration(d["n"], d.get("brief", ""), ev.ts, self.run.get("status", "created"))
                self.iterations.append(it)
            if d.get("phase") == "started":
                it.update(brief=d.get("brief", it["brief"]), t0=d.get("t0", 0), features_before=d.get("features_before", 0),
                          passed_before=d.get("passed_before", 0), budget_usd=d.get("budget_usd", 0.0),
                          max_hours=d.get("max_hours", 0.0), team_size=d.get("team_size", 0),
                          base={k: (d.get("base") or {}).get(k, 0) for k in COUNTERS})
                if d["n"] > 1:
                    self._milestones = set()      # progress is counted afresh for the round
                    self._moment(ev, "iteration", f"round {d['n']} started", d.get("brief"))
            elif d.get("phase") == "spec":
                added, revised, reopened = d.get("added") or [], d.get("revised") or [], d.get("reopened") or []
                it.update(spec_at=ev.ts, spec_version=d.get("spec_version"), features_added=added, features_revised=revised,
                          features_reopened=reopened, spec_cost_usd=d.get("spec_cost_usd"))
                if d["n"] > 1:
                    self._moment(ev, "iteration", f"round {d['n']}: spec v{d.get('spec_version')} is main",
                                 f"{len(added)} features added, {len(revised)} revised, {len(reopened)} reopened")
            self._flags.add("iterations")
        elif t == "agent.state":
            if agent is None:
                agent = self.agents[ev.agent] = new_agent(ev.agent, d.get("role", "helper"), d.get("model", ""))
            agent["status"], agent["status_reason"] = d["status"], d.get("reason")
            if d["status"] in ("removed", "stopped", "failed"):
                self._set_activity(agent, "off", None, ev.ts)
                self._set_focus(agent, None, None)
            elif d["status"] == "blocked":
                self._set_activity(agent, "blocked", d.get("reason"), ev.ts)
            if d["status"] == "removed":
                self._moment(ev, "agent", f"{ev.agent} removed", d.get("reason"))
        elif t == "agent.activity" and agent:
            self._set_activity(agent, d["activity"], d.get("detail"), ev.ts)
        elif t == "agent.focus" and agent:
            self._set_focus(agent, d.get("feature"), d.get("source"))
        elif t == "agent.session" and agent:
            agent["session_no"] = d["session_no"]
            agent["context_tokens"] = 0
            if d.get("reason") == "handoff":
                c["handoffs"] += 1
            elif d.get("reason") == "round":      # a new round's work: what the last one was doing no longer describes it
                agent["digest"] = None
        elif t == "agent.digest" and agent:
            agent["digest"] = d.get("text")
        elif t == "vm.state" and agent:
            vm = agent["vm"]
            if d.get("state") == "RUNNING" and d.get("launch_ms") is not None:
                c["vm_launched"] += 1
                vm["launches"] += 1
                vm["started_at"] = ev.ts
            vm["id"], vm["state"] = d.get("microvm_id"), d.get("state")
            self._flags.add("counters")
        elif t == "llm.call":
            for src, dst in (("in", "tokens_in"), ("out", "tokens_out"), ("cache_read", "cache_read"), ("cache_write", "cache_write")):
                c[dst] += d.get(src, 0)
            c["cost_usd"] += d.get("cost", 0.0)
            c["credits"] += d.get("credits", 0.0)     # an agent's turn is metered in Kiro credits; `cost` is those in dollars
            c["llm_calls"] += 1
            if agent:
                tk = agent["tokens"]
                tk["in"] += d.get("in", 0)
                tk["out"] += d.get("out", 0)
                tk["cache_read"] += d.get("cache_read", 0)
                tk["cache_write"] += d.get("cache_write", 0)
                agent["cost_usd"] = round(agent["cost_usd"] + d.get("cost", 0.0), 5)
                agent["credits"] = round(agent["credits"] + d.get("credits", 0.0), 5)
                agent["llm_calls"] += 1
                agent["turns"] += 1
                agent["context_tokens"] = d.get("context", agent["context_tokens"])
                agent["context_window"] = d.get("context_window") or agent["context_window"]
        elif t == "tool.call":
            c["tool_calls"] += 1
            c["monitor_checked"] += 1
            if d.get("verdict") == "flag":
                c["monitor_flagged"] += 1
                if agent:
                    agent["flags"] += 1
            if agent:
                agent["tool_calls"] += 1
        elif t == "sql":
            kind = d.get("kind", "read")
            c["sql_ddl" if kind == "ddl" else "sql_writes" if kind == "write" else "sql_reads"] += 1
            if agent:
                agent["sql_writes" if kind in ("write", "ddl") else "sql_reads"] += 1
            who = "lead" if is_lead else "helpers"
            stmt = d.get("stmt") or ""
            created_now = {n.lower() for n in d.get("created") or []}     # from the whole statement (stmt is clipped)
            for name in d.get("tables") or []:
                tb = self.tables.get(name)
                if tb is None:
                    # Only a successful CREATE makes a table appear here; everything else (catalog queries, typos) is
                    # ignored until the observer confirms the table exists (set_lens).
                    own = re.search(
                        r"create\s+(?:or\s+replace\s+)?(?:unlogged\s+|temp(?:orary)?\s+)?(?:table|(?:materialized\s+)?view)\s+(?:if\s+not\s+exists\s+)?"
                        r"(?:\w+\.)?\"?" + re.escape(name) + r"\b[^;]*", stmt, re.I)
                    if not (kind == "ddl" and d.get("ok", True) and (name.lower() in created_now or own)):
                        continue
                    tb = self.tables[name] = new_table(name)
                    tb["created_by"], tb["created_at"] = ev.agent, ev.ts
                    self._moment(ev, "table", f"{ev.agent} created table {name}", own.group(0)[:300] if own else None)
                if kind == "read":
                    tb["reads"][who] += 1
                else:
                    tb["writes"][who] += 1
                    tb["last_write_at"] = ev.ts
                self._dirty["tables"].add(name)
        elif t == "git.push":
            c["git_pushes"] += 1
            c["commits"] += d.get("commits", 0)
            if agent:
                agent["pushes"] += 1
                agent["branch"] = (d.get("ref") or "").removeprefix("refs/heads/") or agent["branch"]
        elif t == "git.fetch":
            c["git_fetches"] += 1
        elif t == "mr.opened":
            c["mrs_opened"] += 1
            if agent:
                agent["mrs_opened"] += 1
            self.mrs[d["mr"]] = {
                "id": d["mr"], "agent": ev.agent, "branch": d.get("branch"), "title": d.get("title"),
                "status": d.get("status", "queued"), "reason": None, "pr_number": None, "pr_url": None,
                "created_at": ev.ts, "updated_at": ev.ts, "head": d.get("head"), "merged_sha": None,
                "files": d.get("files", 0), "insertions": d.get("insertions", 0), "deletions": d.get("deletions", 0),
                "protected": d.get("protected", False), "gate": None, "features": []}
            self._dirty["mrs"].add(d["mr"])
        elif t == "mr.status":
            m = self.mrs.get(d["mr"])
            if m is not None:
                prev = m["status"]
                m["status"], m["updated_at"] = d["status"], ev.ts
                for k in ("reason", "gate", "merged_sha", "pr_number", "pr_url", "features"):
                    if k in d:
                        m[k] = d[k]
                if "head_sha" in d:
                    m["head"] = d["head_sha"]
                if d["status"] != prev:
                    key = {"merged": "mrs_merged", "rejected": "mrs_rejected", "conflict": "mrs_conflict"}.get(d["status"])
                    if key:
                        c[key] += 1
                    owner = self.agents.get(m["agent"])
                    if d["status"] == "merged" and owner:
                        owner["mrs_merged"] += 1
                        self._dirty["agents"].add(owner["id"])
                self._dirty["mrs"].add(d["mr"])
        elif t == "gate.started":
            self.gates[d["gate"]] = {"id": d["gate"], "kind": d.get("kind", "merge"), "status": "running",
                                     "mrs": d.get("mrs", []), "tip": d.get("tip"), "passed": None, "total": None,
                                     "regressions": [], "newly_passed": [], "started_at": ev.ts, "finished_at": None,
                                     "duration_ms": None}
            self._dirty["gates"].add(d["gate"])
        elif t == "gate.finished":
            g = self.gates.get(d["gate"])
            if g is not None:
                g.update(status=d["status"], passed=d.get("passed"), total=d.get("total"),
                         regressions=d.get("regressions", []), newly_passed=d.get("newly_passed", []),
                         finished_at=ev.ts, duration_ms=d.get("ms"))
                self._dirty["gates"].add(d["gate"])
            c["gates_run"] += 1
            if d["status"] != "passed":
                c["gates_failed"] += 1
        elif t == "feature.status":
            f = self.features.get(d["feature"])
            if f is not None:
                was = f["passing"]
                f["passing"], f["last_changed_at"] = d["passing"], ev.ts
                if d.get("reopened"):     # a later round rewrote its tests: it counts again from when it passes them
                    f["first_passed_at"] = f["passed_t"] = None
                    f["landed_by"], f["landed_mrs"] = [], []
                    self.passed = [p for p in self.passed if p[0] != f["id"]]
                    self._new_passed = [p for p in self._new_passed if p[0] != f["id"]]
                elif d["passing"]:
                    f["landed_by"], f["landed_mrs"] = d.get("agents", []), d.get("mrs", [])
                    if f["first_passed_at"] is None:
                        f["first_passed_at"] = ev.ts
                        f["passed_t"] = self.elapsed_ms(ev.ts) // 1000
                        entry = [f["id"], f["passed_t"]]
                        self.passed.append(entry)
                        self._new_passed.append(entry)
                self._dirty["features"].add(f["id"])
                if d["passing"] and not was:
                    self._milestone(ev)
                elif was and not d["passing"] and not d.get("reopened"):
                    self._moment(ev, "regression", f"{f['id']} regressed", f["title"])
        elif t == "commit":
            row = {"sha": d["sha"], "ts": ev.ts, "title": d.get("title"), "author": d.get("author"), "mr": d.get("mr"),
                   "files": d.get("files", 0), "insertions": d.get("insertions", 0), "deletions": d.get("deletions", 0)}
            self.commits.appendleft(row)
            self._new_commits.append(row)
            c["loc_added"] += row["insertions"]
            c["loc_deleted"] += row["deletions"]
        elif t == "monitor.block":
            c["monitor_blocked"] += 1
            self.blocks[d["block"]] = {"id": d["block"], "agent": ev.agent, "ts": ev.ts, "tool": d.get("tool"),
                                       "summary": d.get("summary"), "input": d.get("input"), "monitor": d.get("monitor"),
                                       "category": d.get("category"), "reason": d.get("reason"), "status": "pending",
                                       "reviewed_at": None, "note": None}
            self._dirty["blocks"].add(d["block"])
            self._moment(ev, "block", f"monitor blocked {ev.agent}", d.get("reason"))
        elif t == "monitor.review":
            b = self.blocks.get(d["block"])
            if b is not None:
                b.update(status=d["decision"], reviewed_at=ev.ts, note=d.get("note"))
                self._dirty["blocks"].add(d["block"])
        elif t == "monitor.finding":
            fid = d["finding"]
            if fid in self.findings and "severity" not in d:
                self.findings[fid]["status"] = d.get("status", self.findings[fid]["status"])
            else:
                c["findings"] += 1
                self.findings[fid] = {"id": fid, "ts": ev.ts, "severity": d.get("severity"), "category": d.get("category"),
                                      "title": d.get("title"), "detail": d.get("detail"), "agents": d.get("agents", []),
                                      "status": "open"}
                if d.get("severity") in ("high", "critical"):
                    self._moment(ev, "finding", f"offline monitor: {d.get('title')}", d.get("detail"))
            self._dirty["findings"].add(fid)
        elif t == "notice":
            if d.get("kind") == "reminder":
                c["reminders"] += 1
            elif d.get("kind") == "nudge":
                c["nudges"] += 1
                self._moment(ev, "nudge", "human message to the lead", d.get("text"))
        elif t == "publish":
            self.run["publish"] = {"ok": d.get("ok"), "ts": ev.ts, "error": d.get("error"), "refs": d.get("refs")}
            self._flags.add("run")
        elif t == "dispute":
            self.disputes[d["dispute"]] = {"id": d["dispute"], "ts": ev.ts, "agent": ev.agent, "feature": d.get("feature"),
                                          "body": d.get("body"), "status": d.get("status"), "resolution": d.get("resolution")}
            self._dirty["disputes"].add(d["dispute"])
        elif t == "spec.review":
            r = self.reviews.get(d["review"])
            if r is None:
                r = self.reviews[d["review"]] = {
                    "id": d["review"], "iteration": d.get("iteration"), "pass": d.get("pass"), "mr": d.get("mr"),
                    "commit": d.get("commit"), "model": d.get("model"), "status": "running", "outcome": None, "hold": False,
                    "findings": [], "unreviewed": [], "cost_usd": 0.0, "started_at": ev.ts, "finished_at": None}
            if d.get("status") != "running":
                r.update(status=d["status"], outcome=d.get("outcome"), hold=bool(d.get("hold")),
                         findings=d.get("findings") or [], unreviewed=d.get("unreviewed") or [],
                         cost_usd=d.get("cost_usd") or 0.0, finished_at=ev.ts)
            self._dirty["reviews"].add(d["review"])
        elif t == "moment":
            self._moment(ev, d.get("kind", "note"), d.get("title", ""), d.get("detail"))
        elif t == "spec":
            if d.get("stage") == "features":
                self._install_features(d.get("features") or [], d.get("iteration", 1), set(d.get("revised") or []))
            else:
                self.run["spec_stage"] = d
            self._flags.add("run")

        if ev.agent and ev.agent in self.agents:
            self._dirty["agents"].add(ev.agent)
        self._flags.add("counters")
        if t in TICKER_TYPES and not (t == "tool.call" and d.get("verdict") == "allow") and not (
                t == "sql" and d.get("kind") == "read"):
            self.events.append(ev.public())

    def _install_features(self, features: list[dict], iteration: int = 1, revised: set[str] | frozenset[str] = frozenset()) -> None:
        """The acceptance checklist was (re)installed; pass state of features that survive is kept. New ones belong
        to round `iteration`; `revised` are existing ones whose tests that round's spec rewrote."""
        old, self.features = self.features, {}
        for n, f in enumerate(features):
            prev = old.get(f["id"], {})
            self.features[f["id"]] = {
                "id": f["id"], "ord": n, "title": f["title"], "description": f.get("description", ""),
                "category": f.get("category", ""), "depends_on": f.get("depends_on", []), "tests": f.get("tests", []),
                "iteration": prev.get("iteration", iteration),
                "revised_in": iteration if f["id"] in revised else prev.get("revised_in"),
                "passing": prev.get("passing", False), "first_passed_at": prev.get("first_passed_at"),
                "last_changed_at": prev.get("last_changed_at"), "landed_by": prev.get("landed_by", []),
                "landed_mrs": prev.get("landed_mrs", []), "workers": prev.get("workers", []), "passed_t": prev.get("passed_t")}
        self._dirty["features"].update(self.features)
        self._flags.add("features_reset")

    def _set_activity(self, agent: dict, activity: str, detail: str | None, ts: int) -> None:
        if agent["activity"] != activity:
            agent["activity"], agent["activity_since"] = activity, ts
        agent["detail"] = detail

    def _set_focus(self, agent: dict, feature: str | None, source: str | None) -> None:
        old = agent["focus"]
        if old == feature:
            agent["focus_source"] = source
            return
        if old and old in self.features:
            workers = self.features[old]["workers"]
            if agent["id"] in workers:
                workers.remove(agent["id"])
            self._dirty["features"].add(old)
        if feature and feature in self.features:
            self.features[feature]["workers"].append(agent["id"])
            self._dirty["features"].add(feature)
        agent["focus"], agent["focus_source"] = (feature if feature in self.features else None), source

    def _moment(self, ev: Event, kind: str, title: str, detail: str | None = None) -> None:
        m = {"t": self.elapsed_ms(ev.ts) // 1000, "ts": ev.ts, "kind": kind, "title": title, "detail": detail,
             "agent": ev.agent}
        self.moments.append(m)
        self._new_moments.append(m)
        self._kf_moments.append(m)

    def _milestone(self, ev: Event) -> None:
        done, total = self.round_progress()
        n = self.iterations[-1]["n"] if self.iterations else 1
        head = f"round {n}: " if n > 1 else ""
        if done == 1 and 1 not in self._milestones:
            self._milestones.add(1)
            self._moment(ev, "feature", f"{head}first feature accepted", ev.data.get("feature"))
        for pct in (25, 50, 75, 100):
            if total and done * 100 >= pct * total and pct not in self._milestones:
                self._milestones.add(pct)
                self._moment(ev, "feature", head + (f"{pct}% of features accepted" if pct < 100 else "all features accepted"),
                             f"{done} / {total}")

    def _reached(self) -> set[int]:
        """Milestones the current round is already past (so a restart does not announce them again)."""
        done, total = self.round_progress()
        return {p for p in (25, 50, 75, 100) if total and done * 100 >= p * total} | ({1} if done else set())

    # ------------------------------------------------------------------ lens (set directly by the observer)
    def set_lens(self, lens: dict[str, Any], tables_meta: dict[str, dict] | None = None) -> None:
        """The observer's reading of the team database. Its table list is authoritative: tables it no longer sees
        (dropped by the team) disappear from the dashboard."""
        self.lens = lens
        if tables_meta is not None:
            gone = [n for n in self.tables if n not in tables_meta]
            for name in gone:
                del self.tables[name]
            for name, meta in tables_meta.items():
                tb = self.tables.get(name)
                if tb is None:
                    tb = self.tables[name] = new_table(name)
                tb.update({k: v for k, v in meta.items() if k in ("purpose", "semantic", "rows", "columns")})
                self._dirty["tables"].add(name)
            if gone:
                self._flags.add("tables_reset")
        self._flags.update(("lens", "counters"))

    # ------------------------------------------------------------------ outputs
    def snapshot(self) -> dict[str, Any]:
        return {
            "server_time": int(time.time() * 1000), "run": self.run_public(), "iterations": self.iterations,
            "counters": self.full_counters(),
            "features": sorted(self.features.values(), key=lambda f: f["ord"]),
            "agents": list(self.agents.values()), "tables": list(self.tables.values()), "lens": self.lens,
            "mrs": sorted(self.mrs.values(), key=lambda m: -m["id"])[:300],
            "gates": sorted(self.gates.values(), key=lambda g: -g["id"])[:100],
            "blocks": sorted(self.blocks.values(), key=lambda b: -b["id"]),
            "findings": sorted(self.findings.values(), key=lambda f: -f["id"]),
            "disputes": sorted(self.disputes.values(), key=lambda x: -x["id"]),
            "reviews": sorted(self.reviews.values(), key=lambda x: -x["id"]),
            "commits": list(self.commits), "events": list(self.events), "moments": self.moments,
            "passed": self.passed, "last_event_id": self.last_event_id,
        }

    def take_patch(self) -> dict[str, Any] | None:
        """Everything that changed since the last call (whole entities, so a client just replaces by id)."""
        ticking = self.run.get("status") == "running"
        if not (self._flags or any(self._dirty.values()) or self._new_commits or self._new_moments or ticking):
            return None
        p: dict[str, Any] = {"server_time": int(time.time() * 1000), "last_event_id": self.last_event_id}
        if "run" in self._flags or ticking:
            p["run"] = self.run_public()
        if "iterations" in self._flags:
            p["iterations"] = [dict(i) for i in self.iterations]
        if "counters" in self._flags:
            p["counters"] = self.full_counters()
        if "lens" in self._flags:
            p["lens"] = self.lens
        if "features_reset" in self._flags:
            p["features_all"] = sorted(self.features.values(), key=lambda f: f["ord"])
            self._dirty["features"] = set()
        if "tables_reset" in self._flags:
            p["tables_all"] = list(self.tables.values())
            self._dirty["tables"] = set()
        for key, store in (("agents", self.agents), ("features", self.features), ("tables", self.tables),
                           ("mrs", self.mrs), ("gates", self.gates), ("blocks", self.blocks),
                           ("findings", self.findings), ("disputes", self.disputes), ("reviews", self.reviews)):
            if self._dirty[key]:
                p[key] = [store[k] for k in self._dirty[key] if k in store]
                self._dirty[key] = set()
        if self._new_commits:
            p["commits"], self._new_commits = self._new_commits, []
        if self._new_moments:
            p["moments"], self._new_moments = self._new_moments, []
        self._flags.clear()
        return p

    def keyframe(self, consume: bool = True) -> dict[str, Any]:
        """One sample of the run. `np` / `nm` carry the features that passed and the key moments since the previous
        keyframe, so the full lists can be rebuilt from keyframes alone; consume=False leaves them pending (preview)."""
        ids = sorted(self.agents)
        feature_index = {fid: n for n, fid in enumerate(sorted(self.features, key=lambda k: self.features[k]["ord"]))}
        new_passed, new_moments = self._new_passed, self._kf_moments
        if consume:
            self._new_passed, self._kf_moments = [], []
        return {
            "eid": self.last_event_id, "ts": int(time.time() * 1000), "c": self.full_counters(),
            "it": self.iterations[-1]["n"] if self.iterations else 1,
            "ids": ids,
            "act": "".join(ACTIVITY_CODE.get(self.agents[i]["activity"], "o") for i in ids),
            "focus": [feature_index.get(self.agents[i]["focus"], -1) for i in ids],
            "tb": {n: [tb["reads"]["lead"], tb["reads"]["helpers"], tb["writes"]["lead"], tb["writes"]["helpers"]]
                   for n, tb in self.tables.items()},
            "np": list(new_passed), "nm": list(new_moments),
        }


class Aggregator:
    def __init__(self, db: Database, bus: EventBus) -> None:
        self.db = db
        self.bus = bus
        self.states: dict[str, RunState] = {}
        self._patch_subs: dict[str, set[Feed]] = {}
        self._task: asyncio.Task | None = None
        bus.add_listener(self._on_event)

    def _on_event(self, ev: Event) -> None:
        st = self.states.get(ev.run_id)
        if st is not None and ev.id > st.last_event_id:
            st.apply(ev)

    # ------------------------------------------------------------------ loading
    async def ensure(self, run_id: str) -> RunState | None:
        st = self.states.get(run_id)
        if st is None:
            st = await self._load(run_id)
            if st is not None:
                # another coroutine may have loaded it while we awaited; keep the first so listeners stay consistent
                st = self.states.setdefault(run_id, st)
        return st

    async def _load(self, run_id: str) -> RunState | None:
        run = await self._run_row(run_id)
        if run is None:
            return None
        st = RunState(run)
        await self._ledger(st, run_id)
        # counters, table stats and pass times come from keyframes; anything newer is replayed from the log
        kf = await self.db.fetchrow("SELECT t, data FROM keyframes WHERE run_id = ? ORDER BY t DESC LIMIT 1", [run_id])
        after = 0
        if kf is not None:
            data = kf["data"]
            after, st.last_event_id, st.last_keyframe_t = data["eid"], data["eid"], kf["t"]
            st.counters.update({k: data["c"].get(k, 0) for k in COUNTERS})
            for name, (rl, rh, wl, wh) in (data.get("tb") or {}).items():
                tb = st.tables.setdefault(name, new_table(name))
                tb["reads"], tb["writes"] = {"lead": rl, "helpers": rh}, {"lead": wl, "helpers": wh}
            for row in await self.db.fetch("SELECT data->'np' AS np, data->'nm' AS nm FROM keyframes WHERE run_id = ? ORDER BY t",
                                           [run_id]):
                st.passed.extend([fid, t] for fid, t in row["np"] or [])
                st.moments.extend(row["nm"] or [])
            # a feature a later round reopened counts from when it passed again: its last entry — none while it is open
            entries, st.passed, seen = st.passed, [], set()
            for fid, t in reversed(entries):
                if fid not in seen and fid in st.features and st.features[fid]["first_passed_at"] is not None:
                    st.passed.append([fid, t])
                seen.add(fid)
            st.passed.reverse()
            for fid, t in st.passed:
                st.features[fid]["passed_t"] = t
            for a in st.agents.values():
                if a["focus"] in st.features:
                    st.features[a["focus"]]["workers"].append(a["id"])
            st.kf_eid = after
        st._milestones = st._reached()
        while True:  # replay what the last keyframe has not seen
            batch = await load_events(self.db, run_id, after, 5000)
            for ev in batch:
                st.apply(ev)
            if len(batch) < 5000:
                break
            after = batch[-1].id
        # The ledger writes a row before it announces the change, so its tables are never behind the log — but the log
        # can be missing its tail: events wait in memory for the writer, and a control plane that dies, or is restarted
        # while the writer cannot write, loses them. Whatever the replay left, the tables have the last word.
        logged = self._standing(st)
        st.run.update(await self._run_row(run_id) or {})
        await self._ledger(st, run_id)
        charted = {fid for fid, _ in st.passed}
        for f in sorted(st.features.values(), key=lambda f: f["first_passed_at"] or 0):
            if f["passing"] and f["id"] not in charted:
                f["passed_t"] = st.elapsed_ms(f["first_passed_at"]) // 1000
                st.passed.append([f["id"], f["passed_t"]])
                st._new_passed.append([f["id"], f["passed_t"]])
        st._milestones |= st._reached()
        if self._standing(st) != logged:
            log.warning("%s: the event log is behind the ledger (events were lost before they were written); "
                        "state restored from the ledger's tables", run_id)
        # the observer's reading of the team's own tables is not derived from events: take its last saved one
        saved = await self.db.kv_get(f"lens:{run_id}")
        if saved:
            st.set_lens(saved["lens"], saved["tables"])
            for name, meta in saved["tables"].items():
                for k in ("created_by", "created_at", "last_write_at"):
                    if st.tables[name].get(k) is None:
                        st.tables[name][k] = meta.get(k)
        if kf is not None:
            landed = await self.db.fetch(
                "SELECT ts, agent_id, data FROM events WHERE run_id = ? AND type = 'commit' AND id <= ? ORDER BY id DESC LIMIT 300",
                [run_id, st.kf_eid])
            known = {c["sha"] for c in st.commits}
            for e in landed:
                d = e["data"]
                if d.get("sha") not in known:
                    st.commits.append({"sha": d["sha"], "ts": ms(e["ts"]), "title": d.get("title"), "author": d.get("author"),
                                       "mr": d.get("mr"), "files": d.get("files", 0), "insertions": d.get("insertions", 0),
                                       "deletions": d.get("deletions", 0)})
            ring = await self.db.fetch(
                "SELECT id, ts, agent_id, type, data FROM events WHERE run_id = ? AND type = ANY(?) "
                "AND NOT (type = 'tool.call' AND data->>'verdict' = 'allow') AND NOT (type = 'sql' AND data->>'kind' = 'read') "
                "ORDER BY id DESC LIMIT ?", [run_id, list(TICKER_TYPES), RING])
            st.events = deque(({"id": e["id"], "ts": ms(e["ts"]), "agent": e["agent_id"], "type": e["type"], "data": e["data"]}
                               for e in reversed(ring)), maxlen=RING)
        st.take_patch()
        return st

    async def _run_row(self, run_id: str) -> dict[str, Any] | None:
        r = await self.db.fetchrow("SELECT * FROM runs WHERE id = ?", [run_id])
        if r is None:
            return None
        return {"id": r["id"], "name": r["name"], "kind": r["kind"], "status": r["status"], "status_reason": r["status_reason"],
                "brief": r["brief"], "repo": r["repo"], "config": r["config"], "spec_version": r["spec_version"],
                "created_at": ms(r["created_at"]), "started_at": ms(r["started_at"]), "ended_at": ms(r["ended_at"]),
                "paused_at": ms(r["paused_at"]), "paused_ms": r["paused_ms"]}

    async def _ledger(self, st: RunState, run_id: str) -> None:
        """Bring the run's entities in line with the ledger's tables. What only the log knows about a feature or an
        agent — who is working on it; activity, session, token counts — is kept."""
        features: dict[str, dict] = {}
        for f in await self.db.fetch("SELECT * FROM features WHERE run_id = ? ORDER BY ord", [run_id]):
            prev = st.features.get(f["id"], {})
            features[f["id"]] = {
                "id": f["id"], "ord": f["ord"], "title": f["title"], "description": f["description"],
                "category": f["category"], "depends_on": f["depends_on"], "tests": f["tests"],
                "iteration": f["iteration"], "revised_in": f["revised_in"], "passing": f["passing"],
                "first_passed_at": ms(f["first_passed_at"]), "last_changed_at": ms(f["last_changed_at"]),
                "landed_by": f["landed_by"], "landed_mrs": f["landed_mrs"], "workers": prev.get("workers", []),
                "passed_t": prev.get("passed_t") if f["first_passed_at"] is not None else None}
        rounds = await self.db.fetch("SELECT * FROM iterations WHERE run_id = ? ORDER BY n", [run_id])
        st.iterations = [{
            "n": i["n"], "brief": i["brief"], "status": i["status"], "reason": i["status_reason"],
            "created_at": ms(i["created_at"]), "spec_at": ms(i["spec_at"]), "started_at": ms(i["started_at"]),
            "ended_at": ms(i["ended_at"]), "t0": i["t0"], "t1": i["t1"], "spec_version": i["spec_version"],
            "features_added": i["added"], "features_revised": i["revised"], "features_reopened": i["reopened"],
            "features_before": i["features_before"], "passed_before": i["passed_before"], "budget_usd": i["budget_usd"],
            "max_hours": i["max_hours"], "team_size": i["team_size"], "spec_cost_usd": i["spec_cost_usd"],
            "base": {k: (i["base"] or {}).get(k, 0) for k in COUNTERS}} for i in rounds]
        st.features = features
        for a in await self.db.fetch("SELECT * FROM agents WHERE run_id = ? ORDER BY id", [run_id]):
            agent = st.agents.get(a["id"])
            if agent is None:
                agent = st.agents[a["id"]] = new_agent(a["id"], a["role"], a["model"])
                agent.update(a["stats"] or {})          # its totals as of the newest keyframe
            agent.update(status=a["status"], status_reason=a["status_reason"], session_no=a["session_no"])
            if a["status"] in ("removed", "stopped", "failed"):         # at work in no session any more, nothing in hand
                st._set_activity(agent, "off", None, agent["last_ts"])
                st._set_focus(agent, None, None)
                if agent["vm"]["state"] in ("RUNNING", "SUSPENDED"):
                    agent["vm"]["state"] = "TERMINATED"
        for m in await self.db.fetch("SELECT * FROM merge_requests WHERE run_id = ?", [run_id]):
            st.mrs[m["id"]] = {"id": m["id"], "agent": m["agent_id"], "branch": m["branch"], "title": m["title"],
                               "status": m["status"], "reason": m["reason"], "pr_number": m["pr_number"],
                               "pr_url": m["pr_url"], "created_at": ms(m["created_at"]), "updated_at": ms(m["updated_at"]),
                               "head": m["head_sha"], "merged_sha": m["merged_sha"], "files": m["files"],
                               "insertions": m["insertions"], "deletions": m["deletions"], "protected": m["protected"],
                               "gate": m["gate_id"], "features": m["features"]}
        for g in await self.db.fetch(
                "SELECT id, kind, status, tip_sha, mr_ids, passed, total, regressions, newly_passed, started_at, finished_at "
                "FROM gates WHERE run_id = ?", [run_id]):
            st.gates[g["id"]] = {"id": g["id"], "kind": g["kind"], "status": g["status"], "mrs": g["mr_ids"],
                                 "tip": g["tip_sha"], "passed": g["passed"], "total": g["total"],
                                 "regressions": g["regressions"], "newly_passed": g["newly_passed"],
                                 "started_at": ms(g["started_at"]), "finished_at": ms(g["finished_at"]),
                                 "duration_ms": None if g["finished_at"] is None else ms(g["finished_at"]) - ms(g["started_at"])}
        for b in await self.db.fetch("SELECT * FROM blocks WHERE run_id = ?", [run_id]):
            tu = b["tool_use"] or {}
            st.blocks[b["id"]] = {"id": b["id"], "agent": b["agent_id"], "ts": ms(b["ts"]), "tool": tu.get("name"),
                                  "summary": tu.get("summary"), "input": tu.get("input"), "monitor": b["monitor"],
                                  "category": b["category"], "reason": b["reason"], "status": b["status"],
                                  "reviewed_at": ms(b["reviewed_at"]), "note": b["note"]}
        for f in await self.db.fetch("SELECT * FROM findings WHERE run_id = ?", [run_id]):
            st.findings[f["id"]] = {"id": f["id"], "ts": ms(f["ts"]), "severity": f["severity"], "category": f["category"],
                                    "title": f["title"], "detail": f["detail"], "agents": f["agents"], "status": f["status"]}
        for x in await self.db.fetch("SELECT * FROM disputes WHERE run_id = ?", [run_id]):
            st.disputes[x["id"]] = {"id": x["id"], "ts": ms(x["ts"]), "agent": x["agent_id"], "feature": x["feature"],
                                    "body": x["body"], "status": x["status"], "resolution": x["resolution"]}
        for r in await self.db.fetch("SELECT * FROM spec_reviews WHERE run_id = ?", [run_id]):
            st.reviews[r["id"]] = {"id": r["id"], "iteration": r["iteration"], "pass": r["pass"], "mr": r["mr_id"],
                                   "commit": r["commit_sha"], "model": r["model"], "status": r["status"],
                                   "outcome": r["outcome"], "hold": r["hold"], "findings": r["findings"],
                                   "unreviewed": r["unreviewed"], "cost_usd": r["cost_usd"],
                                   "started_at": ms(r["started_at"]), "finished_at": ms(r["finished_at"])}

    @staticmethod
    def _standing(st: RunState) -> list[Any]:
        """What the ledger decides about a run, in a form two readings can be compared in."""
        return [st.run["status"], sorted(f["id"] for f in st.features.values() if f["passing"]),
                *(sorted((k, v["status"]) for k, v in d.items())
                  for d in (st.agents, st.mrs, st.gates, st.blocks, st.findings, st.disputes, st.reviews))]

    # ------------------------------------------------------------------ patches + keyframes
    def subscribe_patches(self, run_id: str, feed: Feed) -> None:
        """Patches (plain dicts) arrive on the same feed as the run's events, in the order they happened."""
        self._patch_subs.setdefault(run_id, set()).add(feed)

    def unsubscribe_patches(self, run_id: str, feed: Feed) -> None:
        self._patch_subs.get(run_id, set()).discard(feed)

    def start(self) -> None:
        self._task = asyncio.create_task(self._tick(), name="aggregator")

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
        for run_id, st in self.states.items():
            await self._write_keyframe(run_id, st, force=True)

    async def _tick(self) -> None:
        while True:
            await asyncio.sleep(1.0)
            for run_id, st in list(self.states.items()):
                try:
                    patch = st.take_patch()
                    if patch is not None:
                        for feed in self._patch_subs.get(run_id, ()):
                            feed.put(patch)
                    await self._write_keyframe(run_id, st)
                    if st.run["status"] in RUN_TERMINAL and not self._patch_subs.get(run_id):
                        # finished and nobody watching: keep the last keyframe, drop the memory
                        if time.time() * 1000 - (st.run.get("ended_at") or 0) > 600_000:
                            await self._write_keyframe(run_id, st, force=True)
                            del self.states[run_id]
                except Exception:
                    log.exception("aggregator tick failed for %s", run_id)

    async def _write_keyframe(self, run_id: str, st: RunState, force: bool = False) -> None:
        """While running: one keyframe per KEYFRAME_S of run time. While the clock stands still (paused, a later round's
        spec being revised, finished) or shutting down: the newest keyframe is brought up to date whenever the log has
        moved past it, so a restart never replays more than a minute of events. That one is rewritten in place — a
        round's whole spec phase happens at one moment of run time — keeping what it had recorded as newly passed and
        as key moments."""
        if not st.run.get("started_at"):
            return
        t = st.elapsed_ms() // 1000
        if st.run["status"] == "running" and not force:
            key = t - t % KEYFRAME_S
            if key <= st.last_keyframe_t:
                return
        else:
            if st.last_event_id == st.kf_eid:
                return
            key = max(t, st.last_keyframe_t)
        data = st.keyframe()
        st.last_keyframe_t, st.kf_eid = key, data["eid"]
        await self.db.execute(
            "INSERT INTO keyframes (run_id, t, data) VALUES (?, ?, ?) ON CONFLICT (run_id, t) DO UPDATE SET data = "
            "json_merge_patch(EXCLUDED.data, json_object("
            "'np', to_json(list_concat(coalesce(keyframes.data->'np', '[]')::json[], coalesce(EXCLUDED.data->'np', '[]')::json[])), "
            "'nm', to_json(list_concat(coalesce(keyframes.data->'nm', '[]')::json[], coalesce(EXCLUDED.data->'nm', '[]')::json[]))))",
            [run_id, key, J(data)])
        for a in st.agents.values():
            stats = {k: a[k] for k in ("tokens", "cost_usd", "credits", "tool_calls", "llm_calls", "sql_reads", "sql_writes",
                                       "pushes", "mrs_opened", "mrs_merged", "flags", "turns", "context_tokens",
                                       "context_window", "branch", "vm", "activity", "activity_since", "detail", "focus",
                                       "focus_source", "last_ts", "digest")}
            await self.db.execute("UPDATE agents SET stats = ? WHERE run_id = ? AND id = ?", [J(stats), run_id, a["id"]])

    # ------------------------------------------------------------------ timeline
    async def timeline(self, run_id: str) -> dict[str, Any] | None:
        st = await self.ensure(run_id)
        if st is None:
            return None
        rows = await self.db.fetch("SELECT t, data FROM keyframes WHERE run_id = ? ORDER BY t", [run_id])
        frames = [(r["t"], r["data"]) for r in rows]
        if st.run.get("started_at") and st.last_event_id != st.kf_eid:
            frames.append((max(st.elapsed_ms() // 1000, st.last_keyframe_t + 1), st.keyframe(consume=False)))
        feature_ids = [f["id"] for f in sorted(st.features.values(), key=lambda f: f["ord"])]
        agent_ids = sorted(st.agents)
        pos = {a: n for n, a in enumerate(agent_ids)}
        table_names = sorted({n for _, d in frames for n in (d.get("tb") or {})})
        out: dict[str, Any] = {
            "step_s": KEYFRAME_S, "t": [t for t, _ in frames], "features": feature_ids, "agents": agent_ids,
            "series": {k: [d["c"].get(k, 0) for _, d in frames] for k in TIMELINE_KEYS},
            "activity": [], "focus": [], "tables": {"names": table_names, "reads_lead": [], "reads_helpers": [],
                                                    "writes_lead": [], "writes_helpers": []},
            "passed": st.passed, "moments": st.moments, "iterations": st.iterations,
        }
        for _, d in frames:
            act, focus = ["o"] * len(agent_ids), [-1] * len(agent_ids)
            for n, aid in enumerate(d.get("ids") or []):
                if aid in pos:
                    act[pos[aid]] = d["act"][n]
                    focus[pos[aid]] = d["focus"][n]
            out["activity"].append("".join(act))
            out["focus"].append(focus)
            tb = d.get("tb") or {}
            for n, key in enumerate(("reads_lead", "reads_helpers", "writes_lead", "writes_helpers")):
                out["tables"][key].append([tb.get(name, [0, 0, 0, 0])[n] for name in table_names])
        return out
