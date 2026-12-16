"""What an agent looked at, and whether it would look different now.

An agent that has nothing to do ends its turn, and it is not called again on a timer: a turn costs the whole
conversation once more, and most looks at a task table find what the last one found. It is called when something it
looked at shows something else. The control plane can tell, because it serves every look an agent has: the queries it
runs through `sql`, its fetches from the team repository (those of a command that only looks: a push asks for the
refs as well, and is no look), `mr status` / `mr list`, `factory status` / `factory features`. Each is kept with a
digest of what the agent was shown. While the agent waits, the factory looks again whenever someone writes — to the
shared database, a branch, a merge request, the scoreboard — and the first answer that differs is what the agent is
called with (`AgentSession._wait`, `RunRuntime.touched`).

What an agent writes itself is not news to it: its looks are re-based around its own write, and what somebody else
had changed before that stays to be told. A query whose answer changes by itself (`now()`, `random()`) is watched by
the tables it names instead of by its answer. The looks of an agent's last few turns count, and of its queries the
most recent dozen.
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
from typing import TYPE_CHECKING, Any

from .gateway.sql import SqlArgs, SqlResult, format_result

if TYPE_CHECKING:
    from .gateway.session import AgentSession

log = logging.getLogger("factory.looks")

SQL_KEEP = 12               # queries kept for an agent
TURNS_KEEP = 3              # a look counts for this many of the agent's turns after it was last made
SQL_CHARS = 4000            # a longer batch is not kept
SHOWN_CHARS = 1500          # of one new answer, in the message that calls the agent
MESSAGE_CHARS = 6000
MR_OPEN = ("queued", "spec_review", "testing")      # a merge request on its way: moving between these is no news
_VOLATILE_RE = re.compile(
    r"\b(now|current_timestamp|current_date|current_time|localtimestamp|localtime|today|get_current_timestamp|"
    r"get_current_time|transaction_timestamp|random|uuid|gen_random_uuid|nextval|currval)\b", re.I)


def digest(material: Any) -> str:
    return hashlib.sha256(json.dumps(material, ensure_ascii=False, sort_keys=True, default=str).encode()).hexdigest()[:20]


def sql_material(res: SqlResult) -> Any:
    """What a batch showed, as far as it matters for telling two answers apart."""
    return [[cols, [list(row) for row in rows]] for cols, rows, _ in res.sets] if res.ok else {"error": res.error}


def clip(text: str, cap: int) -> str:
    return text if len(text) <= cap else text[:cap].rstrip() + f"\n… ({len(text) - cap} more characters)"


def settled(status: str) -> str:
    """A merge request's status as far as it is news: on its way, or where it ended up."""
    return "open" if status in MR_OPEN else status


def ref_changes(old: dict[str, str], new: dict[str, str]) -> list[str]:
    out: list[str] = []
    for ref, sha in new.items():
        name = ref.removeprefix("refs/heads/")
        if ref not in old:
            out.append(f"new branch `{name}`")
        elif old[ref] != sha:
            out.append(f"`{name}` moved {old[ref][:8]} → {sha[:8]}")
    out += [f"`{ref.removeprefix('refs/heads/')}` was deleted" for ref in old if ref not in new]
    return out[:20]


class Looks:
    """One agent's looks. An item: kind (sql | git | mr | factory), key (the batch, or the command's arguments), digest
    (of what the agent was shown), turn (of its session, when it last made the look) — and for a query the tables it
    names, whether its answer changes by itself, and `dirty` when someone else's change is still to be told."""

    def __init__(self, session: AgentSession) -> None:
        self.session = session
        self.items: list[dict[str, Any]] = []

    # ------------------------------------------------------------------ written down with the session
    def state(self) -> list[dict[str, Any]]:
        return self.items

    def load(self, raw: Any) -> None:
        self.items = [dict(i) for i in raw or [] if isinstance(i, dict) and i.get("kind") and "key" in i and "digest" in i]

    def clear(self) -> None:
        self.items = []

    # ------------------------------------------------------------------ a look the agent has just had
    def _put(self, kind: str, key: str, **fields: Any) -> None:
        self.items = [i for i in self.items if not (i["kind"] == kind and i["key"] == key)]
        self.items.append({"kind": kind, "key": key, "turn": self.session.turns + 1, **fields})
        queries = [i for i in self.items if i["kind"] == "sql"]
        for old in queries[:-SQL_KEEP]:
            self.items.remove(old)

    def saw_sql(self, text: str, res: SqlResult) -> None:
        """The agent ran a batch that only reads and was shown `res`."""
        if not res.ok or res.kind != "read" or len(text) > SQL_CHARS:
            return
        if _VOLATILE_RE.search(text):
            self._put("sql", text, tables=res.tables, volatile=True, digest=self._written(res.tables))
        else:
            self._put("sql", text, tables=res.tables, digest=digest(sql_material(res)))

    async def saw_git(self) -> None:
        """The agent fetched: it has the branches of the team repository as they are now."""
        refs = await self.session.rt.repo.refs("refs/heads/")
        self._put("git", "origin", refs=refs, digest=digest(refs))

    def saw_cli(self, kind: str, argv: list[str], material: Any) -> None:
        """The agent ran `mr status`, `mr list`, `factory status` or `factory features`; `material`: what of the
        answer counts as news when it changes."""
        self._put(kind, " ".join(argv), argv=list(argv), digest=digest(material))

    def told(self, kind: str, main: str | None = None) -> None:
        """The agent is being told about `kind` by other means (the outcome of its merge request): what its looks of
        that kind show now is not news. Nor is it, when the merge request was merged, that main is at `main` now."""
        for item in self.items:
            if item["kind"] == kind:
                item["stale"] = True
            elif item["kind"] == "git" and main:
                item["refs"] = {**(item.get("refs") or {}), "refs/heads/main": main}
                item["digest"] = digest(item["refs"])

    # ------------------------------------------------------------------ the agent's own writes
    def _written(self, tables: list[str]) -> str:
        versions = self.session.rt.written
        return digest([versions.get(t, 0) for t in tables] + [versions.get("*", 0)])

    async def _now(self, item: dict[str, Any]) -> tuple[str, SqlResult | None]:
        """A query's digest as it stands, and the answer (None for one that is watched by its tables)."""
        if item.get("volatile"):
            return self._written(item.get("tables") or []), None
        res = await self.session.rt.teamdb.look(self.session.agent_id, item["key"])       # type: ignore[union-attr]
        return digest(sql_material(res)), res

    async def before_write(self) -> list[tuple[dict[str, Any], str]]:
        """The agent is about to write to the shared database: its queries' answers as they stand now."""
        if self.session.rt.teamdb is None:
            return []
        return [(item, (await self._now(item))[0]) for item in self._live("sql")]

    async def after_write(self, before: list[tuple[dict[str, Any], str]]) -> None:
        """…and after it: the difference is its own doing, and not news. What had changed before it is."""
        for item, was in before:
            if item not in self.items:
                continue
            if was != item["digest"]:
                item["dirty"] = True
            item["digest"] = (await self._now(item))[0]

    def own_refs(self, prefix: str, refs: dict[str, str]) -> None:
        """The agent pushed: its own branches (`prefix`) are as it left them."""
        for item in self.items:
            if item["kind"] == "git":
                kept = {ref: sha for ref, sha in (item.get("refs") or {}).items() if not ref.startswith(prefix)}
                item["refs"] = {**kept, **refs}
                item["digest"] = digest(item["refs"])

    # ------------------------------------------------------------------ would it look different now
    def _live(self, kind: str | None = None) -> list[dict[str, Any]]:
        floor = self.session.turns - TURNS_KEEP
        return [i for i in self.items if i["turn"] > floor and (kind is None or i["kind"] == kind)]

    def describe(self) -> str:
        """What the agent is waiting on, for the dashboard."""
        live = self._live()
        queries = sum(1 for i in live if i["kind"] == "sql")
        on = [f"{queries} quer{'y' if queries == 1 else 'ies'}"] if queries else []
        on += [name for kind, name in (("git", "origin"), ("mr", "merge requests"), ("factory", "the scoreboard"))
               if any(i["kind"] == kind for i in live)]
        return "waiting for a change in: " + ", ".join(on) if on else "waiting to be called"

    async def changed(self) -> str | None:
        """What the agent would see differently if it looked again now, as the message that calls it; None when
        nothing would. What is reported here counts as seen."""
        told: list[str] = []
        for item in self._live():
            try:
                news = await self._news(item)
            except Exception:  # noqa: BLE001 - one look that cannot be repeated must not keep the others from being told
                log.exception("%s/%s: a look could not be repeated: %s", self.session.rt.run_id, self.session.agent_id,
                              str(item.get("key"))[:200])
                continue
            if not item.pop("stale", False) and news:
                told.append(news)
        if not told:
            return None
        return clip("Something you looked at shows something else now.\n\n" + "\n\n".join(told), MESSAGE_CHARS)

    async def _news(self, item: dict[str, Any]) -> str | None:
        rt, me, kind = self.session.rt, self.session.agent_id, item["kind"]
        if kind == "sql":
            if rt.teamdb is None:
                return None
            now, res = await self._now(item)
            if now == item["digest"] and not item.get("dirty"):
                return None
            item.update(digest=now, dirty=False)
            batch = clip(" ".join(item["key"].split()), 300)
            if res is None:
                tables = ", ".join(f"`{t}`" for t in item.get("tables") or []) or "the shared database"
                return f"`{batch}`: someone has written to {tables} since you ran it."
            if not res.ok:
                self.items.remove(item)
                return f"`{batch}` now fails: {res.error}"
            return f"`{batch}` now returns:\n{clip(format_result(res, SqlArgs()).rstrip(), SHOWN_CHARS)}"
        if kind == "git":
            refs = await rt.repo.refs("refs/heads/")
            if digest(refs) == item["digest"]:
                return None
            changes = ref_changes(item.get("refs") or {}, refs)
            item.update(refs=refs, digest=digest(refs))
            return "`origin` has moved since your last fetch: " + "; ".join(changes) + "." if changes else None
        view = await (rt.mergejob.view(me, item["argv"]) if kind == "mr" else rt.scoreboard(me, item["argv"]))
        if view is None:
            return None
        material, text = view
        if digest(material) == item["digest"]:
            return None
        item["digest"] = digest(material)
        return f"`{kind} {item['key']}` now shows:\n{clip(text.rstrip(), SHOWN_CHARS)}"
