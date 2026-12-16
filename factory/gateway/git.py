"""The team repository.

Every agent's clone has this module as its `origin`: a bare mirror on the control-plane host, served over git's
smart-HTTP protocol on the loopback interface (factory/agentapi.py; `git http-backend` does the protocol work).
Where else the repository is kept is each run's choice (the dashboard's code page): on GitHub — a private repository,
one of the run's own under the configured owner unless another is named, that a publisher pushes every branch and
`main` to within seconds and where merge requests are opened as pull requests — or nowhere, on this host only.

Rules enforced here, not in the agents' clones:
  - an agent can fetch everything and push only refs/heads/agent/<its id>/*  (pre-receive hook; who is pushing is
    what the token in the clone's remote address says)
  - nobody pushes main: only the merge job moves it (factory/mergejob.py)
"""
from __future__ import annotations

import asyncio
import logging
import os
import tempfile
import time
from pathlib import Path
from typing import Any, AsyncIterator

log = logging.getLogger("factory.git")

EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
ZERO = "0" * 40
MERGE_BOT = ("factory-merge", "merge@agents.factory")
CHUNK = 256 * 1024
GITHUB = "https://github.com"

PRE_RECEIVE = r"""#!/bin/sh
# Installed by the Agent Factory control plane. AF_AGENT is the pushing agent's id, set by the control plane from the
# address the push arrived at (never by the push itself). An agent may only move branches in its own namespace.
prefix="refs/heads/agent/$AF_AGENT/"
if [ -z "$AF_AGENT" ]; then echo "push rejected: unidentified caller" >&2; exit 1; fi
while read -r old new ref; do
  case "$ref" in
    "$prefix"?*) ;;
    *)
      echo "push rejected: you can only push branches named agent/$AF_AGENT/<topic> (this push tried $ref)." >&2
      echo "To get work into main: push your own branch, then run  mr create --title \"...\"" >&2
      exit 1 ;;
  esac
done
exit 0
"""


class GitError(Exception):
    pass


class GitRepo:
    def __init__(self, path: Path) -> None:
        self.path = path

    async def git(self, *args: str, stdin: bytes | None = None, env: dict[str, str] | None = None, check: bool = True,
                  cwd: Path | None = None) -> str:
        full_env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C", **(env or {})}
        proc = await asyncio.create_subprocess_exec(
            "git", *(() if cwd else ("--git-dir", str(self.path))), *args, cwd=cwd,
            stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=full_env)
        out, err = await proc.communicate(stdin)
        if check and proc.returncode != 0:
            raise GitError(f"git {' '.join(args[:3])}: {err.decode('utf-8', 'replace').strip()[:800]}")
        return out.decode("utf-8", "replace")

    async def init(self) -> None:
        if not (self.path / "HEAD").exists():
            self.path.parent.mkdir(parents=True, exist_ok=True)
            await self.git("init", "--bare", "--initial-branch=main", str(self.path), cwd=self.path.parent)
        for key, value in (("http.receivepack", "true"), ("receive.maxInputSize", str(256 * 1024 * 1024)),
                           ("receive.denyNonFastForwards", "false"), ("uploadpack.allowReachableSHA1InWant", "true"),
                           ("gc.auto", "400"), ("core.logAllRefUpdates", "true")):
            await self.git("config", key, value)
        hook = self.path / "hooks" / "pre-receive"
        hook.parent.mkdir(exist_ok=True)
        hook.write_text(PRE_RECEIVE)
        hook.chmod(0o755)

    # ------------------------------------------------------------------ plumbing
    async def rev(self, ref: str) -> str | None:
        out = (await self.git("rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}", check=False)).strip()
        return out or None

    async def refs(self, prefix: str = "refs/heads/") -> dict[str, str]:
        out = await self.git("for-each-ref", "--format=%(refname) %(objectname)", prefix)
        return dict(line.split(" ", 1) for line in out.splitlines() if line)

    async def is_ancestor(self, a: str, b: str) -> bool:
        proc = await asyncio.create_subprocess_exec("git", "--git-dir", str(self.path), "merge-base", "--is-ancestor", a, b,
                                                    stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        return await proc.wait() == 0

    async def merge_base(self, a: str, b: str) -> str | None:
        return (await self.git("merge-base", a, b, check=False)).strip() or None

    async def changed_paths(self, base: str, head: str) -> list[str]:
        return [p for p in (await self.git("diff", "--name-only", "-z", base, head)).split("\0") if p]

    async def shortstat(self, base: str, head: str) -> tuple[int, int, int]:
        files = ins = dels = 0
        for line in (await self.git("diff", "--numstat", base, head)).splitlines():
            a, d, _ = (line.split("\t") + ["", ""])[:3]
            files += 1
            ins += int(a) if a.isdigit() else 0
            dels += int(d) if d.isdigit() else 0
        return files, ins, dels

    async def numstat(self, base: str, head: str) -> list[dict[str, Any]]:
        out = []
        for line in (await self.git("diff", "--numstat", base, head)).splitlines():
            a, d, path = (line.split("\t") + ["", ""])[:3]
            out.append({"path": path, "insertions": int(a) if a.isdigit() else 0, "deletions": int(d) if d.isdigit() else 0})
        return out

    async def count(self, rng: str) -> int:
        return int((await self.git("rev-list", "--count", rng, check=False)).strip() or 0)

    async def merge_tree(self, ours: str, theirs: str) -> tuple[str | None, str]:
        """Merge `theirs` into `ours` without a working tree. Returns (tree id, "") or (None, conflict summary)."""
        proc = await asyncio.create_subprocess_exec(
            "git", "--git-dir", str(self.path), "merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        out, err = await proc.communicate()
        lines = out.decode("utf-8", "replace").splitlines()
        if proc.returncode == 0 and lines:
            return lines[0].strip(), ""
        if proc.returncode == 1:
            return None, "conflicting files: " + ", ".join(sorted({ln for ln in lines[1:] if ln.strip()}))[:600]
        raise GitError(f"merge-tree failed: {err.decode('utf-8', 'replace')[:400]}")

    async def commit_tree(self, tree: str, parents: list[str], message: str, author: tuple[str, str] = MERGE_BOT) -> str:
        args = ["commit-tree", tree, "-m", message]
        for p in parents:
            args += ["-p", p]
        env = {"GIT_AUTHOR_NAME": author[0], "GIT_AUTHOR_EMAIL": author[1], "GIT_COMMITTER_NAME": MERGE_BOT[0],
               "GIT_COMMITTER_EMAIL": MERGE_BOT[1]}
        return (await self.git(*args, env=env)).strip()

    async def import_dir(self, src: Path, prefix: str, message: str) -> str:
        """A commit with no parent that holds the files under `src` as `prefix/` (what a person hands a run)."""
        with tempfile.TemporaryDirectory() as tmp:
            env = {"GIT_INDEX_FILE": f"{tmp}/index"}
            await self.git("--work-tree", str(src), "add", "-A", ".", env=env)
            inner = (await self.git("write-tree", env=env)).strip()
        tree = (await self.git("mktree", stdin=f"040000 tree {inner}\t{prefix}\n".encode())).strip()
        return await self.commit_tree(tree, [], message)

    async def update_ref(self, ref: str, new: str, old: str | None = None) -> None:
        await self.git("update-ref", ref, new, *([old] if old else []))

    async def delete_ref(self, ref: str) -> None:
        await self.git("update-ref", "-d", ref, check=False)

    async def show(self, ref: str, path: str) -> str | None:
        proc = await asyncio.create_subprocess_exec("git", "--git-dir", str(self.path), "show", f"{ref}:{path}",
                                                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        out, _ = await proc.communicate()
        return out.decode("utf-8", "replace") if proc.returncode == 0 else None

    async def ls(self, ref: str, path: str = "") -> list[str]:
        out = await self.git("ls-tree", "-r", "--name-only", ref, *([path] if path else []), check=False)
        return [p for p in out.splitlines() if p]

    async def archive(self, ref: str, paths: list[str]) -> bytes:
        """A tar of `paths` at `ref` (the spec-owned files as the grader will see them)."""
        proc = await asyncio.create_subprocess_exec("git", "--git-dir", str(self.path), "archive", "--format=tar", ref, *paths,
                                                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        out, err = await proc.communicate()
        if proc.returncode != 0:
            raise GitError(f"archive failed: {err.decode('utf-8', 'replace')[:300]}")
        return out

    async def log(self, ref: str, limit: int = 200, extra: tuple[str, ...] = ()) -> list[dict[str, Any]]:
        fmt = "%H%x1f%P%x1f%at%x1f%an%x1f%s%x1f%D%x1e"
        out = await self.git("log", f"--max-count={limit}", f"--format={fmt}", *extra, ref, check=False)
        rows = []
        for rec in out.split("\x1e"):
            parts = rec.strip("\n").split("\x1f")
            if len(parts) == 6:
                rows.append({"sha": parts[0], "parents": parts[1].split(), "ts": int(parts[2]) * 1000, "author": parts[3],
                             "title": parts[4], "refs": [r.strip() for r in parts[5].split(",") if r.strip()]})
        return rows

    # ------------------------------------------------------------------ smart HTTP for the agents' clones
    async def serve(self, agent_id: str, method: str, path: str, query: str, headers: dict[str, str], body: Any
                    ) -> AsyncIterator[Any]:
        """One git request of an agent's clone, answered by `git http-backend`. Yields {"status", "headers"} then chunks."""
        tail = "/" + path.lstrip("/").split("/", 1)[1] if "/" in path.lstrip("/") else "/"
        body.seek(0, os.SEEK_END)
        size = body.tell()
        if hasattr(body, "rollover"):
            body.rollover()   # a real file descriptor for the child's stdin
        body.flush()
        fd = body.fileno()
        # git compresses a fetch request once it is longer than 1 KiB (a repository with a few dozen refs). A server
        # in front that has inflated the body and still passes the header on would have `git http-backend` inflate
        # plain text and answer with nothing: the header counts only when the body is what it says.
        encoding = headers.get("Content-Encoding", "")
        if encoding == "gzip" and os.pread(fd, 2, 0) != b"\x1f\x8b":
            encoding = ""
        os.lseek(fd, 0, os.SEEK_SET)      # the child reads the descriptor itself, from the start
        # The rule about who may push what is the mirror's pre-receive hook. A machine's git configuration can point
        # hooks elsewhere for every repository (core.hooksPath in /etc/gitconfig: a company's commit checks), and then
        # the rule would not be enforced at all: this child, and only this child, is told where the mirror's hooks are.
        n = int(os.environ.get("GIT_CONFIG_COUNT") or 0)
        env = {**os.environ, "GIT_PROJECT_ROOT": str(self.path.parent), "GIT_HTTP_EXPORT_ALL": "1",
               "PATH_INFO": f"/{self.path.name}{tail}", "REQUEST_METHOD": method, "QUERY_STRING": query,
               "CONTENT_TYPE": headers.get("Content-Type", ""), "CONTENT_LENGTH": str(size),
               "HTTP_CONTENT_ENCODING": encoding, "GIT_PROTOCOL": headers.get("Git-Protocol", ""),
               "REMOTE_USER": agent_id, "REMOTE_ADDR": "127.0.0.1", "AF_AGENT": agent_id, "GIT_HTTP_MAX_REQUEST_BUFFER": "200M",
               "GIT_CONFIG_COUNT": str(n + 1), f"GIT_CONFIG_KEY_{n}": "core.hooksPath",
               f"GIT_CONFIG_VALUE_{n}": str(self.path / "hooks")}
        proc = await asyncio.create_subprocess_exec("git", "http-backend", stdin=body, stdout=asyncio.subprocess.PIPE,
                                                    stderr=asyncio.subprocess.PIPE, env=env)
        assert proc.stdout is not None and proc.stderr is not None
        stderr_task = asyncio.ensure_future(proc.stderr.read())
        buf = b""
        while b"\r\n\r\n" not in buf and b"\n\n" not in buf:
            chunk = await proc.stdout.read(65536)
            if not chunk:
                break
            buf += chunk
        sep = b"\r\n\r\n" if b"\r\n\r\n" in buf else b"\n\n"
        head, _, rest = buf.partition(sep)
        status, out_headers = 200, {}
        for line in head.decode("latin-1").splitlines():
            name, _, value = line.partition(":")
            if name.lower() == "status":
                status = int(value.strip().split()[0])
            elif name and value:
                out_headers[name.strip()] = value.strip()
        if not head:
            status, out_headers = 500, {"Content-Type": "text/plain"}
        yield {"status": status, "headers": out_headers}
        if rest:
            yield rest
        while True:
            chunk = await proc.stdout.read(CHUNK)
            if not chunk:
                break
            yield chunk
        await proc.wait()
        err = (await stderr_task).decode("utf-8", "replace").strip()
        if err and proc.returncode != 0:
            log.warning("git http-backend (%s %s) exited %s: %s", method, tail, proc.returncode, err[:300])


class Publisher:
    """Pushes the mirror to its GitHub repository: every agent branch (force, pruned) and main (fast-forward only),
    debounced. A mirror with none — a repository kept on this host only — is pushed nowhere."""

    DEBOUNCE_S = 4.0

    def __init__(self, repo: GitRepo, slug: str | None, token: Any, on_result: Any, ensure_remote: Any = None) -> None:
        self.repo = repo
        self.slug = slug                      # owner/name; None: there is no GitHub repository to push to
        self._token = token                   # callable -> str | None
        self._on_result = on_result           # callable(ok: bool, refs: int, error: str | None)
        self._ensure_remote = ensure_remote   # async callable creating the GitHub repository if it is missing
        self._remote_ready = False
        self._wanted = asyncio.Event()
        self._idle = asyncio.Event()
        self._idle.set()
        self._task: asyncio.Task | None = None
        self.last: dict[str, Any] = {"ok": None, "error": None, "ts": None}

    @property
    def started(self) -> bool:
        return self._task is not None

    def start(self) -> None:
        self._task = asyncio.create_task(self._run(), name=f"publish-{self.slug}")

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        self._idle.set()                      # whoever waits in flush() is not left waiting for a push that will not come

    def request(self) -> None:
        if self.slug is None:
            return
        self._idle.clear()
        self._wanted.set()

    async def flush(self, timeout: float = 90) -> bool:
        """Publish now and wait for it (a merge request needs its branch on GitHub before the pull request)."""
        self.request()
        try:
            await asyncio.wait_for(self._idle.wait(), timeout)
        except asyncio.TimeoutError:
            return False
        return bool(self.last["ok"])

    async def _run(self) -> None:
        while True:
            await self._wanted.wait()
            await asyncio.sleep(self.DEBOUNCE_S if self.last["ok"] is not False else 20.0)
            self._wanted.clear()
            ok, refs, error = await self.push()
            changed = ok != self.last["ok"] or (not ok and error != self.last["error"])
            # successes are reported at most once a minute; a failure is reported once, until it changes
            stale = ok and (self.last["ts"] is None or time.time() - self.last["ts"] > 60)
            self.last = {"ok": ok, "error": error, "ts": time.time() if (changed or stale) else self.last["ts"]}
            if changed or stale:
                self._on_result(ok, refs, error)
            if not ok:
                self._wanted.set()            # keep trying; the mirror stays authoritative meanwhile
            elif not self._wanted.is_set():
                self._idle.set()

    async def push(self) -> tuple[bool, int, str | None]:
        token = self._token()
        if not token:
            return False, 0, "no GitHub token configured (SSM /agent-factory/github/token)"
        if not self._remote_ready and self._ensure_remote is not None:
            # the token may arrive after the run started: create the private repository on first use
            try:
                await self._ensure_remote()
                self._remote_ready = True
            except Exception as e:  # noqa: BLE001
                return False, 0, f"GitHub repository {self.slug} is not available: {e}"[:400]
        url = f"{GITHUB}/{self.slug}.git"
        helper = '!f() { echo "username=x-access-token"; echo "password=$AF_GH_TOKEN"; }; f'
        base = ["-c", "credential.helper=", "-c", f"credential.helper={helper}", "push", "--porcelain"]
        env = {"AF_GH_TOKEN": token}
        try:
            refs = await self.repo.refs("refs/heads/")
            if "refs/heads/main" in refs:
                await self.repo.git(*base, url, "refs/heads/main:refs/heads/main", env=env)
            await self.repo.git(*base, "--force", "--prune", url, "refs/heads/agent/*:refs/heads/agent/*", env=env)
            return True, len(refs), None
        except GitError as e:
            return False, 0, str(e).replace(token, "***")[:400]
