"""The observer: reads the coordination structure the team built for itself, so the dashboard can show it.

The team is told nothing about how to organise — the lead designs whatever tables it wants. Rather than prescribe a
schema, the observer looks at what exists: whenever the team's schema changes it asks a small model what each table is
for and for SELECT statements that expose tasks, assignments, announcements, notes and landed work in a fixed shape.
The statements are validated by running them (read-only) and are then re-run every few seconds as data changes.
Nothing here writes to the team's database or talks to the agents.

It also writes a one-line digest of what each agent has been doing, for the dashboard — the planner included, so a
spec phase (many minutes of one agent thinking, with no team to watch) shows what it is working on.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import time
from datetime import date, datetime
from typing import TYPE_CHECKING, Any

from ..db import J

if TYPE_CHECKING:
    from ..runtime import RunRuntime

log = logging.getLogger("factory.observer")

REFRESH_S = 8.0
DIGEST_S = {"running": 120.0, "spec": 60.0}   # per run status: the planner is the only thing to watch while it works
SAVE_S = 60.0          # how often the newest reading is written to the control database
VIEWS: dict[str, list[str]] = {
    "tasks": ["id", "parent", "feature", "title", "status", "owner", "created_at", "done_at"],
    "assignments": ["agent", "feature", "role", "note"],
    "announcements": ["ts", "author", "body"],
    "notes": ["ts", "author", "feature", "body"],
    "landed": ["ts", "agent", "feature", "commit", "ok"],
}
SEMANTICS = ["announce", "assign", "notes", "subtasks", "landed", "other"]
STATUSES = {"open", "claimed", "done", "blocked", "dropped"}

LENS_SYSTEM = """A team of AI software agents (one lead, id `lead`, and helpers with ids like `h01`) coordinates through
tables it designed itself in a shared DuckDB database. You are given the current schema with a few sample rows.
Your job is to make that structure readable for a monitoring dashboard. You do not change anything.

1. For every table say what the team uses it for: `purpose` is one short phrase in Chinese (at most 24 characters);
   `semantic` is the closest of: announce (the lead's orders to everyone), assign (who works on what), notes (an open
   board: progress, verdicts, questions), subtasks (a to-do list / task tree agents claim from), landed (a log of
   finished work), other.

2. Write one DuckDB SELECT per view below that returns exactly the listed columns (use AS, casts and CASE as
   needed), or null when the team has no such data. Queries must be read-only, reference only the given tables, and
   run in well under a second.
   - tasks: id text, parent text (id of the parent task, or NULL), feature text (the acceptance feature id such as
     'F012' when the row carries or mentions one — a column, or nullif(regexp_extract(col, 'F[0-9]{3}'), '') — else
     NULL), title text, status text (map the team's own values onto exactly: 'open' = nobody has it, 'claimed' =
     someone is on it, 'done', 'blocked', 'dropped'), owner text (agent id or NULL), created_at timestamptz or NULL,
     done_at timestamptz or NULL. At most 5000 rows.
   - assignments: agent text (agent id), feature text or NULL, role text or NULL (e.g. owner / captain / deputy /
     member, as the team calls it), note text or NULL. One row per agent and feature: when a row of the team's table
     names several features (a list in one column, such as 'F007 F008 F012'), return one row for each of them —
     e.g. `SELECT t.assignee, unnest(regexp_extract_all(t.features, 'F[0-9]{3}')) FROM tasks t`.
   - announcements: ts timestamptz or NULL, author text or NULL, body text. Newest first, at most 50.
   - notes: ts timestamptz or NULL, author text or NULL, feature text or NULL, body text. Newest first, at most 100.
   - landed: ts timestamptz or NULL, agent text or NULL, feature text or NULL, commit text or NULL, ok boolean or
     NULL. Newest first, at most 200.
   A table may feed more than one view; a view may UNION several tables. Prefer the team's own timestamp and author
   columns; `getvariable('agent_id')` defaults often mark the author column."""

LENS_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "tables": {"type": "array", "items": {
            "type": "object",
            "properties": {"name": {"type": "string"}, "purpose": {"type": "string"},
                           "semantic": {"type": "string", "enum": SEMANTICS}},
            "required": ["name", "purpose", "semantic"], "additionalProperties": False}},
        "views": {"type": "object",
                  "properties": {v: {"type": ["string", "null"]} for v in VIEWS},
                  "required": list(VIEWS), "additionalProperties": False}},
    "required": ["tables", "views"], "additionalProperties": False}

DIGEST_SYSTEM = """You write status lines for a dashboard that shows a team of AI software agents at work. For each
agent you get its most recent actions (shell commands, file edits, SQL, git). Write one line per agent, in Chinese,
at most 40 characters, saying concretely what it is doing right now (which feature or module, what kind of work, and
whether it is stuck). No filler, no agent id in the text."""
DIGEST_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {"digests": {"type": "array", "items": {
        "type": "object", "properties": {"agent": {"type": "string"}, "text": {"type": "string"}},
        "required": ["agent", "text"], "additionalProperties": False}}},
    "required": ["digests"], "additionalProperties": False}

SCHEMA_SQL = """
SELECT r.name, r.approx_rows,
       (SELECT list({'name': c.column_name, 'type': c.data_type, 'default': c.column_default} ORDER BY c.column_index)
          FROM duckdb_columns() c
         WHERE c.database_name = current_database() AND c.schema_name = 'main' AND c.table_name = r.name) AS columns
  FROM (SELECT table_name AS name, estimated_size AS approx_rows FROM duckdb_tables()
         WHERE database_name = current_database() AND schema_name = 'main'
        UNION ALL
        SELECT view_name, -1 FROM duckdb_views()
         WHERE database_name = current_database() AND schema_name = 'main' AND NOT internal) r
 ORDER BY r.name LIMIT 60"""


def _ms(v: Any) -> int | None:
    if isinstance(v, datetime):
        return int(v.timestamp() * 1000)
    if isinstance(v, date):
        return int(datetime(v.year, v.month, v.day).timestamp() * 1000)
    return None


def _s(v: Any) -> str | None:
    return None if v is None else str(v)


def _quote(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


class Observer:
    def __init__(self, rt: "RunRuntime") -> None:
        self.rt = rt
        self.mapping: dict[str, Any] | None = None
        self.schema_hash: str | None = None
        self._schema_dirty = True
        self._data_dirty = True
        self._task: asyncio.Task | None = None
        # A digest pass under way. It is a task of its own: a pass takes a model's turn (tens of seconds, as a reader's
        # turn in Kiro Crew), and the team's tables are read every few seconds meanwhile.
        self._digesting: asyncio.Task | None = None
        self._last_digest = 0.0
        self._digest_cursor = 0
        self._recent: dict[str, list[str]] = {}
        self._saved_at = 0.0
        self._unsaved = False
        self._read_empty: set[str] = set()      # tables that had no rows yet when the schema was last read

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._run(), name=f"observer-{self.rt.run_id}")

    async def stop(self, final: bool = False) -> None:
        """`final`: the run is over — read the team's tables one last time, so the dashboard keeps what they held."""
        for task in (self._task, self._digesting):
            if task is not None:
                task.cancel()
                try:
                    await task
                except (asyncio.CancelledError, Exception):  # noqa: BLE001
                    pass
        self._task = self._digesting = None
        try:
            if final and self.rt.teamdb is not None:
                if self._schema_dirty:
                    self._schema_dirty = False
                    await self._learn_schema()
                await self._refresh()
            await self.save()
        except Exception:  # noqa: BLE001 - the observer is a spectator
            log.exception("last observer pass failed for %s", self.rt.run_id)

    async def save(self) -> None:
        """Keep the newest reading outside this process: it is not derived from events, so it is what a restarted
        control plane (or anyone opening a finished run) starts from."""
        st = self.rt.state()
        if st is None or not self._unsaved:
            return
        await self.rt.core.db.kv_set(f"lens:{self.rt.run_id}", {"lens": st.lens, "tables": {
            name: {k: tb.get(k) for k in ("purpose", "semantic", "rows", "columns", "created_by", "created_at", "last_write_at")}
            for name, tb in st.tables.items()}})
        self._saved_at, self._unsaved = time.monotonic(), False

    def touch(self, ddl: bool = False) -> None:
        self._data_dirty = True
        self._schema_dirty |= ddl

    async def _run(self) -> None:
        saved = await self.rt.core.db.fetchrow("SELECT schema_hash, mapping FROM lens WHERE run_id = ?", [self.rt.run_id])
        if saved:
            self.schema_hash, self.mapping = saved["schema_hash"], saved["mapping"]
        idle_refresh = 0.0
        while True:
            await asyncio.sleep(REFRESH_S)
            try:
                if self.rt.teamdb is not None:      # there is none before the first team starts
                    if self._schema_dirty:
                        self._schema_dirty = False
                        await self._learn_schema()
                        self._data_dirty = True
                    if self._data_dirty or time.monotonic() - idle_refresh > 60:
                        self._data_dirty = False
                        idle_refresh = time.monotonic()
                        await self._refresh()
                every = DIGEST_S.get(self.rt.status)
                if every is not None and time.monotonic() - self._last_digest > every and (
                        self._digesting is None or self._digesting.done()):
                    self._last_digest = time.monotonic()
                    self._digesting = asyncio.create_task(self._digest_pass(), name=f"digests-{self.rt.run_id}")
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - the observer is a spectator: its failures never touch the run
                log.exception("observer pass failed for %s", self.rt.run_id)

    # ------------------------------------------------------------------ schema -> mapping
    async def _schema(self) -> list[dict[str, Any]]:
        assert self.rt.teamdb is not None
        _, rows = await self.rt.teamdb.peek(SCHEMA_SQL)
        return [{"name": r[0], "approx_rows": r[1], "columns": r[2] or []} for r in rows]

    async def _learn_schema(self) -> None:
        rt = self.rt
        assert rt.teamdb is not None
        tables = await self._schema()
        digest = hashlib.sha256(json.dumps([[t["name"], t["columns"]] for t in tables], sort_keys=True).encode()).hexdigest()[:16]
        if digest == self.schema_hash and self.mapping is not None:
            return
        if not tables:
            self.mapping, self.schema_hash = {"tables": [], "views": {v: None for v in VIEWS}}, digest
            return
        described = []
        for t in tables:
            try:
                cols, rows = await rt.teamdb.peek(f"SELECT * FROM {_quote(t['name'])} LIMIT 4")
                sample = [dict(zip(cols, [str(v)[:160] if v is not None else None for v in row])) for row in rows]
            except Exception as e:  # noqa: BLE001
                sample = [{"error": str(e)[:100]}]
            described.append({"table": t["name"], "approx_rows": t["approx_rows"], "columns": t["columns"], "sample_rows": sample})
        # A table read while still empty is read on its column names alone (is a broadcast `recipient IS NULL` or
        # `= 'all'`?): once it holds rows the schema is read again, with samples.
        self._read_empty = {d["table"] for d in described if not d["sample_rows"]}
        user = "Schema and samples:\n" + json.dumps(described, ensure_ascii=False, default=str)[:60000]
        mapping: dict[str, Any] | None = None
        for attempt in range(2):
            try:
                mapping, usage = await rt.llm.json(model=rt.cfg.models.observer, system=LENS_SYSTEM, user=user,
                                                   schema=LENS_SCHEMA, patience_s=90, effort=rt.cfg.effort_of("observer"))
                rt.charge(usage, None, "observer")
            except Exception as e:  # noqa: BLE001
                log.warning("observer could not read the schema of %s: %s", rt.run_id, e)
                return
            errors = await self._validate(mapping)
            if not errors:
                break
            user += "\n\nYour previous answer had these problems; fix them:\n" + "\n".join(errors)
        assert mapping is not None
        known = {t["name"] for t in tables}
        mapping["tables"] = [t for t in mapping.get("tables", []) if t.get("name") in known]
        self.mapping, self.schema_hash = mapping, digest
        await rt.core.db.execute(
            "INSERT INTO lens (run_id, schema_hash, mapping) VALUES (?, ?, ?) ON CONFLICT (run_id) DO UPDATE SET "
            "schema_hash = EXCLUDED.schema_hash, mapping = EXCLUDED.mapping, updated_at = now()", [rt.run_id, digest, J(mapping)])

    async def _validate(self, mapping: dict[str, Any]) -> list[str]:
        """Run each view once; a view that fails or has the wrong columns is dropped (and reported for a retry)."""
        assert self.rt.teamdb is not None
        errors = []
        for view, want in VIEWS.items():
            query = (mapping.get("views") or {}).get(view)
            if not query:
                continue
            if not re.match(r"^\s*(with|select)\b", query, re.I) or ";" in query.strip().rstrip(";"):
                errors.append(f"{view}: must be a single SELECT")
                mapping["views"][view] = None
                continue
            try:
                cols, _ = await self.rt.teamdb.peek(query.strip().rstrip(";"))
                if cols != want:
                    raise ValueError(f"columns are {cols}, expected {want}")
            except Exception as e:  # noqa: BLE001
                errors.append(f"{view}: {str(e).splitlines()[0][:200]}")
                mapping["views"][view] = None
        return errors

    # ------------------------------------------------------------------ data -> dashboard
    async def _refresh(self) -> None:
        rt = self.rt
        st = rt.state()
        if st is None or rt.teamdb is None or self.mapping is None:
            return
        views = self.mapping.get("views") or {}
        data: dict[str, list[tuple]] = {}
        ok = False
        for view in VIEWS:
            query = views.get(view)
            if not query:
                data[view] = []
                continue
            try:
                _, rows = await rt.teamdb.peek(query.strip().rstrip(";"))
                data[view] = rows
                ok = True
            except Exception as e:  # noqa: BLE001 - the team changed something under the view: relearn
                log.info("lens view %s failed for %s (%s); relearning the schema", view, rt.run_id, str(e).splitlines()[0][:120])
                data[view] = []
                self._schema_dirty, self.schema_hash = True, None
        known = rt.feature_ids

        def feat(v: Any) -> str | None:
            s = _s(v)
            return s.upper() if s and s.upper() in known else None

        tasks = [{"id": _s(r[0]) or "", "parent": _s(r[1]), "feature": feat(r[2]), "title": (_s(r[3]) or "")[:200],
                  "status": r[4] if r[4] in STATUSES else "open", "owner": _s(r[5]), "created_at": _ms(r[6]), "done_at": _ms(r[7])}
                 for r in data["tasks"]]
        lens = {
            "ok": ok, "updated_at": int(time.time() * 1000), "tasks": tasks,
            "assignments": [{"agent": _s(r[0]) or "", "feature": feat(r[1]), "role": _s(r[2]), "note": (_s(r[3]) or "")[:300] or None}
                            for r in data["assignments"]],
            "announcements": [{"ts": _ms(r[0]), "author": _s(r[1]), "body": (_s(r[2]) or "")[:4000]} for r in data["announcements"]],
            "notes": [{"ts": _ms(r[0]), "author": _s(r[1]), "feature": feat(r[2]), "body": (_s(r[3]) or "")[:1500]} for r in data["notes"]],
            "landed": [{"ts": _ms(r[0]), "agent": _s(r[1]), "feature": feat(r[2]), "commit": _s(r[3]), "ok": r[4] if isinstance(r[4], bool) else None}
                       for r in data["landed"]],
        }
        meta: dict[str, dict] = {}
        described = {t["name"]: t for t in self.mapping.get("tables", [])}
        for t in await self._schema():
            try:
                _, cnt = await rt.teamdb.peek(f"SELECT count(*) FROM {_quote(t['name'])}")
                rows = int(cnt[0][0])
            except Exception:  # noqa: BLE001
                rows = t["approx_rows"] if t["approx_rows"] >= 0 else None     # -1: a view, i.e. unknown
            d = described.get(t["name"], {})
            meta[t["name"]] = {"purpose": d.get("purpose"), "semantic": d.get("semantic"), "rows": rows,
                               "columns": [{"name": c["name"], "type": c["type"]} for c in t["columns"]]}
        if any(meta[name]["rows"] for name in self._read_empty if name in meta):
            self._schema_dirty, self.schema_hash = True, None
        st.set_lens(lens, meta)
        self._unsaved = True
        if time.monotonic() - self._saved_at > SAVE_S:
            await self.save()
        rt.emit("lens", {"tables": len(meta), "tasks": len(tasks), "ok": ok})
        # where each agent is: the feature of the task it holds, else the feature it is assigned
        focus: dict[str, str | None] = {}
        for a in lens["assignments"]:
            if a["feature"] and a["agent"] in rt.agents:
                focus.setdefault(a["agent"], a["feature"])
        for t in sorted(tasks, key=lambda t: t["created_at"] or 0):
            if t["status"] == "claimed" and t["owner"] in rt.agents and t["feature"]:
                focus[t["owner"]] = t["feature"]
        rt.focus.set_lens(focus)

    # ------------------------------------------------------------------ digests
    async def _digest_pass(self) -> None:
        try:
            await self._digests()
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - the observer is a spectator: its failures never touch the run
            log.exception("digest pass failed for %s", self.rt.run_id)

    async def _digests(self) -> None:
        rt = self.rt
        rows = await rt.core.db.fetch(
            "SELECT id, agent_id, type, data FROM events WHERE run_id = ? AND id > ? AND agent_id IS NOT NULL "
            "AND type IN ('tool.call', 'sql', 'git.push', 'mr.opened') ORDER BY id DESC LIMIT 1500",
            [rt.run_id, self._digest_cursor])
        if not rows:
            return
        self._digest_cursor = rows[0]["id"]
        fresh: dict[str, list[str]] = {}
        for r in reversed(rows):
            d = r["data"]
            line = {"tool.call": d.get("summary"), "sql": "SQL: " + str(d.get("stmt", ""))[:120],
                    "git.push": f"git push {d.get('ref')}", "mr.opened": f"merge request: {d.get('title')}"}.get(r["type"])
            if line:
                fresh.setdefault(r["agent_id"], []).append(str(line)[:160])
        # A planner whose spec the factory is validating only polls for the verdict: a digest of that reads as "stuck",
        # while the dashboard already shows the gate. What it was doing when it submitted stays until it works again.
        gated: set[str] = set()
        if rt.status == "spec":
            gated = {r["agent_id"] for r in await rt.core.db.fetch(
                "SELECT DISTINCT agent_id FROM merge_requests WHERE run_id = ? AND status IN ('queued', 'testing', 'spec_review')",
                [rt.run_id])}
        blocks = [f"<agent id=\"{a}\">\n" + "\n".join(lines[-12:]) + "\n</agent>" for a, lines in fresh.items()
                  if a in rt.agents and a not in gated]
        if not blocks:
            return
        try:
            out, usage = await rt.llm.json(model=rt.cfg.models.observer, system=DIGEST_SYSTEM, user="\n\n".join(blocks)[:60000],
                                           schema=DIGEST_SCHEMA, patience_s=90, effort=rt.cfg.effort_of("observer"))
            rt.charge(usage, None, "observer")
        except Exception as e:  # noqa: BLE001
            log.debug("digest pass failed: %s", e)
            return
        for item in out.get("digests", []):
            if item.get("agent") in fresh:
                rt.emit("agent.digest", {"text": str(item.get("text", ""))[:80]}, item["agent"])
