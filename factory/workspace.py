"""An agent's place on this machine.

Agents run in Kiro Crew sessions on the computer the control plane runs on, as the same user: there is no sandbox
around them. Each has a workspace of its own under <data>/work/<run>/<agent>/:

  repo/         its clone of the team repository — the session's working directory. `origin` is the control plane's
                git endpoint on the loopback interface (factory/agentapi.py), addressed with this agent's token
  bin/          the factory's commands: `sql`, `mr`, `factory` (factory/agentcli.py, which asks the control plane) and
                `python`, the interpreter the grader runs the acceptance tests with
  .agent.json   who the commands are run by: run, agent, token, and where the control plane's address is written

An agent's token is what tells the control plane which agent is asking. It is a convention, not a boundary: anything
that runs as this user can read another agent's.

A workspace lasts as long as the round its agent works in. When the round is over, what the agents left running in
their workspaces is stopped and the workspaces are removed (`vacate`): what counts of their work is in the team
repository, and the next round starts every agent in a fresh clone.
"""
from __future__ import annotations

import asyncio
import contextlib
import ctypes
import ctypes.util
import hashlib
import importlib.util
import json
import logging
import os
import platform
import re
import shlex
import shutil
import signal
import subprocess
import sys
import time
import zlib
from collections import defaultdict
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from .config import ROOT, Settings

log = logging.getLogger("factory.workspace")

COMMANDS = ("sql", "mr", "factory")
CLI = ROOT / "factory" / "agentcli.py"
PORTS_BASE, PORTS_PER_RUN, PORTS_PER_AGENT = 20000, 2000, 100
# toolchains an assignment names when they are on PATH (name, arguments that print the version)
TOOLCHAINS = (("git", "--version"), ("python3", "--version"), ("uv", "--version"), ("node", "--version"),
              ("npm", "--version"), ("pnpm", "--version"), ("bun", "--version"), ("deno", "--version"),
              ("go", "version"), ("cargo", "--version"), ("java", "--version"), ("make", "--version"),
              ("gcc", "--version"), ("sqlite3", "--version"), ("curl", "--version"), ("jq", "--version"),
              ("rg", "--version"))
TEST_PACKAGES = (("pytest", "pytest"), ("xdist", "pytest-xdist"), ("pytest_timeout", "pytest-timeout"),
                 ("requests", "requests"), ("httpx", "httpx"), ("websockets", "websockets"), ("yaml", "PyYAML"))


@dataclass(frozen=True)
class Place:
    """Where an agent works, as its assignment describes it."""
    root: Path
    ports: tuple[int, int]
    host: str               # the machine and the toolchains on it, one line
    tests: str              # what the acceptance tests are run with, one line

    @property
    def repo(self) -> Path:
        return self.root / "repo"

    @property
    def bin(self) -> Path:
        return self.root / "bin"


def ports_for(run_id: str, agent_id: str) -> tuple[int, int]:
    """The localhost ports an agent may listen on: a hundred of its own. The planner and the lead never work at the
    same time and share the first hundred of their run's block."""
    base = PORTS_BASE + (zlib.crc32(run_id.encode()) % 6) * PORTS_PER_RUN
    n = int(re.sub(r"\D", "", agent_id) or 0) if agent_id not in ("lead", "planner") else 0
    lo = base + (n % (PORTS_PER_RUN // PORTS_PER_AGENT)) * PORTS_PER_AGENT
    return lo, lo + PORTS_PER_AGENT - 1


def has_browser() -> bool:
    """Playwright and a Chromium for it are installed for the test interpreter."""
    if importlib.util.find_spec("playwright") is None:
        return False
    caches = [Path(os.environ["PLAYWRIGHT_BROWSERS_PATH"])] if os.environ.get("PLAYWRIGHT_BROWSERS_PATH") else [
        Path.home() / "Library" / "Caches" / "ms-playwright", Path.home() / ".cache" / "ms-playwright"]
    return any(c.is_dir() and any(c.glob("chromium*")) for c in caches)


def has_parallel_tests() -> bool:
    return importlib.util.find_spec("xdist") is not None


@lru_cache(maxsize=1)
def test_facts() -> str:
    names = [dist for module, dist in TEST_PACKAGES if importlib.util.find_spec(module) is not None]
    browser = ("Playwright with headless Chromium is installed too" if has_browser() else
               "Playwright is not installed: nothing can drive a browser, so no test may need one")
    return f"Python {platform.python_version()} with {', '.join(names)}; {browser}"


@lru_cache(maxsize=1)
def host_facts() -> str:
    """The machine, as an assignment describes it. Read once: it runs a dozen `--version` commands."""
    found = []
    for name, flag in TOOLCHAINS:
        if shutil.which(name) is None:
            continue
        try:
            out = subprocess.run([name, flag], capture_output=True, text=True, timeout=10, check=False)
        except (OSError, subprocess.SubprocessError):
            continue
        if out.returncode != 0:     # on PATH, yet not there: macOS's `java` without a JDK
            continue
        first = ((out.stdout or out.stderr).strip().splitlines() or [""])[0]
        version = re.search(r"\d+(?:\.\d+)+", first)
        found.append(f"{name} {version.group(0)}" if version else name)
    system = f"macOS {platform.mac_ver()[0]}" if platform.system() == "Darwin" else f"{platform.system()} {platform.release()}"
    return f"{system} ({platform.machine()}). On PATH: {', '.join(found) or 'nothing the factory looks for'}."


def test_python_path() -> str:
    """PYTHONPATH under which the control plane's interpreter finds what it has installed — as a Kiro Crew app
    backend that is a directory of the app's own, which a plain start of the interpreter would not look in."""
    return os.pathsep.join(p for p in sys.path if p and Path(p).is_dir() and Path(p).resolve() != ROOT)


class Workspace:
    def __init__(self, settings: Settings, run_id: str, agent_id: str, token: str) -> None:
        self.settings = settings
        self.run_id = run_id
        self.agent_id = agent_id
        self.token = token
        self.root = settings.work_dir / run_id / agent_id
        self.repo = self.root / "repo"

    def place(self) -> Place:
        return Place(self.root, ports_for(self.run_id, self.agent_id), host_facts(), test_facts())

    def origin(self, port: int) -> str:
        return f"http://127.0.0.1:{port}/agent/git/{self.run_id}/{self.agent_id}/{self.token}/repo.git"

    def install(self) -> None:
        """The factory's commands and what they need to know. Written again at every start: the paths in them are
        this installation's."""
        bin_dir = self.root / "bin"
        bin_dir.mkdir(parents=True, exist_ok=True)
        config = self.root / ".agent.json"
        config.write_text(json.dumps({"endpoint": str(self.settings.agent_endpoint), "run": self.run_id,
                                      "agent": self.agent_id, "token": self.token}))
        config.chmod(0o600)
        python = shlex.quote(sys.executable)
        for name in COMMANDS:
            self._script(bin_dir / name, f"exec {python} -sE {shlex.quote(str(CLI))} {shlex.quote(str(config))} {name} \"$@\"")
        self._script(bin_dir / "python", f"PYTHONPATH={shlex.quote(test_python_path())} exec {python} \"$@\"")

    @staticmethod
    def _script(path: Path, line: str) -> None:
        path.write_text(f"#!/bin/sh\n{line}\n")
        path.chmod(0o755)

    async def _sh(self, script: str, cwd: Path) -> tuple[int, str]:
        proc = await asyncio.create_subprocess_exec("/bin/sh", "-c", script, cwd=cwd, stdin=asyncio.subprocess.DEVNULL,
                                                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        out, _ = await proc.communicate()
        return proc.returncode or 0, out.decode("utf-8", "replace")

    async def clone(self, mirror: Path, branch: str, port: int) -> None:
        """A fresh clone on `branch` (the remote's when it has one, else a new one from where the remote's HEAD is),
        with `origin` pointing at the control plane. Whatever was in the workspace's clone before is gone."""
        self.install()
        agent, ref = shlex.quote(self.agent_id), shlex.quote(branch)
        script = f"""set -e
rm -rf repo
git clone -q {shlex.quote(str(mirror))} repo 2>&1 | grep -v 'empty repository' || true
cd repo
git config user.name {agent} && git config user.email {shlex.quote(self.agent_id + '@agents.factory')}
if git ls-remote --exit-code --heads origin {ref} >/dev/null 2>&1; then git checkout -q -B {ref} origin/{ref}
else git checkout -q -b {ref}; fi
git remote set-url origin {shlex.quote(self.origin(port))}
git branch --show-current"""
        code, out = await self._sh(script, self.root)
        if code != 0:
            raise RuntimeError(f"workspace of {self.agent_id} could not be set up: {out[-800:]}")

    async def point(self, port: int) -> bool:
        """After a restart: the commands again, and `origin` at the control plane's address now. False when the clone
        is not there."""
        if not (self.repo / ".git").is_dir():
            return False
        self.install()
        code, _ = await self._sh(f"git remote set-url origin {shlex.quote(self.origin(port))}", self.repo)
        return code == 0


def worktree_state(repo: Path) -> str:
    """A digest of a clone as it stands: its HEAD, what differs from it, and its untracked files. Two turns of an
    agent apart, a different digest means the agent changed something there. Read without taking git's locks: the
    clone is the agent's, and something of the agent's may be running git in it."""
    env = {**os.environ, "GIT_OPTIONAL_LOCKS": "0", "LC_ALL": "C"}
    state = hashlib.sha256()
    outs: list[bytes] = []
    for args in (["rev-parse", "HEAD"], ["diff", "HEAD", "--no-ext-diff", "--no-textconv"],
                 ["ls-files", "--others", "--exclude-standard", "-z"]):
        try:
            outs.append(subprocess.run(["git", *args], cwd=repo, env=env, capture_output=True, timeout=60, check=False).stdout)
        except (OSError, subprocess.SubprocessError):
            outs.append(b"")
        state.update(hashlib.sha256(outs[-1]).digest())
    for name in filter(None, outs[-1].split(b"\0")[:2000]):
        with contextlib.suppress(OSError):
            found = os.stat(os.path.join(repo, os.fsdecode(name)))
            state.update(b"%d %d " % (found.st_size, found.st_mtime_ns))
    return state.hexdigest()[:16]


def _cwds() -> list[tuple[int, str]]:
    """(process id, working directory) of the processes this user may look at."""
    if Path("/proc/self/cwd").exists():                 # Linux
        found = []
        for entry in Path("/proc").iterdir():
            if entry.name.isdigit():
                with contextlib.suppress(OSError):
                    found.append((int(entry.name), os.readlink(entry / "cwd")))
        return found
    if sys.platform == "darwin":
        # libproc answers in milliseconds what lsof takes seconds for. proc_pidinfo(PROC_PIDVNODEPATHINFO) fills a
        # struct proc_vnodepathinfo (2352 bytes); the working directory's path starts after its 152-byte vnode_info.
        with contextlib.suppress(OSError, AttributeError):
            libproc = ctypes.CDLL(ctypes.util.find_library("proc") or "/usr/lib/libproc.dylib")
            pids = (ctypes.c_int * 32768)()
            count = libproc.proc_listallpids(pids, ctypes.sizeof(pids))
            info = ctypes.create_string_buffer(2352)
            found = []
            for pid in pids[:max(count, 0)]:
                if libproc.proc_pidinfo(pid, 9, ctypes.c_uint64(0), info, len(info)) == len(info):
                    found.append((pid, info.raw[152:152 + 1024].split(b"\0", 1)[0].decode("utf-8", "replace")))
            return found
    lsof = shutil.which("lsof") or "/usr/sbin/lsof"
    try:
        out = subprocess.run([lsof, "-a", "-d", "cwd", "-u", str(os.getuid()), "-Fpn"], capture_output=True, text=True,
                             timeout=120, check=False).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    found, pid = [], 0
    for line in out.splitlines():
        if line.startswith("p") and line[1:].isdigit():
            pid = int(line[1:])
        elif line.startswith("n") and pid:
            found.append((pid, line[1:]))
    return found


def _working_in(root: str) -> list[int]:
    """Processes of this user whose working directory is `root` or lies in it."""
    return [pid for pid, cwd in _cwds() if cwd == root or cwd.startswith(root + os.sep)]


def _kin() -> set[int]:
    """This process, the one that started it and everything those two started: the control plane and — when it is a
    Kiro Crew app backend — the gateway with the processes of its sessions."""
    try:
        out = subprocess.run(["ps", "-axo", "pid=,ppid="], capture_output=True, text=True, timeout=60, check=False).stdout
    except (OSError, subprocess.SubprocessError):
        out = ""
    children: dict[int, list[int]] = defaultdict(list)
    for line in out.splitlines():
        with contextlib.suppress(ValueError):
            pid, parent = (int(part) for part in line.split())
            children[parent].append(pid)
    kin: set[int] = set()
    todo = [os.getppid() if os.getppid() > 1 else os.getpid(), os.getpid()]
    while todo:
        pid = todo.pop()
        if pid not in kin:
            kin.add(pid)
            todo += children.get(pid, [])
    return kin


def stop_leftovers(root: Path) -> list[int]:
    """Stop what agents left running in `root` once they are done there: a server started in the background
    and never stopped would hold its port for the next run. Those are processes that work in `root` and that nobody
    is waiting for any more (whoever started them is gone); what the control plane or the gateway still runs there
    is theirs and is left alone. Returns the process ids."""
    home = os.path.realpath(root)
    stopped: list[int] = []
    for sig in (signal.SIGTERM, signal.SIGKILL):
        kin = _kin()
        found = [pid for pid in _working_in(home) if pid not in kin]
        if not found:
            break
        for pid in found:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.kill(pid, sig)
        stopped += [pid for pid in found if pid not in stopped]
        if sig == signal.SIGTERM:
            time.sleep(1.0)
    return stopped


def vacate(root: Path) -> None:
    """The agents that worked in `root` are done for good (their run's round has ended): what they left running there
    is stopped and the directory is removed. Everything of theirs that counts is in the team repository."""
    if not root.exists():
        return
    stopped = stop_leftovers(root)
    if stopped:
        log.info("stopped %d process(es) left running in %s", len(stopped), root)
    shutil.rmtree(root, ignore_errors=True)
