"""Git as the agents' clones reach it: what `git http-backend` is handed for a request."""
from __future__ import annotations

import gzip
import subprocess
import tempfile

from factory.gateway.git import GitRepo

LS_REFS = b"0014command=ls-refs\n00010000"          # protocol v2: list the refs


async def ask(repo: GitRepo, body: bytes, headers: dict[str, str]) -> tuple[dict, bytes]:
    with tempfile.TemporaryFile() as f:
        f.write(body)
        stream = repo.serve("h01", "POST", "/repo.git/git-upload-pack", "",
                            {"Content-Type": "application/x-git-upload-pack-request", "Git-Protocol": "version=2", **headers}, f)
        head = await stream.__anext__()
        return head, b"".join([chunk async for chunk in stream])


async def test_a_compressed_fetch_request_is_answered_whether_or_not_it_was_inflated_on_the_way(tmp_path):
    """Regression (0.2.0, when requests came through a sandbox's HTTP server): git gzips a fetch request once it is
    longer than 1 KiB. That server inflated the body but passed `Content-Encoding: gzip` on; `git http-backend` then
    failed to inflate plain text and answered with an empty body. Every clone and fetch of a repository with about
    20 refs died with "fatal: expected 'packfile'" — the grader's checkout included, so nothing could be merged."""
    path = tmp_path / "repo.git"
    git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.com"]
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(path)], check=True)
    subprocess.run(["git", "init", "-q", "-b", "main", str(tmp_path / "w")], check=True)
    subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "first"], cwd=tmp_path / "w", check=True)
    subprocess.run([*git, "push", "-q", str(path), "main"], cwd=tmp_path / "w", check=True)
    repo = GitRepo(path)

    for body, headers in ((LS_REFS, {}),                                             # short request, sent as it is
                          (LS_REFS, {"Content-Encoding": "gzip"}),                   # inflated on the way, header kept
                          (gzip.compress(LS_REFS), {"Content-Encoding": "gzip"})):   # still compressed
        head, answer = await ask(repo, body, headers)
        assert head["status"] == 200
        assert b"refs/heads/main" in answer, headers
