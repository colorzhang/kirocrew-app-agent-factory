"""The control database: one DuckDB file, data/factory.duckdb, with the schema applied at start.

DuckDB runs inside this process, and one process at a time can have a database file open — a second control plane, or
a command-line tool that reads the database (factory/cli.py), has to wait until this one has stopped. Statements run
on worker threads, so the event loop never waits for the disk:

  writes   one connection, one thread, one statement (or transaction) at a time. DuckDB does not make a second writer
           wait for a row the first is changing — it fails the second ("Conflict on update") — so there is no second.
  reads    a few connections of their own, at the same time as each other and as the writer; a SELECT sees what was
           committed when it started.

The team databases are DuckDB files too, one per run, opened with everything but their own file switched off:
factory/gateway/sql.py.
"""
from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from queue import SimpleQueue
from typing import Any

import duckdb

from .config import settings

SCHEMA = Path(__file__).with_name("schema.sql")
READERS = 4
# Every extension the control plane uses is built into the package: nothing is fetched behind its back.
CONFIG = {"autoinstall_known_extensions": False, "autoload_known_extensions": False}
ONE_PROCESS = ("One process at a time can have the control database open: if the control plane is running, stop it "
               "(as a Kiro Crew app: disable it; standalone: ./stop-factory.sh) and start it again afterwards.")

Params = Sequence[Any] | None
Result = Callable[[duckdb.DuckDBPyConnection], Any]


def J(value: Any) -> str:
    """A value for a json column: its JSON text. (A dict or list handed over as it is would become a STRUCT or LIST
    first, and the members of a DuckDB list all have one type.)"""
    return json.dumps(value, ensure_ascii=False)


def ms(dt: datetime | None) -> int | None:
    return None if dt is None else int(dt.timestamp() * 1000)


def _rows(cur: duckdb.DuckDBPyConnection) -> list[dict]:
    """A statement's rows by column name, json columns parsed (DuckDB returns them as text)."""
    desc = cur.description or ()
    names = [d[0] for d in desc]
    parsed = [i for i, d in enumerate(desc) if d[1] == "JSON"]
    rows = cur.fetchall()
    if not parsed:
        return [dict(zip(names, row)) for row in rows]
    out = []
    for row in rows:
        values = list(row)
        for i in parsed:
            if values[i] is not None:
                values[i] = json.loads(values[i])
        out.append(dict(zip(names, values)))
    return out


def _count(cur: duckdb.DuckDBPyConnection) -> int:
    return cur.rowcount


def _run(cur: duckdb.DuckDBPyConnection, query: str, params: Params, result: Result) -> Any:
    if params:
        cur.execute(query, params)
    else:
        cur.execute(query)      # as it is: this may be several statements (the schema)
    return result(cur)


class _Statements:
    """fetch / fetchrow / fetchval / execute, over `_call`: one statement and what is read from it."""

    async def _call(self, query: str, params: Params, result: Result, write: bool) -> Any:
        raise NotImplementedError

    async def fetch(self, query: str, params: Params = None) -> list[dict]:
        # only a plain SELECT may go to a reader; anything else that returns rows (… RETURNING) is a write
        return await self._call(query, params, _rows, query.lstrip()[:6].upper() != "SELECT")

    async def fetchrow(self, query: str, params: Params = None) -> dict | None:
        rows = await self.fetch(query, params)
        return rows[0] if rows else None

    async def fetchval(self, query: str, params: Params = None) -> Any:
        row = await self.fetchrow(query, params)
        return None if row is None else next(iter(row.values()))

    async def execute(self, query: str, params: Params = None) -> int:
        """Run a statement that returns no rows; the number of rows it changed."""
        return await self._call(query, params, _count, True)


class Transaction(_Statements):
    """Statements inside `Database.transaction()`: all on the writer, reads included, so they see what it wrote."""

    def __init__(self, db: Database) -> None:
        self._db = db

    async def _call(self, query: str, params: Params, result: Result, write: bool) -> Any:
        return await self._db._on_writer(query, params, result)


class Database(_Statements):
    def __init__(self, path: Path | None = None) -> None:
        self.path = path or settings().database_path
        self._conn: duckdb.DuckDBPyConnection | None = None
        self._writer: duckdb.DuckDBPyConnection | None = None
        self._readers: SimpleQueue[duckdb.DuckDBPyConnection] = SimpleQueue()     # idle ones, one per reading thread
        self._write_thread: ThreadPoolExecutor | None = None
        self._read_threads: ThreadPoolExecutor | None = None
        self._writing = asyncio.Lock()

    async def open(self) -> None:
        """Open (or create) the file. Fails with DuckDB's own message, which names the process, when another process
        has it open."""
        self._write_thread = ThreadPoolExecutor(1, thread_name_prefix="db-write")
        self._read_threads = ThreadPoolExecutor(READERS, thread_name_prefix="db-read")
        self._readers = SimpleQueue()

        def connect() -> duckdb.DuckDBPyConnection:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            return duckdb.connect(str(self.path), config=CONFIG)

        try:
            self._conn = await self._in(self._write_thread, connect)
        except BaseException:
            self._shutdown()
            raise
        self._writer = self._conn.cursor()
        for _ in range(READERS):
            self._readers.put(self._conn.cursor())

    async def close(self) -> None:
        if self._conn is None or self._read_threads is None:
            return
        conn, readers, self._conn, self._read_threads = self._conn, self._read_threads, None, None
        # DuckDB refuses to close a connection that is at work: the reads under way finish first, and the writer is
        # closed from its own thread
        await asyncio.get_running_loop().run_in_executor(None, readers.shutdown)
        async with self._writing:
            await self._in(self._write_thread, conn.close)      # its cursors go with it; the file is checkpointed
        self._shutdown()

    def _shutdown(self) -> None:
        for threads in (self._write_thread, self._read_threads):
            if threads is not None:
                threads.shutdown(wait=False)
        self._write_thread = self._read_threads = None

    @staticmethod
    async def _in(threads: ThreadPoolExecutor | None, fn: Callable[..., Any], *args: Any) -> Any:
        if threads is None:
            raise RuntimeError("the control database is not open")
        return await asyncio.get_running_loop().run_in_executor(threads, fn, *args)

    async def _on_writer(self, query: str, params: Params, result: Result) -> Any:
        return await self._in(self._write_thread, _run, self._writer, query, params, result)

    def _read(self, query: str, params: Params, result: Result) -> Any:
        cur = self._readers.get()
        try:
            return _run(cur, query, params, result)
        finally:
            self._readers.put(cur)

    async def _call(self, query: str, params: Params, result: Result, write: bool) -> Any:
        if not write:
            return await self._in(self._read_threads, self._read, query, params, result)
        async with self._writing:
            return await self._on_writer(query, params, result)

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[Transaction]:
        """Statements that happen together or not at all. Nothing else is written until the block is left."""
        async with self._writing:
            await self._on_writer("BEGIN", None, _count)
            try:
                yield Transaction(self)
            except BaseException:
                await asyncio.shield(self._on_writer("ROLLBACK", None, _count))
                raise
            await self._on_writer("COMMIT", None, _count)

    async def migrate(self) -> None:
        await self.execute(SCHEMA.read_text())

    async def next_id(self, table: str, run_id: str) -> int:
        """Per-run sequence for merge_requests / gates / blocks / findings / disputes (small, human-readable numbers)."""
        key = f"seq:{table}:{run_id}"
        row = await self.fetchrow(
            "INSERT INTO kv (k, v) VALUES (?, '1') ON CONFLICT (k) DO UPDATE SET v = to_json((kv.v)::int + 1) "
            "RETURNING (v)::int AS n", [key])
        assert row is not None
        return row["n"]

    async def kv_get(self, key: str) -> Any:
        return await self.fetchval("SELECT v FROM kv WHERE k = ?", [key])

    async def kv_set(self, key: str, value: Any) -> None:
        await self.execute("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v", [key, J(value)])
