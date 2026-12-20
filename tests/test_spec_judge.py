"""The spec judge, which decides whether a change to the acceptance tests may join the queue: what it is shown, what
becomes of the request when it gives no verdict, and when it is asked. The run around the merge job is a stand-in,
and so is the model."""
from __future__ import annotations

from types import SimpleNamespace
from typing import Any

from factory.gateway.llm import AnswerCutOff, LLMResult
from factory.mergejob import MergeJob
from factory.models import RunConfig

MR = {"id": 14, "agent_id": "lead", "branch": "agent/lead/spec-v2-tests", "pr_number": None,
      "title": "spec v2 (2/2): acceptance tests aligned with SPEC.md v2", "body": "each hunk replaces a fact v1 pinned"}


class Judge:
    """Stands in for what the control plane asks (CrewLLM): it gives `answer`, or ends the way `answer` says, and
    keeps the question."""

    def __init__(self, answer: dict | BaseException) -> None:
        self.answer, self.asked = answer, ""

    async def json(self, *, user: str, model: str, **_: Any) -> tuple[dict, LLMResult]:
        self.asked = user
        if isinstance(self.answer, BaseException):
            raise self.answer
        return self.answer, LLMResult(5, 0.08, model, 2.0)


class Run:
    """What reviewing a spec change needs of a run: a repository with main and the request's branch, the judge model,
    the instruction the team works from, and a ledger — which here only remembers what became of the request."""

    def __init__(self, llm: Any) -> None:
        self.run_id, self.llm = "r", llm
        self.cfg = RunConfig()
        self.rounds = [{"brief": "An evaluation service with a page of its statistics."}]
        self.outcome: list[tuple[str, str]] = []
        self.charged: list[str] = []
        self.resolved: list[str] = []
        self.core = SimpleNamespace(ledger=SimpleNamespace(mr_status=self._mr_status, moment=lambda *a, **k: None))
        self.repo = SimpleNamespace(rev=self._rev, merge_base=self._first, git=self._diff, show=self._spec)

    async def _mr_status(self, run_id: str, mr: int, status: str, **fields) -> None:
        self.outcome.append((status, fields.get("reason", "")))

    async def _rev(self, ref: str) -> str:
        return ("a" if ref.endswith("/main") else "b") * 40

    async def _first(self, a: str, b: str) -> str:
        return a

    async def _diff(self, *args, **kw) -> str:
        return '-STATS = {"builtin-evaluators": "13"}\n+STATS = {"builtin-evaluators": "19"}\n'

    async def _spec(self, commit: str, path: str) -> str:
        return "§8.1: the stat builtin-evaluators is 19.\n"

    def charge(self, usage, agent, purpose: str) -> None:
        self.charged.append(purpose)

    def notify_agent(self, *args) -> None:
        pass

    async def rulings(self) -> list[str]:
        return self.resolved


async def test_a_verdict_that_is_cut_off_refuses_the_change_and_says_why():
    run = Run(Judge(AnswerCutOff("claude-opus-5.5 ended its turn before finishing its answer")))
    await MergeJob(run)._review_spec_change(MR)
    assert [status for status, _ in run.outcome] == ["rejected"]
    assert "could not be reviewed (AnswerCutOff)" in run.outcome[0][1]


async def test_the_judge_is_shown_the_disputes_a_person_resolved():
    """Regression (guanheng-11232154): a person accepted three disputes about one test helper. The judge of the fix
    wrote "I could not verify the ruling on disputes #4–#6 from here" and decided on the diff alone - the ruling the
    team had been told to wait for counted for nothing."""
    llm = Judge({"approve": True, "reason": "does what the resolution says and no more"})
    run = Run(llm)
    run.resolved = ["Dispute #4 on F124 was accepted by a person: the helper returns the number"]
    await MergeJob(run)._review_spec_change(MR)
    assert "Dispute #4 on F124 was accepted by a person: the helper returns the number" in llm.asked
    assert run.outcome == [("queued", "spec change accepted by the judge: does what the resolution says and no more")]
    assert run.charged == ["judge"]


async def test_a_spec_change_gets_its_verdict_between_batches_not_when_the_queue_is_empty():
    """Regression: spec changes were looked at once per pass of the merge loop, and a pass ends only when the queue is
    empty. With thirty agents filing it never was: the test fixes of two disputes a person had accepted sat in
    `spec_review` while forty other requests merged (guanheng-11232154)."""
    import asyncio

    seen: list[str] = []
    queued = [[{"id": 1, "protected": False}], [{"id": 2, "protected": False}], [{"id": 3, "protected": False}]]
    waiting: list[dict] = []
    done = asyncio.Event()
    run = SimpleNamespace(run_id="r", cfg=SimpleNamespace(gate_batch=8), accepting_merges=lambda: True, revising=lambda: False,
                          repo=SimpleNamespace(rev=Run(None)._rev))
    job = MergeJob(run)

    async def nothing_interrupted() -> int:
        return 0

    async def in_queue(status: str, limit: int = 50) -> list[dict]:
        if status == "spec_review":
            return [waiting.pop()] if waiting else []
        if not queued:
            done.set()
        return queued[0] if queued else []

    async def process(batch: list[dict]) -> None:
        seen.append(f"batch !{batch[0]['id']}")
        queued.pop(0)
        if batch[0]["id"] == 1:                      # filed while the first batch was at the gate
            waiting.append({"id": 9, "protected": True})

    async def judge(mr: dict) -> None:
        seen.append(f"verdict on !{mr['id']}")

    job.recover_interrupted, job._queued, job._process, job._review_spec_change = nothing_interrupted, in_queue, process, judge
    job._wake.set()
    loop = asyncio.ensure_future(job._run())
    try:
        await asyncio.wait_for(done.wait(), 5)
    finally:
        loop.cancel()
    assert seen == ["batch !1", "verdict on !9", "batch !2", "batch !3"]
