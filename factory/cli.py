"""Operator commands: `python -m factory <command>` (source set-env-factory.sh first).

  db import <postgres-url>  one-time: copy the history of a Postgres-based Agent Factory (0.2.0 and earlier) into
                          this one's DuckDB files (factory/pgimport.py)
  publish <run-id>        push a run's repository to its private GitHub repository (for runs that ended before a
                          GitHub token was configured; active runs publish by themselves)
  review <run-id> [--round N] [--model fable|opus|sonnet|<id>] [--effort low|medium|high] [--out findings.json]
                          the adversarial spec review (factory/specreview.py) of a round's spec as it landed (default:
                          the latest round), outside the run — nothing is written to it. For looking at a spec again
                          after the fact, or for trying the reviewer with another model on a spec whose outcome is known
  snapshot <dir>          this factory's history — the runs that have ended, with their team databases and their
                          repositories — as a data directory another Agent Factory starts from (factory/snapshot.py);
                          `scripts/kirocrew-app.sh pack demo` puts one into a package of the app

The first three open the control database themselves, and one process at a time can have it open: stop the control
plane first (as a Kiro Crew app: disable it; standalone: ./stop-factory.sh) and start it again afterwards. A run that
is under way stands still meanwhile — its agents' turns are stopped — and is taken up again at the start. `snapshot`
reads copies of the database files instead, whether the control plane is running or not.
"""
from __future__ import annotations

import argparse
import asyncio
import json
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


async def review(run_id: str, round_no: int | None, model: str, effort: str, out: str | None) -> int:
    from . import specreview
    from .gateway.git import GitRepo
    from .gateway.llm import LLM
    from .grader import Spec, parse_spec, spec_files_from_tar
    from .mergejob import SPEC_PATHS, MergeJob
    from .models import FABLE, OPUS, SONNET, SPEC_FILE

    s = settings()
    db = await _database()
    try:
        briefs = [r["brief"] for r in await db.fetch("SELECT brief FROM iterations WHERE run_id = ? ORDER BY n", [run_id])]
        config = await db.fetchval("SELECT config FROM runs WHERE id = ?", [run_id]) or {}
        landed = [r["merged_sha"] for r in await db.fetch(       # the planner's merged requests: one spec per round
            "SELECT merged_sha FROM merge_requests WHERE run_id = ? AND agent_id = 'planner' AND status = 'merged' ORDER BY id",
            [run_id])]
    finally:
        await db.close()
    n = round_no or len(landed)
    if not 1 <= n <= len(landed):
        print(f"{run_id} has {len(landed)} round(s) with a spec on main" + (f", not {n}" if landed else ""), file=sys.stderr)
        return 1
    repo = GitRepo(s.repos_dir / f"{run_id}.git")

    async def at(commit: str) -> Spec:
        return parse_spec(commit, spec_files_from_tar(await repo.archive(commit, SPEC_PATHS)))

    commit = landed[n - 1]
    spec, scope = await at(commit), None
    if n > 1:                                   # a revision: what it added to the main it was merged into, or rewrote
        old = await at(f"{commit}^1")
        scope = [f for f in spec.feature_ids if f not in old.feature_ids] + MergeJob._rewritten(old, spec)
    model = {"fable": FABLE, "opus": OPUS, "sonnet": SONNET}.get(model, model)
    calls: list[dict] = []
    found = await specreview.review(
        LLM(s.region), model, briefs=briefs[:n], spec_md=await repo.show(commit, SPEC_FILE) or "", spec=spec, scope=scope,
        effort=effort, on_call=lambda res: calls.append({**res.usage, "cost": round(res.cost, 4), "ms": res.ms}),
        materials=await specreview.materials_note(repo, commit) if config.get("materials") else "")
    print(f"{run_id} round {n} @ {commit[:10]}: {len(spec.features)} features"
          + (f", {len(scope)} of them this round's" if scope is not None else "")
          + f" — {found.summary()} — {found.calls} calls, ${found.cost:.2f}, {found.seconds:.0f} s ({model}, effort {effort})\n")
    print(specreview.render(found.findings, 10**9))
    for line in found.unreviewed:
        print(f"\nnot reviewed: {line}")
    if out:
        Path(out).write_text(json.dumps(
            {"run": run_id, "round": n, "commit": commit, "model": model, "effort": effort, "scope": scope,
             "findings": found.findings, "unreviewed": found.unreviewed, "calls": calls,
             "cost_usd": round(found.cost, 4), "seconds": found.seconds}, ensure_ascii=False, indent=1))
    return 0


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)-7s %(name)s  %(message)s")
    ap = argparse.ArgumentParser(prog="factory", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("db").add_subparsers(dest="action", required=True).add_parser("import").add_argument("url")
    sub.add_parser("publish").add_argument("run_id")
    rv = sub.add_parser("review")
    rv.add_argument("run_id")
    rv.add_argument("--round", type=int, dest="round_no")
    rv.add_argument("--model", default="fable")
    rv.add_argument("--effort", default="medium", choices=["low", "medium", "high"])
    rv.add_argument("--out")
    sub.add_parser("snapshot").add_argument("dir", type=Path)
    args = ap.parse_args()

    if args.cmd == "db":
        from .pgimport import import_postgres

        return import_postgres(args.url)
    if args.cmd == "snapshot":
        from .snapshot import snapshot

        return snapshot(args.dir)
    if args.cmd == "publish":
        return asyncio.run(publish(args.run_id))
    return asyncio.run(review(args.run_id, args.round_no, args.model, args.effort, args.out))


if __name__ == "__main__":
    sys.exit(main())
