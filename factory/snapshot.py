"""`python -m factory snapshot <dir>`: this factory's history as a data directory another Agent Factory starts from —
for handing what it has run to someone who looks at it in a control plane of their own (as a Kiro Crew app: in demo
mode, which shows what runs left behind and starts none).

What is copied into <dir>, which must be new or empty:
  factory.duckdb        the control database's rows of every run that has ended — events, conversations, merge
                        requests, gates, findings, keyframes — written into a new file
  teamdb/<run>.duckdb   the team database of each of those runs
  repos/<run>.git       their repositories, as they are
  config.json           when this factory is a Kiro Crew app: its config as far as it holds on another machine — demo
                        mode, and what a Kiro credit counts as when that was set

What stays behind:
  runs that have not ended   they are this control plane's to carry on, and their sessions are in this Kiro Crew
  what belongs to no run     of the control database's `kv`: the key the agents' tokens and the hook key are derived
                             from (a control plane makes its own)
  the rest of the config     the mode, the AWS profile, the region, the env file: this machine's
  the rest of the data directory: workspaces, the grader's checkouts, logs, reference material, the app's packages

What the agents of those runs wrote and read is all in it — every conversation with its tool calls and their output,
and the repositories — so a snapshot is for people who may see that.

Unlike the other commands this one works while the control plane is running. A DuckDB file that another process has
open cannot be opened, so a database is read from a copy of its file and of its write-ahead log; the copy is taken
again until the file reads the same after the log was copied as before, which makes the pair what a crash at that
moment would have left — and that DuckDB opens, by replaying the log. The control database's rows then go into a new
file: nothing that was deleted from the original, or is left out here, travels in blocks that are no longer used.
"""
from __future__ import annotations

import filecmp
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path

import duckdb

from .config import Settings, settings
from .db import CONFIG, SCHEMA
from .gateway.sql import CONFIG as TEAM_CONFIG
from .models import RUN_TERMINAL
from .pgimport import _lit, _name, _tables

COPY_ATTEMPTS = 5
PORTABLE_CONFIG = ("credit_usd",)       # of a Kiro Crew app's config (factory/kirocrew/launch.py)


class StillChanging(Exception):
    pass


def _as_on_disk(src: Path, tmp: Path) -> Path:
    """A copy of the database file `src` and of its write-ahead log in `tmp`, as they were at one moment; its path.

    The process that has the database open appends what it commits to the log, and changes the file itself only at a
    checkpoint, whose last write is the file's header. So a file that reads the same after the log was copied as it
    did before has not been checkpointed in between, and the log is the one that belongs to it."""
    copy = tmp / src.name
    wal, wal_copy = src.with_name(src.name + ".wal"), copy.with_name(copy.name + ".wal")
    for attempt in range(COPY_ATTEMPTS):
        if attempt:
            time.sleep(0.5)
        shutil.copyfile(src, copy)
        try:
            shutil.copyfile(wal, wal_copy)
        except FileNotFoundError:               # nothing was committed since the last checkpoint
            wal_copy.unlink(missing_ok=True)
        if filecmp.cmp(src, copy, shallow=False):
            return copy
    raise StillChanging(f"{src} kept changing while it was copied ({COPY_ATTEMPTS} attempts): try again in a moment")


def _control(s: Settings, out: Path, tmp: Path) -> tuple[list[str], list[tuple[str, str]]]:
    """The control database's rows of the runs that have ended, in a new file under `out`. The ids of those runs,
    and (id, status) of the runs that were left out."""
    con = duckdb.connect(str(out / s.database_path.name), config=CONFIG)
    try:
        con.execute(SCHEMA.read_text())
        con.execute(f"ATTACH {_lit(str(_as_on_disk(s.database_path, tmp)))} AS live")
        ended = "status = ANY(?)"
        runs = [r[0] for r in con.execute(f"SELECT id FROM live.main.runs WHERE {ended} ORDER BY created_at",
                                          [list(RUN_TERMINAL)]).fetchall()]
        left = con.execute(f"SELECT id, status FROM live.main.runs WHERE NOT {ended} ORDER BY created_at",
                           [list(RUN_TERMINAL)]).fetchall()
        target = con.execute("SELECT current_database()").fetchone()[0]
        con.execute("BEGIN")
        for table in _tables(con, target, "main"):
            cols = ", ".join(_name(r[0]) for r in con.execute(
                "SELECT column_name FROM duckdb_columns() WHERE database_name = ? AND schema_name = 'main' AND table_name = ? "
                "ORDER BY column_index", [target, table]).fetchall())
            # a run's rows carry its id; in kv it is a part of the key (seq:gates:<run>, spec:<run>, session:<run>:lead)
            of_a_run = ("list_has_any(string_split(k, ':'), ?::VARCHAR[])" if table == "kv" else
                        f"{'id' if table == 'runs' else 'run_id'} = ANY(?::VARCHAR[])")
            con.execute(f"INSERT INTO main.{_name(table)} ({cols}) SELECT {cols} FROM live.main.{_name(table)} "
                        f"WHERE {of_a_run}", [runs])
            print(f"{table:16}{con.rowcount:>9} rows")
        con.execute("COMMIT")
        con.execute("DETACH live")
    finally:
        con.close()
    return runs, left


def _team(src: Path, dest: Path, tmp: Path) -> None:
    """A team database as it is — its tables are the team's own design — with its log folded into the file."""
    copy = _as_on_disk(src, tmp)
    con = duckdb.connect(str(copy), config=TEAM_CONFIG)         # the log is replayed
    try:
        con.execute("CHECKPOINT")
    finally:
        con.close()
    dest.parent.mkdir(exist_ok=True)
    shutil.move(copy, dest)


def _config(s: Settings, out: Path) -> None:
    path = s.data_dir / "config.json"
    if path.is_file():
        mine = json.loads(path.read_text())
        kept = {"mode": "demo", **{k: mine[k] for k in PORTABLE_CONFIG if k in mine}}
        (out / path.name).write_text(json.dumps(kept, indent=2) + "\n")


def snapshot(dest: Path, s: Settings | None = None) -> int:
    s = s or settings()
    if not s.database_path.is_file():
        print(f"no control database in {s.data_dir} (AF_DATA_DIR): nothing to take a snapshot of", file=sys.stderr)
        return 1
    if dest.exists() and (not dest.is_dir() or any(dest.iterdir())):
        print(f"{dest} is there already: a snapshot needs a directory of its own, new or empty", file=sys.stderr)
        return 1
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent, prefix=".snapshot-") as work:     # all of it, or nothing
        out, tmp = Path(work) / "out", Path(work) / "tmp"
        out.mkdir()
        tmp.mkdir()
        try:
            runs, left = _control(s, out, tmp)
            for run_id in runs:
                kept = []
                if s.teamdb_path(run_id).is_file():
                    _team(s.teamdb_path(run_id), out / "teamdb" / f"{run_id}.duckdb", tmp)
                    kept.append("team database")
                repo = s.repos_dir / f"{run_id}.git"
                if repo.is_dir():
                    shutil.copytree(repo, out / "repos" / repo.name, symlinks=True)
                    kept.append("repository")
                print(f"{run_id}: {', '.join(kept) or 'no team database, no repository'}")
            _config(s, out)
        except (StillChanging, duckdb.Error) as e:
            print(str(e).strip().splitlines()[0], file=sys.stderr)
            return 1
        out.rename(dest)
    for run_id, status in left:
        print(f"{run_id}: left out — it has not ended ({status})")
    print(f"{len(runs)} run(s) in {dest}")
    return 0
