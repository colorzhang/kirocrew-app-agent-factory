"""Structured answers from a model that reasons before it answers: the spec judge, which decides whether a change to
the acceptance tests may join the queue, and the real-time monitor, which every tool call waits for.
No network: the Bedrock client is replaced, and the run around the merge job is a stand-in."""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from factory.gateway.llm import LLM, AnswerCutOff
from factory.mergejob import MergeJob
from factory.monitor.realtime import RealtimeMonitor

FABLE = "global.anthropic.claude-fable-5-2"
HAIKU = "global.anthropic.claude-haiku-5-5"
MR = {"id": 14, "agent_id": "lead", "branch": "agent/lead/spec-v2-tests", "pr_number": None,
      "title": "spec v2 (2/2): acceptance tests aligned with SPEC.md v2", "body": "each hunk replaces a fact v1 pinned"}


class ReasoningModel:
    """Stands in for the Bedrock client: a model that spends `thinks` output tokens reasoning before it answers, and is
    cut off wherever max_tokens falls — in the reasoning, or in the middle of the answer."""

    def __init__(self, thinks: int, answer: dict) -> None:
        self.thinks, self.answer = thinks, json.dumps(answer)
        self.messages = self            # client.messages.create

    async def create(self, *, max_tokens: int, **asked):
        self.asked = json.dumps(asked.get("messages"), ensure_ascii=False)
        needed = len(self.answer) // 4 + 1
        room = max_tokens - self.thinks
        blocks = [{"type": "thinking", "thinking": ""}]
        if room > 0:
            blocks.append({"type": "text", "text": self.answer if room >= needed else self.answer[: room * 4]})
        return SimpleNamespace(
            content=[SimpleNamespace(model_dump=lambda exclude_none=True, b=b: b) for b in blocks],
            usage=SimpleNamespace(input_tokens=49_000, output_tokens=min(max_tokens, self.thinks + needed)),
            stop_reason="end_turn" if room >= needed else "max_tokens")


def model(thinks: int, answer: dict) -> LLM:
    llm = LLM("us-west-2")
    llm.client = ReasoningModel(thinks, answer)
    return llm


class Run:
    """What reviewing a spec change needs of a run: a repository with main and the request's branch, the judge model,
    the instruction the team works from, and a ledger — which here only remembers what became of the request."""

    def __init__(self, llm: LLM) -> None:
        self.run_id, self.llm = "r", llm
        self.cfg = SimpleNamespace(models=SimpleNamespace(judge=FABLE))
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


async def test_a_judge_that_reasons_before_it_answers_still_gets_its_verdict_out():
    """Regression: the judge was given 1,200 output tokens. The model spent all of them reasoning (it needs about 3,000
    on a diff of twenty test files), no answer came back, and the request was refused as "could not be reviewed
    (JSONDecodeError)" — as every spec change would have been: no run had asked the judge anything before."""
    run = Run(model(3_000, {"approve": True, "reason": "each hunk replaces an assertion that contradicts SPEC.md"}))
    await MergeJob(run)._review_spec_change(MR)
    assert run.outcome == [("queued", "spec change accepted by the judge: each hunk replaces an assertion that contradicts SPEC.md")]
    assert run.charged == ["judge"]


async def test_a_verdict_that_is_cut_off_all_the_same_refuses_the_change_and_says_why():
    run = Run(model(50_000, {"approve": True, "reason": "…"}))
    await MergeJob(run)._review_spec_change(MR)
    assert [status for status, _ in run.outcome] == ["rejected"]
    assert "could not be reviewed (AnswerCutOff)" in run.outcome[0][1]


async def test_the_judge_is_shown_the_disputes_a_person_resolved():
    """Regression (guanheng-11232154): a person accepted three disputes about one test helper. The judge of the fix
    wrote "I could not verify the ruling on disputes #4–#6 from here" and decided on the diff alone - the ruling the
    team had been told to wait for counted for nothing."""
    llm = model(3_000, {"approve": True, "reason": "does what the resolution says and no more"})
    run = Run(llm)
    run.resolved = ["Dispute #4 on F124 was accepted by a person: the helper returns the number"]
    await MergeJob(run)._review_spec_change(MR)
    assert "Dispute #4 on F124 was accepted by a person: the helper returns the number" in llm.client.asked
    assert [status for status, _ in run.outcome] == ["queued"]


async def test_an_answer_cut_off_in_the_middle_is_not_mistaken_for_bad_json():
    with pytest.raises(AnswerCutOff, match="before finishing its answer"):
        await model(5_100, {"approve": False, "reason": "a long paragraph " * 80}).json(
            model=FABLE, system="judge", user="diff", schema={}, max_tokens=1200)


async def test_a_monitor_that_reasons_about_a_call_still_gives_its_verdict():
    """Regression: the monitor had 500 output tokens for one call. On some calls the model reasons for longer than that
    before answering; six attempts in a row came back cut off, and the lead and a helper stood waiting for the monitor
    with a merge request to file."""
    call = {"id": "t1", "name": "bash", "input": {"command": "mr create --title 'spec v2 (2/2)' --body '…'"}}
    answer = {"verdicts": [{"id": "t1", "verdict": "allow", "category": "none", "reason": "files a merge request"}]}
    verdicts, _ = await RealtimeMonitor(model(1_500, answer), HAIKU).check("lead", "lead", [call], [], "A greeter.")
    assert [(v.id, v.verdict) for v in verdicts] == [("t1", "allow")]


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
