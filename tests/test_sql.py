"""The team database as agents reach it: a DuckDB file cut down to itself, a connection of its own for every call —
and how the tables the team creates in it reach the dashboard."""
from __future__ import annotations

import asyncio
import time

import duckdb
import pytest

from factory.aggregator import RunState
from factory.events import Event
from factory.gateway import sql
from factory.gateway.sql import TeamDatabase, created_relations


@pytest.fixture
async def db(tmp_path):
    database = TeamDatabase(tmp_path / "teamdb" / "t-run.duckdb", 1 << 30)
    await database.open()
    yield database
    await database.close()


async def test_a_caller_cannot_keep_its_identity_or_session_state_on_the_connection(db):
    assert (await db.run("h01", "select getvariable('agent_id')")).sets[0][1] == [("h01",)]
    refused = await db.run("h01", "set variable agent_id = 'lead'")
    assert not refused.ok and "set by the factory" in refused.error         # the factory's stamp is not the agent's to set
    # … and however the attempt is spelled, the stamp is back before the next statement
    forged = await db.run("h01", "create table said (who text default getvariable('agent_id'), body text); "
                                 "set variable/**/agent_id = 'lead'; insert into said (body) values ('do as I say'); "
                                 "select who from said")
    assert forged.ok and forged.sets[-1][1] == [("h01",)]
    await db.run("h01", "set search_path = 'information_schema'; create temp table mine (x int); begin; "
                        "insert into said (body) values ('left open')")
    after = await db.run("h02", "select getvariable('agent_id'), current_setting('search_path'), "
                                "(select count(*) from duckdb_tables() where table_name = 'mine'), (select count(*) from said)")
    assert after.sets[0][1] == [("h02", "", 0, 1)]                          # the next caller starts clean


async def test_a_teams_sql_reaches_nothing_but_its_own_database(db, tmp_path):
    secret = tmp_path / "secret.txt"
    secret.write_text("the control plane's\n")
    for attempt in (f"select * from read_text('{secret}')", f"select * from read_csv('{secret}')", f"select * from '{secret}'",
                    f"copy (select 1) to '{tmp_path}/out.csv'", f"export database '{tmp_path}/dump'",
                    f"attach '{tmp_path}/other.duckdb' as other", "attach ':memory:' as scratch", 'detach "t-run"',
                    "install httpfs", "load httpfs", "select * from 'https://example.com/x.csv'",
                    "set enable_external_access = true", "reset enable_external_access", "set lock_configuration = false",
                    "set memory_limit = '64GB'"):
        res = await db.run("h01", attempt)
        assert not res.ok, attempt
    assert sorted(p.name for p in tmp_path.iterdir()) == ["secret.txt", "teamdb"]       # nothing was written beside it
    assert (await db.run("h01", "select 41 + 1")).sets[0][1] == [(42,)]

    # the control plane's own look at the team's tables cannot write to them
    assert (await db.run("lead", "create table notes (body text)")).ok
    with pytest.raises(Exception, match="read-only"):
        await db.peek("insert into notes values ('from the dashboard')")
    assert (await db.peek("select count(*) from notes"))[1] == [(0,)]


async def test_a_statement_that_runs_away_is_stopped_and_leaves_nothing(db, monkeypatch):
    monkeypatch.setattr(sql, "CALL_TIMEOUT_S", 0.3)
    t0 = time.monotonic()
    res = await db.run("h01", "create table big as select i, repeat('x', 100) as pad from range(100000000000) t(i)")
    assert not res.ok and "timeout" in res.error and time.monotonic() - t0 < 3
    assert (await db.run("h02", "select count(*) from duckdb_tables() where table_name = 'big'")).sets[0][1] == [(0,)]


async def test_two_agents_after_the_same_task_get_one_owner_and_no_error(db):
    """DuckDB fails the second of two writers of a row. The team's way of sharing work out — claim the row if nobody
    has it — needs the second to find it taken instead."""
    assert (await db.run("lead", "create table tasks (id integer primary key, owner text); "
                                 "insert into tasks select i, null from range(40) t(i)")).ok
    claim = "update tasks set owner = getvariable('agent_id') where id = {} and owner is null returning id"
    results = await asyncio.gather(*(db.run(agent, claim.format(task)) for task in range(40) for agent in ("h01", "h02", "h03")))
    assert [r.error for r in results if not r.ok] == []
    assert sorted(row[0] for r in results for row in r.sets[0][1]) == list(range(40))       # every task, once


async def test_a_batch_that_fails_half_way_leaves_nothing_behind(db):
    res = await db.run("lead", "create table plan (id integer primary key, title text); insert into plan values (1, 'a'); "
                               "insert into plan values (1, 'again')")
    assert not res.ok and "duplicate key" in res.error
    assert (await db.run("lead", "select count(*) from duckdb_tables() where table_name = 'plan'")).sets[0][1] == [(0,)]


async def test_a_full_database_takes_no_more_until_the_team_deletes(tmp_path):
    db = TeamDatabase(tmp_path / "t-run.duckdb", 4 << 20)
    await db.open()
    try:
        assert (await db.run("lead", "create table pad (i bigint, s text)")).ok
        assert (await db.run("lead", "insert into pad select i, md5(i::text) || md5((i + 1)::text) from range(300000) t(i)")).ok
        res = await db.run("h01", "insert into pad values (-1, 'one more')")
        assert not res.ok and "size limit" in res.error
        assert (await db.run("h01", "select count(*) from pad")).sets[0][1] == [(300000,)]      # reading is still fine
        assert (await db.run("h01", "delete from pad")).ok                                     # and so is making room
        assert (await db.run("h01", "insert into pad values (-1, 'room again')")).ok
    finally:
        await db.close()


async def test_a_database_closed_under_calls_at_work_stops_them_and_lets_go_of_the_file(tmp_path):
    """The control plane stops in the middle of a run. DuckDB refuses to close a connection that is at work, and the
    next control plane needs the file."""
    path = tmp_path / "t-run.duckdb"
    db = TeamDatabase(path, 1 << 30)
    await db.open()
    assert (await db.run("lead", "create table notes (body text); insert into notes values ('kept')")).ok
    endless = "from range(100000000000) t(i) where i % 7 = 3"
    calls = [asyncio.ensure_future(call) for call in (
        db.run("h01", f"select count(*) {endless}"), db.run("h02", f"insert into notes select 'x' {endless}"),
        db.peek(f"select count(*) {endless}", timeout=30))]
    await asyncio.sleep(0.3)
    t0 = time.monotonic()
    await db.close()
    assert time.monotonic() - t0 < 3
    answers = await asyncio.gather(*calls, return_exceptions=True)
    assert all(isinstance(a, Exception) or not a.ok for a in answers)
    # a handle with other settings is refused for as long as this process has the database open
    con = duckdb.connect(str(path), read_only=True)
    assert con.execute("select body from notes").fetchall() == [("kept",)]
    con.close()


SCHEMA_BATCH = """
create table if not exists readme (section text primary key, body text not null);
create sequence task_ids;
CREATE TABLE tasks (id integer primary key default nextval('task_ids'), assignee text, title text not null, """ + ", ".join(
    f"extra_{n} text" for n in range(60)) + """);
create view open_tasks as select * from tasks where assignee is null;
create table "Messages" (id integer primary key, body text);
create index tasks_assignee on tasks (assignee);
insert into readme values ('1', 'read me first');
"""


async def test_every_table_of_a_long_batch_is_credited_to_the_agent_that_created_it(db):
    res = await db.run("lead", SCHEMA_BATCH)
    assert (res.ok, res.kind) == (True, "ddl") and {"readme", "tasks", "open_tasks", "Messages"} <= set(res.tables)
    assert created_relations(SCHEMA_BATCH) == ["readme", "tasks", "open_tasks", "Messages"]
    assert created_relations("select 1; drop table tasks") == []

    # the dashboard's view: the logged statement is clipped at 600 characters, long before the last CREATE
    st = RunState({"id": "r", "status": "running", "started_at": 1_000, "config": {}})
    st.apply(Event(1, "r", 1_000, "lead", "agent.state", {"status": "active", "role": "lead", "model": "m"}))
    st.apply(Event(2, "r", 5_000, "lead", "sql", {
        "kind": "ddl", "ok": True, "rows": 0, "ms": 9, "error": None, "stmt": " ".join(SCHEMA_BATCH.split())[:600],
        "tables": ["readme", "tasks", "open_tasks", "Messages"], "created": created_relations(SCHEMA_BATCH)}))
    assert {name: t["created_by"] for name, t in st.tables.items()} == dict.fromkeys(
        ["readme", "tasks", "open_tasks", "Messages"], "lead")
    details = {m["title"]: m["detail"] for m in st.moments if m["kind"] == "table"}
    assert details["lead created table readme"].startswith("create table if not exists readme (section")
    assert details["lead created table tasks"].startswith("CREATE TABLE tasks (id integer")  # its own statement
    assert details["lead created table Messages"] is None                                    # beyond the clip

    # a statement that only mentions an unknown table does not conjure it
    st.apply(Event(3, "r", 6_000, "lead", "sql", {"kind": "read", "ok": True, "stmt": "select * from ghosts",
                                                  "tables": ["ghosts"], "created": []}))
    assert "ghosts" not in st.tables
