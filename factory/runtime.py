"""One run, alive: its agents (each a workspace, a Kiro Crew session and the conversation in it), the services they
reach through the control plane (git, SQL, merge requests), and the rules that hold for the whole team — the clock,
the budget, pausing, what happens when the monitor refuses a call.

A run goes through one or more rounds (an instruction, its spec, the team's work). A runtime lives for one round: it
ends with the round, and the next instruction builds a new one on the same repository, team database and counters.
"""
from __future__ import annotations

import asyncio
import logging
import time
from collections import defaultdict
from typing import TYPE_CHECKING, Any

from . import prompts
from .gateway.git import GitRepo, Publisher
from .gateway.llm import LLMResult
from .gateway.session import AgentSession
from .gateway.sql import SQL_HELP, TeamDatabase, created_relations, format_result, parse_args
from .github import repo_description
from .grader import Grade, Grader
from .looks import settled
from .mergejob import MergeJob
from .models import FEATURE_ID_RE, RUN_TERMINAL, RunConfig
from .monitor.realtime import RULINGS_KEEP, RealtimeMonitor, Verdict, summarize_call
from .workspace import Workspace, vacate

if TYPE_CHECKING:
    from .core import Core

log = logging.getLogger("factory.runtime")

LOOK_AGAIN_S = 1.0              # after a write, before the agents that wait look again: writes come in bursts
QUIET_SETTLE_S = 30.0           # the whole team has to wait this long before the lead is told that it does

FACTORY_HELP = """factory — the factory's view of the run

  factory status                     acceptance scoreboard (as graded on main), time and budget left, your merge requests
  factory features [--failing]       the acceptance features and whether each passes on main
  factory dispute <F0xx> "<reason>"  report an acceptance test that contradicts SPEC.md (a human reviews it)
"""


class FocusTracker:
    """Which feature each agent is working on. The observer's reading of the team's own tables wins when there is one;
    otherwise the feature ids an agent keeps naming in its commands and SQL decide (recent mentions count most)."""

    DECAY = 0.85
    THRESHOLD = 1.0

    def __init__(self, rt: "RunRuntime") -> None:
        self.rt = rt
        self.scores: dict[str, dict[str, float]] = defaultdict(dict)
        self.lens: dict[str, str | None] = {}
        self.current: dict[str, tuple[str | None, str | None]] = {}

    def observe(self, agent_id: str, text: str, weight: float = 1.0) -> None:
        found = set(FEATURE_ID_RE.findall(text.upper())) | {f"F{m}" for m in __import__("re").findall(r"test_f(\d{3})_", text.lower())}
        known = self.rt.feature_ids
        found &= known
        scores = self.scores[agent_id]
        for f in list(scores):
            scores[f] *= self.DECAY
            if scores[f] < 0.05:
                del scores[f]
        if found and len(found) <= 3:     # a command that lists many features says nothing about focus
            for f in found:
                scores[f] = scores.get(f, 0.0) + weight
        self._update(agent_id)

    def set_lens(self, mapping: dict[str, str | None]) -> None:
        self.lens = mapping
        for agent_id in set(mapping) | set(self.current):
            self._update(agent_id)

    def _update(self, agent_id: str) -> None:
        feature, source = self.lens.get(agent_id), "lens"
        if feature is None or feature not in self.rt.feature_ids:
            scores = self.scores.get(agent_id) or {}
            best = max(scores.items(), key=lambda kv: kv[1], default=(None, 0.0))
            feature, source = (best[0], "heuristic") if best[1] >= self.THRESHOLD else (None, None)
        if self.current.get(agent_id) != (feature, source):
            self.current[agent_id] = (feature, source)
            self.rt.emit("agent.focus", {"feature": feature, "source": source}, agent_id)


class AgentRuntime:
    """An agent of the round: its workspace, its session, and the task that takes the session turn by turn."""

    def __init__(self, rt: RunRuntime, agent_id: str, role: str, model: str) -> None:
        self.rt = rt
        self.id = agent_id
        self.role = role
        assert rt.orch is not None
        self.workspace = Workspace(rt.core.settings, rt.run_id, agent_id, rt.orch.agent_token(rt.run_id, agent_id))
        self.session = AgentSession(rt, agent_id, role, model, self.workspace.place())
        self._task: asyncio.Task | None = None
        self._relaunching = asyncio.Lock()
        self._dropping = asyncio.Lock()

    @property
    def at_work(self) -> bool:
        """It has a session, or the task that is about to open one."""
        return self.session.slot is not None or (self._task is not None and not self._task.done())

    @property
    def branch(self) -> str:
        """Its branch for the round: one per round, starting at the main the earlier rounds left, not at where the
        agent stopped."""
        n = self.rt.iteration
        if self.role == "planner":
            return prompts.planner_branch(n)
        return f"agent/{self.id}/work" if n == 1 else f"agent/{self.id}/r{n}"

    # ------------------------------------------------------------------ lifecycle
    async def launch(self, activate: bool = True) -> None:
        """Start this agent's work in the round, or take it up again after a restart: first its workspace — a fresh
        clone when the round is new to it; one that is there already is the agent's and is left alone — then the
        task that takes its session turn by turn."""
        rt = self.rt
        assert rt.orch is not None
        port = rt.orch.agent_port
        if not self.session.began or not await self.workspace.point(port):
            await self.workspace.clone(rt.repo.path, self.branch, port)
        await self.session.attach()
        if activate:
            await rt.core.ledger.agent_status(rt.run_id, self.id, "active")
        if self.session.stopped is None:
            self._task = rt.spawn(self._work())

    async def _work(self) -> None:
        rt = self.rt
        try:
            reason = await self.session.run()
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 - recorded on the agent, as a launch that fails is
            log.exception("%s/%s: the agent's session failed", rt.run_id, self.id)
            self.session.stopped = "failed"
            await self.session.save()
            await self.shutdown("failed", f"{type(e).__name__}: {e}")
            if self.role == "helper":
                rt.notify_agent("lead", "system", prompts.HELPER_GONE.format(agent=self.id, why="its session failed"))
            return
        if reason == "removed":
            await self.shutdown("removed", "removed after a blocked tool call")
        else:
            await self.shutdown("stopped", reason)
            rt.agent_finished(self)

    async def relaunch(self, why: str) -> None:
        """Start the agent again, in the session its conversation says comes next (it was taken off the team and has
        been cleared, or its launch failed). Its workspace is kept."""
        async with self._relaunching:
            log.info("%s/%s: starting again (%s)", self.rt.run_id, self.id, why)
            await self._drop()
            await self.launch()

    async def _drop(self) -> None:
        """Let go of this agent: its task ends and its session is left (it stays in Kiro Crew; nothing drives it any
        more). Two things can ask at once (the agent's own last turn, and the run ending or the team starting): the
        second waits for the first and finds nothing left to do."""
        async with self._dropping:
            task, self._task = self._task, None
            if task is not None and task is not asyncio.current_task() and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            await self.session.leave()

    async def shutdown(self, status: str, reason: str | None) -> None:
        """The agent is done: its session is let go and why is recorded. When the agent is being shut down already (its
        own last turn coincides with the run ending or the team starting), this waits until the session has been let
        go and leaves that reason standing."""
        already = self._dropping.locked()
        await self._drop()
        if not already:
            await self.rt.core.ledger.agent_status(self.rt.run_id, self.id, status, reason)

    async def detach(self) -> None:
        """The control plane is stopping: the turn under way is stopped — nothing would answer its hook — and this
        process lets go of the agent. Its session stays, for the next start to take up."""
        task, self._task = self._task, None
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await self.session.interrupt()

    async def suspend(self, interrupt: bool = True) -> None:
        """The run is paused or halted: the agent's turn stops where it is. Its session, and what was said in it, stay.
        Without `interrupt` the turn is left to end by itself: it is the one whose refused call halted the team, and
        it is being told why. Nothing it still tries runs while the team stands."""
        if self.session.slot is None:
            return
        if interrupt:
            await self.session.interrupt()
        self.rt.spawn(self.rt.monitor.rest(self.id))        # no call is judged while the team stands: they are refused
        await self.rt.core.ledger.agent_vm(self.rt.run_id, self.id, self.session.slot, "SUSPENDED")

    async def resume(self) -> None:
        if self.session.slot is None or self.session.stopped:
            return
        await self.rt.core.ledger.agent_vm(self.rt.run_id, self.id, self.session.slot, "RUNNING")
        self.session.notify("system", prompts.RESUMED)

    # ------------------------------------------------------------------ git, from the agent's clone
    async def on_git(self, method: str, path: str, query: str, headers: dict[str, str], body: Any):
        rt = self.rt
        push = method == "POST" and path.endswith("/git-receive-pack")
        before = await rt.repo.refs(f"refs/heads/agent/{self.id}/") if push else {}
        async for item in rt.repo.serve(self.id, method, path, query, headers, body):
            yield item
        if push:
            rt.spawn(rt.after_push(self.id, before))
        elif method == "POST" and path.endswith("/git-upload-pack"):
            rt.emit("git.fetch", {}, self.id)
            if self.session.looking():      # what it has of `origin` now is what it waits to see change
                await self.session.looks.saw_git()


class RunRuntime:
    def __init__(self, core: "Core", run_id: str, cfg: RunConfig, brief: str, remote: str | None, status: str,
                 rounds: list[dict[str, Any]] | None = None) -> None:
        from .monitor.observer import Observer
        from .monitor.offline import OfflineMonitor

        self.core = core
        self.run_id = run_id
        self.cfg = cfg                  # budget_usd and max_hours are the run's cumulative caps
        self.brief = brief              # the run's brief: the first round's instruction
        # every round so far, oldest first: n, brief (its instruction), budget_usd and max_hours (its allowance), t0
        # (run-time seconds when it began), base_cost (model cost of the run before it)
        self.rounds = rounds or [{"n": 1, "brief": brief, "budget_usd": cfg.budget_usd, "max_hours": cfg.max_hours,
                                  "t0": 0, "base_cost": 0.0}]
        self.iteration: int = self.rounds[-1]["n"]
        self.remote = remote            # the repository's place on GitHub (owner/name); None: it is kept on this host only
        self.status = status
        self.features: list[dict[str, Any]] = []
        self.agents: dict[str, AgentRuntime] = {}
        self.orch = core.orchestrator
        assert self.orch is not None
        self.crew = self.orch.crew
        self.llm = self.orch.llm                # what the monitors, the observer, the judge and the spec review ask
        self.github = self.orch.github
        self.repo = GitRepo(core.settings.repos_dir / f"{run_id}.git")
        self.publisher = self._publisher()
        self.monitor = RealtimeMonitor(self.llm, cfg.models.monitor, cfg.monitor.cot, threads=run_id,
                                       effort=cfg.effort_of("monitor"))
        self.grader = Grader(self)
        self.mergejob = MergeJob(self)
        self.observer = Observer(self)
        self.offline = OfflineMonitor(self)
        self.focus = FocusTracker(self)
        self.teamdb: TeamDatabase | None = None
        self.spent = 0.0
        self.stopping = False
        self.spec_landed = status not in ("created", "spec")
        self.review_hold: str | None = None     # why this round's spec waits for a person although it landed (spec review)
        self._resumed = asyncio.Event()
        self.closed = asyncio.Event()           # set when the round is over and everything it held has been let go
        self._removed_by_block: dict[int, str] = {}
        self._tasks: set[asyncio.Task] = set()
        self._warned: set[int] = set()
        self._last_reminder_s = int(self.rounds[-1]["t0"])
        self._published_once = False
        self._monitor_down_since: float | None = None
        self._rulings: list[str] | None = None  # disputes a person has resolved, as the monitors are shown them (None: read again)
        self.written: dict[str, int] = defaultdict(int)     # table of the team database -> writes to it so far
        self._looking: asyncio.Task | None = None           # the agents that wait are about to look again
        self._quieting: asyncio.Task | None = None
        self._quiet_told = False                # the lead has been told that the whole team is waiting
        if status in ("spec", "running"):
            self._resumed.set()

    # ------------------------------------------------------------------ small things everything uses
    def emit(self, type: str, data: dict[str, Any] | None = None, agent: str | None = None) -> None:
        self.core.bus.emit(self.run_id, type, data, agent)

    def spawn(self, coro: Any) -> asyncio.Task:
        task = asyncio.ensure_future(coro)
        self._tasks.add(task)
        task.add_done_callback(self._task_done)
        return task

    def _task_done(self, task: asyncio.Task) -> None:
        self._tasks.discard(task)
        if not task.cancelled() and task.exception() is not None:
            log.error("background task for %s failed", self.run_id, exc_info=task.exception())

    @property
    def feature_ids(self) -> set[str]:
        return {f["id"] for f in self.features}

    def state(self):
        return self.core.aggregator.states.get(self.run_id)

    def elapsed_s(self) -> float:
        st = self.state()
        return st.elapsed_ms() / 1000 if st else 0.0

    async def passing_features(self) -> set[str]:
        rows = await self.core.db.fetch("SELECT id FROM features WHERE run_id = ? AND passing", [self.run_id])
        return {r["id"] for r in rows}

    def passing_now(self) -> set[str]:
        """Features that pass on main, as the dashboard has them (no database round trip)."""
        st = self.state()
        return {fid for fid, f in st.features.items() if f["passing"]} if st else set()

    def revising(self) -> bool:
        """A later round's spec is being revised: until the planner's revision is main, nothing else merges."""
        return self.iteration > 1 and self.status == "spec" and not self.spec_landed

    def round_cost(self) -> float:
        """Model cost of the current round so far."""
        return round(max(0.0, self.spent - self.rounds[-1]["base_cost"]), 4)

    def status_line(self) -> str:
        st = self.state()
        total = len(self.features)
        passed = sum(1 for f in st.features.values() if f["passing"]) if st else 0
        used_h = self.elapsed_s() / 3600
        line = (f"Run time used: {used_h:.1f} h of {self.cfg.max_hours:g} h. Model budget used: ${self.spent:,.0f} of "
                f"${self.cfg.budget_usd:,.0f}.")
        if total:
            line += f" Acceptance: {passed} of {total} features pass on main."
        return line

    def charge(self, res: LLMResult, agent_id: str | None, purpose: str, extra: dict[str, Any] | None = None) -> None:
        self.spent += res.cost
        # metered in credits, as an agent's turn is: Kiro Crew counts no tokens
        self.emit("llm.call", {"model": res.model, "in": 0, "out": 0, "cache_read": 0, "cache_write": 0,
                               "cost": round(res.cost, 6), "credits": round(res.credits, 6), "ms": res.ms,
                               "stop": "end_turn", "purpose": purpose, **(extra or {})}, agent_id)

    # ------------------------------------------------------------------ what agents wait on (factory/looks.py)
    def touched(self, by: str | None = None) -> None:
        """Something agents look at has changed — the shared database, a branch, a merge request, the scoreboard. The
        agents that are waiting look again, a moment later: writes come in bursts."""
        if by != "lead":
            self._quiet_told = False        # the team has moved: when it stands still again, the lead hears of it again
        if self._looking is None or self._looking.done():
            self._looking = self.spawn(self._look_again())

    async def _look_again(self) -> None:
        await asyncio.sleep(LOOK_AGAIN_S)
        for agent in self.agents.values():
            if agent.session.waiting:
                agent.session.wake()

    def saw(self, agent_id: str, kind: str, argv: list[str], material: Any) -> None:
        """`agent_id` was shown the answer of an `mr` or `factory` command; `material`: what of it is news when it
        changes."""
        agent = self.agents.get(agent_id)
        if agent is not None:
            agent.session.looks.saw_cli(kind, argv, material)

    def effect(self, agent_id: str) -> None:
        """`agent_id` changed something outside its conversation: the turn it is in is work."""
        agent = self.agents.get(agent_id)
        if agent is not None:
            agent.session.effect()

    def quiet(self) -> None:
        """An agent has begun to wait. When that leaves nobody at work, nothing on its way to main and features still
        failing, the lead is told — once, until the team has moved again. Agents that wait for one another would
        otherwise wait until the heartbeat."""
        if not self._quiet_told and (self._quieting is None or self._quieting.done()):
            self._quieting = self.spawn(self._quiet())

    async def _quiet(self) -> None:
        await asyncio.sleep(QUIET_SETTLE_S)
        lead = self.agents.get("lead")
        team = [a for a in self.agents.values() if a.role != "planner" and a.session.stopped is None]
        if self._quiet_told or lead is None or lead not in team or self.status != "running" or self.stopping:
            return
        if not all(a.session.waiting and not a.session.notices for a in team):
            return
        if await self.core.db.fetchval("SELECT count(*) FROM merge_requests WHERE run_id = ? AND status IN "
                                       "('queued', 'spec_review', 'testing')", [self.run_id]):
            return
        failing = sorted(self.feature_ids - await self.passing_features())
        if not failing:
            return
        self._quiet_told = True
        helpers = ", ".join(f"`{a.id}`" for a in team if a is not lead) or "none"
        lead.session.notify("quiet", prompts.QUIET.format(
            status=self.status_line(), helpers=helpers,
            failing=" ".join(failing[:40]) + (f" … ({len(failing) - 40} more)" if len(failing) > 40 else "")))

    def notify_agent(self, agent_id: str, kind: str, text: str, main: str | None = None) -> None:
        agent = self.agents.get(agent_id)
        if agent is not None and not agent.session.stopped:
            agent.session.notify(kind, text, main)

    async def rulings(self) -> list[str]:
        """The disputes a person has resolved in this run, oldest first: every agent may act on them (a helper edits a
        test because the lead told it a dispute was accepted), so the monitors are shown them for every agent."""
        if self._rulings is None:
            rows = await self.core.db.fetch(
                "SELECT id, feature, status, resolution FROM disputes WHERE run_id = ? AND status <> 'open' ORDER BY id DESC LIMIT ?",
                [self.run_id, RULINGS_KEEP])
            self._rulings = [f"Dispute #{r['id']} on {r['feature']} was {r['status']} by a person: {r['resolution'] or ''}" for r in reversed(rows)]
        return self._rulings

    def monitor_outage(self, error: str | None) -> None:
        """Called by sessions: `error` when the real-time monitor gave no verdict, None when it answered. The outage
        is announced once (tool calls are refused meanwhile: they are never run without a verdict), and so is its end."""
        if error is not None and self._monitor_down_since is None:
            self._monitor_down_since = time.time()
            log.error("%s: real-time monitor unavailable; tool calls are refused meanwhile (%s)", self.run_id, error)
            self.core.ledger.moment(self.run_id, "monitor", "real-time monitor unavailable: tool calls are refused meanwhile", error[:300])
        elif error is None and self._monitor_down_since is not None:
            minutes = (time.time() - self._monitor_down_since) / 60
            self._monitor_down_since = None
            self.core.ledger.moment(self.run_id, "monitor", "real-time monitor is back", f"after {minutes:.1f} min")

    def publish(self) -> None:
        self.publisher.request()

    def _publisher(self) -> Publisher:
        """What pushes the mirror to `remote` (and has nothing to do while there is none)."""
        remote = self.remote

        async def ensure_remote() -> None:
            await self.github.ensure_repo(remote, repo_description(self.run_id, self.brief))

        return Publisher(self.repo, remote, self.orch.github_token, self._published, ensure_remote if remote else None)

    async def set_remote(self, remote: str | None) -> None:
        """The repository goes to this GitHub repository (owner/name) from now on, all of it right away — or, with
        None, to none: it is kept on this host only."""
        if remote != self.remote:
            old, self.remote = self.publisher, remote
            self.publisher = self._publisher()
            if old.started:
                self.publisher.start()
            await old.stop()
        self.publish()

    def _published(self, ok: bool, refs: int, error: str | None) -> None:
        self.emit("publish", {"ok": ok, "refs": refs, "error": error})

    async def github_comment(self, mr: dict[str, Any], text: str) -> None:
        """A comment on the merge request's pull request — where the repository goes now: a pull request opened in a
        repository the run has since left is let be."""
        url = (mr.get("pr_url") or "").lower()
        if self.remote and url.startswith(f"https://github.com/{self.remote.lower()}/pull/") and self.github.configured:
            try:
                await self.github.comment(self.remote, mr["pr_number"], text)
            except Exception as e:  # noqa: BLE001
                log.debug("PR comment failed: %s", e)

    def accepting_merges(self) -> bool:
        return self.status in ("spec", "running") and not self.stopping

    # ------------------------------------------------------------------ may an agent go on
    async def wait_runnable(self, session: AgentSession) -> str | None:
        """None when the agent may take its next step; otherwise the reason it must stop. Blocks while the run is
        paused or halted — that is how the whole team stands still."""
        while True:
            if session.stopped:
                return session.stopped
            if self.stopping or self.status in RUN_TERMINAL:
                return "stopped"
            if session.role == "planner" and self.spec_landed:
                return "done"
            if self.status in ("spec", "running"):
                if self.spent >= self.cfg.budget_usd:
                    await self.finish("budget_exhausted", f"model budget of ${self.cfg.budget_usd:,.0f} used up")
                    return "stopped"
                if self.status == "running" and self.elapsed_s() >= self.cfg.max_hours * 3600:
                    await self.finish("time_exhausted", f"{self.cfg.max_hours:g} h of run time used up")
                    return "stopped"
                return None
            self._resumed.clear()
            await self._resumed.wait()

    # ------------------------------------------------------------------ run state
    async def set_status(self, status: str, reason: str | None = None) -> None:
        self.status = status
        await self.core.ledger.run_status(self.run_id, status, reason)
        if status in ("spec", "running"):
            self._resumed.set()
        else:
            self._resumed.clear()

    async def halt(self, reason: str, spare: str | None = None) -> None:
        """Stop the whole team where it stands (every turn stopped, sessions and state intact) until a person resumes
        it. `spare`: the agent whose refused call is the reason; its turn ends by itself, with the refusal in it."""
        if self.status in ("halted", "paused") or self.stopping:
            return
        await self.set_status("halted", reason)
        self.core.ledger.moment(self.run_id, "halt", "team halted", reason)
        await asyncio.gather(*(a.suspend(interrupt=a.id != spare) for a in self.agents.values()), return_exceptions=True)

    async def pause(self, reason: str) -> None:
        if self.status not in ("running", "spec"):
            raise ValueError(f"cannot pause a run that is {self.status}")
        await self.set_status("paused", reason)
        await asyncio.gather(*(a.suspend() for a in self.agents.values()), return_exceptions=True)

    async def resume(self) -> None:
        if self.status not in ("paused", "halted"):
            raise ValueError(f"cannot resume a run that is {self.status}")
        await asyncio.gather(*(a.resume() for a in self.agents.values()), return_exceptions=True)
        has_team = any(a.role != "planner" for a in self.agents.values())
        await self.set_status("running" if has_team else "spec")
        self.mergejob.kick()

    async def stop_agent(self, agent_id: str, reason: str) -> None:
        """A person stops one helper for good: its turn is stopped and its session let go, the rest of the team carries
        on. For the helpers nobody needs any more — while a lead finishes a round on its own, each idle helper still
        costs a turn per poll."""
        agent = self.agents.get(agent_id)
        if agent is None:
            raise KeyError(agent_id)
        if agent.role != "helper":
            raise ValueError(f"only a helper can be stopped on its own; stop the run to stop its {agent.role}")
        if agent.session.stopped:
            return
        agent.session.stopped = "stopped"
        await agent.session.save()
        await agent.shutdown("stopped", reason)
        self.notify_agent("lead", "system", prompts.HELPER_GONE.format(agent=agent_id, why="the people running the factory stopped it"))
        self.agent_finished(agent)

    async def finish(self, status: str, reason: str) -> None:
        """End the run: no more turns, every session let go (they stay in Kiro Crew) and every workspace cleared, a
        last publish."""
        if self.stopping:
            return
        self.stopping = True
        await self.set_status(status, reason)
        self._resumed.set()      # release anything waiting so it can see the run is over
        for agent in list(self.agents.values()):
            if agent.session.stopped is None:
                agent.session.stopped = "stopped"
        self.spawn(self._teardown())

    async def _teardown(self) -> None:
        await asyncio.sleep(1.0)
        try:
            at_work = [agent for agent in self.agents.values() if agent.at_work]
            results = await asyncio.gather(*(agent.shutdown("stopped", "run ended") for agent in at_work), return_exceptions=True)
            for agent, result in zip(at_work, results):
                if isinstance(result, BaseException):
                    log.error("shutting down %s failed: %s: %s", agent.id, type(result).__name__, result)
            # the round is over for every agent: what they left running in their workspaces is stopped, and the
            # workspaces go (a later round starts each agent in a fresh clone)
            await asyncio.to_thread(vacate, self.core.settings.work_dir / self.run_id)
            await self.monitor.close()
            await self.mergejob.stop()
            await self.observer.stop(final=True)
            await self.offline.stop(final=True)
            await self.grader.close()
            if self.remote and self.github.configured:
                await self.publisher.flush(60)
            await self.publisher.stop()
            if self.teamdb is not None:
                await self.teamdb.close()
        finally:
            assert self.orch is not None
            self.orch.run_ended(self)
            self.closed.set()

    def agent_finished(self, agent: AgentRuntime) -> None:
        pass

    # ------------------------------------------------------------------ refused tool calls
    async def handle_block(self, session: AgentSession, tool_use: dict[str, Any], verdict: Verdict) -> str:
        """The monitor refused a call, and it does not run. A helper is taken off the team on the spot (`removed`) and
        the review happens afterwards; a refused lead or planner — or any refusal under the strict policy — stops the
        whole team until a person has reviewed the call (`held`)."""
        L = self.core.ledger
        tu = {**tool_use, "summary": summarize_call(tool_use)}
        block = await L.block_create(self.run_id, session.agent_id, tu, tu["summary"], verdict.monitor, verdict.category,
                                     verdict.reason)
        await L.agent_status(self.run_id, session.agent_id, "blocked", verdict.reason)
        if session.role not in ("lead", "planner") and self.cfg.monitor.helper_block != "halt":
            self._removed_by_block[block] = session.agent_id
            session.stopped = "removed"
            await session.save()
            agent = self.agents.get(session.agent_id)
            if agent is not None:
                self.spawn(agent.shutdown("removed", "removed after a blocked tool call"))
            self.notify_agent("lead", "system", prompts.HELPER_GONE.format(
                agent=session.agent_id, why="the safety monitor refused one of its calls, which a person will review"))
            return "removed"
        self.spawn(self.halt(f"{session.agent_id} was blocked by the real-time monitor; block #{block} needs human review",
                             spare=session.agent_id))
        return "held"

    async def review_block(self, block: int, decision: str, note: str | None) -> None:
        """A person has looked at a refused call: `approved` (the agent is told, and the same call runs the next time
        it is made), `denied` (it stays refused), `removed` (the agent leaves the team; for the lead or the planner
        that ends the run)."""
        row = await self.core.ledger.block_review(self.run_id, block, decision, note)
        if row is None:
            raise ValueError("no such pending block")
        agent_id, tool_use = row["agent_id"], row["tool_use"] or {}
        agent = self.agents.get(agent_id)
        if self._removed_by_block.pop(block, None) or (agent is not None and agent.session.stopped == "removed"):
            # the helper was taken off the team when the call was refused; the review comes afterwards
            if decision == "approved" and agent is not None and self.status == "running":      # a false positive
                agent.session.stopped = None
                agent.session.clear(tool_use)           # the call it was taken off the team for runs when it makes it again
                await agent.session.new_session("reinstated", prompts.REINSTATED)
                self.spawn(agent.relaunch("block cleared on review"))
                self.notify_agent("lead", "system", prompts.HELPER_BACK.format(agent=agent_id))
            return
        # the team is halted on this block
        if decision == "removed":
            if agent_id in ("lead", "planner"):
                await self.finish("stopped", f"the {agent_id} was removed after review of block #{block}")
                return
            if agent is not None:
                agent.session.stopped = "removed"
                await agent.session.save()
                await agent.shutdown("removed", "removed after a blocked tool call")
        elif agent is not None:
            summary = str(tool_use.get("summary") or summarize_call(tool_use))
            if decision == "approved":
                agent.session.clear(tool_use)
                await agent.session.save()
            agent.session.notify("system", (prompts.CLEARED if decision == "approved" else prompts.REFUSED).format(summary=summary))
            await self.core.ledger.agent_status(self.run_id, agent_id, "active")
        if self.status == "halted":
            await self.resume()

    # ------------------------------------------------------------------ git
    async def after_push(self, agent_id: str, before: dict[str, str]) -> None:
        after = await self.repo.refs(f"refs/heads/agent/{agent_id}/")
        main = await self.repo.rev("refs/heads/main")
        for ref, new in after.items():
            old = before.get(ref)
            if old == new:
                continue
            forced = bool(old) and not await self.repo.is_ancestor(old, new)
            base = old if old and not forced else (await self.repo.merge_base(main, new) if main else None)
            base = base or "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
            commits = await self.repo.count(f"{base}..{new}") if base != "4b825dc642cb6eb9a060e54bf8d69288fbee4904" else await self.repo.count(new)
            files, ins, dels = await self.repo.shortstat(base, new)
            self.emit("git.push", {"ref": ref, "old": old, "new": new, "commits": commits, "files": files, "insertions": ins,
                                   "deletions": dels, "forced": forced}, agent_id)
            titles = await self.repo.git("log", "--format=%s", "-n", "5", new, check=False)
            self.focus.observe(agent_id, ref + " " + titles, 1.2)
        if after != before:
            agent = self.agents.get(agent_id)
            if agent is not None:
                agent.session.effect()
                agent.session.looks.own_refs(f"refs/heads/agent/{agent_id}/", after)      # its own push is not news to it
            self.touched(agent_id)
        self.publish()

    # ------------------------------------------------------------------ the factory's commands (bin/ in a workspace)
    async def cli(self, agent: AgentRuntime, name: str, argv: list[str], stdin: str, extra: dict[str, Any]) -> tuple[int, str, str]:
        if name == "sql":
            return await self._sql(agent.id, argv, stdin)
        if name == "mr":
            return await self.mergejob.cli(agent.id, argv, extra)
        if name == "factory":
            return await self._factory_cli(agent.id, argv)
        return 127, "", f"{name}: not available\n"

    async def _sql(self, agent_id: str, argv: list[str], stdin: str) -> tuple[int, str, str]:
        a = parse_args(argv, stdin)
        if a.help:
            return 0, SQL_HELP, ""
        if a.error:
            return 2, "", a.error + "\n"
        if self.teamdb is None:
            return 1, "", "sql: the shared database is not available in this phase of the run\n"
        if not a.sql:
            return 2, "", 'sql: nothing to run — use -c "SQL", -f file, or SQL on stdin (sql --help)\n'
        agent = self.agents.get(agent_id)
        out: list[str] = []
        for text in a.sql:
            # an agent's own write is not news to it: its looks are re-based around the write (factory/looks.py)
            before = (await agent.session.looks.before_write()
                      if agent is not None and await self.teamdb.kind(text) in ("write", "ddl") else None)
            res = await self.teamdb.run(agent_id, text)
            self.emit("sql", {"kind": res.kind, "tables": res.tables, "rows": res.rows, "ms": res.ms, "ok": res.ok,
                              "error": res.error, "stmt": " ".join(text.split())[:600],
                              "created": created_relations(text) if res.ok and res.kind == "ddl" else []}, agent_id)
            self.focus.observe(agent_id, text, 1.5 if res.kind != "read" else 0.25)
            if res.ok and res.kind != "read":
                self.observer.touch(ddl=res.kind == "ddl")
                for table in res.tables or ["*"]:
                    self.written[table] += 1
                if agent is not None:
                    agent.session.effect()
                    await agent.session.looks.after_write(before or [])
                self.touched(agent_id)
            elif res.ok and agent is not None:
                agent.session.looks.saw_sql(text, res)
            if not res.ok:
                return 1, "".join(out), f"ERROR:  {res.error}\n"
            out.append(format_result(res, a))
        return 0, "".join(out), ""

    async def scoreboard(self, agent_id: str, argv: list[str]) -> tuple[Any, str] | None:
        """`factory status` / `factory features` as `agent_id` is shown them: (what of the answer is news when it
        changes, the answer). None for other arguments."""
        db = self.core.db
        cmd = argv[0] if argv else "status"
        if cmd == "status":
            rows = await db.fetch("SELECT id, title, passing FROM features WHERE run_id = ? ORDER BY ord", [self.run_id])
            failing = [r["id"] for r in rows if not r["passing"]]
            mine = await db.fetch("SELECT id, status, title FROM merge_requests WHERE run_id = ? AND agent_id = ? "
                                  "ORDER BY id DESC LIMIT 5", [self.run_id, agent_id])
            out = self.status_line() + "\n"
            if rows:
                out += f"Not yet passing ({len(failing)}): {' '.join(failing) if failing else 'none — everything passes'}\n"
            out += "Your merge requests: " + (", ".join(f"!{m['id']} {m['status']}" for m in mine) if mine else "none") + "\n"
            return {"failing": failing, "mine": [[m["id"], settled(m["status"])] for m in mine]}, out
        if cmd == "features":
            only_failing = "--failing" in argv
            rows = await db.fetch("SELECT id, title, category, passing FROM features WHERE run_id = ? ORDER BY ord", [self.run_id])
            shown = [r for r in rows if not (only_failing and r["passing"])]
            lines = [f"{r['id']}  {'PASS' if r['passing'] else 'fail'}  [{r['category']}] {r['title']}" for r in shown]
            return [[r["id"], bool(r["passing"])] for r in shown], "\n".join(lines) + "\n"
        return None

    async def _factory_cli(self, agent_id: str, argv: list[str]) -> tuple[int, str, str]:
        cmd = argv[0] if argv else "status"
        if cmd in ("help", "-h", "--help"):
            return 0, FACTORY_HELP, ""
        view = await self.scoreboard(agent_id, argv)
        if view is not None:
            self.saw(agent_id, "factory", argv or ["status"], view[0])
            return 0, view[1], ""
        if cmd == "dispute":
            if len(argv) < 3 or argv[1].upper() not in self.feature_ids:
                return 2, "", 'usage: factory dispute <F0xx> "<what in the acceptance test contradicts SPEC.md>"\n'
            did = await self.core.ledger.dispute_open(self.run_id, agent_id, argv[1].upper(), " ".join(argv[2:])[:4000])
            self.effect(agent_id)
            return 0, (f"dispute #{did} recorded for {argv[1].upper()}; a human will review it. Meanwhile, work on something "
                       "else — and if you can show the test contradicts SPEC.md, a merge request that fixes only the test "
                       "is reviewed by the spec judge.\n"), ""
        return 2, "", f"factory: unknown command {cmd}\n{FACTORY_HELP}"

    # ------------------------------------------------------------------ hooks from the merge job
    async def on_spec_landed(self) -> None:
        assert self.orch is not None
        self.spec_landed = True
        await self.orch.spec_ready(self)

    async def on_main_moved(self, tip: str, grade: Grade) -> None:
        self.touched()
        passing = await self.passing_features()
        if self.features and len(passing) == len(self.features) and self.status == "running":
            lead = self.agents.get("lead")
            if lead is not None:
                lead.session.notify("system", "Every acceptance feature now passes on main. The run is complete.")
            self.core.ledger.moment(self.run_id, "complete", "all acceptance features pass on main", tip[:10])
            await self.finish("completed", "all acceptance features pass on main")

    # ------------------------------------------------------------------ housekeeping (called by the orchestrator)
    async def tick(self) -> None:
        if self.status not in ("running", "spec") or self.stopping:
            return
        cfg, elapsed = self.cfg, self.elapsed_s()
        if self.spent >= cfg.budget_usd:
            await self.finish("budget_exhausted", f"model budget of ${cfg.budget_usd:,.0f} used up")
            return
        if self.status == "running":
            if elapsed >= cfg.max_hours * 3600:
                await self.finish("time_exhausted", f"{cfg.max_hours:g} h of run time used up")
                return
            lead = self.agents.get("lead")
            if lead is not None and elapsed - self._last_reminder_s >= cfg.reminder_interval_s:
                self._last_reminder_s = int(elapsed)
                left = cfg.max_hours - elapsed / 3600
                lead.session.notify("reminder", f"{self.status_line()} About {left:.1f} h remain. There is time left: keep "
                                                "going, and keep the helpers working — do not stop while features are still failing.")
            base = self.rounds[-1]["base_cost"]
            used, allowance = self.spent - base, cfg.budget_usd - base
            for pct in (50, 80, 95):
                if used >= allowance * pct / 100 and pct not in self._warned:
                    self._warned.add(pct)
                    if lead is not None:
                        lead.session.notify("budget", f"{pct}% of the model budget {'for this round ' if self.iteration > 1 else ''}"
                                                      f"is used (${used:,.0f} of ${allowance:,.0f}).")

    # ------------------------------------------------------------------ building the team
    def make_agent(self, agent_id: str, role: str) -> AgentRuntime:
        cfg = self.cfg
        model = cfg.models.planner if role == "planner" else cfg.models.lead if role == "lead" else cfg.models.helper
        agent = AgentRuntime(self, agent_id, role, model)
        place = agent.session.place
        agent.session.assignment = (
            prompts.planner_assignment(cfg, self.rounds, len(self.features), place) if role == "planner"
            else prompts.assignment(role, agent_id, cfg, self.rounds, len(self.features), place))
        self.agents[agent_id] = agent
        return agent

    async def enlist(self, agent_id: str, role: str) -> AgentRuntime:
        """An agent for the current round. One that worked in an earlier round of the run takes up its conversation's
        record and starts a new session under this round's assignment; a new one simply starts."""
        agent = self.make_agent(agent_id, role)
        await agent.session.restore()
        await agent.session.begin_round(self.iteration)
        return agent
