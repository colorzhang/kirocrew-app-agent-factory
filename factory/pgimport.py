"""`python -m factory db import <postgres-url>`: the one-time move from the Postgres that Agent Factory 0.2.0 and
earlier kept everything in, to this version's DuckDB files.

What is copied:
  the control database   every table, as it is (event ids included), into data/factory.duckdb
  the team databases     for every run that had one: the rows of its tables, into data/teamdb/<run>.duckdb. Views,
                         constraints, defaults, sequences and functions stay behind — they were PostgreSQL's

Postgres is only read (DuckDB's `postgres` extension, which DuckDB downloads the first time: that needs the network
once). The DuckDB side must be new: stop the control plane and import before this version has created a run — the
events keep their ids.

`<postgres-url>` is the control database, e.g. postgresql://postgres:devpass@127.0.0.1:5439/postgres, or for the RDS
instance of a deployed stack (set-env-factory.sh sourced):
  postgresql://factory_app:<the SSM parameter $AF_DB_APP_PASSWORD_PARAM>@$AF_DB_HOST:$AF_DB_PORT/factory?sslmode=require
Each team database is read as its own team role, whose password is in the control database.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from urllib.parse import quote, urlsplit, urlunsplit

import duckdb

from .config import Settings, settings
from .db import CONFIG, ONE_PROCESS, SCHEMA

TEAM_KEY = "teamdb:"       # kv: {dbname, role, password} of a run's team database in Postgres
# a team's tables — not its views, which the scanner would hand over as tables too — and their columns
TEAM_TABLES = ("SELECT c.relname, a.attname, t.typname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
               "JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped "
               "JOIN pg_type t ON t.oid = a.atttypid WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') "
               "ORDER BY c.relname, a.attnum")


def _lit(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


def _name(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _team_url(url: str, team: dict) -> str:
    """The control database's URL, pointed at a team database as its team role."""
    parts = urlsplit(url)
    host = parts.netloc.rpartition("@")[2]
    return urlunsplit(parts._replace(netloc=f"{quote(team['role'], safe='')}:{quote(team['password'], safe='')}@{host}",
                                     path="/" + quote(team["dbname"], safe="")))


def _tables(con: duckdb.DuckDBPyConnection, database: str, schema: str) -> list[str]:
    return [r[0] for r in con.execute(
        "SELECT table_name FROM duckdb_tables() WHERE database_name = ? AND schema_name = ? ORDER BY table_name",
        [database, schema]).fetchall()]


def _reason(e: duckdb.Error, url: str) -> str:
    """An error's first line, without the URL — and the password in it — that DuckDB quotes."""
    return str(e).strip().splitlines()[0].replace(url, urlsplit(url).hostname or "postgres")


def _copy_team(con: duckdb.DuckDBPyConnection, team_url: str, path: Path) -> list[str]:
    """A team database's tables into a new file at `path` — all of them, or no file. "<table> (<rows>)" for each."""
    con.execute(f"ATTACH {_lit(team_url)} AS team_pg (TYPE postgres, READ_ONLY)")
    try:
        con.execute(f"ATTACH {_lit(str(path))} AS team")
        try:
            tables: dict[str, list[str]] = {}
            for table, column, type_ in con.execute(
                    f"SELECT * FROM postgres_query('team_pg', {_lit(TEAM_TABLES)})").fetchall():
                # json arrives as text, and is json again on this side
                tables.setdefault(table, []).append(
                    f"CAST({_name(column)} AS JSON) AS {_name(column)}" if type_ in ("json", "jsonb") else _name(column))
            copied = []
            for table, columns in tables.items():
                con.execute(f"CREATE TABLE team.main.{_name(table)} AS "
                            f"SELECT {', '.join(columns)} FROM team_pg.public.{_name(table)}")
                copied.append(f"{table} ({con.rowcount})")
        except duckdb.Error:
            con.execute("DETACH team")
            for leftover in (path, path.with_name(path.name + ".wal")):
                leftover.unlink(missing_ok=True)        # the next attempt copies it whole
            raise
        con.execute("DETACH team")
        return copied
    finally:
        con.execute("DETACH team_pg")


def import_postgres(url: str, s: Settings | None = None) -> int:
    s = s or settings()
    if urlsplit(url).scheme not in ("postgresql", "postgres"):
        print("the source must be a URL: postgresql://USER:PASSWORD@HOST:PORT/DBNAME", file=sys.stderr)
        return 2
    s.database_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        con = duckdb.connect(str(s.database_path), config=CONFIG)
    except duckdb.IOException as e:
        print(f"{e}\n{ONE_PROCESS}", file=sys.stderr)
        return 1
    try:
        con.execute(SCHEMA.read_text())
        if con.execute("SELECT (SELECT count(*) FROM runs) + (SELECT count(*) FROM events)").fetchone()[0]:
            print(f"{s.database_path} already holds runs: the import needs a new one (move the file away first)", file=sys.stderr)
            return 1
        try:
            con.execute("INSTALL postgres")
            con.execute("LOAD postgres")
            con.execute(f"ATTACH {_lit(url)} AS pg (TYPE postgres, READ_ONLY)")
        except duckdb.Error as e:
            print(_reason(e, url), file=sys.stderr)
            return 1
        target = con.execute("SELECT current_database()").fetchone()[0]
        con.execute("BEGIN")
        for table in _tables(con, target, "main"):
            cols = ", ".join(_name(r[0]) for r in con.execute(
                "SELECT column_name FROM duckdb_columns() WHERE database_name = ? AND schema_name = 'main' AND table_name = ? "
                "ORDER BY column_index", [target, table]).fetchall())
            where = f" WHERE k NOT LIKE '{TEAM_KEY}%'" if table == "kv" else ""     # those are Postgres passwords
            con.execute(f"INSERT INTO main.{_name(table)} ({cols}) SELECT {cols} FROM pg.public.{_name(table)}{where}")
            print(f"{table:16}{con.rowcount:>9} rows")
        con.execute("COMMIT")
        teams = con.execute(f"SELECT k, v FROM pg.public.kv WHERE k LIKE '{TEAM_KEY}%' ORDER BY k").fetchall()
        con.execute("DETACH pg")
        failed = 0
        for key, value in teams:
            run_id = key[len(TEAM_KEY):]
            path = s.teamdb_path(run_id)
            if path.exists():
                print(f"team database of {run_id}: {path} is there already, left as it is")
                continue
            path.parent.mkdir(parents=True, exist_ok=True)
            team_url = _team_url(url, json.loads(value))
            try:
                print(f"team database of {run_id}: {', '.join(_copy_team(con, team_url, path)) or 'no tables'}")
            except duckdb.Error as e:
                failed += 1
                print(f"team database of {run_id}: not copied — {_reason(e, team_url)}", file=sys.stderr)
        if failed:
            print(f"To try again, move {s.database_path} away and import once more: the team databases that were "
                  "copied are kept.", file=sys.stderr)
        return 1 if failed else 0
    finally:
        con.close()
