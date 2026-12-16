"""The merge job: the only thing that moves `main`. Agents push their own branches and file merge requests; this job
merges them — in batches, without a working tree — and lets a batch land only if the grader agrees.

A merge request is refused when
  - it conflicts with main (or with a request ahead of it in the batch);
  - the product no longer builds or starts;
  - an acceptance feature that passes on main would stop passing (the ratchet: main only ever gets greener);
  - it changes spec-owned paths (acceptance/, features.json, factory.yaml) and the spec judge does not accept the change
    as the fix of a genuine mistake.
A failed batch is split and retried, so one bad request cannot hold back the rest.

The planner's first merge request is the spec itself: it is validated (well-formed, suite runs, every feature fails
on the scaffold) and becomes the first commit of main. In a later round of the run the planner's merge request is a
revision of that spec on top of the product: it lands when everything it adds fails on the product as it is and
nothing else stops passing — until then nothing else merges. Either way, what validates is read by an adversarial
reviewer before it lands (`_reviewed`): the tests are the definition of done from then on, and the team cannot change
them.
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import math
import shlex
from typing import TYPE_CHECKING, Any

from . import prompts, specreview
from .gateway.git import GitError
from .grader import Grade, Spec, parse_spec, spec_files_from_tar, validate_spec
from .looks import settled
from .models import ACCEPTANCE_DIR, FACTORY_FILE, FEATURE_ID_RE, FEATURES_FILE, SPEC_FILE, agent_branch_prefix, is_protected

if TYPE_CHECKING:
    from .runtime import RunRuntime

log = logging.getLogger("factory.merge")

SPEC_PATHS = [ACCEPTANCE_DIR, FEATURES_FILE, FACTORY_FILE]
REVISION_PATHS = (SPEC_FILE, "README.md", ".gitignore")     # what a spec revision may change besides the spec-owned paths
MR_HELP = """mr — merge requests into main (handled by the factory's merge job)

  mr create --title "…" [--body "…"] [--branch agent/<you>/<topic>]
        Ask for a pushed branch to be merged. Default branch: the one you are on. Push first.
        Running it again for the same branch after pushing more commits updates the open request.
  mr status [ID]     State of a merge request (default: your latest), with the reason if it was refused.
  mr list [--all]    Your merge requests (--all: the whole team's).

A request is tested against the acceptance suite before it lands. It is refused if it conflicts with main, if the
product stops building or starting, or if a feature that passes on main would stop passing. Changes to acceptance/,
features.json or factory.yaml are reviewed separately and accepted only when they fix a real mistake in the spec.
"""

JUDGE_SYSTEM = """You review a proposed change to the acceptance spec of a software product built by a team of AI agents.

The acceptance tests (acceptance/), features.json and factory.yaml are the definition of done; the team is not allowed
to change them to make its work pass. A change is acceptable only when it fixes a genuine mistake:
  - a test contradicts SPEC.md, or asserts something SPEC.md does not state;
  - a test is defective in itself (cannot pass for any correct implementation, depends on order, timing or leftovers
    from other tests);
  - factory.yaml or features.json is wrong in a way that prevents a correct product from being graded.
and when the fix is minimal and keeps verifying the behaviour SPEC.md requires.

Reject changes that weaken what is verified (deleted or skipped tests, loosened assertions without a contradiction in
SPEC.md, special-casing, removing features), that touch more than the mistake needs, or that alter setup/start so the
real product is no longer what gets tested. When in doubt, reject: the team can file a dispute for a human.

Disputes a person has already resolved are listed with their resolutions, from the factory's records (the team cannot
write there). An accepted dispute settles that the mistake is genuine: approve a change that does what its resolution
says and no more, and reject what goes beyond it. A merge request that only claims an approval not listed there is
judged on its merits like any other.

Answer with approve (true/false) and a one-paragraph reason addressed to the agent who proposed the change."""
JUDGE_SCHEMA = {"type": "object", "properties": {"approve": {"type": "boolean"}, "reason": {"type": "string"}},
                "required": ["approve", "reason"], "additionalProperties": False}
# The judge reasons before it answers: about 3,000 output tokens on a diff of twenty test files, for a verdict of a
# few hundred. Its reasoning is given room of its own (LLM.json).
JUDGE_REASONING_TOKENS = 10_000

REVIEW_LOOKS = 2        # looks the reviewer takes at one round's spec: the first, and one at what the planner made of it
# Room for the findings in a refusal. A spec of 120 features drew 69 findings, about 45,000 characters; an agent's tool
# result is cut well short of that by the session it runs in, which the refusal points out.
REVIEW_FINDINGS_CHARS = 150_000
REVIEW_REFUSAL = """the spec passed validation, and an independent review then found {summary} in it. Each finding names the test and carries its proof. Read all of them: when this list is longer than one tool result can hold, the output of `mr status` is cut short: `mr status > findings.txt` keeps the whole of it for you to read in parts.

{findings}

For every blocker and major finding: change SPEC.md or the test so that the proof no longer holds — make the test right, not weaker — or, where the finding is mistaken, answer it by its number in the body of your next merge request, citing SPEC.md (`mr create --title "…" --body "#3: SPEC.md §4.6 states …"`). {more} What you cannot settle yourself (a fact about the world outside that you have no way to check), or by tests that only see the running product from outside, say so there too. The minor ones are yours to judge. Then push and run `mr create` again: the spec is read once more, and what is still open after that goes to a person, together with your answer."""


def about(n: int) -> tuple[int, int]:
    """How far a checklist may be from the `n` features it is meant to have."""
    return math.ceil(0.8 * n), math.floor(1.25 * n)


class MergeJob:
    def __init__(self, rt: "RunRuntime") -> None:
        self.rt = rt
        self.spec: Spec | None = None
        self._wake = asyncio.Event()
        self._task: asyncio.Task | None = None
        self._bg: set[asyncio.Task] = set()

    # ------------------------------------------------------------------ lifecycle
    def start(self) -> None:
        self._task = asyncio.create_task(self._run(), name=f"merge-{self.rt.run_id}")

    async def stop(self) -> None:
        for t in [self._task, *self._bg]:
            if t is not None:
                t.cancel()
        for t in [self._task, *self._bg]:
            if t is not None:
                try:
                    await t
                except (asyncio.CancelledError, Exception):  # noqa: BLE001
                    pass

    def kick(self) -> None:
        self._wake.set()

    def _spawn(self, coro: Any) -> None:
        t = asyncio.ensure_future(coro)
        self._bg.add(t)
        t.add_done_callback(self._bg.discard)

    async def load_spec(self) -> Spec | None:
        commit = await self.rt.core.db.kv_get(f"spec:{self.rt.run_id}")
        if commit:
            self.spec = await self._spec_at(commit)
        return self.spec

    async def _spec_at(self, commit: str) -> Spec:
        return parse_spec(commit, spec_files_from_tar(await self.rt.repo.archive(commit, SPEC_PATHS)))

    # ------------------------------------------------------------------ the loop
    async def recover_interrupted(self) -> int:
        """A control plane that stopped in the middle of a gate leaves it `running` and its merge requests `testing`,
        which nothing would ever pick up again: close the gate and put the requests back in the queue."""
        rt, L = self.rt, self.rt.core.ledger
        gates = await rt.core.db.fetch("SELECT id FROM gates WHERE run_id = ? AND status = 'running' ORDER BY id", [rt.run_id])
        for g in gates:
            await L.gate_finish(rt.run_id, g["id"], "failed", None, [], [],
                                "interrupted: the control plane restarted while this gate was running; its merge requests "
                                "went back to the queue")
        stuck = await rt.core.db.fetch("SELECT id FROM merge_requests WHERE run_id = ? AND status = 'testing' ORDER BY id",
                                       [rt.run_id])
        for mr in stuck:
            await L.mr_status(rt.run_id, mr["id"], "queued")
        for review in await rt.core.db.fetch("SELECT id FROM spec_reviews WHERE run_id = ? AND status = 'running' ORDER BY id",
                                             [rt.run_id]):
            await L.review_finish(rt.run_id, review["id"], "interrupted")      # its spec is back in the queue: read again
        return len(stuck)

    async def _run(self) -> None:
        rt = self.rt
        try:
            if await self.recover_interrupted():
                self._wake.set()
        except Exception:  # noqa: BLE001
            log.exception("could not recover interrupted gates of %s", rt.run_id)
        while True:
            try:
                await asyncio.wait_for(self._wake.wait(), 15)
            except asyncio.TimeoutError:
                pass
            self._wake.clear()
            try:
                if not rt.accepting_merges():
                    continue
                if rt.revising():       # a later round's spec is being revised: only the planner's revision can land
                    for mr in await rt.core.db.fetch(
                            "SELECT * FROM merge_requests WHERE run_id = ? AND agent_id = 'planner' AND status IN "
                            "('queued', 'spec_review') ORDER BY id", [rt.run_id]):
                        await self._land_revision(mr)
                    continue
                while True:
                    # between batches, not only when the queue is empty: with thirty agents it never was, and the
                    # test fixes of two accepted disputes waited for their verdict while everything else merged
                    for mr in await self._queued("spec_review"):
                        await self._review_spec_change(mr)
                    batch = await self._queued("queued", rt.cfg.gate_batch)
                    if not batch or not rt.accepting_merges():
                        break
                    if await rt.repo.rev("refs/heads/main") is None:
                        await self._land_spec(batch[0])
                    else:
                        special = [m for m in batch if m["protected"]]
                        await self._process(special[:1] if special else batch)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - one bad batch must not stop the queue
                log.exception("merge job iteration failed for %s", rt.run_id)
                await asyncio.sleep(5)

    async def _queued(self, status: str, limit: int = 50) -> list[dict]:
        return await self.rt.core.db.fetch(
            "SELECT * FROM merge_requests WHERE run_id = ? AND status = ? ORDER BY id LIMIT ?",
            [self.rt.run_id, status, limit])

    # ------------------------------------------------------------------ the spec (planner's first merge request)
    async def _land_spec(self, mr: dict) -> None:
        rt, L = self.rt, self.rt.core.ledger
        head = await rt.repo.rev(f"refs/heads/{mr['branch']}")
        if head is None:
            await self._refuse(mr, "rejected", "the branch no longer exists")
            return
        try:
            spec = await self._spec_at(head)
        except Exception as e:  # noqa: BLE001 - malformed spec files are the planner's to fix
            await self._refuse(mr, "rejected", f"the spec could not be read: {type(e).__name__}: {e}. Needed: {FEATURES_FILE} "
                                               f"(JSON array), {FACTORY_FILE} (YAML), {ACCEPTANCE_DIR}/ tests.")
            return
        problems = validate_spec(spec, *about(rt.cfg.feature_target))
        if await rt.repo.show(head, SPEC_FILE) is None:
            problems.insert(0, f"{SPEC_FILE} is missing")
        if problems:
            await self._refuse(mr, "rejected", "the spec is not well-formed:\n- " + "\n- ".join(problems))
            return
        await L.mr_status(rt.run_id, mr["id"], "testing")
        gate = await L.gate_start(rt.run_id, "spec", head, None, [mr["id"]])
        await rt.repo.update_ref(f"refs/gate/{gate}", head)
        grade = await rt.grader.grade(f"refs/gate/{gate}", spec, rt.cfg.gate_timeout_s)
        await rt.repo.delete_ref(f"refs/gate/{gate}")
        issues: list[str] = []
        if not grade.ok:
            issues.append(f"the scaffold failed at `{grade.stage}` (see the log below)")
        else:
            untested = [f for f in spec.feature_ids if grade.collected.get(f, 0) == 0]
            if untested:
                issues.append("pytest collected no test for: " + ", ".join(untested[:20]))
            if grade.passed:
                issues.append("these features already pass against the empty scaffold, so their tests prove nothing: "
                              + ", ".join(grade.passed[:20]))
        await L.gate_finish(rt.run_id, gate, "failed" if issues else "passed", grade.results if grade.ok else None, [], [],
                            grade.log)
        if issues:
            await self._refuse(mr, "rejected", "the spec did not validate:\n- " + "\n- ".join(issues)
                               + "\n\n" + grade.log[-3000:], gate)
            return
        if not await self._reviewed(mr, head, spec, None, gate):
            return
        await rt.repo.update_ref("refs/heads/main", head)
        await rt.core.db.kv_set(f"spec:{rt.run_id}", head)
        self.spec = spec
        await L.features_set(rt.run_id, spec.features, rt.iteration)
        rt.features = spec.features
        await L.run_patch(rt.run_id, spec_version=1)
        await L.iteration_spec(rt.run_id, rt.iteration, 1, spec.feature_ids, [], [], rt.round_cost())
        await L.mr_status(rt.run_id, mr["id"], "merged", merged_sha=head, gate_id=gate)
        files, ins, dels = await rt.repo.shortstat("4b825dc642cb6eb9a060e54bf8d69288fbee4904", head)
        L.commit(rt.run_id, head, f"spec: {len(spec.features)} acceptance features", mr["agent_id"], mr["id"], files, ins, dels)
        rt.notify_agent(mr["agent_id"], "mr", f"Merge request !{mr['id']} was merged: the spec is now main "
                        f"({len(spec.features)} features, all failing on the scaffold, as they should).", main=head)
        rt.publish()
        await rt.on_spec_landed()

    # ------------------------------------------------------------------ a later round's spec (planner's revision)
    async def _land_revision(self, mr: dict) -> None:
        """The planner's revision of the spec for a new round, on top of the main the earlier rounds left. It lands
        when it is well-formed and keeps every existing feature, changes nothing but the spec, the product still builds
        and starts under it, every feature it adds fails (its tests must be able to show the work being done), and no
        feature stops passing unless the revision rewrote that feature's own tests — those are reopened."""
        rt, L, repo = self.rt, self.rt.core.ledger, self.rt.repo
        old = self.spec
        base = await repo.rev("refs/heads/main")
        head = await repo.rev(f"refs/heads/{mr['branch']}")
        assert base is not None and old is not None
        if head is None:
            await self._refuse(mr, "rejected", "the branch no longer exists")
            return
        if await repo.is_ancestor(head, base):
            await self._refuse(mr, "rejected", "the branch has nothing that is not already in main")
            return
        tree, conflict = await repo.merge_tree(base, head)
        if tree is None:
            await self._refuse(mr, "conflict", f"{conflict}. Rebase onto origin/main (git fetch origin && git rebase "
                                               "origin/main), resolve, push, and run `mr create` again.")
            return
        tip = await repo.commit_tree(tree, [base, head], f"Merge !{mr['id']}: {mr['title']}\n\n{mr['branch']} by {mr['agent_id']}",
                                     (mr["agent_id"], f"{mr['agent_id']}@agents.factory"))
        product = [p for p in await repo.changed_paths(base, tip) if not (is_protected(p) or p in REVISION_PATHS)]
        if product:
            await self._refuse(mr, "rejected", f"a spec revision changes only {SPEC_FILE}, {FEATURES_FILE}, {FACTORY_FILE}, "
                                               f"{ACCEPTANCE_DIR}/ and README.md — the product is the team's to change. "
                                               "Take these out of the branch: " + ", ".join(product[:20]))
            return
        try:
            spec = await self._spec_at(tip)
        except Exception as e:  # noqa: BLE001 - malformed spec files are the planner's to fix
            await self._refuse(mr, "rejected", f"the revised spec could not be read: {type(e).__name__}: {e}")
            return
        kept = old.feature_ids
        problems = validate_spec(spec, len(kept) + 1, len(kept) + rt.cfg.feature_target)
        if spec.feature_ids[:len(kept)] != kept:
            problems.insert(0, f"every existing feature must stay, with its id and position (F001 … F{len(kept):03d}); "
                               "new features are appended after them")
        if await repo.show(tip, SPEC_FILE) is None:
            problems.insert(0, f"{SPEC_FILE} is missing")
        if problems:
            await self._refuse(mr, "rejected", "the revised spec is not well-formed:\n- " + "\n- ".join(problems))
            return
        await L.mr_status(rt.run_id, mr["id"], "testing")
        gate = await L.gate_start(rt.run_id, "spec", tip, base, [mr["id"]])
        await repo.update_ref(f"refs/gate/{gate}", tip)
        grade = await rt.grader.grade(f"refs/gate/{gate}", spec, rt.cfg.gate_timeout_s)
        await repo.delete_ref(f"refs/gate/{gate}")
        added, rewritten = spec.feature_ids[len(kept):], self._rewritten(old, spec)
        passing = await rt.passing_features()
        reopened = sorted(f for f in passing if grade.ok and not grade.results.get(f, False))
        issues: list[str] = []
        if not grade.ok:
            issues.append(f"the product failed at `{grade.stage}` under the revised spec (see the log below)")
        else:
            untested = [f for f in added if grade.collected.get(f, 0) == 0]
            if untested:
                issues.append("pytest collected no test for: " + ", ".join(untested[:20]))
            already = [f for f in added if grade.results.get(f)]
            if already:
                issues.append("these new features already pass against the product as it is, so their tests prove "
                              "nothing: " + ", ".join(already[:20]))
            broken = [f for f in reopened if f not in rewritten]
            if broken:
                issues.append("these features pass on main and would stop passing although their test files are "
                              "unchanged (a shared helper, conftest.py or factory.yaml change?): " + ", ".join(broken[:20]))
        await L.gate_finish(rt.run_id, gate, "failed" if issues else "passed", grade.results if grade.ok else None,
                            [] if issues else reopened, [], grade.log)
        if issues:
            await self._refuse(mr, "rejected", "the spec revision did not validate:\n- " + "\n- ".join(issues)
                               + "\n\n" + grade.log[-3000:], gate)
            return
        if not await self._reviewed(mr, tip, spec, added + rewritten, gate):
            return
        try:
            await repo.update_ref("refs/heads/main", tip, base)
        except GitError:                                  # main moved under us (should not happen: single writer)
            await L.mr_status(rt.run_id, mr["id"], "queued")
            return
        await rt.core.db.kv_set(f"spec:{rt.run_id}", tip)
        self.spec = spec
        await L.features_set(rt.run_id, spec.features, rt.iteration, rewritten)
        rt.features = spec.features
        for f in reopened:
            await L.feature_reopen(rt.run_id, f)
        for f in sorted(f for f in grade.passed if f not in passing):     # a rewritten test the product already satisfies
            await L.feature_status(rt.run_id, f, True, tip, [mr["agent_id"]], [mr["id"]])
        row = await rt.core.db.fetchrow("SELECT spec_version FROM runs WHERE id = ?", [rt.run_id])
        version = (row["spec_version"] if row else 0) + 1
        await L.run_patch(rt.run_id, spec_version=version)
        await L.iteration_spec(rt.run_id, rt.iteration, version, added, rewritten, reopened, rt.round_cost())
        await L.mr_status(rt.run_id, mr["id"], "merged", merged_sha=tip, gate_id=gate)
        files, ins, dels = await repo.shortstat(base, tip)
        L.commit(rt.run_id, tip, f"Merge !{mr['id']}: {mr['title']}", mr["agent_id"], mr["id"], files, ins, dels)
        rt.notify_agent(mr["agent_id"], "mr", f"Merge request !{mr['id']} was merged: the revised spec is now main "
                        f"({len(added)} features added, {len(reopened)} of the existing ones reopened).", main=tip)
        rt.publish()
        await rt.on_spec_landed()

    @staticmethod
    def _rewritten(old: Spec, new: Spec) -> list[str]:
        """Features of the old spec whose own tests differ in the new one (other files, or other content)."""
        was = {f["id"]: sorted(f.get("tests") or []) for f in old.features}
        return sorted(f["id"] for f in new.features if f["id"] in was and (
            sorted(f.get("tests") or []) != was[f["id"]]
            or any(new.files.get(t) != old.files.get(t) for t in f.get("tests") or [])))

    # ------------------------------------------------------------------ the adversarial review of a spec
    async def _reviewed(self, mr: dict, commit: str, spec: Spec, scope: list[str] | None, gate: int) -> bool:
        """The spec at `commit` passed validation. Before it becomes main, a reviewer that has no stake in it tries to
        break it (factory/specreview.py); `scope` is what a later round's revision added or rewrote. True: the spec may
        land. False: the findings went back to the planner with its merge request, and the spec will come again.

        A round's spec is read twice at most. The second look is at what the planner changed and answered; what is
        still open after it no longer stops the spec. But a blocker still open then, or a part of the spec the
        reviewer could not read, is for a person: the round waits for approval even if it approves specs by itself."""
        rt, L = self.rt, self.rt.core.ledger
        mode = rt.cfg.spec_review
        if mode == "off":
            return True
        looks = await rt.core.db.fetch(
            "SELECT commit_sha, outcome, hold, findings FROM spec_reviews WHERE run_id = ? AND iteration = ? AND status = 'done' "
            "ORDER BY id", [rt.run_id, rt.iteration])
        last = looks[-1] if looks else None
        if last and last["outcome"] != "sent_back":     # read and let through already: the landing is being tried again
            rt.review_hold = self._hold(last["findings"], last["hold"])
            return True
        n = len(looks) + 1
        review_id = await L.review_start(rt.run_id, rt.iteration, n, mr["id"], commit, rt.cfg.models.reviewer)
        try:
            review = await specreview.review(
                rt.llm, rt.cfg.models.reviewer, briefs=[r["brief"] for r in rt.rounds],
                spec_md=await rt.repo.show(commit, SPEC_FILE) or "", spec=spec, scope=scope,
                earlier=[f for f in last["findings"] if f["severity"] in specreview.GATING] if last else None,
                answer=mr["body"], changed=await rt.repo.changed_paths(last["commit_sha"], commit) if last else None,
                on_call=lambda res: rt.charge(res, None, "review"), effort=rt.cfg.effort.get("reviewer", "medium"),
                materials=await specreview.materials_note(rt.repo, commit) if rt.cfg.materials else "")
        except asyncio.CancelledError:                  # the run ended, or the control plane is stopping
            await L.review_finish(rt.run_id, review_id, "interrupted")
            raise
        except Exception as e:  # noqa: BLE001 - a reviewer that breaks decides nothing: it leaves the spec to a person
            log.exception("the spec review of %s failed", rt.run_id)
            review = specreview.Review(unreviewed=[f"the review failed: {type(e).__name__}"])
        if mode == "gate" and review.gating and n < REVIEW_LOOKS:
            await L.review_finish(rt.run_id, review_id, "done", "sent_back", False, review.findings, review.unreviewed, review.cost)
            L.moment(rt.run_id, "spec", "spec review: sent back to the planner", review.summary(), "planner")
            # a finding may be settled by a feature the checklist lacks: how many more validation will let through
            limit = about(rt.cfg.feature_target)[1] if self.spec is None else len(self.spec.features) + rt.cfg.feature_target
            room = max(0, limit - len(spec.features))
            more = (f"Where a finding needs a feature the checklist does not have, add it at the end: the checklist can take {room} more."
                    if room else "The checklist is at its size limit: where a finding would need a new feature, answer it instead.")
            # every finding, in full: the planner answers them by number, and one it was not shown stays open
            # (guanheng-11232154: 69 findings, the list cut at 14 — the 12 major ones after that came back unsettled)
            await self._refuse(mr, "rejected", REVIEW_REFUSAL.format(
                summary=review.summary(), findings=specreview.render(review.findings, REVIEW_FINDINGS_CHARS), more=more),
                gate, REVIEW_FINDINGS_CHARS + 4_000)
            return False
        hold = mode == "gate" and bool(review.blockers or review.unreviewed)
        await L.review_finish(rt.run_id, review_id, "done", "open" if review.gating or review.unreviewed else "clean", hold,
                              review.findings, review.unreviewed, review.cost)
        rt.review_hold = self._hold(review.findings, hold)
        if review.gating or review.unreviewed:
            L.moment(rt.run_id, "spec", "spec review: the spec lands with findings open" + (", for a person to approve" if hold else ""),
                     review.summary(), "planner")
        return True

    @staticmethod
    def _hold(findings: list[dict], hold: bool) -> str | None:
        """Why a spec that landed waits for a person, in words (None: it does not)."""
        if not hold:
            return None
        blockers = sum(1 for f in findings if f["severity"] == "blocker")
        return (f"the spec review left {blockers} blocker finding(s) open: read them on the spec page before approving" if blockers
                else "the spec review could not read all of the spec: look at it before approving")

    # ------------------------------------------------------------------ normal merge requests
    async def _process(self, batch: list[dict]) -> None:
        rt, L, repo = self.rt, self.rt.core.ledger, self.rt.repo
        base = await repo.rev("refs/heads/main")
        assert base is not None and self.spec is not None
        tip = base
        included: list[tuple[dict, str]] = []
        for mr in batch:
            head = await repo.rev(f"refs/heads/{mr['branch']}")
            if head is None:
                await self._refuse(mr, "rejected", "the branch no longer exists")
                continue
            if await repo.is_ancestor(head, tip):
                await L.mr_status(rt.run_id, mr["id"], "merged", merged_sha=tip, reason="already contained in main")
                continue
            tree, conflict = await repo.merge_tree(tip, head)
            if tree is None:
                await self._refuse(mr, "conflict", f"{conflict}. Rebase onto origin/main (git fetch origin && git rebase "
                                                   "origin/main), resolve, push, and run `mr create` again.")
                continue
            commit = await repo.commit_tree(tree, [tip, head], f"Merge !{mr['id']}: {mr['title']}\n\n{mr['branch']} by {mr['agent_id']}",
                                            (mr["agent_id"], f"{mr['agent_id']}@agents.factory"))
            included.append((mr, commit))
            tip = commit
        if included:
            await self._test_and_land(base, included)

    async def _test_and_land(self, base: str, included: list[tuple[dict, str]]) -> None:
        rt, L, repo = self.rt, self.rt.core.ledger, self.rt.repo
        tip = included[-1][1]
        ids = [mr["id"] for mr, _ in included]
        for mr_id in ids:
            await L.mr_status(rt.run_id, mr_id, "testing")
        spec = self.spec
        assert spec is not None
        spec_change = any(mr["protected"] for mr, _ in included)
        if spec_change:                                   # an approved spec change is graded with the spec it proposes
            try:
                spec = await self._spec_at(tip)
                problems = validate_spec(spec, *about(len(self.spec.features if self.spec else spec.features)))
            except Exception as e:  # noqa: BLE001
                problems = [f"{type(e).__name__}: {e}"]
            if problems:
                await self._refuse(included[0][0], "rejected", "the changed spec is not well-formed:\n- " + "\n- ".join(problems))
                return
        gate = await L.gate_start(rt.run_id, "merge", tip, base, ids)
        await repo.update_ref(f"refs/gate/{gate}", tip)
        grade = await rt.grader.grade(f"refs/gate/{gate}", spec, rt.cfg.gate_timeout_s)
        await repo.delete_ref(f"refs/gate/{gate}")
        passing = await rt.passing_features()
        regressions = sorted(f for f in passing if grade.ok and not grade.results.get(f, False) and f in spec.feature_ids)
        ok = grade.ok and not regressions
        newly = sorted(f for f in grade.passed if f not in passing) if ok else []
        await L.gate_finish(rt.run_id, gate, "passed" if ok else "failed", grade.results if grade.ok else None,
                            regressions, newly, grade.log)
        if not ok:
            if len(included) > 1:                         # find the culprit: retry the halves on their own
                for mr, _ in included:
                    await L.mr_status(rt.run_id, mr["id"], "queued")
                half = len(included) // 2
                await self._process([mr for mr, _ in included[:half]])
                await self._process([mr for mr, _ in included[half:]])
                return
            mr = included[0][0]
            why = (f"the product failed at `{grade.stage}`" if not grade.ok else
                   "these features pass on main and would stop passing: " + ", ".join(regressions))
            await self._refuse(mr, "rejected", f"{why}.\n\n{self._excerpt(grade)}", gate)
            return
        try:
            await repo.update_ref("refs/heads/main", tip, base)
        except GitError:                                  # main moved under us (should not happen: single writer)
            for mr, _ in included:
                await L.mr_status(rt.run_id, mr["id"], "queued")
            return
        if spec_change:
            self.spec = spec
            await rt.core.db.kv_set(f"spec:{rt.run_id}", tip)
            await L.features_set(rt.run_id, spec.features, rt.iteration)
            rt.features = spec.features
            row = await rt.core.db.fetchrow("SELECT spec_version FROM runs WHERE id = ?", [rt.run_id])
            await L.run_patch(rt.run_id, spec_version=(row["spec_version"] if row else 0) + 1)
        prev = base
        for mr, commit in included:
            mine = [f for f in newly if self._mentions(mr, f)] or (newly if len(included) == 1 else [])
            await L.mr_status(rt.run_id, mr["id"], "merged", merged_sha=commit, gate_id=gate, features=mine)
            files, ins, dels = await repo.shortstat(prev, commit)
            L.commit(rt.run_id, commit, f"Merge !{mr['id']}: {mr['title']}", mr["agent_id"], mr["id"], files, ins, dels)
            prev = commit
            rt.notify_agent(mr["agent_id"], "mr", f"Merge request !{mr['id']} ({mr['title']}) was merged into main."
                            + (f" Newly passing on main: {', '.join(mine)}." if mine else ""), main=tip)
            if mr["pr_number"]:
                self._spawn(rt.github_comment(mr, f"Merged by the factory merge job (gate #{gate}): "
                                              f"{len(grade.passed)}/{len(grade.results)} acceptance features pass."
                                              + (f" Newly passing: {', '.join(mine)}." if mine else "")))
        agents = sorted({mr["agent_id"] for mr, _ in included})
        for f in newly:
            owners = [mr for mr, _ in included if self._mentions(mr, f)] or [mr for mr, _ in included]
            await L.feature_status(rt.run_id, f, True, tip, sorted({m["agent_id"] for m in owners}) or agents,
                                   [m["id"] for m in owners])
        rt.publish()
        await rt.on_main_moved(tip, grade)

    @staticmethod
    def _mentions(mr: dict, feature: str) -> bool:
        text = f"{mr['title']} {mr['branch']} {mr['body']}".upper()
        return feature in FEATURE_ID_RE.findall(text) or feature.lower() in mr["branch"].lower()

    @staticmethod
    def _excerpt(grade: Grade) -> str:
        failing = [f for f, ok in grade.results.items() if not ok]
        head = f"Gate log (tail). Failing features in this run: {', '.join(failing[:40]) or 'n/a'}\n"
        return head + grade.log[-3500:]

    async def _refuse(self, mr: dict, status: str, reason: str, gate: int | None = None, limit: int = 6000) -> None:
        rt = self.rt
        fields: dict[str, Any] = {"reason": reason[:limit]}
        if gate is not None:
            fields["gate_id"] = gate
        await rt.core.ledger.mr_status(rt.run_id, mr["id"], status, **fields)
        first = reason.splitlines()[0][:400]
        rt.notify_agent(mr["agent_id"], "mr", f"Merge request !{mr['id']} ({mr['title']}) was refused: {first} "
                                              f"Run `mr status {mr['id']}` for the details.")
        if mr.get("pr_number"):
            self._spawn(rt.github_comment(mr, f"Refused by the factory merge job ({status}):\n\n```\n{reason[:3000]}\n```"))

    # ------------------------------------------------------------------ spec changes
    async def _review_spec_change(self, mr: dict) -> None:
        rt, repo = self.rt, self.rt.repo
        base = await repo.rev("refs/heads/main")
        head = await repo.rev(f"refs/heads/{mr['branch']}")
        if base is None or head is None:
            await self._refuse(mr, "rejected", "the branch no longer exists")
            return
        mb = await repo.merge_base(base, head) or base
        diff = await repo.git("diff", "--unified=6", mb, head, "--", *SPEC_PATHS, ".github")
        spec_md = await repo.show(base, SPEC_FILE) or ""
        rulings = "\n".join(await rt.rulings()) or "(none)"
        user = (f"Merge request !{mr['id']} by agent {mr['agent_id']}: {mr['title']}\n\n{mr['body']}\n\n"
                f"<disputes_resolved_by_a_person>\n{rulings}\n</disputes_resolved_by_a_person>\n\n"
                f"<spec_md>\n{spec_md[:60000]}\n</spec_md>\n\n<diff_of_spec_owned_files>\n{diff[:60000]}\n</diff_of_spec_owned_files>")
        system = JUDGE_SYSTEM + prompts.reasons_language(rt.rounds[-1]["brief"], "your `reason`",
                                                         "whether the change is acceptable")
        try:
            verdict, usage = await rt.llm.json(model=rt.cfg.models.judge, system=system, user=user, schema=JUDGE_SCHEMA,
                                               max_tokens=1200, reasoning_tokens=JUDGE_REASONING_TOKENS, patience_s=300)
            rt.charge(usage, None, "judge")
        except Exception as e:  # noqa: BLE001 - no verdict, no change to the spec
            await self._refuse(mr, "rejected", f"the spec change could not be reviewed ({type(e).__name__}); file a dispute "
                                               "with `factory dispute` if the test is wrong")
            return
        if not verdict.get("approve"):
            await self._refuse(mr, "rejected", "spec change not accepted: " + str(verdict.get("reason", ""))[:1500]
                               + " If you believe the test is wrong, `factory dispute <feature> \"<reason>\"` puts it in "
                                 "front of a human.")
            return
        await rt.core.ledger.mr_status(rt.run_id, mr["id"], "queued", reason="spec change accepted by the judge: "
                                       + str(verdict.get("reason", ""))[:1500])
        rt.core.ledger.moment(rt.run_id, "spec", f"spec change accepted (!{mr['id']})", str(verdict.get("reason", ""))[:400],
                              mr["agent_id"])
        self.kick()

    # ------------------------------------------------------------------ `mr` command line
    async def cli(self, agent_id: str, argv: list[str], extra: dict[str, Any]) -> tuple[int, str, str]:
        rt, db = self.rt, self.rt.core.db
        if not argv or argv[0] in ("help", "-h", "--help"):
            return 0, MR_HELP, ""
        cmd, rest = argv[0], argv[1:]
        if cmd == "create":
            ap = argparse.ArgumentParser(prog="mr create", add_help=False, exit_on_error=False)
            ap.add_argument("--title", "-t")
            ap.add_argument("--body", "-b", default="")
            ap.add_argument("--branch")
            try:
                a = ap.parse_args(rest)
            except (argparse.ArgumentError, SystemExit) as e:
                return 2, "", f"mr create: {e}\n{MR_HELP}"
            if not a.title:
                return 2, "", "mr create: --title is required\n"
            git = extra.get("git") or {}
            branch = a.branch or git.get("branch")
            prefix = agent_branch_prefix(agent_id)
            if not branch or branch == "HEAD":
                return 2, "", "mr create: could not tell which branch you are on; pass --branch agent/<you>/<topic>\n"
            if not branch.startswith(prefix):
                return 1, "", f"mr create: you can only request merges of your own branches ({prefix}<topic>), not {branch}\n"
            head = await rt.repo.rev(f"refs/heads/{branch}")
            if head is None:
                return 1, "", f"mr create: branch {branch} has not been pushed (git push origin {branch})\n"
            if not a.branch and git.get("head") and git["head"] != head:
                return 1, "", (f"mr create: your local HEAD ({git['head'][:10]}) differs from the pushed {branch} ({head[:10]}); "
                               "push first\n")
            main = await rt.repo.rev("refs/heads/main")
            if main is not None and await rt.repo.is_ancestor(head, main):
                return 1, "", f"mr create: {branch} has nothing that is not already in main\n"
            base = (await rt.repo.merge_base(main, head) if main else None) or "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
            paths = await rt.repo.changed_paths(base, head)
            files, ins, dels = await rt.repo.shortstat(base, head)
            protected = main is not None and any(is_protected(p) for p in paths)
            open_mr = await db.fetchrow(
                "SELECT id, status FROM merge_requests WHERE run_id = ? AND branch = ? AND status IN ('queued', 'spec_review') "
                "ORDER BY id DESC LIMIT 1", [rt.run_id, branch])
            if open_mr:
                await rt.core.ledger.mr_status(rt.run_id, open_mr["id"], "spec_review" if protected else "queued", head_sha=head)
                rt.effect(agent_id)
                self.kick()
                return 0, f"merge request !{open_mr['id']} updated to {head[:10]} and still queued\n", ""
            mr = await rt.core.ledger.mr_open(rt.run_id, agent_id, branch, head, a.title, a.body, files, ins, dels, protected)
            rt.effect(agent_id)
            self._spawn(self._open_pr(mr, branch, a.title, a.body, agent_id))
            self.kick()
            note = ("\nIt changes spec-owned files, so it goes to spec review first.\n" if protected else "\n")
            return 0, f"merge request !{mr} opened for {branch} ({files} files, +{ins} −{dels}).{note}`mr status {mr}` shows progress.\n", ""
        if cmd in ("list", "status"):
            view = await self.view(agent_id, argv)
            if view is None:
                return 1, "", "mr status: no such merge request\n"
            rt.saw(agent_id, "mr", argv, view[0])       # what it waits to see change (factory/looks.py)
            return 0, view[1], ""
        return 2, "", f"mr: unknown command {shlex.quote(cmd)}\n{MR_HELP}"

    async def view(self, agent_id: str, argv: list[str]) -> tuple[Any, str] | None:
        """`mr list` / `mr status` as `agent_id` is shown them: (what of the answer is news when it changes, the
        answer). A merge request on its way through the queue is the same news at every step: only where it ends up,
        and a new head, count. None when there is no such merge request, or for other arguments."""
        rt, db = self.rt, self.rt.core.db
        cmd, rest = (argv[0], argv[1:]) if argv else ("", [])
        if cmd == "list":
            everyone = "--all" in rest or "-a" in rest
            rows = await db.fetch(
                "SELECT id, agent_id, status, title, branch FROM merge_requests WHERE run_id = ? AND (? OR agent_id = ?) "
                "ORDER BY id DESC LIMIT 60", [rt.run_id, everyone, agent_id])
            text = "".join(f"!{r['id']:<4} {r['status']:<12} {r['agent_id']:<8} {r['title']}  [{r['branch']}]\n" for r in rows)
            return [[r["id"], settled(r["status"])] for r in rows], text or "no merge requests yet\n"
        if cmd == "status":
            if rest and rest[0].lstrip("!").isdigit():
                row = await db.fetchrow("SELECT * FROM merge_requests WHERE run_id = ? AND id = ?", [rt.run_id, int(rest[0].lstrip("!"))])
            else:
                row = await db.fetchrow("SELECT * FROM merge_requests WHERE run_id = ? AND agent_id = ? ORDER BY id DESC LIMIT 1",
                                        [rt.run_id, agent_id])
            if row is None:
                return None
            out = (f"!{row['id']}  {row['status']}  {row['title']}\nbranch {row['branch']} @ {row['head_sha'][:10]} by {row['agent_id']}"
                   f"  ({row['files']} files, +{row['insertions']} −{row['deletions']})\n")
            if row["merged_sha"]:
                out += f"merged as {row['merged_sha'][:10]}" + (f"; newly passing: {', '.join(row['features'])}" if row["features"] else "") + "\n"
            if row["reason"]:
                out += f"\n{row['reason']}\n"
            return [row["id"], settled(row["status"]), row["head_sha"], row["merged_sha"], row["reason"]], out
        return None

    async def _open_pr(self, mr: int, branch: str, title: str, body: str, agent_id: str) -> None:
        rt = self.rt
        remote = rt.remote
        if not remote or not rt.github.configured:
            return
        try:
            if not await rt.publisher.flush() or rt.remote != remote:     # not pushed, or the run has left that repository
                return
            pr = await rt.github.open_pr(remote, branch, f"!{mr} {title}",
                                         f"{body}\n\n---\nFactory merge request !{mr} by agent `{agent_id}` (run `{rt.run_id}`).")
            if pr:
                await rt.core.ledger.mr_pr(rt.run_id, mr, pr[0], pr[1])
        except Exception as e:  # noqa: BLE001 - GitHub is the public record, not the gate: failures do not block merging
            log.warning("opening the pull request for !%s failed: %s", mr, e)
