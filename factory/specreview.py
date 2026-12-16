"""Adversarial review of a spec, before it becomes main.

The planner checks its own spec, and the merge job checks the mechanics: well-formed, the suite runs, every feature
fails on the scaffold. Neither asks the two questions that decide what a run is worth — could a correct product fail
these tests, and could an unbuilt one pass them? This reviewer does. It never sees the planner's conversation; it gets
the brief, SPEC.md and the tests, and is told to break the spec and to prove each break with a counterexample: the
correct implementation a test would reject, or the stub it would accept. The features are reviewed a group at a
time, one model call per group; one more call reads the spec against the brief the way the customer would.

`blocker` and `major` findings send the spec back to the planner (MergeJob). What the planner changes and answers is
reviewed once more; what is still open after that is for a person to decide.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from .gateway.llm import AnswerCutOff, LLMResult
from .grader import Spec
from .models import ACCEPTANCE_DIR, FACTORY_FILE, FEATURE_ID_RE, MATERIALS_DIR, SPEC_FILE, TEST_FILE_RE

log = logging.getLogger("factory.specreview")

KINDS = ["beyond_spec", "weak", "flaky", "unverifiable", "gap", "contradiction"]
SEVERITIES = ["blocker", "major", "minor"]
GATING = ("blocker", "major")           # these send a spec back; `minor` is recorded and shown
GROUP_FEATURES = 10                     # features per call: few enough for each test to be read line by line
GROUP_CHARS = 70_000
# A group's answer is a few thousand tokens; the reasoning that finds the counterexamples is several times that, and it
# counts against the same limit (LLM.json).
ANSWER_TOKENS = 8_000
REASONING_TOKENS = 20_000
CONCURRENCY = 6
SUPPORT_CHARS = 160_000                 # conftest.py, helper modules, acceptance/README.md
MATERIALS_LISTED = 150                  # files of the reference material named to the reviewer
MATERIALS_README_CHARS = 20_000

SYSTEM = """You are the adversarial reviewer of a software factory. A planner agent has turned a brief into a spec: `SPEC.md`
(the product contract), `features.json` (the acceptance checklist) and `acceptance/` (black-box pytest files, one per
feature). When the spec is accepted, a team of AI agents builds the product, each in a workspace of its own, and a grader
decides which features are done by running these tests against the team's `main` branch — and nothing else. The team
cannot change the tests. Whatever is wrong in them now is paid for later: a test that asks for more than SPEC.md
states turns a correct product red and stops the team; a test that a stub can pass turns an unbuilt feature green.

How the grader runs them: it builds the product, starts one instance of it (told its `$PORT`, and a `$DATA_DIR` to
keep its state in) and runs the whole suite against that instance, four workers in parallel. The tests reach the
product from outside only — HTTP, WebSocket, a headless browser at `$BASE_URL`. They cannot read its files, its
database, its logs or its environment, and they cannot stop or restart it.

The planner has checked its own work, and the factory has checked the mechanics (the files are well-formed, the suite
runs, every feature fails against the empty scaffold). You are the only one who reads the tests against the spec and
the spec against the brief with no stake in either. Your job is to break the spec, and to prove each break.

## Reviewing features

Take every feature you are given through two attacks.

1. The honest engineer. You have SPEC.md and nothing else, and you build the feature correctly, in any way the spec
   allows. Does every test pass? Look for what a test expects and SPEC.md does not state, or states differently: an
   order, an exact wording or format, a status code, a field, a selector or `data-testid`, a timing, a size, a
   default. And for tests that are defective in themselves: they cannot pass for any implementation, misuse the test
   library, depend on another test's data or on the order of tests, on the wall clock, on a fixed sleep, or on a
   product instance to themselves (the suite runs in 4 parallel workers against one running product).
   -> kind `beyond_spec` when a correct product fails the test; `flaky` when it fails some of the time.
2. The lazy engineer. You want the feature counted as done for the least work. What is the cheapest thing that passes
   every test in the file and still does not do what the feature's title, its description and SPEC.md require? A
   constant response, an echo of the request, a placeholder element with the right id, a handler that ignores its
   input, demo data shaped to the one number a test checks. Only stubs count: an implementation that would have to
   recognise this test's own input values is not a finding, and neither is "more cases could be tested".
   -> kind `weak`.

And wherever you see it:
- `unverifiable`: SPEC.md or a test asserts a specific fact about the world outside the product — another company's
  product, an API, a version, a price, a name, a date, a figure — that the brief does not give (nor reference
  material that came with it, when you are told there is some). Nothing shown to you says where the planner took it
  from, so it may be a guess, and a product that is right about the world would fail the test. Only a person can
  check it. (What the planner could see for itself is not a guess: the toolchains and packages installed on the
  machine it worked on, which is the team's and the grader's too.)
- `contradiction`: two statements that cannot both hold — within SPEC.md, between SPEC.md and a test, or between
  SPEC.md and features.json.

## Reviewing coverage

When you are asked for the coverage review instead, attack the spec as the customer who wrote the brief:
- `gap`: something the brief asks for that SPEC.md leaves out or waters down; or something SPEC.md makes part of the
  contract that no feature's tests would notice missing (judge by the titles and descriptions of the checklist).
  What only a test of another kind could check — that data survives a restart, where a file is kept, a command-line
  flag, a start-up switch — lies beyond this suite: report it as `minor`, for the person who approves the spec to
  know, and do not ask for a test that breaks the grader's limits.
- `contradiction`: SPEC.md against the brief, or against itself.
- `unverifiable`, as above, for what SPEC.md itself asserts.

## What a finding is

Every finding carries its proof, concrete enough that someone with the repository open can check it in two minutes.
- `feature`: the feature id, or an empty string when the finding is about the spec as a whole.
- `where`: the test file with line numbers and the SPEC.md section the test should have followed, or
  "SPEC.md: not stated".
- `claim`: what is wrong, in one or two sentences.
- `evidence`: the counterexample. For `beyond_spec` and `flaky`: the correct implementation, or the circumstance,
  under which the test fails, and the assertion that fails. For `weak`: the stub, described exactly enough to write
  it, and why every test in the file passes against it. For `unverifiable`: the asserted fact, and that the brief does
  not contain it. For `gap`: the brief's words, and what is missing. For `contradiction`: both statements, quoted,
  with where each one is.
- `fix`: the smallest change to SPEC.md or to the test that removes the problem without weakening what is verified.
- `earlier`: 0, unless you are told otherwise below.

Write `claim`, `evidence` and `fix` in the language of the brief — of this round's instruction, when the spec is a
revision. Code, file names and what you quote from the spec or the tests stay as they are.

Before you report `beyond_spec`, search SPEC.md for the expectation: the whole document, not only the section the
test names. If SPEC.md states it, there is no finding. `acceptance/conftest.py` and the helper modules are part of
the tests, not of the contract: what only they say, SPEC.md has not said. If you cannot state the counterexample,
there is no finding.

Severity:
- `blocker`: a correct product cannot pass the test, or must go against SPEC.md to pass it; or the behaviour the
  feature is named for is not verified at all; or SPEC.md contradicts the brief, or itself, about something the team
  has to build; or something central to the brief is missing.
- `major`: a reasonable correct implementation is likely to trip on it; or a substantial part of the feature can be
  left out without any test noticing.
- `minor`: real, but unlikely to matter, or beyond what this suite can check. Report one only when its fix is a
  single line, or when the person who approves the spec has to know it.

Do not report: style, or how the tests are organised; internals that the spec leaves to the team, or black-box tests
not looking at them; a missing test for something no reasonable team would get wrong; anything you would have to
guess at. A sound feature gets no finding, and an empty list is a good answer. A wrong finding costs the planner a
round of work, so be sure of each one — and when a counterexample holds, do not talk yourself out of it: report it
at the severity the rules above give, however good the rest of the spec is."""

SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {"findings": {"type": "array", "items": {
        "type": "object",
        "properties": {"feature": {"type": "string"}, "kind": {"type": "string", "enum": KINDS},
                       "severity": {"type": "string", "enum": SEVERITIES}, "where": {"type": "string"},
                       "claim": {"type": "string"}, "evidence": {"type": "string"}, "fix": {"type": "string"},
                       "earlier": {"type": "integer"}},
        "required": ["feature", "kind", "severity", "where", "claim", "evidence", "fix", "earlier"],
        "additionalProperties": False}}},
    "required": ["findings"], "additionalProperties": False}

_LIMITS = {"where": 300, "claim": 700, "evidence": 1800, "fix": 700}


@dataclass
class Review:
    findings: list[dict[str, Any]] = field(default_factory=list)   # numbered `n` from 1, the worst first
    unreviewed: list[str] = field(default_factory=list)            # groups the reviewer gave no answer for, and why
    calls: int = 0
    cost: float = 0.0
    seconds: float = 0.0

    @property
    def gating(self) -> list[dict[str, Any]]:
        return [f for f in self.findings if f["severity"] in GATING]

    @property
    def blockers(self) -> list[dict[str, Any]]:
        return [f for f in self.findings if f["severity"] == "blocker"]

    def summary(self) -> str:
        counts = [(s, sum(1 for f in self.findings if f["severity"] == s)) for s in SEVERITIES]
        text = ", ".join(f"{n} {s}" for s, n in counts if n) or "no findings"
        return text + (f"; {len(self.unreviewed)} group(s) not reviewed" if self.unreviewed else "")


def render(findings: list[dict[str, Any]], limit: int = 14_000) -> str:
    """Findings as the planner (and a person) reads them. Cut at `limit` characters, whole findings only."""
    out: list[str] = []
    size = 0
    for f in findings:
        head = f"#{f['n']} [{f['severity']} · {f['kind']}] {f['feature'] or 'spec'} — {f['where']}"
        if f.get("earlier"):
            head += f"  (still open: was #{f['earlier']})"
        text = f"{head}\n   {f['claim']}\n   Proof: {f['evidence']}\n   Fix: {f['fix']}"
        if size + len(text) > limit and out:
            out.append(f"… and {len(findings) - len(out)} more (the ones above are the most severe).")
            break
        out.append(text)
        size += len(text) + 2
    return "\n\n".join(out)


def _numbered(text: str) -> str:
    return "\n".join(f"{n:4d}: {line}" for n, line in enumerate(text.splitlines(), 1))


def _text(spec: Spec, path: str) -> str:
    return spec.files.get(path, b"").decode("utf-8", "replace")


async def materials_note(repo: Any, commit: str) -> str:
    """What a review is told about the reference material in the repository at `commit`: its files by name and its
    README. The material itself is not shown — a book is too much to read with every call."""
    paths = await repo.ls(commit, MATERIALS_DIR)
    if not paths:
        return ""
    listed = "\n".join(paths[:MATERIALS_LISTED])
    if len(paths) > MATERIALS_LISTED:
        listed += f"\n… and {len(paths) - MATERIALS_LISTED} more"
    readme = (await repo.show(commit, f"{MATERIALS_DIR}/README.md") or "(none)")[:MATERIALS_README_CHARS]
    return (f"<materials>\nReference material came with the brief: {len(paths)} files under `{MATERIALS_DIR}/` in the "
            "repository. The planner worked from them and the team has them. What SPEC.md or a test takes from them is "
            "given, as if the brief said it: it is not `unverifiable`. You are shown their names and their README, not "
            "what is in them — do not report a fact as wrong, or as absent from them, on the strength of what you "
            f"cannot see.\n<files>\n{listed}\n</files>\n<readme>\n{readme}\n</readme>\n</materials>")


def _context(briefs: list[str], spec_md: str, spec: Spec, materials: str = "") -> str:
    """What every call of one review shares (and so reads from the prompt cache after the first)."""
    if len(briefs) == 1:
        brief = f"<brief>\n{briefs[0].strip()}\n</brief>"
    else:
        earlier = "\n\n".join(f"Round {n}:\n{b.strip()}" for n, b in enumerate(briefs[:-1], 1))
        brief = (f"The product was built over {len(briefs) - 1} earlier round(s), each from an instruction; this spec is "
                 f"the revision for a new one.\n<earlier_instructions>\n{earlier}\n</earlier_instructions>\n"
                 f"<brief round=\"{len(briefs)}\">\n{briefs[-1].strip()}\n</brief>")
    if materials:
        brief += "\n\n" + materials
    support: list[str] = []
    room = SUPPORT_CHARS
    for path in sorted(spec.files):
        name = path.rsplit("/", 1)[-1]
        if not path.startswith(ACCEPTANCE_DIR + "/") or TEST_FILE_RE.match(name) or b"\0" in spec.files[path]:
            continue
        body = _text(spec, path)
        if len(body) > room:
            support.append(f"<file path=\"{path}\">\n(left out: {len(body):,} characters)\n</file>")
            continue
        room -= len(body)
        support.append(f"<file path=\"{path}\">\n{body}\n</file>")
    return (f"{brief}\n\n<spec_md>\n{spec_md}\n</spec_md>\n\n<factory_yaml>\n{_text(spec, FACTORY_FILE)}\n</factory_yaml>\n\n"
            f"<acceptance_support>\n" + "\n".join(support) + "\n</acceptance_support>")


def _groups(features: list[dict[str, Any]], spec: Spec) -> list[list[dict[str, Any]]]:
    """Groups small enough to be read closely. The features of one category stay together where they fit (their tests
    share an idiom and a section of SPEC.md); small categories share a group."""
    by_category: dict[str, list[dict[str, Any]]] = {}
    for f in features:
        by_category.setdefault(str(f.get("category") or ""), []).append(f)

    def size(f: dict[str, Any]) -> int:
        return sum(len(spec.files.get(t, b"")) for t in f.get("tests") or [])

    groups: list[list[dict[str, Any]]] = []
    group: list[dict[str, Any]] = []
    chars = 0
    for members in by_category.values():
        if group and (len(group) + len(members) > GROUP_FEATURES or chars + sum(map(size, members)) > GROUP_CHARS):
            groups.append(group)
            group, chars = [], 0
        for f in members:
            if group and (len(group) >= GROUP_FEATURES or chars + size(f) > GROUP_CHARS):
                groups.append(group)
                group, chars = [], 0
            group.append(f)
            chars += size(f)
    if group:
        groups.append(group)
    return groups


def _feature_block(f: dict[str, Any], spec: Spec) -> str:
    files = "\n".join(f"<file path=\"{t}\">\n{_numbered(_text(spec, t))}\n</file>" for t in f.get("tests") or [])
    return f"<feature id=\"{f['id']}\">\n{json.dumps(f, ensure_ascii=False)}\n{files}\n</feature>"


def _second_look(earlier: list[dict[str, Any]], answer: str, changed: list[str]) -> str:
    """What a call of the second review is told on top of its task."""
    listed = render(earlier, 30_000) if earlier else "(none for this part of the spec)"
    return ("\n\nThis spec was reviewed before and sent back to the planner. The findings then, for this part of it:\n\n"
            f"{listed}\n\nThe planner's answer:\n<answer>\n{answer.strip() or '(no answer was given)'}\n</answer>\n\n"
            f"Files changed since that review: {', '.join(changed) or 'none'}. What you are shown is the spec as it is now.\n\n"
            "For each earlier finding: drop it if the change fixes it, or if the answer shows from SPEC.md that it was "
            "never a problem. If it still holds, report it again with `earlier` set to its number — and if the fix made "
            "the test weaker instead of right, say so. Report a new finding (`earlier` 0) only for a blocker or major "
            "problem in what changed.")


def _clean(raw: Any, allowed: set[str], origin: str, known: set[int]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for f in (raw or {}).get("findings") or []:
        if not isinstance(f, dict) or f.get("kind") not in KINDS or f.get("severity") not in SEVERITIES:
            continue
        ids = FEATURE_ID_RE.findall(str(f.get("feature") or "").upper())
        feature = next((i for i in ids if i in allowed), "")
        earlier = f.get("earlier") if isinstance(f.get("earlier"), int) and f.get("earlier") in known else 0
        out.append({"feature": feature, "kind": f["kind"], "severity": f["severity"], "origin": origin, "earlier": earlier,
                    **{k: " ".join(str(f.get(k) or "").split())[:n] for k, n in _LIMITS.items()}})
    return out


async def review(llm: Any, model: str, *, briefs: list[str], spec_md: str, spec: Spec, scope: list[str] | None = None,
                 earlier: list[dict[str, Any]] | None = None, answer: str = "", changed: list[str] | None = None,
                 on_call: Callable[[LLMResult], None] | None = None, effort: str | None = None,
                 materials: str = "") -> Review:
    """Review `spec` (with its SPEC.md) against `briefs` — the instructions of the run's rounds, the current one last.

    `scope` limits the two attacks to these features (a later round's revision: what it added or rewrote); the
    coverage review always sees the whole checklist. `earlier` makes this a second look: the findings that sent the
    spec back, the planner's `answer` (the body of its new merge request) and the paths `changed` since. Then only
    the features with an earlier finding or a changed test are read again.

    `materials` is what `materials_note` says about the reference material of the run, when it has some.
    `on_call` is given the result of every model call (to charge it). A group the model gives no answer for is listed
    in `Review.unreviewed`; the review does not fail as a whole."""
    t0 = time.monotonic()
    out = Review()
    second = earlier is not None
    earlier, changed = earlier or [], changed or []
    known = {f["n"] for f in earlier}
    ids = {f["id"] for f in spec.features}
    system = SYSTEM + "\n\n" + _context(briefs, spec_md, spec, materials)

    wanted = set(ids) if scope is None else set(scope) & ids
    if second:
        touched = {f["id"] for f in spec.features if any(t in changed for t in f.get("tests") or [])}
        wanted &= {f["feature"] for f in earlier if f["origin"] == "features"} | touched
    features = [f for f in spec.features if f["id"] in wanted]

    def paid(res: LLMResult) -> None:
        out.calls += 1
        out.cost += res.cost
        if on_call is not None:
            on_call(res)

    async def ask(label: str, user: str, allowed: set[str], origin: str) -> list[dict[str, Any]]:
        """One call. A failure is tried once more and then reported as `unreviewed`; an answer cut off at the output
        limit is the caller's to handle (the call was paid for all the same)."""
        for attempt in (1, 2):
            try:
                raw, res = await llm.json(model=model, system=system, user=user, schema=SCHEMA, max_tokens=ANSWER_TOKENS,
                                          reasoning_tokens=REASONING_TOKENS, patience_s=600, effort=effort)
            except AnswerCutOff as e:
                if e.result is not None:
                    paid(e.result)
                raise
            except Exception as e:  # noqa: BLE001 - a failed call is reported, it does not end the review
                if attempt == 2:
                    out.unreviewed.append(f"{label}: {type(e).__name__}")
                    log.warning("spec review of %s failed: %s", label, e)
            else:
                paid(res)
                return _clean(raw, allowed, origin, known)
        return []

    async def group(members: list[dict[str, Any]]) -> list[dict[str, Any]]:
        mine = {f["id"] for f in members}
        label = f"{members[0]['id']}–{members[-1]['id']}" if len(members) > 1 else members[0]["id"]
        note = ""
        if scope is not None:
            note = (" They are the features this revision of the spec adds, or whose tests it rewrote; the rest of the "
                    "checklist was reviewed before and is unchanged.")
        user = (f"Review these {len(members)} feature(s): {', '.join(sorted(mine))}.{note} Test files are shown with line "
                "numbers.\n\n" + "\n\n".join(_feature_block(f, spec) for f in members))
        if second:
            user += _second_look([f for f in earlier if f["feature"] in mine and f["origin"] == "features"], answer,
                                 [p for p in changed if p == SPEC_FILE or any(p in (f.get("tests") or []) for f in members)])
        try:
            return await ask(label, user, mine, "features")
        except AnswerCutOff as e:
            if len(members) == 1:
                out.unreviewed.append(f"{label}: AnswerCutOff")
                log.warning("spec review of %s was cut off: %s", label, e)
                return []
            half = len(members) // 2            # too much to say about this group in one answer: take it in two
            return [f for part in await asyncio.gather(group(members[:half]), group(members[half:])) for f in part]

    async def coverage() -> list[dict[str, Any]]:
        new = set(scope or ())
        listing = "\n".join(f"- {f['id']}{' *' if f['id'] in new else ''} [{f.get('category') or 'general'}] {f['title']}: "
                            f"{f.get('description') or ''}" for f in spec.features)
        user = f"Coverage review. The whole acceptance checklist ({len(spec.features)} features):\n\n{listing}\n\n"
        if scope is None:
            user += "Read the brief as the customer who wrote it, then SPEC.md, then this checklist."
        else:
            user += ("This spec is a revision: the features marked * are the ones it adds, or whose tests it rewrote. Read "
                     "this round's instruction as the customer who wrote it, then what the revision does about it. Report "
                     "what the instruction asks for and the revision leaves out or waters down, and where the revision "
                     "contradicts itself, the instruction, or an earlier instruction it was not asked to undo. What the "
                     "earlier rounds settled and this instruction does not touch is not under review.")
        if second:
            user += _second_look([f for f in earlier if f["origin"] == "coverage"], answer,
                                 [p for p in changed if p in (SPEC_FILE, "features.json")])
        try:
            return await ask("coverage", user, ids, "coverage")
        except AnswerCutOff as e:
            out.unreviewed.append("coverage: AnswerCutOff")
            log.warning("the coverage review was cut off: %s", e)
            return []

    found: list[dict[str, Any]] = []
    groups = _groups(features, spec)
    # The first call writes the shared context to the prompt cache; the others, started after it, read it from there.
    first = coverage() if not second or any(f["origin"] == "coverage" for f in earlier) else None
    if first is None and groups:
        first, groups = group(groups[0]), groups[1:]
    if first is not None:
        found += await first
    gate = asyncio.Semaphore(CONCURRENCY)

    async def limited(members: list[dict[str, Any]]) -> list[dict[str, Any]]:
        async with gate:
            return await group(members)

    for part in await asyncio.gather(*(limited(g) for g in groups)):
        found += part
    order = {f["id"]: n for n, f in enumerate(spec.features)}
    found.sort(key=lambda f: (SEVERITIES.index(f["severity"]), order.get(f["feature"], -1), KINDS.index(f["kind"])))
    out.findings = [{"n": n, **f} for n, f in enumerate(found, 1)]
    out.seconds = round(time.monotonic() - t0, 1)
    return out
