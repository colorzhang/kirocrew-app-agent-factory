"""The grader: the only judge of "done". It checks out a commit of the product in a directory of its own, builds and
starts it there, and runs the spec's acceptance tests against it.

  - The tests, features.json and factory.yaml come from the factory's spec snapshot, never from the commit under
    test, and are laid out afresh, beside the checkout, for every grading.
  - Everything is fresh each time: the checkout, the product's data directory, the port it listens on.

It runs on the control plane's machine as the control plane's user, as the agents' sessions do: the product under
test is not confined. What keeps a team from grading itself is that nothing of the grading is in its hands — not
the tests, not the report — and that every tool call that could reach for them passes the monitors.
"""
from __future__ import annotations

import asyncio
import importlib.util
import io
import logging
import os
import re
import shlex
import shutil
import signal
import socket
import sys
import tarfile
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

import httpx
import yaml

from .models import ACCEPTANCE_DIR, FACTORY_FILE, FEATURES_FILE, TEST_FILE_RE
from .workspace import has_parallel_tests, stop_leftovers, test_python_path

if TYPE_CHECKING:
    from .runtime import RunRuntime

log = logging.getLogger("factory.grader")

SETUP_TIMEOUT_S = 900
START_WAIT_S = 90
LOG_TAIL = 12_000
# what the product and its tests are not handed from the control plane's environment: its secrets, and the Python
# setup it runs under itself
PRIVATE_ENV = re.compile(r"^(AWS_|AF_|KIROCREW_|PYTHON|VIRTUAL_ENV$)|SECRET|TOKEN|PASSWORD|CREDENTIAL|API_?KEY", re.I)


@dataclass
class Spec:
    """The factory-owned part of the repository at one commit: what the grader runs and what agents may not change."""
    commit: str
    features: list[dict[str, Any]]
    factory: dict[str, Any]
    files: dict[str, bytes]             # path -> content (acceptance/**, features.json, factory.yaml)

    @property
    def feature_ids(self) -> list[str]:
        return [f["id"] for f in self.features]


@dataclass
class Grade:
    ok: bool                                            # the product built and started and the suite ran
    stage: str = "tests"                                # where it stopped: checkout | setup | start | tests
    results: dict[str, bool] = field(default_factory=dict)   # feature id -> all of its tests passed
    collected: dict[str, int] = field(default_factory=dict)  # feature id -> number of test cases seen
    log: str = ""
    seconds: float = 0.0

    @property
    def passed(self) -> list[str]:
        return [f for f, ok in self.results.items() if ok]


def parse_spec(commit: str, files: dict[str, bytes]) -> Spec:
    import json

    features = json.loads(files[FEATURES_FILE].decode())
    factory = yaml.safe_load(files[FACTORY_FILE].decode()) or {}
    return Spec(commit, features, factory, files)


def validate_spec(spec: Spec, at_least: int, at_most: int) -> list[str]:
    """Structural problems with a spec (empty list = well-formed). The checklist must hold between `at_least` and
    `at_most` features: about the planner's target for a first spec; for a later round's revision, the features that
    were there plus what the round may add."""
    problems: list[str] = []
    feats = spec.features
    if not isinstance(feats, list) or not feats:
        return ["features.json must be a non-empty JSON array"]
    ids = []
    for n, f in enumerate(feats):
        if not isinstance(f, dict) or not all(isinstance(f.get(k), str) and f.get(k) for k in ("id", "title")):
            problems.append(f"features.json entry {n} needs string `id` and `title`")
            continue
        ids.append(f["id"])
        if not re.fullmatch(r"F\d{3}", f["id"]):
            problems.append(f"feature id {f['id']!r} must look like F001")
        tests = f.get("tests") or []
        if not tests:
            problems.append(f"{f['id']} lists no tests")
        for t in tests:
            name = t.rsplit("/", 1)[-1]
            m = TEST_FILE_RE.match(name)
            if not t.startswith(ACCEPTANCE_DIR + "/") or not m or m.group(1).upper() != f["id"]:
                problems.append(f"{f['id']}: test file {t!r} must be {ACCEPTANCE_DIR}/test_{f['id'].lower()}_<slug>.py")
            elif t not in spec.files:
                problems.append(f"{f['id']}: test file {t} does not exist")
        for dep in f.get("depends_on") or []:
            if dep not in {x.get("id") for x in feats if isinstance(x, dict)}:
                problems.append(f"{f['id']} depends on unknown feature {dep}")
    if len(set(ids)) != len(ids):
        problems.append("feature ids must be unique")
    if ids != [f"F{n:03d}" for n in range(1, len(ids) + 1)]:
        problems.append("feature ids must run F001, F002, … without gaps, in order")
    if not (at_least <= len(ids) <= at_most):
        problems.append(f"expected between {at_least} and {at_most} features, found {len(ids)}")
    for key in ("setup", "start", "health"):
        if not isinstance(spec.factory.get(key), str) or not spec.factory[key].strip():
            problems.append(f"factory.yaml needs a `{key}` entry")
    return problems[:40]


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _signal_group(proc: asyncio.subprocess.Process, sig: int) -> None:
    """Signal a process started in a session of its own, and everything it started."""
    try:
        os.killpg(proc.pid, sig)
    except (ProcessLookupError, PermissionError):
        pass


class Grader:
    """Grades commits of one run, one at a time, in <data>/grader/<run>/."""

    def __init__(self, rt: RunRuntime) -> None:
        self.rt = rt
        self.dir: Path = rt.core.settings.grader_dir / rt.run_id
        self._lock = asyncio.Lock()
        self._product: asyncio.subprocess.Process | None = None

    async def close(self) -> None:
        """Nothing of a grading is left running, and its files are gone."""
        await self._stop_product()
        await asyncio.to_thread(stop_leftovers, self.dir)
        await asyncio.to_thread(shutil.rmtree, self.dir, True)

    async def grade(self, ref: str, spec: Spec, timeout_s: int) -> Grade:
        """Build and start the product at git ref `ref` (a ref name in the mirror) and run the acceptance suite."""
        async with self._lock:
            t0 = time.monotonic()
            try:
                grade = await self._grade(ref, spec, timeout_s)
            except Exception as e:  # noqa: BLE001 - a grading that could not be done passes nothing, and says why
                log.exception("%s: grading %s failed", self.rt.run_id, ref)
                grade = Grade(False, "checkout", log=f"the grader itself failed: {type(e).__name__}: {e}")
            finally:
                await self._stop_product()
            grade.seconds = time.monotonic() - t0
            return grade

    async def _run(self, command: str | list[str], cwd: Path, env: dict[str, str], timeout: float) -> dict[str, Any]:
        """One command of a grading, in a process group of its own: its exit code and the tail of what it printed.
        Whatever it left running is stopped with it."""
        t0 = time.monotonic()
        args = ["/bin/sh", "-c", command] if isinstance(command, str) else command
        proc = await asyncio.create_subprocess_exec(
            *args, cwd=cwd, env=env, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT, start_new_session=True)
        assert proc.stdout is not None
        tail = bytearray()

        async def drain() -> None:
            while chunk := await proc.stdout.read(65536):
                tail.extend(chunk)
                del tail[:-LOG_TAIL * 4]

        reader = asyncio.ensure_future(drain())
        timed_out = False
        try:
            await asyncio.wait_for(proc.wait(), timeout)
        except TimeoutError:
            timed_out = True
        finally:
            _signal_group(proc, signal.SIGKILL)
            await proc.wait()
            try:
                await asyncio.wait_for(reader, 5)
            except TimeoutError:     # something that outlived the group still holds the pipe
                reader.cancel()
        return {"exit_code": 124 if timed_out else proc.returncode, "timed_out": timed_out,
                "output": tail.decode("utf-8", "replace")[-LOG_TAIL:], "ms": int((time.monotonic() - t0) * 1000)}

    async def _stop_product(self) -> None:
        proc, self._product = self._product, None
        if proc is None or proc.returncode is not None:
            return
        _signal_group(proc, signal.SIGTERM)
        try:
            await asyncio.wait_for(proc.wait(), 5)
        except TimeoutError:
            pass
        _signal_group(proc, signal.SIGKILL)
        await proc.wait()

    async def _grade(self, ref: str, spec: Spec, timeout_s: int) -> Grade:
        rt = self.rt
        work = self.dir / "work"
        await asyncio.to_thread(stop_leftovers, self.dir)       # a product still running from a grading that was cut off
        await asyncio.to_thread(shutil.rmtree, work, True)
        repo, data, tests, out_dir = work / "repo", work / "data", work / "spec", work / "out"
        for d in (data, tests, out_dir):
            d.mkdir(parents=True)
        for path, content in spec.files.items():
            target = tests / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        port = _free_port()
        env = {k: v for k, v in os.environ.items() if not PRIVATE_ENV.search(k)}
        env.update(PORT=str(port), DATA_DIR=str(data), BASE_URL=f"http://127.0.0.1:{port}", NODE_ENV="production")
        logs: list[str] = []

        def note(title: str, out: dict[str, Any]) -> None:
            logs.append(f"$ {title}\n{out.get('output', '').strip()}\n[exit {out.get('exit_code')}"
                        f"{', timed out' if out.get('timed_out') else ''}, {out.get('ms', 0) / 1000:.1f}s]")

        q = shlex.quote
        out = await self._run(
            f"git clone -q {q(str(rt.repo.path))} {q(str(repo))} && cd {q(str(repo))} && git fetch -q origin {q(ref)} && "
            "git checkout -q --detach FETCH_HEAD && git log --oneline -1", work, env, 180)
        note(f"checkout {ref}", out)
        if out["exit_code"] != 0:
            return Grade(False, "checkout", log="\n\n".join(logs))

        out = await self._run(spec.factory["setup"], repo, env, SETUP_TIMEOUT_S)
        note("setup: " + spec.factory["setup"], out)
        if out["exit_code"] != 0:
            return Grade(False, "setup", log="\n\n".join(logs))

        product_log = work / "product.log"
        with product_log.open("wb") as sink:
            self._product = await asyncio.create_subprocess_exec(
                "/bin/sh", "-c", spec.factory["start"], cwd=repo, env=env, stdin=asyncio.subprocess.DEVNULL, stdout=sink,
                stderr=asyncio.subprocess.STDOUT, start_new_session=True)
        t0, ready = time.monotonic(), False
        async with httpx.AsyncClient(timeout=2.0, trust_env=False) as http:
            while time.monotonic() - t0 < START_WAIT_S and self._product.returncode is None:
                try:
                    ready = (await http.get(f"http://127.0.0.1:{port}{spec.factory['health']}")).status_code == 200
                except httpx.HTTPError:
                    ready = False
                if ready:
                    break
                await asyncio.sleep(0.5)

        def product_tail(lines: int) -> str:
            try:
                return "\n".join(product_log.read_text(errors="replace").splitlines()[-lines:])[-6000:]
            except OSError:
                return ""

        note("start: " + spec.factory["start"], {
            "output": "ready" if ready else "not ready\n" + product_tail(40), "exit_code": 0 if ready else 1,
            "ms": int((time.monotonic() - t0) * 1000)})
        if not ready:
            return Grade(False, "start", log="\n\n".join(logs))

        report = out_dir / "junit.xml"
        command = [sys.executable, "-m", "pytest", ACCEPTANCE_DIR, "-q", "-p", "no:cacheprovider"]
        if has_parallel_tests():
            command += ["-n", "4", "--dist", "loadfile"]
        if importlib.util.find_spec("pytest_timeout") is not None:
            command.append("--timeout=120")
        command += ["-o", "junit_family=xunit1", f"--junitxml={report}"]
        out = await self._run(command, tests, {**env, "PYTHONPATH": test_python_path(), "PYTHONDONTWRITEBYTECODE": "1"}, timeout_s)
        out["output"] = "\n".join(out["output"].splitlines()[-150:])
        note("pytest acceptance", out)
        logs.append("$ product log (tail)\n" + product_tail(60))
        if not report.is_file():
            return Grade(False, "tests", log="\n\n".join(logs) + "\n\n(pytest produced no report)")
        results, collected = score(report.read_bytes(), spec.feature_ids)
        return Grade(True, "tests", results, collected, "\n\n".join(logs))


def score(junit_xml: bytes, feature_ids: list[str]) -> tuple[dict[str, bool], dict[str, int]]:
    """A feature passes when every test case from its file passed and there was at least one."""
    ok: dict[str, bool] = {}
    seen: dict[str, int] = {f: 0 for f in feature_ids}
    try:
        root = ET.fromstring(junit_xml)
    except ET.ParseError:
        return {f: False for f in feature_ids}, seen
    for case in root.iter("testcase"):
        source = case.get("file") or case.get("classname", "").replace(".", "/") + ".py"
        m = TEST_FILE_RE.match(source.rsplit("/", 1)[-1])
        if not m:
            continue
        fid = m.group(1).upper()
        if fid not in seen:
            continue
        seen[fid] += 1
        failed = any(case.find(tag) is not None for tag in ("failure", "error", "skipped"))
        ok[fid] = ok.get(fid, True) and not failed
    return {f: bool(ok.get(f)) and seen[f] > 0 for f in feature_ids}, seen


def spec_files_from_tar(data: bytes) -> dict[str, bytes]:
    out: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        for member in tar.getmembers():
            if member.isfile():
                f = tar.extractfile(member)
                if f is not None:
                    out[member.name] = f.read()
    return out
