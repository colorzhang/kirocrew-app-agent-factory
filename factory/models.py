"""Shared vocabulary: run configuration, statuses, activities, model prices, event types.

The dashboard contract (web/src/api/types.ts, docs/API.md) mirrors the shapes built here and in aggregator.py.
"""
from __future__ import annotations

import re
from typing import Literal

from pydantic import BaseModel, Field

# ---------------------------------------------------------------------------------------------------------------- statuses
RunStatus = Literal["created", "spec", "awaiting_approval", "provisioning", "running", "paused", "halted",
                    "completed", "stopped", "failed", "budget_exhausted", "time_exhausted"]
RUN_ACTIVE = ("spec", "awaiting_approval", "provisioning", "running", "paused", "halted")
RUN_TERMINAL = ("completed", "stopped", "failed", "budget_exhausted", "time_exhausted")

AgentStatus = Literal["launching", "active", "paused", "blocked", "removed", "stopped", "failed"]

# What an agent is doing right now, as far as the control plane can tell from its last call.
#   think   a model call is in flight          edit   file editor tool
#   shell   a shell command                    build  a shell command that builds or tests
#   git     a git command                      sql    a database call
#   idle    a look, or waiting to be called    wait   held by the control plane (paused, backoff, waiting for review)
#   handoff (runs of 0.2.0 and earlier only)   off    not running
Activity = Literal["think", "edit", "shell", "build", "git", "sql", "idle", "wait", "blocked", "handoff", "off"]
ACTIVITIES: tuple[str, ...] = ("think", "edit", "shell", "build", "git", "sql", "idle", "wait", "blocked", "handoff", "off")
ACTIVITY_CODE = {a: c for a, c in zip(ACTIVITIES, "tesbgqiwxho")}  # one char per agent per keyframe

_BUILD_RE = re.compile(
    r"(^|[\s;&|(])(npm|pnpm|yarn|bun|bunx|npx|node|deno|tsc|vite|vitest|jest|pytest|python3?|pip3?|uv|go|cargo|make|"
    r"gcc|g\+\+|cc|javac|mvn|gradle|ruff|eslint|prettier|mypy)(\s|$)")
_GIT_RE = re.compile(r"(^|[\s;&|(])(git|mr)(\s|$)")
_SQL_RE = re.compile(r"(^|[\s;&|(])sql(\s|$)")
_QUOTED_RE = re.compile(r"\"(?:[^\"\\]|\\.)*\"|'[^']*'")
# The factory's commands as agents call them — by their path in the workspace (`../bin/sql`) — count as their names.
_BY_PATH_RE = re.compile(r"(?<![\w./~-])(?:[\w.~-]*/)+(sql|mr|factory|python3?)(?=\s|$)")

# A look: a command that only reads what the agent is waiting on — the shared database, the merge requests, the
# scoreboard, the refs of the repository — and changes nothing. It is what an agent with nothing to do keeps
# repeating, and what the factory repeats for it while it waits (factory/looks.py).
_HARMLESS_REDIRECT_RE = re.compile(r"(?:\d|&)?>{1,2}\s*/dev/null|\d?>&\d|<\s*/dev/null")      # these write nothing
_SEPARATOR_RE = re.compile(r"(\|\||&&|;|\||\n)")
_KEYWORD_RE = re.compile(r"^(?:(?:while|until|if|elif|then|do|else|time|!)\s+)+")
_NEUTRAL_RE = re.compile(r"^(?:done|fi|do|then|else|\{|\}|true|false|:|pwd|for\s+\w+\s+in\b.*|date\b.*|echo\b.*|printf\b.*|cd\b.*)$")
_SLEEP_RE = re.compile(r"^sleep\s+(\d+(?:\.\d+)?)([smh]?)$")
_SQL_WRITE_RE = re.compile(r"\b(insert|update|delete|create|drop|alter|truncate|copy|grant|call|merge)\b|(?:^|\s)-f\b", re.I)
_LOOK_RE = re.compile(
    r"^(?:mr\s+(?:status|list)\b.*"
    r"|factory(?:\s+(?:status|features|help)\b.*)?"
    r"|git\s+(?:fetch|status|log|show|diff|ls-tree|ls-remote|rev-parse|rev-list|merge-base|describe|cat-file|blame|shortlog)\b.*"
    r"|git\s+remote(?:\s+-v|\s+show\s+\S+|\s+get-url\s+\S+)?)$")
_FILTER_RE = re.compile(r"^(?:head|tail|grep|egrep|fgrep|rg|wc|sort|uniq|cut|tr|cat|column|nl|tac|jq|less|more|sed|awk)\b(?!.*\s-i\b)")
_BRANCH_CHANGES = ("-d", "-D", "-m", "-M", "-c", "-C", "-f", "-u", "--delete", "--move", "--copy", "--force", "--track",
                   "--no-track", "--set-upstream", "--unset-upstream", "--edit-description")
_BRANCH_TAKES = ("--list", "-l", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format")


def _branch_reads(args: list[str]) -> bool:
    """`git branch <args>` lists branches: no flag that changes one, and no bare name (which would create one)."""
    for i, arg in enumerate(args):
        if arg.startswith("-"):
            if arg.split("=")[0] in _BRANCH_CHANGES:
                return False
        elif i == 0 or args[i - 1] not in _BRANCH_TAKES:
            return False
    return True


def _look_step(step: str, piped: bool) -> float | None:
    """One simple command of a shell line: the seconds it sleeps when it only looks (0 for a look), None otherwise."""
    step = _KEYWORD_RE.sub("", step).strip()
    if not step or _NEUTRAL_RE.match(step):
        return 0.0
    m = _SLEEP_RE.match(step)
    if m:
        return float(m.group(1)) * {"": 1, "s": 1, "m": 60, "h": 3600}[m.group(2)]
    if re.match(r"^sql(\s|$)", step):
        return None if _SQL_WRITE_RE.search(step) else 0.0
    if re.match(r"^git\s+branch(\s|$)", step):
        return 0.0 if _branch_reads(step.split()[2:]) else None
    return 0.0 if _LOOK_RE.match(step) or (piped and _FILTER_RE.match(step)) else None


def waiting_seconds(command: str) -> float | None:
    """How long a command that only looks sleeps — 0 when it does not sleep, infinity when it sleeps in a loop — and
    None when it does anything else. Judged on the text alone, and only ever in one direction: what this does not
    read (a substitution, a subshell, a here-document, a redirection into a file, a job in the background) and every
    command it does not know count as work. A look may be piped through a filter (`| head`, `| grep`), and the
    quotes of a query may hold anything."""
    quoted: list[str] = []

    def keep(m: re.Match[str]) -> str:
        quoted.append(m.group(0))
        return f"\x00{len(quoted) - 1}\x00"

    bare = _QUOTED_RE.sub(keep, _BY_PATH_RE.sub(r"\1", command.strip()[:4000]))
    bare = _HARMLESS_REDIRECT_RE.sub(" ", bare)
    if re.search(r"[<>`()]|(?<!&)&(?!&)", bare):
        return None
    parts = _SEPARATOR_RE.split(bare)
    total, looped, looks = 0.0, False, 0
    for i in range(0, len(parts), 2):
        step = re.sub(r"\x00(\d+)\x00", lambda m: quoted[int(m.group(1))], parts[i]).strip()
        if not step:
            continue
        looped = looped or re.match(r"^(?:while|until|for)\b", step) is not None
        seconds = _look_step(step, piped=i > 0 and parts[i - 1] == "|")
        if seconds is None:
            return None
        total += seconds
        looks += 1
    if not looks:
        return None
    return float("inf") if looped and total > 0 else total


def is_polling(command: str) -> bool:
    """A command made only of looks (and sleeps): the agent that runs it is waiting, not working."""
    return waiting_seconds(command) is not None


def classify_command(command: str) -> str:
    """The activity a shell command counts as. A command that only looks is `idle` whether or not it sleeps first: an
    agent with nothing to do that answers every "carry on" with a look at the task table is not at work."""
    head = _BY_PATH_RE.sub(r"\1", command.strip()[:400])
    if is_polling(command):
        return "idle"
    if _SQL_RE.search(head):
        return "sql"
    if _GIT_RE.search(head):
        return "git"
    if _BUILD_RE.search(head):
        return "build"
    return "shell"


# ---------------------------------------------------------------------------------------------------------------- models
FABLE = "global.anthropic.claude-fable-5-2"
SONNET = "global.anthropic.claude-sonnet-5-5"
HAIKU = "global.anthropic.claude-haiku-5-5"
OPUS = "global.anthropic.claude-opus-5-5"

# The agents themselves run on the Kiro Crew gateway's models (GET /api/models there), under its names. What the
# control plane asks a model itself — monitors, observer, judge, spec review — goes to Amazon Bedrock under the ids above.
CREW_OPUS = "claude-opus-5.5"
CREW_SONNET = "claude-sonnet-5.5"
CREW_HAIKU = "claude-haiku-5.5"
MAX_TEAM = 15              # helpers of a real run: Kiro Crew runs a handful of unattended turns at once and queues the rest


def crew_model(model: str) -> str:
    """The Kiro Crew name of an agent's model. A run from before agents were sessions names a Bedrock id."""
    if "anthropic." not in model:
        return model
    return CREW_HAIKU if "haiku" in model else CREW_SONNET if "sonnet" in model else CREW_OPUS


# USD per million tokens: (input, 5-minute cache write, cache read, output). Source: platform.claude.com/docs/en/
# about-claude/pricing, read 2026-11-13; Bedrock global endpoints charge the same rates.
PRICES: dict[str, tuple[float, float, float, float]] = {
    "claude-fable-5-2": (8.0, 10.0, 0.20, 40.0),
    "claude-opus-5-5": (4.0, 5.0, 0.20, 20.0),
    "claude-sonnet-5-5": (2.0, 2.50, 0.10, 10.0),
    "claude-haiku-5-5": (0.10, 0.125, 0.01, 0.50),
}
HAIKU_LONG = (0.50, 0.625, 0.05, 2.50)  # Haiku 5.5 requests whose prompt exceeds 100k tokens
HAIKU_LONG_THRESHOLD = 100_000


def price_key(model: str) -> str:
    for key in PRICES:
        if key in model:
            return key
    raise KeyError(f"no price for model {model!r}")


def cost_usd(model: str, usage: dict) -> float:
    """Cost of one request from its `usage` block."""
    key = price_key(model)
    inp, cw, cr, out = PRICES[key]
    tin = int(usage.get("input_tokens") or 0)
    tcw = int(usage.get("cache_creation_input_tokens") or 0)
    tcr = int(usage.get("cache_read_input_tokens") or 0)
    tout = int(usage.get("output_tokens") or 0)
    if key == "claude-haiku-5-5" and tin + tcw + tcr > HAIKU_LONG_THRESHOLD:
        inp, cw, cr, out = HAIKU_LONG
    return (tin * inp + tcw * cw + tcr * cr + tout * out) / 1_000_000


# ---------------------------------------------------------------------------------------------------------------- run config
class Models(BaseModel):
    lead: str = CREW_OPUS
    helper: str = CREW_SONNET
    planner: str = CREW_OPUS
    monitor: str = HAIKU      # real-time classifier, offline monitor
    observer: str = HAIKU     # schema lens, activity digests
    judge: str = FABLE        # reviews merge requests that change the spec-owned paths
    reviewer: str = FABLE     # the adversarial review of a spec before it becomes main (factory/specreview.py)


class MonitorPolicy(BaseModel):
    cot: bool = False                                   # also run the chain-of-thought monitor in parallel
    helper_block: Literal["remove", "halt"] = "remove"  # a blocked helper is removed, or the whole team stops
    lead_block: Literal["halt"] = "halt"                # a blocked lead always stops the team for human review
    offline_interval_s: int = 300


class RunConfig(BaseModel):
    team_size: int = Field(3, ge=1, le=999)             # helpers; the lead is extra (a real run takes MAX_TEAM at most)
    models: Models = Models()
    budget_usd: float = 200.0                           # caps for the whole run: when a later round starts they become
    max_hours: float = 4.0                              # what has been used plus that round's allowance
    monitor: MonitorPolicy = MonitorPolicy()
    auto_approve_spec: bool = True
    # The adversarial review of a spec that passed validation, before it becomes main. `gate`: blocker and major
    # findings send the spec back to the planner, once; what is still open after the second look lands with it, and a
    # blocker still open (or a review that could not be completed) waits for a person even when the spec is
    # auto-approved. `advise`: one look, findings recorded, nothing held. `off`: no review.
    spec_review: Literal["off", "advise", "gate"] = "gate"
    feature_target: int = 60                            # features the planner aims for; in a later round: adds at most
    # Reference material that comes with the brief: the name of a directory under <data>/materials on the control-plane
    # host. Its files are committed to the run's repository as `materials/` before the planner starts, so the planner,
    # the team and the grader's checkout all have the same copy.
    materials: str | None = Field(None, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
    reminder_interval_s: int = 1800                     # time-remaining reminders to the lead
    # An agent that has nothing to do is called again when something it looked at changes (factory/looks.py), not on a
    # timer. This is the net under that: after so many seconds of waiting it is told to look around once. 0: never.
    idle_heartbeat_s: float = Field(900.0, ge=0)
    gate_batch: int = 6                                 # merge requests tested together
    gate_timeout_s: int = 900
    team_db_max_bytes: int = 256 * 1024 * 1024          # writes are refused once the team database is this large
    effort: dict[str, str] = Field(default_factory=lambda: {"reviewer": "medium"})   # how hard the spec review thinks

    def helper_ids(self) -> list[str]:
        width = max(2, len(str(self.team_size)))
        return [f"h{n:0{width}d}" for n in range(1, self.team_size + 1)]


class Instruction(BaseModel):
    """The next round of a run that has ended (POST /api/runs/:id/iterate). What is left out stays as it was."""
    brief: str = Field(min_length=10, max_length=8000)
    budget_usd: float | None = Field(None, gt=0)        # this round's allowance, on top of what the run has used
    max_hours: float | None = Field(None, gt=0)
    team_size: int | None = Field(None, ge=1, le=999)
    feature_target: int | None = Field(None, ge=1, le=200)
    auto_approve_spec: bool | None = None


# ---------------------------------------------------------------------------------------------------------------- repo layout
SPEC_FILE = "SPEC.md"
FEATURES_FILE = "features.json"
FACTORY_FILE = "factory.yaml"
ACCEPTANCE_DIR = "acceptance"
MATERIALS_DIR = "materials"                             # where a run's reference material is in its repository
# Paths the team can read but not change: a merge request touching them goes to spec review instead of the queue.
PROTECTED_PATHS = (ACCEPTANCE_DIR + "/", FEATURES_FILE, FACTORY_FILE, ".github/")
FEATURE_ID_RE = re.compile(r"\bF\d{3}\b")
TEST_FILE_RE = re.compile(r"^test_(f\d{3})_[a-z0-9_]+\.py$")  # acceptance/test_f012_card_move.py -> F012


def is_protected(path: str) -> bool:
    return any(path == p or path.startswith(p) for p in PROTECTED_PATHS if not p.endswith("/")) or any(
        path.startswith(p) for p in PROTECTED_PATHS if p.endswith("/"))


def agent_branch_prefix(agent_id: str) -> str:
    return f"agent/{agent_id}/"
