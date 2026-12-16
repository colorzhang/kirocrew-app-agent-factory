"""The shared database, as the agents reach it: SQL text comes from an agent's `sql` command (factory/agentcli.py),
runs here on the run's own database and the result goes back. Agents never hold a connection.

A team's database is one DuckDB file (data/teamdb/<run>.duckdb). DuckDB runs inside the control plane, so what a
team's SQL can reach is cut down to that file before any of it runs:

  no files, no network   enable_external_access is off: read_csv, COPY, EXPORT, ATTACH of a path, INSTALL and LOAD fail
                         in the engine; nothing is autoloaded; a name in a query is never looked up among this
                         process's Python objects.
  no other database      ATTACH and DETACH are refused here: an in-memory database would be shared by the team without
                         being kept, and would not count towards the size cap.
  no way back            the configuration is locked once it is set.
  bounded                4 threads and 1 GiB of memory per team database; a call is interrupted after 5 seconds; writes
                         are refused once the database passes its size cap; statements and results are size-limited.

DuckDB's own documentation calls these settings defence in depth, not a sandbox for hostile SQL: the engine runs in
this process. What reaches it is the SQL of the run's own agents, in commands the real-time monitor has read.

Every call runs on a connection of its own (a cursor of the database), closed afterwards: nothing a caller sets,
creates as temporary or leaves open reaches the next one. The caller's identity is the variable agent_id —
getvariable('agent_id') in SQL — which the control plane, not the caller, supplies, and puts back before every statement.
Calls that write take turns: DuckDB fails the second of two writers of a row instead of making it wait, and a team that
claims tasks with UPDATE … WHERE owner IS NULL needs the second one to find the row taken. Every call is logged with
the caller's identity.
"""
from __future__ import annotations

import asyncio
import csv
import io
import json
import logging
import os
import re
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import duckdb
import sqlglot
from duckdb import StatementType as T
from sqlglot import exp

log = logging.getLogger("factory.sql")

CALL_TIMEOUT_S = 5.0
STOP_GRACE_S = 5.0          # what an interrupted call gets to stop in, before its thread is left behind
MAX_STATEMENT_BYTES = 1024 * 1024
MAX_ROWS = 2000
MAX_RESULT_CHARS = 400_000
CALLERS = 12                # calls at work in one team database at a time
CONFIG = {"enable_external_access": False, "autoinstall_known_extensions": False, "autoload_known_extensions": False,
          "allow_community_extensions": False, "allow_unsigned_extensions": False, "allow_persistent_secrets": False,
          "python_enable_replacements": False, "memory_limit": "1GB", "threads": 4, "max_temp_directory_size": "2GB"}
# once the file is open: the team's clock is UTC whatever the machine's is, and nothing can be set again
SETUP = ("SET GLOBAL TimeZone = 'UTC'", "SET GLOBAL lock_configuration = true")
TIMED_OUT = f"canceling statement due to the {CALL_TIMEOUT_S:g} second statement timeout"
WRITE = {T.INSERT, T.UPDATE, T.DELETE, T.MERGE_INTO, T.COPY}
DDL = {T.CREATE, T.CREATE_FUNC, T.ALTER, T.DROP, T.VACUUM, T.ANALYZE}
SHRINK = {T.DELETE, T.DROP, T.VACUUM}       # TRUNCATE is a DELETE
RANK = {"read": 0, "write": 1, "ddl": 2}
IDENTITY_RE = re.compile(r"\bvariable\s+\"?agent_id\b", re.I)
DML_RE = re.compile(r"\b(insert|update|delete|merge)\b", re.I)
VERB_RE = re.compile(r"(?:\s+|--[^\n]*\n|/\*.*?\*/)*([A-Za-z]+)", re.S)


@dataclass
class SqlResult:
    ok: bool
    sets: list[tuple[list[str], list[tuple], str]] = field(default_factory=list)   # (columns, rows, status) per statement
    error: str | None = None
    kind: str = "read"
    tables: list[str] = field(default_factory=list)
    rows: int = 0
    ms: int = 0
    truncated: bool = False


def created_relations(sql_text: str) -> list[str]:
    """Tables and views a batch of statements creates (from the whole text: the logged statement is clipped)."""
    names: list[str] = []
    try:
        for st in sqlglot.parse(sql_text, read="duckdb"):
            if isinstance(st, exp.Create) and str(st.args.get("kind") or "").upper() in ("TABLE", "VIEW"):
                table = st.find(exp.Table)
                if table is not None and table.name and table.name not in names:
                    names.append(table.name)
    except Exception:  # noqa: BLE001 - sqlglot could not parse it: fall back to the text
        names = []
    if not names:
        for m in re.finditer(r"\bcreate\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:table|view)\s+"
                             r"(?:if\s+not\s+exists\s+)?(?:\w+\.)?\"?([A-Za-z_][\w$]*)", sql_text, re.I):
            if m.group(1) not in names:
                names.append(m.group(1))
    return names[:20]


def _type(st: duckdb.Statement) -> T | None:
    try:
        return st.type
    except ValueError:      # a kind of statement newer than this client's list of them
        return None


def analyse(statements: list[duckdb.Statement]) -> tuple[str, list[str], bool, str | None]:
    """(kind, tables, shrinking, refusal) of a parsed batch: the strongest kind (ddl > write > read), every table
    named, whether the batch only removes data (allowed past the size cap), and why it may not run at all."""
    kind, tables, shrinking, refusal = "read", [], True, None
    for st in statements:
        t = _type(st)
        try:
            tree = sqlglot.parse_one(st.query, read="duckdb")
        except Exception:  # noqa: BLE001 - sqlglot does not know all of DuckDB's SQL; it is only asked for names
            tree = None
        if t is None or t in (T.ATTACH, T.DETACH):
            refusal = refusal or "only the team's own database is available here"
        elif t in (T.SET, T.VARIABLE_SET) and IDENTITY_RE.search(st.query):
            refusal = refusal or "agent_id is set by the factory and cannot be changed"
        k = "ddl" if t in DDL else "write" if t in WRITE else "read"
        if t == T.SELECT and (DML_RE.search(st.query) if tree is None
                              else tree.find(exp.Insert, exp.Update, exp.Delete, exp.Merge) is not None):
            k = "write"     # data-modifying CTE
        if RANK[k] > RANK[kind]:
            kind = k
        if k != "read" and t not in SHRINK:
            shrinking = False
        for table in tree.find_all(exp.Table) if tree is not None else ():
            if table.name and table.name not in tables:
                tables.append(table.name)
    return kind, tables[:12], shrinking and kind != "read", refusal


def _status(text: str, changed: int) -> str:
    """What a statement without rows to show answers with: its first word, and how many rows it changed."""
    m = VERB_RE.match(text)
    verb = m.group(1).upper() if m else ""
    return f"{verb} {changed}" if changed >= 0 else verb


def _interrupt(cur: duckdb.DuckDBPyConnection) -> None:
    try:
        cur.interrupt()
    except duckdb.Error:    # closed already: its statement is over
        pass


class TeamDatabase:
    """One run's team database: a DuckDB file, used by all of the run's agents and read by the control plane."""

    def __init__(self, path: Path, max_bytes: int) -> None:
        self.path = path
        self.max_bytes = max_bytes
        self._conn: duckdb.DuckDBPyConnection | None = None
        self._threads: ThreadPoolExecutor | None = None
        self._slots = asyncio.Semaphore(CALLERS)
        self._writing = asyncio.Lock()
        self._size: tuple[float, int] = (0.0, 0)
        self._busy: dict[asyncio.Future, duckdb.DuckDBPyConnection] = {}     # calls at work, and the connection of each

    async def open(self) -> None:
        threads = ThreadPoolExecutor(CALLERS, thread_name_prefix="teamdb")
        try:
            self._conn = await asyncio.get_running_loop().run_in_executor(threads, self._connect)
        except BaseException:
            threads.shutdown(wait=False)
            raise
        self._threads = threads

    def _connect(self) -> duckdb.DuckDBPyConnection:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        conn = duckdb.connect(str(self.path), config=CONFIG)
        # This process may have the file open already (a finished run's tables on the dashboard, then its next round):
        # that is one database with two handles, set up by the first.
        if not conn.execute("SELECT current_setting('lock_configuration')").fetchone()[0]:
            for statement in SETUP:
                conn.execute(statement)
        return conn

    async def close(self) -> None:
        """Calls still at work are interrupted: nobody will read their answers, and DuckDB refuses to close a
        connection that is at work."""
        if self._conn is None or self._threads is None:
            return
        conn, threads, self._conn, self._threads = self._conn, self._threads, None, None
        loop = asyncio.get_running_loop()
        idle = loop.run_in_executor(None, threads.shutdown)      # returns once no call is at work
        give_up = time.monotonic() + STOP_GRACE_S
        done: set = set()
        while not done and time.monotonic() < give_up:
            for cur in list(self._busy.values()):
                _interrupt(cur)
            done, _ = await asyncio.wait([idle], timeout=0.05)
        if not done:
            log.error("a statement on %s did not stop when interrupted; the database is left open", self.path.name)
            return
        await loop.run_in_executor(None, conn.close)      # its cursors go with it

    def _cursor(self) -> duckdb.DuckDBPyConnection:
        if self._conn is None:
            raise RuntimeError(f"the team database {self.path.name} is not open")
        return self._conn.cursor()

    async def _work(self, cur: duckdb.DuckDBPyConnection, timeout: float, fn: Callable[..., Any], *args: Any) -> Any:
        """`fn(*args)` on a worker thread. If it is still running after `timeout` seconds `cur` is interrupted — and
        again until the thread returns, because an interrupt that falls between two statements is lost."""
        async with self._slots:
            if self._threads is None:
                raise RuntimeError(f"the team database {self.path.name} is not open")
            job = asyncio.get_running_loop().run_in_executor(self._threads, fn, *args)
            self._busy[job] = cur
            job.add_done_callback(self._busy.pop)
            try:
                done, _ = await asyncio.wait([job], timeout=timeout)
                give_up = time.monotonic() + STOP_GRACE_S
                while not done and time.monotonic() < give_up:
                    _interrupt(cur)
                    done, _ = await asyncio.wait([job], timeout=0.05)
            except asyncio.CancelledError:
                _interrupt(cur)     # nobody is waiting for the answer any more
                raise
            if not done:
                log.error("a statement on %s did not stop when interrupted; its thread is left to finish", self.path.name)
                raise TimeoutError(f"no answer within {timeout:g} s")
            try:
                return job.result()
            except duckdb.InterruptException:
                raise TimeoutError(f"no answer within {timeout:g} s") from None

    async def size(self) -> int:
        """Bytes the database holds: the blocks of its file in use and what waits in its write-ahead log."""
        if time.monotonic() - self._size[0] > 10:
            cur = self._cursor()
            self._size = (time.monotonic(), await self._work(cur, 30.0, self._measure, cur))
        return self._size[1]

    def _measure(self, cur: duckdb.DuckDBPyConnection) -> int:
        try:
            used = self._used(cur)
            if used > self.max_bytes > 0:       # rows a team deleted to get back under the cap leave the file at a checkpoint
                cur.execute("CHECKPOINT")
                used = self._used(cur)
            return used
        finally:
            cur.close()

    def _used(self, cur: duckdb.DuckDBPyConnection) -> int:
        blocks = cur.execute("SELECT used_blocks * block_size FROM pragma_database_size() "
                             "WHERE database_name = current_database()").fetchone()[0]
        try:
            return int(blocks) + os.stat(f"{self.path}.wal").st_size
        except FileNotFoundError:
            return int(blocks)

    async def run(self, agent_id: str, sql_text: str) -> SqlResult:
        t0 = time.monotonic()
        if len(sql_text.encode()) > MAX_STATEMENT_BYTES:
            return SqlResult(False, error=f"statement larger than {MAX_STATEMENT_BYTES // 1024} KiB refused")
        cur = self._cursor()
        try:
            statements, kind, tables, shrinking, refusal = await self._work(cur, 30.0, self._parse, cur, sql_text)
        except duckdb.Error as e:
            cur.close()
            return SqlResult(False, error=str(e).strip(), ms=int((time.monotonic() - t0) * 1000))
        res = SqlResult(True, kind=kind, tables=tables)
        if refusal is None and kind != "read" and not shrinking and await self.size() > self.max_bytes:
            refusal = (f"the team database has reached its size limit ({self.max_bytes // (1 << 20)} MiB): "
                       "writes are refused until data is deleted")
        if refusal is not None:
            cur.close()
            res.ok, res.error = False, refusal
        else:
            try:
                if kind == "read":
                    await self._work(cur, CALL_TIMEOUT_S, self._execute, cur, agent_id, statements, res)
                else:
                    async with self._writing:
                        await self._work(cur, CALL_TIMEOUT_S, self._execute, cur, agent_id, statements, res)
            except TimeoutError:      # the thread did not stop: it still holds `res`
                res = SqlResult(False, error=TIMED_OUT, kind=kind, tables=tables)
        res.ms = int((time.monotonic() - t0) * 1000)
        if res.kind != "read" and res.ok:
            self._size = (0.0, self._size[1])
        return res

    @staticmethod
    def _parse(cur: duckdb.DuckDBPyConnection, sql_text: str) -> tuple[list[duckdb.Statement], str, list[str], bool, str | None]:
        statements = cur.extract_statements(sql_text)
        return statements, *analyse(statements)

    async def kind(self, sql_text: str) -> str | None:
        """What a batch would do — `read`, `write` or `ddl` — without running it; None when it does not parse."""
        cur = self._cursor()
        try:
            return (await self._work(cur, 30.0, self._parse, cur, sql_text))[1]
        except (duckdb.Error, TimeoutError):
            return None
        finally:
            cur.close()

    async def look(self, agent_id: str, sql_text: str, timeout: float = 3.0) -> SqlResult:
        """A batch that only reads, run again as `agent_id` in a read-only transaction: what the agent would be shown
        if it asked now (factory/looks.py). A statement that would write fails. Not logged as agent activity."""
        cur = self._cursor()
        try:
            statements, kind, tables, _, refusal = await self._work(cur, timeout, self._parse, cur, sql_text)
        except (duckdb.Error, TimeoutError) as e:
            cur.close()
            return SqlResult(False, error=str(e).strip())
        res = SqlResult(True, kind=kind, tables=tables)
        if refusal is not None or kind != "read" or any(_type(st) == T.TRANSACTION for st in statements):
            cur.close()
            res.ok, res.error = False, refusal or "not a batch that only reads"
            return res
        try:
            await self._work(cur, timeout, self._execute, cur, agent_id, statements, res, True)
        except TimeoutError:
            res = SqlResult(False, error=TIMED_OUT, kind=kind, tables=tables)
        return res

    @staticmethod
    def _execute(cur: duckdb.DuckDBPyConnection, agent_id: str, statements: list[duckdb.Statement], res: SqlResult,
                 read_only: bool = False) -> None:
        """A parsed batch on its own connection, filling `res`. Several statements are one transaction, unless the
        batch has a BEGIN or COMMIT of its own; what is still open at the end is rolled back with the connection.
        `read_only`: the whole batch in one read-only transaction, which is rolled back."""
        try:
            together = read_only or (len(statements) > 1 and not any(_type(st) == T.TRANSACTION for st in statements))
            if together:
                cur.execute("BEGIN TRANSACTION READ ONLY" if read_only else "BEGIN")
            chars = 0
            for st in statements:
                cur.execute("SET VARIABLE agent_id = ?", [agent_id])
                cur.execute(st)
                changed = cur.rowcount      # of INSERT / UPDATE / DELETE / MERGE without RETURNING, and CREATE … AS; else -1
                desc = cur.description or ()
                cols = [d[0] for d in desc]
                parsed = [i for i, d in enumerate(desc) if d[1] == "JSON"]      # DuckDB hands json over as text
                rows: list[tuple] = []
                if changed < 0:
                    for row in cur.fetchmany(MAX_ROWS + 1):
                        chars += sum(len(str(v)) for v in row)
                        if len(rows) >= MAX_ROWS or chars > MAX_RESULT_CHARS:
                            res.truncated = True
                            break
                        if parsed:
                            row = tuple(json.loads(v) if i in parsed and v is not None else v for i, v in enumerate(row))
                        rows.append(row)
                if changed >= 0 or (not rows and cols in (["Count"], ["Success"])):     # DuckDB's answer to DDL, SET, BEGIN …
                    res.sets.append(([], [], _status(st.query, changed)))
                    res.rows += max(changed, 0)
                else:
                    res.sets.append((cols, rows, ""))
                    res.rows += len(rows)
            if together:
                cur.execute("ROLLBACK" if read_only else "COMMIT")
        except duckdb.InterruptException:
            res.ok, res.error = False, TIMED_OUT
        except duckdb.Error as e:
            res.ok, res.error = False, str(e).strip()
        finally:
            cur.close()

    async def peek(self, sql_text: str, params: list | None = None, timeout: float = 5) -> tuple[list[str], list[tuple]]:
        """Read-only access for the control plane itself (dashboard table view, the observer): in a read-only
        transaction, so a statement that would write fails. Not logged as agent activity."""
        cur = self._cursor()
        return await self._work(cur, timeout, self._peek, cur, sql_text, params)

    @staticmethod
    def _peek(cur: duckdb.DuckDBPyConnection, sql_text: str, params: list | None) -> tuple[list[str], list[tuple]]:
        try:
            cur.execute("BEGIN TRANSACTION READ ONLY")
            if params:
                cur.execute(sql_text, params)
            else:
                cur.execute(sql_text)
            return [d[0] for d in cur.description or ()], cur.fetchmany(MAX_ROWS)
        finally:
            cur.close()


# ---------------------------------------------------------------------------------------------------------------- sql shim
SQL_HELP = """sql — the team's shared database (DuckDB, through the factory)

  sql -c "SQL"             run SQL (may be repeated; several statements separated by ; are fine)
  sql -f file.sql          run a file            echo "SQL" | sql         run stdin
  -A  unaligned output     -t  rows only         -F SEP  field separator (with -A)
  --csv                    --json                -q  quiet (no status lines)
  sql -c "show tables"     list tables           sql -c "describe NAME"   a table's columns

There is one database for the whole team. An invocation may run for 5 seconds. Several statements in one invocation
are one transaction — all of them happen or none — unless you write BEGIN … COMMIT yourself. Nothing carries over to
the next invocation: no temporary table, no SET, no open transaction.
getvariable('agent_id') is your agent id, set by the factory; as a column default it records who wrote a row.
The dialect is DuckDB's, not PostgreSQL's: there is no serial (CREATE SEQUENCE s; then id integer DEFAULT
nextval('s')), an index needs a name, the type is json, and files, extensions and other databases are switched off.
"""


@dataclass
class SqlArgs:
    sql: list[str] = field(default_factory=list)
    unaligned: bool = False
    tuples: bool = False
    sep: str = "|"
    quiet: bool = False
    fmt: str = "table"
    help: bool = False
    error: str | None = None


def parse_args(argv: list[str], stdin: str) -> SqlArgs:
    a = SqlArgs()
    i = 0
    while i < len(argv):
        arg = argv[i]
        nxt = argv[i + 1] if i + 1 < len(argv) else None
        if arg in ("-c", "--command"):
            if nxt is None:
                a.error = "sql: option -c requires an argument"
                return a
            a.sql.append(nxt)
            i += 1
        elif arg.startswith("--command="):
            a.sql.append(arg.split("=", 1)[1])
        elif arg in ("-f", "--file"):
            i += 1      # the shim has already put the file's text on stdin
        elif arg in ("-A", "--no-align"):
            a.unaligned = True
        elif arg in ("-t", "--tuples-only"):
            a.tuples = True
        elif arg in ("-F", "--field-separator"):
            a.sep = nxt or "|"
            i += 1
        elif arg in ("-q", "--quiet"):
            a.quiet = True
        elif arg == "--csv":
            a.fmt = "csv"
        elif arg == "--json":
            a.fmt = "json"
        elif arg in ("-?", "--help", "help"):
            a.help = True
        elif arg.startswith("-") and len(arg) > 2 and not arg.startswith("--") and set(arg[1:]) <= set("Atq"):
            a.unaligned |= "A" in arg
            a.tuples |= "t" in arg
            a.quiet |= "q" in arg
        i += 1
    if not a.sql and stdin.strip():
        a.sql.append(stdin)
    return a


def _cell(v: Any) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "t" if v else "f"
    if isinstance(v, (dict, list)):
        return json.dumps(v, ensure_ascii=False, default=str)
    return str(v)


def format_result(res: SqlResult, a: SqlArgs) -> str:
    out: list[str] = []
    for cols, rows, status in res.sets:
        if not cols:
            if not a.quiet and a.fmt == "table" and not a.tuples:
                out.append(status)
            continue
        cells = [[_cell(v) for v in row] for row in rows]
        if a.fmt == "json":
            out.append(json.dumps([dict(zip(cols, row)) for row in rows], ensure_ascii=False, default=str))
        elif a.fmt == "csv":
            buf = io.StringIO()
            w = csv.writer(buf, lineterminator="\n")
            if not a.tuples:
                w.writerow(cols)
            w.writerows(cells)
            out.append(buf.getvalue().rstrip("\n"))
        elif a.unaligned:
            lines = ([] if a.tuples else [a.sep.join(cols)]) + [a.sep.join(c) for c in cells]
            if not a.tuples and not a.quiet:
                lines.append(f"({len(rows)} row{'s' if len(rows) != 1 else ''})")
            out.append("\n".join(lines))
        else:
            widths = [max([len(c)] + [max(len(part) for part in r[i].split("\n")) for r in cells]) for i, c in enumerate(cols)]
            lines = []
            if not a.tuples:
                lines.append(" " + " | ".join(c.center(w) for c, w in zip(cols, widths)))
                lines.append("-" + "-+-".join("-" * w for w in widths) + "-")
            for r in cells:
                lines.append(" " + " | ".join(c.replace("\n", " ").ljust(w) for c, w in zip(r, widths)).rstrip())
            if not a.tuples:
                lines.append(f"({len(rows)} row{'s' if len(rows) != 1 else ''})")
            out.append("\n".join(lines))
    text = "\n".join(out)
    if res.truncated:
        text += f"\n[result cut at {MAX_ROWS} rows / {MAX_RESULT_CHARS // 1000}k characters: add LIMIT or narrow the query]"
    return text + ("\n" if text else "")
