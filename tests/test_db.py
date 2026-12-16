"""The control database: one DuckDB file, one writer and a few readers inside the control plane."""
from __future__ import annotations

import asyncio

import duckdb
import pytest

from factory.db import Database


async def test_a_transaction_that_fails_leaves_nothing_and_the_next_write_goes_through(tmp_path):
    db = Database(tmp_path / "factory.duckdb")
    await db.open()
    try:
        await db.migrate()
        with pytest.raises(duckdb.ConstraintException):
            async with db.transaction() as tx:
                await tx.execute("INSERT INTO kv (k, v) VALUES ('a', '1')")
                assert await tx.fetchval("SELECT count(*) FROM kv") == 1        # it reads what it has written
                assert await db.fetchval("SELECT count(*) FROM kv") == 0        # nobody else does, yet
                await tx.execute("INSERT INTO kv (k, v) VALUES ('a', '2')")
        assert await db.kv_get("a") is None
        await db.kv_set("a", {"n": 1})                                          # the writer is not left in the transaction
        assert await db.kv_get("a") == {"n": 1}
    finally:
        await db.close()


async def test_closing_waits_for_the_reads_under_way_and_lets_go_of_the_file(tmp_path):
    """DuckDB refuses to close a connection that is at work. A dashboard request still being answered when the control
    plane stops must not leave the file open: the next control plane could not start."""
    path = tmp_path / "factory.duckdb"
    db = Database(path)
    await db.open()
    reads = [asyncio.ensure_future(db.fetchval("SELECT count(*) FROM range(300000000) t(i) WHERE i % 7 = 3")) for _ in range(3)]
    await asyncio.sleep(0.02)
    await db.close()
    assert await asyncio.gather(*reads) == [42857143] * 3
    # a handle with other settings is refused for as long as this process has the database open
    duckdb.connect(str(path), read_only=True).close()
