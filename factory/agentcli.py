"""The factory's commands in an agent's workspace: `sql`, `mr` and `factory` (bin/ there; factory/workspace.py).

Each is this script, started with the workspace's .agent.json and the command's name. The name and the arguments go to
the control plane on the loopback interface, which does the work as this workspace's agent and sends the output back.
Standard library only: it is run by whatever interpreter the control plane itself runs on, outside its environment.
"""
from __future__ import annotations

import base64
import itertools
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request

TIMEOUT_S = 150


def _git(*args: str) -> str | None:
    try:
        out = subprocess.run(["git", *args], capture_output=True, text=True, timeout=10, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    return out.stdout.strip() if out.returncode == 0 else None


def main() -> int:
    if len(sys.argv) < 3:
        print("usage: agentcli.py <.agent.json> <sql|mr|factory> [args…]", file=sys.stderr)
        return 2
    name, argv = sys.argv[2], sys.argv[3:]
    try:
        with open(sys.argv[1]) as f:
            who = json.load(f)
        with open(who["endpoint"]) as f:
            url = f.read().split()[0]
    except (OSError, ValueError, KeyError, IndexError):
        print(f"{name}: the factory's control plane is not running; retry in a few seconds", file=sys.stderr)
        return 75
    stdin = b""
    if not sys.stdin.isatty():
        try:
            stdin = sys.stdin.buffer.read()
        except OSError:
            stdin = b""
    extra: dict = {}
    if name == "sql":
        # files named with -f are here: send their text, not their path
        for flag, path in itertools.pairwise(argv):
            if flag in ("-f", "--file") and path != "-":
                try:
                    with open(path, "rb") as f:
                        stdin += f.read() + b"\n"
                except OSError as e:
                    print(f"{name}: {path}: {e.strerror}", file=sys.stderr)
                    return 1
    elif name == "mr":
        extra["git"] = {"branch": _git("rev-parse", "--abbrev-ref", "HEAD"), "head": _git("rev-parse", "HEAD")}
    body = json.dumps({"run": who.get("run"), "agent": who.get("agent"), "token": who.get("token"), "name": name,
                       "argv": argv, "stdin_b64": base64.b64encode(stdin).decode(), "cwd": os.getcwd(), "extra": extra})
    request = urllib.request.Request(url + "/agent/cli", data=body.encode(), headers={"Content-Type": "application/json"})
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=TIMEOUT_S) as r:
            reply = json.loads(r.read())
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        print(f"{name}: the factory's control plane refused the call (HTTP {e.code}): {detail}", file=sys.stderr)
        return 70
    except (OSError, ValueError) as e:
        print(f"{name}: cannot reach the factory's control plane ({e}); retry in a few seconds", file=sys.stderr)
        return 75
    sys.stdout.buffer.write(base64.b64decode(reply.get("stdout_b64") or ""))
    sys.stdout.flush()
    sys.stderr.buffer.write(base64.b64decode(reply.get("stderr_b64") or ""))
    return int(reply.get("exit_code") or 0)


if __name__ == "__main__":
    sys.exit(main())
