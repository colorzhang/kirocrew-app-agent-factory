"""Operator commands: `python -m factory <command>` (source set-env-factory.sh first).

  db import <postgres-url>  one-time: copy the history of a Postgres-based Agent Factory (0.2.0 and earlier) into
                          this one's DuckDB files (factory/pgimport.py)
  publish <run-id>        push a run's repository to its private GitHub repository (for runs that ended before a
                          GitHub token was configured; active runs publish by themselves)
  snapshot <dir>          this factory's history — the runs that have ended, with their team databases and their
                          repositories — as a data directory another Agent Factory starts from (factory/snapshot.py);
                          `scripts/kirocrew-app.sh pack demo` puts one into a package of the app

The first two open the control database themselves, and one process at a time can have it open: stop the control
plane first (as a Kiro Crew app: disable it; standalone: ./stop-factory.sh) and start it again afterwards. A run that
is under way stands still meanwhile — its agents' turns are stopped — and is taken up again at the start. `snapshot`
reads copies of the database files instead, whether the control plane is running or not.

No command here asks a model: those questions are asked in Kiro Crew, as the app, which only the running control
plane can do.
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import sys
from pathlib import Path

from .config import secrets, settings


async def _database():
    """The control database, for a command that reads it."""
    import duckdb

    from .db import ONE_PROCESS, Database

    db = Database()
    try:
        await db.open()
    except duckdb.IOException as e:
        raise SystemExit(f"{e}\n{ONE_PROCESS}") from None
    return db


async def publish(run_id: str) -> int:
    from .gateway.git import GitRepo, Publisher
    from .github import GitHub, repo_description

    s = settings()
    db = await _database()
    try:
        row = await db.fetchrow("SELECT brief, repo FROM runs WHERE id = ?", [run_id])
    finally:
        await db.close()
    if row is None or not row["repo"]:
        print(f"no run {run_id} with a GitHub repository (the dashboard's code page names one)", file=sys.stderr)
        return 1
    path = s.repos_dir / f"{run_id}.git"
    if not path.is_dir():
        print(f"the repository of {run_id} is not on this host ({path})", file=sys.stderr)
        return 1

    def token() -> str | None:
        return secrets().param(s.github_token_param, fresh=True)

    github = GitHub(token)

    async def ensure_remote() -> None:
        await github.ensure_repo(row["repo"], repo_description(run_id, row["brief"]))

    try:
        ok, refs, error = await Publisher(GitRepo(path), row["repo"], token, lambda *_: None, ensure_remote).push()
    finally:
        await github.close()
    print(f"published {refs} branches to https://github.com/{row['repo']}" if ok else f"publishing failed: {error}")
    return 0 if ok else 1


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)-7s %(name)s  %(message)s")
    ap = argparse.ArgumentParser(prog="factory", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("db").add_subparsers(dest="action", required=True).add_parser("import").add_argument("url")
    sub.add_parser("publish").add_argument("run_id")
    sub.add_parser("snapshot").add_argument("dir", type=Path)
    args = ap.parse_args()

    if args.cmd == "db":
        from .pgimport import import_postgres

        return import_postgres(args.url)
    if args.cmd == "snapshot":
        from .snapshot import snapshot

        return snapshot(args.dir)
    return asyncio.run(publish(args.run_id))


if __name__ == "__main__":
    sys.exit(main())
