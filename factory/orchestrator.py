"""Runs, from a one-line brief to a finished product.

  created -> spec               a planner agent (in a session, like everyone) turns the brief into SPEC.md, an
                                acceptance checklist and black-box tests; the factory validates them
  -> awaiting_approval          (skipped when auto_approve_spec) a person reads the spec and approves it
  -> provisioning -> running    one lead + N helpers, each in a Kiro Crew session and a workspace of its own; the
                                merge job, the grader and the monitors run beside them
  -> completed | time_exhausted | budget_exhausted | stopped | failed
  paused / halted               every turn stopped, sessions kept: by the operator, or because a refused call needs review

A run that has ended can be sent another instruction (`iterate`): that is its next round. The run goes back to `spec` —
the planner revises the spec on top of the main the earlier rounds left — and through the same phases again, with the
same repository, team database and counters.

The control plane can restart at any point: runs that were active are picked up again — conversations from the
database, sessions by their keys when the gateway still has them, by new ones when it does not.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import logging
import re
import secrets as pysecrets
import time
from typing import TYPE_CHECKING, Any

from fastapi import HTTPException

from .aggregator import COUNTERS
from .config import secrets
from .events import Event
from .gateway.git import GitRepo, Publisher
from .gateway.llm import CrewLLM
from .gateway.sql import TeamDatabase
from .github import GitHub, repo_description
from .history import History
from .kirocrew.gateway import WORKER_AGENT, CrewError, CrewGateway, boundary
from .models import ACCEPTANCE_DIR, MATERIALS_DIR, MAX_TEAM, RUN_ACTIVE, RUN_TERMINAL, Instruction, RunConfig, crew_model
from .prompts import planner_branch
from .runtime import AgentRuntime, RunRuntime
from .workspace import host_facts, vacate

if TYPE_CHECKING:
    from .core import Core

log = logging.getLogger("factory.orchestrator")

TICK_S = 10.0


def slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return slug[:28] or "run"


class Orchestrator(History):
    def __init__(self, core: "Core", llm: Any = None, crew: Any = None) -> None:
        super().__init__(core)
        s = core.settings
        self.crew = crew or CrewGateway(s.crew_origin, s.crew_app)      # tests pass a scripted gateway
        # What the control plane asks a model itself — the monitors, the observer, the spec judge, the spec review —
        # is asked in Kiro Crew (factory/gateway/llm.py). Tests pass a scripted model.
        self.llm = llm or CrewLLM(self.crew, s.credit_usd)
        self.github = GitHub(self.github_token)
        self.runs: dict[str, RunRuntime] = {}
        self.sessions: dict[str, Any] = {}          # Kiro Crew session key -> the agent's conversation (for its hook)
        self.agent_port = s.port                    # where agents reach this control plane on the loopback interface
        self._agent_key = b""                       # what the agents' tokens and the hook key are derived from
        self._models: tuple[float, list[str]] | None = None     # the gateway's model names, read every 5 min
        self._readers: tuple[float, dict[str, Any]] | None = None   # whether questions can be asked, and how: read every 30 s
        self._tasks: set[asyncio.Task] = set()
        self._ticker: asyncio.Task | None = None
        self._iterating: set[str] = set()          # runs whose next round is being set up right now
        self._repo_change = asyncio.Lock()         # one change of where a repository is kept at a time
        core.bus.add_listener(self._on_event)

    def _on_event(self, ev: Event) -> None:
        """A merge request or the scoreboard has changed: agents of that run that wait may have looked at it."""
        if ev.type in ("mr.opened", "mr.status", "feature.status"):
            rt = self.runs.get(ev.run_id)
            if rt is not None:
                rt.touched(ev.agent if ev.type == "mr.opened" else None)

    def github_token(self) -> str | None:
        return secrets().param(self.core.settings.github_token_param)

    def _spawn(self, coro: Any) -> None:
        task = asyncio.ensure_future(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def agent_token(self, run_id: str, agent_id: str) -> str:
        """What an agent's commands and its clone show to say who they are (factory/workspace.py)."""
        return hmac.new(self._agent_key, f"{run_id}/{agent_id}".encode(), hashlib.sha256).hexdigest()[:32]

    @property
    def hook_key(self) -> str:
        return hmac.new(self._agent_key, b"hook", hashlib.sha256).hexdigest()[:32]

    async def models(self) -> list[str]:
        """Model names the gateway offers for agents. Raises CrewError when it cannot be asked."""
        if self._models is None or time.monotonic() - self._models[0] > 300:
            self._models = (time.monotonic(), await self.crew.models())
        return self._models[1]

    async def readers(self) -> dict[str, Any]:
        """Whether the control plane can ask its questions in Kiro Crew, and how (CrewGateway.readers)."""
        if self._readers is None or time.monotonic() - self._readers[0] > 30:
            state = await self.crew.readers()
            self._readers = (time.monotonic(), state)
            if state["problem"] is None and isinstance(self.llm, CrewLLM):
                self.llm.threads = state["threads"]         # known before a verdict is asked for, not found out by one
        return self._readers[1]

    async def readers_problem(self) -> str | None:
        """Why the control plane cannot ask its questions in Kiro Crew, if it cannot."""
        return (await self.readers())["problem"]

    def _clear_workspaces(self) -> None:
        """Workspaces of runs that are not at work here — a run that was ended while no control plane was there to
        clear up after it — are cleared now, before anything new can be started."""
        root = self.core.settings.work_dir
        if root.is_dir():
            for path in root.iterdir():
                if path.is_dir() and path.name not in self.runs:
                    vacate(path)

    # ------------------------------------------------------------------ process lifecycle
    async def start(self) -> None:
        key = await self.core.db.kv_get("agent:key")
        if not key:
            key = pysecrets.token_hex(32)
            await self.core.db.kv_set("agent:key", key)
        self._agent_key = str(key).encode()
        await self.readers()
        await asyncio.to_thread(host_facts)      # what the machine has, for the assignments: read once, off the loop
        rows = await self.core.db.fetch(
            "SELECT id, brief, repo, config, status FROM runs WHERE kind = 'real' AND status = ANY(?) ORDER BY created_at",
            [list(RUN_ACTIVE)])
        for r in rows:
            try:
                await self._recover(r)
            except Exception:  # noqa: BLE001
                log.exception("could not recover run %s", r["id"])
        await asyncio.to_thread(self._clear_workspaces)
        self._ticker = asyncio.create_task(self._tick(), name="orchestrator-tick")

    async def stop(self) -> None:
        """Control-plane shutdown: the agents' turns are stopped — nothing would answer their hooks — and their
        sessions are left as they are, for the next start to take up. That, and what is known so far being written
        down, comes first: whoever stops this process may not wait for the rest (Kiro Crew gives an app's backend
        five seconds; a control plane that is killed is picked up from where it stood all the same)."""
        if self._ticker is not None:
            self._ticker.cancel()
        await asyncio.gather(*(agent.detach() for rt in self.runs.values() for agent in rt.agents.values()),
                             return_exceptions=True)
        await self.core.bus.flush()
        # the monitor's sessions about those agents; ones this does not get to go when Kiro Crew has seen them idle
        # for long enough
        await asyncio.gather(*(rt.monitor.close() for rt in self.runs.values()), return_exceptions=True)
        for rt in list(self.runs.values()):
            await rt.mergejob.stop()
            await rt.observer.stop()
            await rt.offline.stop()
            await rt.publisher.stop()
            await rt.grader.close()
            if rt.teamdb is not None:
                await rt.teamdb.close()
        await self.close()
        await self.github.close()
        if hasattr(self.crew, "aclose"):
            await self.crew.aclose()

    async def _tick(self) -> None:
        while True:
            await asyncio.sleep(TICK_S)
            for rt in list(self.runs.values()):
                try:
                    await rt.tick()
                except Exception:  # noqa: BLE001
                    log.exception("tick failed for %s", rt.run_id)

    def run_ended(self, rt: RunRuntime) -> None:
        self.runs.pop(rt.run_id, None)

    async def _may_start(self, cfg: RunConfig, team_size: int) -> None:
        """A team of this size, on these models, can be started here; else the HTTP error that says why not."""
        problem = await self.readers_problem()
        if problem is not None:
            raise HTTPException(503, problem)
        if team_size > MAX_TEAM:
            raise HTTPException(422, f"a team has {MAX_TEAM} helpers at most: Kiro Crew runs a handful of unattended "
                                     "turns at a time and the rest wait in line")
        try:
            offered = await self.models()
        except CrewError as e:
            raise HTTPException(503, f"the Kiro Crew gateway cannot be asked for its models: {e}") from e
        wanted = {crew_model(m) for m in cfg.models.model_dump().values()}
        missing = sorted(wanted - set(offered))
        if offered and missing:
            raise HTTPException(422, f"the Kiro Crew gateway offers no model named {', '.join(missing)} "
                                     f"(it offers: {', '.join(offered)})")

    def _rt(self, run_id: str) -> RunRuntime:
        rt = self.runs.get(run_id)
        if rt is None:
            raise HTTPException(409, f"run {run_id} is not active")
        return rt

    # ------------------------------------------------------------------ starting a run
    async def create_run(self, name: str, brief: str, config: RunConfig) -> str:
        await self._may_start(config, config.team_size)
        if config.materials and not any(p.is_file() for p in (self.core.settings.materials_dir / config.materials).rglob("*")):
            raise HTTPException(422, f"no reference material named {config.materials!r}: put its files in "
                                     f"{self.core.settings.materials_dir / config.materials} on the control-plane host")
        slug = slugify(name)
        run_id = f"{slug}-{time.strftime('%m%d%H%M')}"
        # a repository of its own on GitHub when the factory has an owner to create it under (AF_GITHUB_OWNER), on this
        # host only when it has none — until a person says otherwise (set_repo)
        owner = self.core.settings.github_owner
        remote = f"{owner}/af-{run_id}" if owner else None
        await self.core.ledger.run_create(run_id, name, brief, config, repo=remote)
        await self.core.aggregator.ensure(run_id)
        rt = RunRuntime(self.core, run_id, config, brief, remote, "created")
        self.runs[run_id] = rt
        self._spawn(self._begin(rt))
        return run_id

    async def _begin(self, rt: RunRuntime) -> None:
        """Spec phase of a round: repository, the planner's session, merge job (which validates the planner's spec —
        the first one against an empty scaffold, a later round's revision against the product)."""
        L = self.core.ledger
        try:
            await rt.repo.init()
            await self._hand_over_materials(rt)
            rt.publisher.start()      # creates the private GitHub repository on its first push
            if rt.remote and not self.github.configured and rt.iteration == 1:
                L.moment(rt.run_id, "repo", "no GitHub token yet: working on the control plane's mirror, publishing when one arrives", None)
            if rt.status != "spec":   # a later round is there already: its instruction put the run back in `spec`
                await rt.set_status("spec")
            rt.mergejob.start()
            await L.agent_create(rt.run_id, "planner", "planner", rt.cfg.models.planner)
            await (await rt.enlist("planner", "planner")).launch()
            rt.observer.start()       # digests of the planner's work; the team's tables come later
        except Exception as e:  # noqa: BLE001
            log.exception("run %s failed to start", rt.run_id)
            await rt.finish("failed", f"could not start the spec phase: {type(e).__name__}: {e}")

    async def _hand_over_materials(self, rt: RunRuntime) -> None:
        """Reference material that came with the brief becomes the commit the planner's branch starts at: the
        planner's clone has it, and it reaches main with the spec — so the team's clones and the grader's checkout
        have it too. Done once, before the planner exists."""
        name, branch = rt.cfg.materials, f"refs/heads/{planner_branch(1)}"
        if not name or rt.iteration != 1 or await rt.repo.rev(branch) or await rt.repo.rev("refs/heads/main"):
            return
        commit = await rt.repo.import_dir(self.core.settings.materials_dir / name, MATERIALS_DIR, f"materials: {name}")
        await rt.repo.update_ref(branch, commit)
        files = len(await rt.repo.ls(commit))
        self.core.ledger.moment(rt.run_id, "repo", f"reference material is in the repository: {files} files in {MATERIALS_DIR}/", name)

    async def _rounds(self, run_id: str) -> list[dict[str, Any]]:
        """Every round of a run so far, as a runtime wants them (RunRuntime.rounds)."""
        return await self.core.db.fetch(
            "SELECT n, brief, budget_usd, max_hours, t0, coalesce((base->>'cost_usd')::double, 0) AS base_cost "
            "FROM iterations WHERE run_id = ? ORDER BY n", [run_id])

    async def iterate(self, run_id: str, ins: Instruction) -> int:
        """The next round of a run that has ended: `ins.brief` is a new instruction, carried out on top of what the
        earlier rounds left on main. Budget and hours are this round's allowance — the run's caps become what has been
        used plus that. Returns the round's number; the planner starts revising the spec right away."""
        if run_id in self._iterating:
            raise HTTPException(409, "the next round of this run is already being started")
        self._iterating.add(run_id)
        try:
            rt = self.runs.get(run_id)
            if rt is not None:
                if rt.status not in RUN_TERMINAL:
                    raise HTTPException(409, f"the run is {rt.status}: the next instruction can be sent once this round has ended")
                try:                              # the round that just ended is still letting go of its sessions
                    await asyncio.wait_for(rt.closed.wait(), 120)
                except asyncio.TimeoutError:
                    raise HTTPException(409, "the previous round is still shutting down; try again in a minute") from None
            row = await self.core.db.fetchrow("SELECT brief, repo, config, status, kind FROM runs WHERE id = ?", [run_id])
            if row is None:
                raise HTTPException(404, "no such run")
            if row["kind"] != "real":
                raise HTTPException(409, "this simulation is no longer running; start a new one")
            if row["status"] not in RUN_TERMINAL:
                raise HTTPException(409, f"the run is {row['status']}: the next instruction can be sent once this round has ended")
            if await self.core.db.kv_get(f"spec:{run_id}") is None:
                raise HTTPException(409, "this run never got a spec onto main, so there is nothing to continue from: start a new run")
            await self.core.bus.flush()
            st = await self.core.aggregator.ensure(run_id)
            assert st is not None
            last = st.iterations[-1]
            spent, elapsed_s = float(st.counters["cost_usd"]), st.elapsed_ms() / 1000
            cfg = RunConfig(**row["config"])
            budget = ins.budget_usd or last["budget_usd"] or cfg.budget_usd
            hours = ins.max_hours or last["max_hours"] or cfg.max_hours
            cfg = cfg.model_copy(update={
                "budget_usd": round(spent + budget, 2), "max_hours": round(elapsed_s / 3600 + hours, 4),
                "team_size": ins.team_size or cfg.team_size, "feature_target": ins.feature_target or cfg.feature_target,
                "auto_approve_spec": cfg.auto_approve_spec if ins.auto_approve_spec is None else ins.auto_approve_spec})
            await self._may_start(cfg, cfg.team_size)
            L = self.core.ledger
            for mr in await self.core.db.fetch(
                    "SELECT id FROM merge_requests WHERE run_id = ? AND status IN ('queued', 'testing', 'spec_review') ORDER BY id",
                    [run_id]):
                await L.mr_status(run_id, mr["id"], "superseded", reason=f"still open when round {last['n']} ended")
            n = await L.iteration_start(
                run_id, ins.brief, cfg.model_dump(), t0=int(elapsed_s), base={k: st.counters[k] for k in COUNTERS},
                features_before=len(st.features), passed_before=sum(1 for f in st.features.values() if f["passing"]),
                budget_usd=budget, max_hours=hours)
            rt = RunRuntime(self.core, run_id, cfg, row["brief"], row["repo"], "spec", await self._rounds(run_id))
            rt.spent = spent
            self.runs[run_id] = rt
            spec = await rt.mergejob.load_spec()
            rt.features = spec.features if spec else []
            self._spawn(self._begin(rt))
            return n
        finally:
            self._iterating.discard(run_id)

    async def spec_ready(self, rt: RunRuntime) -> None:
        """The planner's spec passed validation and review and is main. It waits for a person when the run does not
        approve specs by itself — or when the review left it with something only a person should let through."""
        self.core.ledger.moment(rt.run_id, "spec", f"spec accepted: {len(rt.features)} acceptance features", None, "planner")
        if rt.cfg.auto_approve_spec and not rt.review_hold:
            await rt.set_status("provisioning")
            self._spawn(self._start_team(rt))
        else:
            await rt.set_status("awaiting_approval", rt.review_hold)

    async def approve_spec(self, run_id: str) -> None:
        rt = self._rt(run_id)
        if rt.status != "awaiting_approval":
            raise HTTPException(409, f"run is {rt.status}, not awaiting approval")
        await rt.set_status("provisioning")
        self._spawn(self._start_team(rt))

    async def _start_team(self, rt: RunRuntime) -> None:
        L, cfg = self.core.ledger, rt.cfg
        try:
            planner = rt.agents.pop("planner", None)
            if planner is not None and planner.at_work:
                await planner.shutdown("stopped", "spec accepted")
            rt.teamdb = TeamDatabase(self.core.settings.teamdb_path(rt.run_id), cfg.team_db_max_bytes)     # a later round finds the one it has
            await rt.teamdb.open()
            roster = [("lead", "lead")] + [(h, "helper") for h in cfg.helper_ids()]
            for agent_id, role in roster:
                await L.agent_create(rt.run_id, agent_id, role, cfg.models.lead if role == "lead" else cfg.models.helper)
                await rt.enlist(agent_id, role)
            await rt.agents["lead"].launch()
            await rt.set_status("running")                 # the clock starts when the lead is at work
            rt.observer.start()
            rt.offline.start()
            results = await asyncio.gather(*(rt.agents[h].launch() for h, _ in roster[1:]), return_exceptions=True)
            for (h, _), res in zip(roster[1:], results):
                if isinstance(res, Exception):
                    log.error("helper %s failed to launch: %s", h, res)
                    await L.agent_status(rt.run_id, h, "failed", f"launch failed: {type(res).__name__}: {res}")
                    rt.agents[h].session.stopped = "failed"
        except Exception as e:  # noqa: BLE001
            log.exception("run %s: team start failed", rt.run_id)
            await rt.finish("failed", f"could not start the team: {type(e).__name__}: {e}")

    # ------------------------------------------------------------------ recovery after a restart
    async def _recover(self, row: dict) -> None:
        run_id, status = row["id"], row["status"]
        cfg = RunConfig(**row["config"])
        st = await self.core.aggregator.ensure(run_id)
        rt = RunRuntime(self.core, run_id, cfg, row["brief"], row["repo"], status, await self._rounds(run_id) or None)
        rt.spent = float(st.counters["cost_usd"]) if st else 0.0
        self.runs[run_id] = rt
        await rt.repo.init()
        rt.publisher.start()
        spec = await rt.mergejob.load_spec()
        rt.features = spec.features if spec else []
        if status == "created":
            self._spawn(self._begin(rt))
            return
        if self.core.settings.teamdb_path(run_id).exists():
            rt.teamdb = TeamDatabase(self.core.settings.teamdb_path(run_id), cfg.team_db_max_bytes)
            await rt.teamdb.open()
        if status == "provisioning":                       # died while starting the team: start that step again
            self._spawn(self._start_team(rt))
            rt.mergejob.start()
            return
        agents = await self.core.db.fetch(
            "SELECT id, role, status FROM agents WHERE run_id = ? AND status IN ('launching', 'active', 'blocked', 'paused')",
            [run_id])
        for a in agents:
            agent = rt.make_agent(a["id"], a["role"])
            await agent.session.restore()
            if agent.session.stopped:
                continue
            self._spawn(self._take_up(rt, agent, a["status"] == "launching"))       # not in line: a team is many agents
        if status == "spec" and "planner" not in rt.agents:     # died between the instruction and the planner's launch
            self._spawn(self._begin(rt))
            return
        if status != "halted":      # a halted run keeps its pending block for the reviewer
            await self.core.db.execute(
                "UPDATE blocks SET status = 'denied', reviewed_at = now(), note = 'control plane restarted before this "
                "was reviewed: the call was not run' WHERE run_id = ? AND status = 'pending'", [run_id])
        rt.mergejob.start()
        if status in ("spec", "running", "paused", "halted"):
            rt.observer.start()
        if status in ("running", "paused", "halted"):
            rt.offline.start()
        log.info("recovered run %s (%s): %d agents", run_id, status, len(rt.agents))

    async def _take_up(self, rt: RunRuntime, agent: AgentRuntime, activate: bool) -> None:
        """After a restart: the agent's workspace and session again, and its turns from where they stood. A restart
        that came while the agent was being launched finishes the launch (`activate`). What fails is recorded on the
        agent, as it is when the team first starts — not lost in a background task."""
        try:
            await agent.launch(activate=activate)
        except Exception as e:  # noqa: BLE001
            log.error("%s/%s could not be taken up again: %s", rt.run_id, agent.id, e)
            await self.core.ledger.agent_status(rt.run_id, agent.id, "failed", f"launch failed: {type(e).__name__}: {e}")
            agent.session.stopped = "failed"

    # ------------------------------------------------------------------ operator controls
    async def pause(self, run_id: str, reason: str) -> None:
        try:
            await self._rt(run_id).pause(reason)
        except ValueError as e:
            raise HTTPException(409, str(e)) from e

    async def resume(self, run_id: str) -> None:
        try:
            await self._rt(run_id).resume()
        except ValueError as e:
            raise HTTPException(409, str(e)) from e

    async def stop_agent(self, run_id: str, agent_id: str, reason: str) -> None:
        try:
            await self._rt(run_id).stop_agent(agent_id, reason)
        except KeyError as e:
            raise HTTPException(404, f"run {run_id} has no agent {agent_id}") from e
        except ValueError as e:
            raise HTTPException(409, str(e)) from e

    async def stop_run(self, run_id: str, reason: str) -> None:
        rt = self.runs.get(run_id)
        if rt is None:
            row = await self.core.db.fetchrow("SELECT status FROM runs WHERE id = ?", [run_id])
            if row is None:
                raise HTTPException(404, "no such run")
            if row["status"] in RUN_ACTIVE:
                await self.core.ledger.run_status(run_id, "stopped", reason)
            return
        await rt.finish("stopped", reason)

    async def nudge(self, run_id: str, text: str) -> None:
        rt = self._rt(run_id)
        lead = rt.agents.get("lead") or rt.agents.get("planner")
        if lead is None:
            raise HTTPException(409, "there is no lead to deliver the message to")
        lead.session.notify("nudge", f"Message from the humans running this factory: {text}")
        await lead.session.save_notices()       # "ok" means it is written down, not only queued in this process

    async def review_block(self, run_id: str, block: int, decision: str, note: str | None) -> None:
        try:
            await self._rt(run_id).review_block(block, decision, note)
        except ValueError as e:
            raise HTTPException(404, str(e)) from e

    async def resolve_dispute(self, run_id: str, dispute: int, status: str, resolution: str) -> None:
        row = await self.core.db.fetchrow("SELECT agent_id, feature FROM disputes WHERE run_id = ? AND id = ?", [run_id, dispute])
        if row is None:
            raise HTTPException(404, "no such dispute")
        await self.core.ledger.dispute_resolve(run_id, dispute, status, resolution)
        rt = self.runs.get(run_id)
        if rt is not None:
            rt._rulings = None                  # the monitors read the resolved disputes again
            text = f"Dispute #{dispute} on {row['feature']} was {status} by a human: {resolution}"
            rt.notify_agent(row["agent_id"], "system", text)
            if row["agent_id"] != "lead":
                rt.notify_agent("lead", "system", text)

    async def set_repo(self, run_id: str, remote: str | None) -> None:
        """Where a run's repository is kept besides the mirror on this host: in a GitHub repository (`remote`, its
        owner/name — private, created when it is missing) that everything the mirror has is pushed to, now and for
        as long as the run is at work; or, with None, nowhere: on this host only. A run that is not at work is pushed
        once. Naming the repository the run already goes to pushes it again."""
        async with self._repo_change:
            row = await self.core.db.fetchrow("SELECT kind, brief, repo FROM runs WHERE id = ?", [run_id])
            if row is None:
                raise HTTPException(404, "no such run")
            if row["kind"] != "real":
                raise HTTPException(409, "a simulation has no repository")
            if remote != row["repo"]:
                await self.core.ledger.run_patch(run_id, repo=remote)
                self.core.ledger.moment(
                    run_id, "repo", f"the repository goes to GitHub: {remote}" if remote else "the repository stays on this host only",
                    f"until now: {row['repo'] or 'on this host only'}")
            rt = self.runs.get(run_id)
            if rt is not None and not rt.stopping:
                await rt.set_remote(remote)
            elif remote:
                self._spawn(self._publish_once(run_id, remote, row["brief"]))

    async def _publish_once(self, run_id: str, remote: str, brief: str) -> None:
        """Everything the mirror of a run that is not at work has, pushed to its GitHub repository; how that went is
        the run's `publish` state, as it is for a run at work."""
        async def ensure_remote() -> None:
            await self.github.ensure_repo(remote, repo_description(run_id, brief))

        try:
            ok, refs, error = await Publisher(self._repo(run_id), remote, self.github_token, lambda *_: None, ensure_remote).push()
        except Exception as e:  # noqa: BLE001 - the token could not be read: that is the outcome, not a lost task
            ok, refs, error = False, 0, f"{type(e).__name__}: {e}"[:400]
        if await self.core.db.fetchval("SELECT repo FROM runs WHERE id = ?", [run_id]) == remote:    # still where it goes
            self.core.bus.emit(run_id, "publish", {"ok": ok, "refs": refs, "error": error})

    # ------------------------------------------------------------------ drill-down views (factory/history.py)
    def _repo(self, run_id: str) -> GitRepo:
        rt = self.runs.get(run_id)
        return rt.repo if rt else super()._repo(run_id)

    async def _teamdb(self, run_id: str) -> TeamDatabase:
        rt = self.runs.get(run_id)
        if rt is not None and rt.teamdb is not None:
            return rt.teamdb
        return await super()._teamdb(run_id)

    async def system_status(self) -> dict:
        s = self.core.settings
        readers, offered = await self.readers(), []
        problem = readers["problem"]
        if problem is None:
            try:
                offered = await self.models()
            except CrewError as e:
                problem = str(e)
        try:
            db_ok = await self.core.db.fetchval("SELECT 1") == 1
        except Exception:  # noqa: BLE001
            db_ok = False
        kept = bool(readers["threads"])         # the monitor's verdicts come from sessions that are kept
        return {"region": s.region, "public_url": s.public_url,
                "sessions": {"available": problem is None, "gateway": self.crew.origin or None, "agent": WORKER_AGENT,
                             "open": len(self.sessions), "models": offered, "credit_usd": s.credit_usd, "problem": problem,
                             "monitor_kept": kept},
                "database": {"file": str(self.core.db.path), "ok": db_ok},
                "github": {"owner": s.github_owner, "token_present": self.github.configured, "login": await self.github.login()},
                "posture": boundary(problem, kept), "acceptance_dir": ACCEPTANCE_DIR}
