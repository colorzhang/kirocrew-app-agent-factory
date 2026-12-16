"""What a run left behind, for the drill-downs of docs/API.md: the rows of its team's tables, its spec, a feature's
tests and gate history, a merge request's changes, its repository's main and branches.

All of it is read from the run's repository (data/repos/<run>.git), its team database (data/teamdb/<run>.duckdb) and
the control database, so a control plane without an orchestrator (AF_ROLE=viewer: the Kiro Crew app's demo mode)
answers them too — for the runs of a data directory it was handed (factory/snapshot.py) as for the ones this factory
ran itself. The orchestrator is a History (factory/orchestrator.py): a run that is at work here it reads through the
run itself.
"""
from __future__ import annotations

import logging
from typing import TYPE_CHECKING

from fastapi import HTTPException

from .db import ms
from .gateway.git import EMPTY_TREE, GitRepo
from .gateway.sql import TeamDatabase
from .models import FACTORY_FILE, SPEC_FILE

if TYPE_CHECKING:
    from .core import Core

log = logging.getLogger("factory.history")


class History:
    def __init__(self, core: Core) -> None:
        self.core = core
        self._idle_teamdbs: dict[str, TeamDatabase] = {}     # of runs that are not at work here, opened for the dashboard

    async def close(self) -> None:
        for db in self._idle_teamdbs.values():
            await db.close()

    def _repo(self, run_id: str) -> GitRepo:
        return GitRepo(self.core.settings.repos_dir / f"{run_id}.git")

    async def _teamdb(self, run_id: str) -> TeamDatabase:
        if run_id not in self._idle_teamdbs:
            path = self.core.settings.teamdb_path(run_id)
            if not path.exists():
                raise HTTPException(404, "this run has no team database")
            db = TeamDatabase(path, 0)
            await db.open()
            self._idle_teamdbs[run_id] = db
        return self._idle_teamdbs[run_id]

    async def team_table_rows(self, run_id: str, table: str, limit: int) -> dict:
        db = await self._teamdb(run_id)
        _, names = await db.peek("SELECT table_name FROM information_schema.tables "
                                 "WHERE table_catalog = current_database() AND table_schema = 'main'")
        if table not in {n[0] for n in names}:
            raise HTTPException(404, f"no table {table}")
        quoted = '"' + table.replace('"', '""') + '"'
        try:
            cols, rows = await db.peek(f"SELECT * FROM {quoted} ORDER BY 1 DESC LIMIT ?", [limit])
            _, total = await db.peek(f"SELECT count(*) FROM {quoted}")
        except Exception as e:
            raise HTTPException(502, f"could not read {table}: {str(e).splitlines()[0][:200]}") from e
        return {"columns": cols, "rows": [[v if isinstance(v, (int, float, bool, type(None))) else str(v)[:2000] for v in r] for r in rows],
                "total": int(total[0][0])}

    async def spec_view(self, run_id: str) -> dict:
        repo = self._repo(run_id)
        commit = await self.core.db.kv_get(f"spec:{run_id}")
        row = await self.core.db.fetchrow("SELECT spec_version FROM runs WHERE id = ?", [run_id])
        if not commit:
            return {"spec_md": None, "factory_yaml": None, "version": 0, "commit": None}
        return {"spec_md": await repo.show(commit, SPEC_FILE), "factory_yaml": await repo.show(commit, FACTORY_FILE),
                "version": row["spec_version"] if row else 0, "commit": commit}

    async def feature_detail(self, run_id: str, feature_id: str) -> dict:
        st = await self.core.aggregator.ensure(run_id)
        if st is None or feature_id not in st.features:
            raise HTTPException(404, "no such feature")
        feature = st.features[feature_id]
        repo, commit = self._repo(run_id), await self.core.db.kv_get(f"spec:{run_id}")
        tests = [{"path": p, "source": (await repo.show(commit, p)) if commit else None} for p in feature["tests"]]
        gates = await self.core.db.fetch(
            "SELECT id, finished_at, (results->>?)::boolean AS passing FROM gates WHERE run_id = ? AND (results->>?) IS NOT NULL "
            "AND finished_at IS NOT NULL ORDER BY id", [feature_id, run_id, feature_id])
        history, last = [], None
        for g in gates:
            if g["passing"] != last:
                history.append({"gate": g["id"], "ts": ms(g["finished_at"]), "passing": g["passing"]})
                last = g["passing"]
        mrs = [m for m in st.mrs.values() if feature_id in (m.get("features") or []) or feature_id in (m.get("title") or "").upper()]
        return {"feature": feature, "tests": tests, "history": history, "mrs": sorted(mrs, key=lambda m: -m["id"])}

    async def mr_detail(self, run_id: str, mr_id: int) -> dict:
        st = await self.core.aggregator.ensure(run_id)
        row = await self.core.db.fetchrow("SELECT * FROM merge_requests WHERE run_id = ? AND id = ?", [run_id, mr_id])
        if st is None or row is None or mr_id not in st.mrs:
            raise HTTPException(404, "no such merge request")
        repo = self._repo(run_id)
        head = row["head_sha"]
        diffstat: list[dict] = []
        commits: list[dict] = []
        try:
            if row["merged_sha"] and row["status"] == "merged":
                parents = (await repo.git("rev-list", "--parents", "-n", "1", row["merged_sha"])).split()
                base = parents[1] if len(parents) > 2 else EMPTY_TREE
                diffstat = await repo.numstat(base, row["merged_sha"])
                rng = f"{base}..{head}" if base != EMPTY_TREE else head
            else:
                main = await repo.rev("refs/heads/main")
                base = (await repo.merge_base(main, head) if main else None) or EMPTY_TREE
                diffstat = await repo.numstat(base, head)
                rng = f"{base}..{head}" if base != EMPTY_TREE else head
            commits = [{"sha": c["sha"], "title": c["title"], "ts": c["ts"]} for c in await repo.log(rng, 30)]
        except Exception as e:  # noqa: BLE001 - the branch may be gone; the record still shows
            log.debug("mr detail for %s !%s: %s", run_id, mr_id, e)
        return {"mr": st.mrs[mr_id], "body": row["body"], "diffstat": diffstat[:200], "commits": commits}

    async def git_overview(self, run_id: str) -> dict:
        repo = self._repo(run_id)
        refs = await repo.refs("refs/heads/")
        main = refs.get("refs/heads/main")
        branches = []
        for ref, sha in refs.items():
            name = ref.removeprefix("refs/heads/")
            if not name.startswith("agent/"):
                continue
            ahead = await repo.count(f"{main}..{sha}") if main else await repo.count(sha)
            behind = await repo.count(f"{sha}..{main}") if main else 0
            last = await repo.log(sha, 1)
            branches.append({"name": name, "agent": name.split("/")[1], "head": sha, "ahead": ahead, "behind": behind,
                             "updated_at": last[0]["ts"] if last else None})
        graph = await repo.log("refs/heads/main", 200) if main else []
        return {"main": main, "branches": sorted(branches, key=lambda b: -(b["updated_at"] or 0)), "graph": graph,
                "path": str(repo.path.resolve())}       # the mirror on this host: what a person clones
