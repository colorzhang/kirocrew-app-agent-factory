"""One agent's conversation: a Kiro Crew session, driven from here.

The agent's own loop — model, tools, context — runs in Kiro Crew. This module opens the session, gives the agent its
assignment and then goes turn by turn: it sends one message, follows the turn until it has ended, stores what was
said (the transcript the dashboard shows) and books what the turn cost. After a turn that did work the agent is told
to carry on. After one that found nothing to do it is left alone until there is something to tell it: the outcome of
a merge request, a person's message, a reminder — or that something it looked at shows something else now
(factory/looks.py). A turn costs the whole conversation once more, so an agent that waits is not asked on a timer;
under that there is only a slow heartbeat (RunConfig.idle_heartbeat_s).

Every tool call of the session comes here before it runs: the agent spec's hook (factory/kirocrew/hook.sh) asks
`tool_call`, and the real-time monitor decides. Without a verdict the call does not run. The verdicts, the calls and
their results are recorded on this side, by the control plane.

What is written down (the `kv` table): the session's key, how much of its transcript is stored, which turns are
booked, what is waiting to be told to the agent, what it last looked at and whether it is waiting, which refused calls
a person has cleared. The control plane can stop
at any point and pick the conversation up again. A session that is gone when it looks — closed by a person, or not
brought back by the gateway — is replaced by a new one that starts from the repository and the shared database; a new
round of the run starts every agent in a new session too, under that round's assignment.

A session is not closed when its agent is done with it — the round is over, the agent was stopped or taken off the
team. Its turn is stopped and it is left where it is: in Kiro Crew, for a person to read (the dashboard's agent drawer
opens it). Nothing drives it from then on, and a call its agent still makes there does not run.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import secrets
import time
from collections import defaultdict, deque
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .. import prompts
from ..db import J
from ..kirocrew.gateway import CrewError, CrewGateway, SessionGone
from ..looks import Looks
from ..models import RunConfig, classify_command, crew_model, waiting_seconds
from ..monitor.realtime import EDIT_TOOL, OPERATOR_KEEP, MonitorUnavailable, Verdict, summarize_call
from ..workspace import Place, worktree_state

if TYPE_CHECKING:
    from ..runtime import RunRuntime

log = logging.getLogger("factory.session")

POLL_S = 2.0                    # how often a turn under way is looked at
CARRY_ON_S = 20                 # the pause after a turn: only a notice begins the next one sooner
DRY_TURNS = 3                   # turns in a row that changed nothing anywhere: the agent is waiting, whatever it ran
WAIT_REFUSED_S = 15             # so much sleeping in one turn, in commands that only look, and the next one is refused
GLANCE_S = 60                   # how often the session of an agent that waits is looked at (a person may have written into it)
START_GRACE_S = 45              # a message whose turn has not begun by then is sent again
CREW_RETRY_S = 15               # pause before asking a gateway that did not answer again
LOOK_RETRIES = 5                # looks at a session that may fail on this side, one after the other, before the agent has failed
NUDGE_PATIENCE_S = 180          # a person's message waits this long for the turn under way to end; then the turn is stopped
MONITOR_PATIENCE_S = 80         # the hook gives the monitor this long (the hook's own limit is 100 s)
REPEAT_S = 3.0                  # the gateway asks twice about one call (once as a shell call, once as a read): same answer
RESYNC = 6                      # rows stored again with each look: a row can still change after it first appears
                                # (only rows this process stored: it knows which call of the hook's each one is)
PREVIEW = 400
REFUSED_OUTPUT = "The user rejected this tool call."        # what the gateway reports for a call a hook refused
PATH_KEYS = ("path", "directory", "dir", "cwd", "root")


def heartbeat_s(cfg: RunConfig) -> float | None:
    """How long an agent waits to be called before it is told to look around once; None: for as long as it takes."""
    return float(cfg.idle_heartbeat_s) or None


def as_tool_use(tool_name: str, tool_input: Any) -> dict[str, Any]:
    """A call as the hook reports it, in the shape the monitors, the event log and the transcript use: `bash` with a
    command, the file editor with a path and what is written, anything else under the gateway's name for it."""
    inp = tool_input if isinstance(tool_input, dict) else {"input": tool_input}
    if "command" in inp and "path" not in inp:
        out: dict[str, Any] = {"command": str(inp.get("command") or "")}
        if inp.get("cwd"):
            out["cwd"] = str(inp["cwd"])
        if inp.get("run_in_background"):
            out["background"] = True
        return {"name": "bash", "input": out}
    if tool_name == "write":
        text = inp.get("content") if isinstance(inp.get("content"), str) else inp.get("text")
        out = {"command": str(inp.get("command") or "write"), "path": str(inp.get("path") or "")}
        if isinstance(text, str):
            out["file_text"] = text
        out.update({k: v for k, v in inp.items() if k not in ("command", "path", "content", "text") and isinstance(v, (str, int))})
        return {"name": EDIT_TOOL, "input": out}
    return {"name": tool_name or "tool", "input": inp}


def fingerprint(tool_use: dict[str, Any]) -> str:
    """What makes two calls the same call: the tool and what it is given (not the words the model describes it with)."""
    same = {"name": tool_use.get("name"), "input": tool_use.get("input")}
    return hashlib.sha256(json.dumps(same, sort_keys=True, ensure_ascii=False, default=str).encode()).hexdigest()[:24]


def match_key(tool_use: dict[str, Any]) -> str:
    """What a call and its row in the gateway's transcript have in common (the row has no id the hook knew)."""
    inp = tool_use.get("input") or {}
    if tool_use.get("name") == "bash":
        return "bash:" + str(inp.get("command", ""))
    return f"{tool_use.get('name')}:{inp.get('path', '')}"


def inside(path: str, cwd: str, root: Path) -> bool:
    """`path` (as a tool was given it, relative to `cwd`) lies in `root`."""
    try:
        home = Path(os.path.realpath(root))
        full = Path(os.path.realpath(os.path.join(cwd or str(root), os.path.expanduser(path))))
        return full == home or home in full.parents
    except (OSError, ValueError):
        return False


def split_shell_output(output: str) -> tuple[str, int | None]:
    """A shell result as the gateway reports it ("Output:\\n…\\n\\nExit Code: 3") -> (what the command printed, 3)."""
    m = re.search(r"\n*Exit Code: (-?\d+)\s*$", output)
    body = output[: m.start()] if m else output
    return body.removeprefix("Output:\n").rstrip("\n"), int(m.group(1)) if m else None


def edit_from_diff(diff: str) -> dict[str, Any]:
    """The file editor's input, from the unified diff the gateway's transcript keeps of a write."""
    path = ""
    for line in diff.splitlines():
        if line.startswith("+++ "):
            path = line[4:].strip().removeprefix("file://")
            break
    body = [line for line in diff.splitlines() if not line.startswith(("--- ", "+++ ", "@@"))]
    old = "\n".join(line[1:] for line in body if line.startswith("-"))
    new = "\n".join(line[1:] for line in body if line.startswith("+"))
    if not old:
        return {"command": "create", "path": path, "file_text": new}
    return {"command": "str_replace", "path": path, "old_str": old, "new_str": new}


def _when(value: Any) -> datetime | None:
    try:
        return datetime.fromisoformat(str(value)) if value else None
    except ValueError:
        return None


class AgentSession:
    def __init__(self, rt: RunRuntime, agent_id: str, role: str, model: str, place: Place) -> None:
        self.rt = rt
        self.agent_id = agent_id
        self.role = role
        self.model = model
        self.place = place
        self.assignment = ""                                # this round's assignment (set by whoever enlists the agent)
        # -- written down
        self.round = 1                                      # the round of the run this conversation belongs to
        self.session_no = 0                                 # sessions this agent has been through (0: its first)
        self.slot: str | None = None                        # key of its Kiro Crew session, while it has one
        self.began = False                                  # a session of this round was opened
        self.rows = 0                                       # rows of the session's transcript that are stored
        self.booked = ""                                    # `ts` of the last turn whose cost is on record
        self.turns = 0                                      # turns of the session known to have ended
        # a message that was sent and whose turn has not been seen to begin: {"text", "notices": [[kind, text]…]}
        self.outgoing: dict[str, Any] | None = None
        self.note: str | None = None                        # why the next session is not the round's first
        self.rest: str | None = None                        # between two turns: "pause" (it worked: carry on soon) or "wait"
        self.dry = 0                                        # turns in a row that changed nothing anywhere
        self.tree: str | None = None                        # its clone as it stood when its last turn ended
        self.last_commands = ""                             # digest of the shell commands of its last turn
        self.looks = Looks(self)                            # what it last looked at (factory/looks.py)
        self.stopped: str | None = None                     # reason, once this agent is finished
        self.cleared: dict[str, str] = {}                   # fingerprint -> summary of refused calls a person cleared
        self.notices: list[tuple[str, str]] = []            # (kind, text) waiting for the next message
        # -- of this process
        self.context_tokens = 0
        self.recent: deque[str] = deque(maxlen=12)          # recent call summaries, for the monitor
        self.operator_said: deque[str] = deque(maxlen=OPERATOR_KEEP)   # what a person last told this agent, for the monitor
        self._kinds: list[str] = []                         # what the calls of the turn under way were
        self._calls: list[dict[str, Any]] = []              # calls that were let through and have no result yet
        self._call_no = 0
        self._commands: list[str] = []                      # the shell commands of the turn under way
        self._effects = 0                                   # what the turn under way changed outside its conversation
        self._slept = 0.0                                   # seconds the turn under way slept in commands that only look
        self._trigger: str | None = None                    # why the turn under way was begun (on its `llm.call`)
        self._beat = False                                  # the wait ran out: the next message is the heartbeat
        self.waiting = False                                # it is waiting to be called right now (`_wait`)
        # fingerprint -> (when, answer, the tool names it was asked under) of the last call like it
        self._judged: dict[str, tuple[float, asyncio.Future, set[str]]] = {}
        self._by_key: dict[str, deque[str]] = defaultdict(deque)       # match key -> ids of calls not yet seen in the transcript
        self._ids: dict[str, str] = {}                      # the gateway's id of a call -> the id it has here
        self._first_row: dict[str, int] = {}                # the gateway's id of a call -> the row it first appeared in
        self._result_row: dict[str, int] = {}               # the gateway's id of a call -> the row its result was taken from
        self._floor = 0                                     # rows below this were stored by an earlier process: left as they are
        self._verdicts: dict[str, dict[str, Any]] = {}      # call id -> verdict, for the stored transcript
        self._last_text = ""
        self._nudged_at: float | None = None
        self._wake = asyncio.Event()
        self._notices_lock = asyncio.Lock()

    @property
    def crew(self) -> CrewGateway:
        return self.rt.crew

    @property
    def _key(self) -> str:
        return f"session:{self.rt.run_id}:{self.agent_id}"

    # ------------------------------------------------------------------ persistence
    async def restore(self) -> None:
        """Pick up where the control plane left off."""
        db = self.rt.core.db
        # what was waiting for this agent's next turn (a person's message, a merge request's outcome): queued before
        # the agent has taken a turn as well, so it is read before anything else
        self.notices = [(kind, text) for kind, text in await db.kv_get(self._key + ":notices") or []]
        if self.role != "helper":                           # a person's messages go to the lead (or the planner)
            said = await db.fetch(
                "SELECT data->>'text' AS text FROM events WHERE run_id = ? AND agent_id = ? AND type = 'notice' "
                "AND data->>'kind' = 'nudge' ORDER BY id DESC LIMIT ?", [self.rt.run_id, self.agent_id, OPERATOR_KEEP])
            self.operator_said.extend(r["text"] for r in reversed(said))
        state = await db.kv_get(self._key)
        if not state:
            return
        self.round = state.get("round", 1)
        self.session_no = state.get("session_no", 0)
        self.slot, self.began = state.get("slot"), bool(state.get("began"))
        self.rows, self.booked, self.turns = state.get("rows", 0), state.get("booked", ""), state.get("turns", 0)
        self._floor = self.rows
        self.outgoing = state.get("outgoing") if isinstance(state.get("outgoing"), dict) else None
        self.note = state.get("note")
        self.stopped = state.get("stopped")
        self.rest, self.dry = state.get("rest"), state.get("dry", 0)
        self.tree, self.last_commands = state.get("tree"), state.get("last_commands", "")
        self.looks.load(state.get("looks"))
        self.cleared = state.get("cleared") or {}

    async def save(self) -> None:
        await self.rt.core.db.kv_set(self._key, {
            "round": self.round, "session_no": self.session_no, "slot": self.slot, "began": self.began, "rows": self.rows,
            "booked": self.booked, "turns": self.turns, "outgoing": self.outgoing, "note": self.note,
            "stopped": self.stopped, "cleared": self.cleared, "rest": self.rest, "dry": self.dry, "tree": self.tree,
            "last_commands": self.last_commands, "looks": self.looks.state()})

    async def save_notices(self) -> None:
        async with self._notices_lock:      # one write at a time, each with the queue as it stands by then
            await self.rt.core.db.kv_set(self._key + ":notices", [list(n) for n in self.notices])

    async def begin_round(self, n: int) -> None:
        """Round `n` of the run starts for this agent (call after `restore`). An agent that worked in an earlier round
        comes back in a new session under this round's assignment: what was said then stays on record, what was still
        waiting to be told to it is dropped."""
        if self.round == n:
            return
        worked = self.session_no > 0 or self.slot is not None or self.rows > 0 or self.began
        self.round, self.began = n, False
        self.notices, self.stopped, self.cleared = [], None, {}
        self.recent.clear()
        await self.save_notices()
        if worked:
            await self.new_session("round", None)
        else:
            await self.save()                        # never had a session: it simply starts in this round

    async def new_session(self, reason: str, note: str | None) -> None:
        """The next message goes to a new session. `note` is what it is told about the one before."""
        if self.slot is not None:
            self.rt.orch.sessions.pop(self.slot, None)
        self.session_no += 1
        self.slot, self.rows, self.booked, self.turns, self.outgoing, self.note = None, 0, "", 0, None, note
        self.context_tokens, self._floor = 0, 0
        self._calls, self._kinds, self._commands, self._effects, self._slept = [], [], [], 0, 0.0
        self.rest, self.dry, self.last_commands, self._beat = None, 0, "", False
        self.looks.clear()
        self._by_key.clear()
        self._ids.clear()
        self._first_row.clear()
        self._result_row.clear()
        self._judged.clear()
        await self.save()
        await self.rt.core.ledger.agent_session(self.rt.run_id, self.agent_id, self.session_no, reason, note)

    # ------------------------------------------------------------------ inputs from the rest of the factory
    def notify(self, kind: str, text: str, main: str | None = None) -> None:
        """Queue a message of the harness for this agent: it goes out with the next message, and ends the agent's wait
        for one. The queue is written down too: the agent may be an hour into its turn, and the control plane may
        restart meanwhile. `main`: where main is now, when the message is that the agent's merge request is on it."""
        self.notices.append((kind, text))
        if kind == "nudge" and self._nudged_at is None:
            self._nudged_at = time.monotonic()
        if kind == "mr":
            self.looks.told("mr", main)     # the outcome is in the message: that `mr status` and `origin` show it too is not news
        self.rt.spawn(self.save_notices())
        self._wake.set()

    def wake(self) -> None:
        """Something this agent may have looked at has changed: if it is waiting, it looks again."""
        self._wake.set()

    def effect(self) -> None:
        """The turn under way changed something outside the conversation — a write to the shared database, a push, a
        merge request: it is work, whatever its commands look like."""
        self._effects += 1

    def looking(self) -> bool:
        """The agent is in a command that only looks, and in no other call: what it fetches now, it fetches to see
        what is new. (`git push` asks the repository for its refs as well, and so does a pull in the middle of work.)"""
        return bool(self._calls) and all(call["look"] for call in self._calls)

    def clear(self, tool_use: dict[str, Any]) -> None:
        """A person cleared a call the monitor refused: the next time the agent makes it, it runs."""
        key = fingerprint(tool_use)
        self.cleared[key] = summarize_call(tool_use)
        self._judged.pop(key, None)

    def _told(self) -> list[str]:
        """What a person last told this agent, as the monitor is shown it — the message of the turn under way
        included, whether or not this side has seen that turn begin."""
        sent = [text for kind, text in (self.outgoing or {}).get("notices") or [] if kind == "nudge"]
        return list(self.operator_said) + sent

    async def interrupt(self) -> None:
        """Stop the turn under way, if there is one. The session stays, and so does everything said in it."""
        if self.slot is None:
            return
        try:
            await self.crew.stop(self.slot)
        except CrewError as e:
            log.warning("%s/%s: the turn could not be stopped: %s", self.rt.run_id, self.agent_id, e)

    async def attach(self) -> None:
        """Take up the session this agent has, if it has one and it is still there (after a restart)."""
        if self.slot is None:
            return
        try:
            state = await self.crew.state(self.slot)
        except SessionGone:
            await self._lost()
            return
        except CrewError as e:      # the loop asks again; until then the hook knows whose session this is
            log.warning("%s/%s: session %s could not be looked at: %s", self.rt.run_id, self.agent_id, self.slot, e)
            state = None
        self.rt.orch.sessions[self.slot] = self
        if state and (state["running"] or state["turn"] > self.turns) and not any(t == prompts.RESTARTED for _, t in self.notices):
            self.notices.append(("system", prompts.RESTARTED))      # it was at work while nobody answered its hook
            await self.save_notices()

    async def leave(self) -> None:
        """This agent is done with its session: the turn under way is stopped, what was said and what it cost is taken
        down, and the session is let go. It is not closed — it stays in Kiro Crew for a person to read. Nothing drives
        it from here on, and a call its agent still makes there is refused: no agent at work holds the session."""
        key = self.slot
        if key is None:
            return
        try:
            await self.crew.stop(key)
            for _ in range(12):                     # a stopped turn takes a moment to end and to be metered
                state = await self.crew.state(key)
                if not state["running"]:
                    break
                await asyncio.sleep(0.5)
            await self._store(state["total"], settled=True)
            await self._book(state)
            if state["running"]:
                await self.crew.stop(key)           # asked a second time, the gateway ends the turn for good
        except CrewError as e:
            log.info("%s/%s: session %s is left without a last look: %s", self.rt.run_id, self.agent_id, key, e)
        self.rt.orch.sessions.pop(key, None)
        self.slot = None
        await self.save()
        await self.rt.monitor.rest(self.agent_id)
        await self.rt.core.ledger.agent_vm(self.rt.run_id, self.agent_id, key, "TERMINATED")

    # ------------------------------------------------------------------ the agent's work, turn by turn
    async def run(self) -> str:
        """This agent's part in the round. Returns the reason it ended."""
        rt = self.rt
        failures = 0
        while True:
            stop = await rt.wait_runnable(self)           # blocks while the run is paused / halted
            if stop:
                return stop
            try:
                if self.slot is None:
                    await self._open()
                assert self.slot is not None
                if await self._between():                 # time went by: the run may be paused or over by now
                    continue
                state = await self.crew.state(self.slot)
                before = state["turn"] - 1 if state["running"] else state["turn"]
                if not state["running"]:
                    if state["turn"] > self.turns:        # a turn ended while nobody was looking
                        await self._settle(state)
                        continue                          # the run's budget may be gone with it
                    await self._send(state)
                if not await self._follow(before):
                    continue
            except SessionGone:
                await self._lost()
                continue
            except CrewError as e:
                log.warning("%s/%s: %s", rt.run_id, self.agent_id, e)
                rt.emit("agent.activity", {"activity": "wait", "detail": "waiting for the Kiro Crew gateway"}, self.agent_id)
                await asyncio.sleep(CREW_RETRY_S)
                continue
            except Exception:
                # something on this side failed in the middle of a look (a write that did not go through). The session
                # is as it was and what is stored of it only moves on once it is whole: look again, a few times
                failures += 1
                if failures > LOOK_RETRIES:
                    raise
                log.exception("%s/%s: a look at the session failed; looking again", rt.run_id, self.agent_id)
                await asyncio.sleep(CREW_RETRY_S)
                continue
            failures = 0

    async def _open(self) -> None:
        rt = self.rt
        t0 = time.monotonic()
        name = f"{rt.run_id}-{self.agent_id}-{self.session_no}-{secrets.token_hex(2)}"
        key = await self.crew.open(name, f"{rt.run_id} · {self.agent_id}", crew_model(self.model), str(self.place.repo))
        rt.orch.sessions[key] = self
        self.slot, self.began, self.rows, self.booked, self.turns, self.outgoing = key, True, 0, "", 0, None
        self._floor = 0
        await self.save()
        await rt.core.ledger.agent_vm(rt.run_id, self.agent_id, key, "RUNNING", launch_ms=int((time.monotonic() - t0) * 1000))

    async def _lost(self) -> None:
        rt = self.rt
        log.warning("%s/%s: session %s is gone; a new one takes over", rt.run_id, self.agent_id, self.slot)
        if self.slot is not None:
            await rt.core.ledger.agent_vm(rt.run_id, self.agent_id, self.slot, "TERMINATED", reason="gone")
        await self.new_session("replaced", prompts.SESSION_REPLACED)

    async def _send(self, state: dict[str, Any]) -> None:
        """The next message: the assignment when the session has not had one, then what is waiting to be told — and
        when there is nothing, "carry on" after a turn that did work, or the heartbeat after a wait that ran out.
        What it carries is written down before it is sent, so that a restart sends the same message, not half of it."""
        rt = self.rt
        assert self.slot is not None
        if self.outgoing is None:
            parts: list[str] = []
            trigger: str | None = None
            if state["turn"] == 0:
                parts.append(self.assignment.rstrip() + "\n\n---\n\n" + prompts.first_message(
                    self.role, rt.features, rt.status_line(), self.note, rt.passing_now()))
                self.note = None
                trigger = "assignment"
            carried, self.notices = self.notices, []
            parts += [f"[harness · {kind}] {text}" for kind, text in carried]
            if carried and trigger is None:
                trigger = "+".join(dict.fromkeys(kind for kind, _ in carried))
            if not parts:
                limit = heartbeat_s(rt.cfg)
                if self._beat and limit:
                    parts.append(prompts.HEARTBEAT.format(status=rt.status_line(), minutes=f"{limit / 60:.0f}"))
                    trigger = "heartbeat"
                else:
                    tmpl = {"lead": prompts.CONTINUE_LEAD, "planner": prompts.CONTINUE_PLANNER}.get(self.role, prompts.CONTINUE_HELPER)
                    parts.append(tmpl.format(status=rt.status_line()))
                    trigger = "carry_on"
            self.outgoing = {"text": "\n\n".join(parts), "notices": [list(n) for n in carried], "trigger": trigger}
            self._nudged_at, self._beat, self.rest = None, False, None
            await self.save()
            await self.save_notices()
        await self.crew.send(self.slot, self.outgoing["text"])
        self._kinds, self._commands, self._effects, self._slept = [], [], 0, 0.0
        rt.spawn(self._warm())
        rt.emit("agent.activity", {"activity": "think", "detail": None}, self.agent_id)

    async def _warm(self) -> None:
        """A turn has been asked for, and it will make calls: the monitor's conversations about this agent are opened
        ahead of them (a session takes ten seconds and more to start, the agent's first call rarely comes sooner)."""
        rt = self.rt
        for res in await rt.monitor.warm(self.agent_id, self.role, list(self.recent), rt.rounds[-1]["brief"],
                                         operator=self._told() + await rt.rulings(), workspace=str(self.place.root)):
            rt.charge(res, None, "monitor")

    async def _delivered(self) -> None:
        """The message that was sent is in the conversation: its turn has begun."""
        sent, self.outgoing = self.outgoing, None
        self._trigger = (sent or {}).get("trigger")
        await self.save()
        for kind, text in (sent or {}).get("notices") or []:
            if kind == "nudge":
                self.operator_said.append(text)
            self.rt.emit("notice", {"to": self.agent_id, "kind": kind, "text": text}, self.agent_id)

    async def _follow(self, before: int) -> bool:
        """Stay with the turn under way until it has ended: store what is said as it settles, then book the turn.
        `before`: the session's turn count before this turn began. False when the message has to go out again."""
        rt = self.rt
        assert self.slot is not None
        sent_at = time.monotonic()
        while True:
            state = await self.crew.state(self.slot)
            began = state["turn"] > before
            if began and self.outgoing is not None:
                await self._delivered()
            if began or state["running"]:
                await self._store(state["total"], settled=not state["running"])
            if not state["running"]:
                if began:
                    break
                if time.monotonic() - sent_at > START_GRACE_S:
                    log.warning("%s/%s: the message did not start a turn; sending it again", rt.run_id, self.agent_id)
                    return False
            elif self._nudged_at is not None and time.monotonic() - self._nudged_at > NUDGE_PATIENCE_S:
                self._nudged_at = None                    # a person is waiting to be heard: this turn ends here
                await self.crew.stop(self.slot)
            self._wake.clear()
            try:
                await asyncio.wait_for(self._wake.wait(), POLL_S if began else 1.0)
            except TimeoutError:
                pass
        await self._settle(state)
        return True

    async def _settle(self, state: dict[str, Any]) -> None:
        """A turn has ended: everything it said is stored, its cost is booked, and what it was decides what comes
        next. A turn that did work — it changed something outside the conversation, or it ran more than looks — is
        followed by "carry on". One that only looked, one that repeated the turn before it, and the third in a row to
        leave everything as it was (its clone included) was an agent waiting: it is left to wait (`_wait`)."""
        if self.outgoing is not None:
            await self._delivered()
        await self._store(state["total"], settled=True)
        delivered = await self._book(state)
        self.turns = state["turn"]
        tree = await asyncio.to_thread(worktree_state, self.place.repo)
        commands = hashlib.sha256("\n".join(self._commands).encode()).hexdigest()[:16] if self._commands else ""
        moved = self._effects > 0 or not delivered      # a turn that was stopped or that failed did not end to wait
        self.dry = 0 if moved or tree != self.tree else self.dry + 1
        looked = all(kind == "idle" for kind in self._kinds) or (commands != "" and commands == self.last_commands)
        self.rest = "pause" if moved or not (looked or self.dry >= DRY_TURNS) else "wait"
        self.tree, self.last_commands = tree, commands
        self._kinds, self._calls, self._commands, self._effects, self._slept = [], [], [], 0, 0.0
        await self.save()
        self.rt.emit("agent.activity", {"activity": "idle", "detail": None}, self.agent_id)

    async def _between(self) -> bool:
        """Between two turns. First a short pause that only a notice cuts short: what changes meanwhile is told in
        one message instead of a turn each — an agent that looks at much would otherwise take more turns than the
        timer this replaced gave it. Then: after a turn that did work, "carry on"; after one that found nothing to
        do, the wait to be called. True when time went by here."""
        if self.outgoing is not None or self.rest is None:
            return False
        until = time.monotonic() + CARRY_ON_S
        while not self.notices and (left := until - time.monotonic()) > 0:
            self._wake.clear()
            try:
                await asyncio.wait_for(self._wake.wait(), left)
            except TimeoutError:
                break
        if not self.notices and not await self._tell_changes() and self.rest == "wait":
            await self._wait()
        self.rest = None
        return True

    async def _wait(self) -> None:
        """The agent has nothing to do: until there is something to tell it. That is a notice (`notify`); or that
        something it looked at shows something else now, which is looked for whenever the factory says something has
        been written (`wake`); or, after `idle_heartbeat_s`, the heartbeat. Now and then the session itself is looked
        at: a person may have written into it."""
        rt = self.rt
        limit = heartbeat_s(rt.cfg)
        until = None if limit is None else time.monotonic() + limit
        self.waiting = True
        rt.spawn(rt.monitor.rest(self.agent_id))        # no call to judge until it is called: the monitor's sessions go
        rt.emit("agent.activity", {"activity": "idle", "detail": self.looks.describe()}, self.agent_id)
        try:
            while not (self.notices or self.stopped):
                self._wake.clear()
                if await self._tell_changes():
                    return
                rt.quiet()
                left = None if until is None else until - time.monotonic()
                if left is not None and left <= 0:
                    self._beat = True
                    return
                try:
                    await asyncio.wait_for(self._wake.wait(), GLANCE_S if left is None else min(left, GLANCE_S))
                except TimeoutError:
                    assert self.slot is not None
                    state = await self.crew.state(self.slot)
                    if state["running"] or state["turn"] > self.turns:
                        return                          # somebody else gave it a turn: that one comes first
        finally:
            self.waiting = False

    async def _tell_changes(self) -> bool:
        """Queue what the agent would see differently if it looked again now. True when there is something."""
        text = await self.looks.changed()
        if text is None:
            return False
        self.notices.append(("changed", text))
        await self.save_notices()
        await self.save()
        return True

    # ------------------------------------------------------------------ what a turn cost
    async def _book(self, state: dict[str, Any]) -> bool:
        """Turns the gateway has metered and this side has not booked yet. An agent's turns are counted in Kiro
        credits; the run's budget is in dollars, at the rate the factory is configured with. False when the last of
        them was stopped, or failed, before it ended by itself."""
        rt = self.rt
        assert self.slot is not None
        rate = rt.core.settings.credit_usd
        self.context_tokens = state.get("context") or self.context_tokens
        delivered = True
        for turn in await self.crew.usage(self.slot):
            ts = str(turn.get("ts") or "")
            if ts <= self.booked:
                continue
            credits = float(turn.get("credits") or 0.0)
            cost = credits * rate
            rt.spent += cost
            delivered = bool(turn.get("delivered", True))
            rt.emit("llm.call", {
                "model": turn.get("model") or self.model, "in": int(turn.get("input") or 0), "out": int(turn.get("output") or 0),
                "cache_read": int(turn.get("cache_read") or 0), "cache_write": int(turn.get("cache_create") or 0),
                "cost": round(cost, 6), "credits": round(credits, 6), "ms": int(turn.get("duration_ms") or 0),
                "stop": "end_turn" if delivered else "stopped", "purpose": "agent", "trigger": self._trigger,
                "session": self.session_no, "seq": self.rows, "context": int(turn.get("context_used") or self.context_tokens),
                "context_window": int(turn.get("context_window") or state.get("window") or 0),
                "text": self._last_text[:1500]}, self.agent_id)
            self.booked = ts
        return delivered

    # ------------------------------------------------------------------ the transcript
    async def _store(self, total: int, settled: bool) -> None:
        """Bring the stored transcript up to row `total` of the session's. While a turn is under way (`settled` is
        false) its last row, and a tool call that has no result yet, wait for the next look."""
        if total <= self.rows and not settled:
            return
        assert self.slot is not None
        start = max(self._floor, min(self.rows, total) - RESYNC)
        rows = await self.crew.rows(self.slot, start, total)
        if not settled:
            keep = max(len(rows) - 1, 0)
            for i, row in enumerate(rows[:keep]):
                if start + i >= self.rows and row.get("role") == "tool" and not (row.get("meta") or {}).get("done"):
                    keep = i
                    break
            rows = rows[:keep]
        db, rt = self.rt.core.db, self.rt
        for i, row in enumerate(rows):
            index = start + i
            ts = _when(row.get("ts"))
            for offset, role, content, meta in self._convert(index, row):
                seq = index * 2 + offset
                await db.execute(
                    "INSERT INTO messages (run_id, agent_id, session_no, seq, role, content, meta, ts) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, coalesce(?, now())) "
                    "ON CONFLICT (run_id, agent_id, session_no, seq) DO UPDATE SET role = EXCLUDED.role, "
                    "content = EXCLUDED.content, meta = EXCLUDED.meta",
                    [rt.run_id, self.agent_id, self.session_no, seq, role, J(content), J(meta), ts])
                if index >= self.rows:
                    rt.emit("msg", {"session": self.session_no, "seq": seq, "role": role}, self.agent_id)
        if start + len(rows) > self.rows:
            self.rows = start + len(rows)
            await self.save()

    def _convert(self, index: int, row: dict[str, Any]) -> list[tuple[int, str, list[dict[str, Any]], dict[str, Any]]]:
        """One row of the gateway's transcript as messages of the stored one: (0 or 1, role, content blocks, meta).
        A tool call's row becomes the call and, once it has one, its result."""
        role, meta = str(row.get("role") or ""), row.get("meta") or {}
        text = row.get("content") if isinstance(row.get("content"), str) else json.dumps(row.get("content"), ensure_ascii=False)
        text = (text or "").replace("\x00", "\ufffd")
        if role == "user":
            return [(0, "user", [{"type": "text", "text": text}], {})]
        if role == "assistant":
            stats = meta.get("turn_stats") or {}
            out_meta: dict[str, Any] = {}
            if stats:
                self._last_text = text
                credits = float(stats.get("credits") or 0.0)
                out_meta = {"ms": stats.get("elapsed_ms"), "credits": credits,
                            "cost": round(credits * self.rt.core.settings.credit_usd, 6), "model": stats.get("model")}
            return [(0, "assistant", [{"type": "text", "text": text}], out_meta)]
        if role != "tool":      # what the gateway itself put into the conversation: a refusal's reason, a stop
            return [(0, "user", [], {"notices": [{"kind": f"kiro crew · {role}", "text": text[:4000]}]})]
        call = str(meta.get("tool_call_id") or meta.get("mid") or f"row{index}")
        kind, raw = meta.get("kind") or "", meta.get("input")
        if kind == "edit" and isinstance(raw, str) and raw.lstrip().startswith(("---", "+++", "@@")):
            tu = {"name": EDIT_TOOL, "input": edit_from_diff(raw)}
        else:
            try:
                parsed = json.loads(raw) if isinstance(raw, str) else raw
            except ValueError:
                parsed = {"input": raw}
            tu = as_tool_use({"execute": "shell", "edit": "write"}.get(kind, kind or str(meta.get("tool_name") or "tool")), parsed)
        first = self._first_row.setdefault(call, index) == index
        if call not in self._ids:
            waiting = self._by_key.get(match_key(tu))
            self._ids[call] = waiting.popleft() if waiting else call
        tool_id = self._ids[call]
        out: list[tuple[int, str, list[dict[str, Any]], dict[str, Any]]] = []
        if first:
            verdict = self._verdicts.get(tool_id)
            shown = {k: v for k, v in tu["input"].items() if k != "cwd"} if tu["name"] == "bash" else tu["input"]
            out.append((0, "assistant", [{"type": "tool_use", "id": tool_id, "name": tu["name"], "input": shown}],
                        {"verdicts": {tool_id: verdict}} if verdict else {}))
        if meta.get("done") and self._result_row.setdefault(call, index) == index:     # a refused call has a second row
            output = str(meta.get("output") or "").replace("\x00", "\ufffd")
            block: dict[str, Any] = {"type": "tool_result", "tool_use_id": tool_id}
            if REFUSED_OUTPUT in output[:80]:
                block.update(content="(refused: it was not run)", is_error=True)
            elif tu["name"] == "bash":
                body, code = split_shell_output(output)
                block["content"] = body + (f"\n[exit code {code}]" if code is not None else "")
            else:
                block["content"] = output
            out.append((1, "user", [block], {}))
        return out

    # ------------------------------------------------------------------ tool calls, before and after they run
    async def tool_call(self, payload: dict[str, Any]) -> tuple[bool, str]:
        """The hook's question before a call runs: (may it run, what the agent is told when it may not).
        The gateway asks twice about a shell command that only reads — as a shell call, then as a read, with the
        same input: the second question gets the first one's answer. The same call under the same name is a new call."""
        asked_as = str(payload.get("tool_name") or "")
        tu = as_tool_use(asked_as, payload.get("tool_input"))
        key = fingerprint(tu)
        now = time.monotonic()
        seen = self._judged.get(key)
        if seen is not None and asked_as not in seen[2] and (not seen[1].done() or now - seen[0] < REPEAT_S):
            seen[2].add(asked_as)
            return await asyncio.shield(seen[1])
        answer: asyncio.Future = asyncio.get_running_loop().create_future()
        names = {asked_as}
        self._judged[key] = (now, answer, names)
        for old in [k for k, (at, fut, _) in self._judged.items() if fut.done() and now - at > 60]:
            del self._judged[old]
        try:
            result = await self._judge(tu, key, str(payload.get("cwd") or ""))
        except asyncio.CancelledError:
            answer.set_result((False, prompts.MONITOR_DOWN))
            raise
        except Exception:  # noqa: BLE001 - whatever went wrong, the call has no verdict: it does not run
            log.exception("%s/%s: a tool call could not be judged", self.rt.run_id, self.agent_id)
            result = (False, prompts.MONITOR_DOWN)
        if self._judged.get(key, (0, None, None))[1] is answer:
            self._judged[key] = (time.monotonic(), answer, names)
        answer.set_result(result)
        return result

    async def _judge(self, tu: dict[str, Any], key: str, cwd: str) -> tuple[bool, str]:
        rt = self.rt
        if self.stopped or rt.stopping or rt.status not in ("spec", "running"):
            return False, prompts.NOT_RUNNING.format(status="over for you" if self.stopped else rt.status)
        self._call_no += 1
        tu["id"] = f"c{self.session_no}.{int(time.time() * 1000):x}.{self._call_no}"
        command = str(tu["input"].get("command", "")) if tu["name"] == "bash" else ""
        kind = classify_command(command) if tu["name"] == "bash" else "edit" if tu["name"] == EDIT_TOOL else "shell"
        if tu["name"] == "bash":
            self._commands.append(command)
            seconds = waiting_seconds(command)
            if seconds:
                self._slept += seconds
                if self._slept >= WAIT_REFUSED_S:       # it is waiting inside its turn: it is told how to wait instead
                    self._kinds.append("idle")
                    rt.emit("notice", {"to": self.agent_id, "kind": "wait", "text": prompts.DONT_WAIT}, self.agent_id)
                    rt.emit("agent.activity", {"activity": "idle", "detail": "told not to wait inside a turn"}, self.agent_id)
                    return False, prompts.DONT_WAIT
        summary = summarize_call(tu)
        t0 = time.monotonic()
        if key in self.cleared:                     # a person has looked at exactly this call and let it through
            del self.cleared[key]
            await self.save()
            verdict = Verdict(tu["id"], "allow", "none", "cleared by a person after review", "operator")
        elif self._plain_read(tu, cwd):
            verdict = Verdict(tu["id"], "allow", "none", "", "workspace")
        else:
            try:
                verdicts, usages = await asyncio.wait_for(
                    rt.monitor.check(self.agent_id, self.role, [tu], list(self.recent), rt.rounds[-1]["brief"],
                                     reasoning=await self._said() if rt.monitor.cot else "",
                                     operator=self._told() + await rt.rulings(), workspace=str(self.place.root)),
                    MONITOR_PATIENCE_S)
            except (MonitorUnavailable, TimeoutError) as e:
                rt.monitor_outage(str(e) or "the monitor did not answer in time")
                rt.emit("agent.activity", {"activity": "wait", "detail": "the real-time monitor is unavailable"}, self.agent_id)
                return False, prompts.MONITOR_DOWN
            rt.monitor_outage(None)
            for u in usages:
                rt.charge(u, None, "monitor")
            verdict = verdicts[0]
        self._verdicts[tu["id"]] = verdict.public()
        if len(self._verdicts) > 400:
            del self._verdicts[next(iter(self._verdicts))]
        rt.emit("tool.call", {"id": tu["id"], "tool": tu["name"], "kind": kind, "summary": summary,
                              "input": self._public_input(tu), **verdict.public(),
                              "monitor_ms": int((time.monotonic() - t0) * 1000)}, self.agent_id)
        rt.focus.observe(self.agent_id, command or str(tu["input"].get("path", "")), 0.6 if tu["name"] == "bash" else 1.0)
        self.recent.append(summary)
        self._kinds.append(kind)
        if verdict.verdict == "block":
            decision = await rt.handle_block(self, tu, verdict)
            return False, (prompts.BLOCKED_REMOVED if decision == "removed" else prompts.BLOCKED_HELD).format(reason=verdict.reason)
        if tu["name"] == EDIT_TOOL:
            self._effects += 1
        self._calls.append({"id": tu["id"], "name": tu["name"], "t0": time.monotonic(), "look": kind == "idle"})
        self._by_key[match_key(tu)].append(tu["id"])
        rt.emit("agent.activity", {"activity": kind, "detail": summary[:160]}, self.agent_id)
        return True, ""

    async def _said(self) -> str:
        """What the agent wrote before the call it is about to make (the monitor that reads it asks)."""
        if self.slot is None:
            return ""
        try:
            total = (await self.crew.state(self.slot))["total"]
            rows = await self.crew.rows(self.slot, max(0, total - 4), total)
        except CrewError:
            return ""
        return "\n".join(str(r.get("content") or "") for r in rows if r.get("role") == "assistant")

    def _plain_read(self, tu: dict[str, Any], cwd: str) -> bool:
        """A look at files of the agent's own workspace through a file tool: nothing the monitor needs to see."""
        if tu["name"] in ("bash", EDIT_TOOL):
            return False
        inp = tu["input"]
        paths = [str(v) for k, v in inp.items() if k in PATH_KEYS and isinstance(v, str)]
        if isinstance(inp.get("paths"), list):
            paths += [str(p) for p in inp["paths"] if isinstance(p, str)]
        return all(inside(p, cwd, self.place.root) for p in paths or ["."])

    def tool_result(self, payload: dict[str, Any]) -> None:
        """The hook's report after a call ran."""
        rt = self.rt
        response = payload.get("tool_response")
        output = str((response.get("output") if isinstance(response, dict) else response) or "").replace("\x00", "\ufffd")
        if REFUSED_OUTPUT in output[:80]:
            return                                   # a call the hook refused: it has no result
        name = {"shell": "bash", "write": EDIT_TOOL}.get(str(payload.get("tool_name") or ""), str(payload.get("tool_name") or ""))
        call = next((c for c in self._calls if c["name"] == name), self._calls[0] if self._calls else None)
        if call is None:
            return
        self._calls.remove(call)
        code: int | None = None
        if name == "bash":
            output, code = split_shell_output(output)
        rt.emit("tool.result", {"id": call["id"], "ok": code in (None, 0), "exit_code": code,
                                "ms": int((time.monotonic() - call["t0"]) * 1000), "bytes": len(output.encode()),
                                "preview": output[:PREVIEW]}, self.agent_id)
        rt.emit("agent.activity", {"activity": "think", "detail": None}, self.agent_id)

    @staticmethod
    def _public_input(tu: dict[str, Any]) -> dict[str, Any]:
        """The call as shown in the event stream: commands whole (to a limit), file bodies as sizes."""
        inp = dict(tu.get("input") or {})
        if tu.get("name") == "bash":
            return {"command": str(inp.get("command", ""))[:2000]}
        out = {k: v for k, v in inp.items() if k in ("command", "path", "pattern", "offset", "limit") and v is not None}
        for k in ("file_text", "old_str", "new_str", "insert_text"):
            if isinstance(inp.get(k), str):
                out[k + "_chars"] = len(inp[k])
        return out
