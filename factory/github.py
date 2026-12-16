"""GitHub REST calls the factory makes on the owner's behalf: create a run's private repository, open and annotate
pull requests for merge requests. A repository is named by its slug, `owner/name`. The token lives in SSM and is only
ever read by the control plane.
"""
from __future__ import annotations

import logging
import re
from typing import Any, Callable

import httpx

log = logging.getLogger("factory.github")
API = "https://api.github.com"
_ADDRESS_RE = re.compile(r"^(?:https?://(?:www\.)?github\.com/|git@github\.com:)", re.IGNORECASE)
_SLUG_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}")


def slug_of(text: str) -> str:
    """The slug of a repository as a person names it: `owner/name`, or its address on github.com."""
    slug = _ADDRESS_RE.sub("", text.strip()).rstrip("/").removesuffix(".git")
    if not _SLUG_RE.fullmatch(slug):
        raise ValueError(f"{text.strip()[:80]!r} does not name a GitHub repository: give it as owner/name")
    return slug


def repo_description(run_id: str, brief: str) -> str:
    """What a run's repository is described as when the factory creates it."""
    return f"Built by Agent Factory run {run_id}: {brief}"


class GitHubUnavailable(Exception):
    pass


class GitHub:
    def __init__(self, token: Callable[[], str | None]) -> None:
        self._token = token
        self._http = httpx.AsyncClient(base_url=API, timeout=30.0, headers={
            "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "agent-factory"})
        self._login: str | None = None

    async def close(self) -> None:
        await self._http.aclose()

    @property
    def configured(self) -> bool:
        return bool(self._token())

    async def _req(self, method: str, path: str, **kw: Any) -> httpx.Response:
        token = self._token()
        if not token:
            raise GitHubUnavailable("no GitHub token configured")
        return await self._http.request(method, path, headers={"Authorization": f"Bearer {token}"}, **kw)

    async def login(self) -> str | None:
        """The account the token belongs to (None when there is no token or it is rejected)."""
        if self._login is None and self.configured:
            try:
                r = await self._req("GET", "/user")
                self._login = r.json().get("login") if r.status_code == 200 else None
            except (httpx.HTTPError, GitHubUnavailable):
                return None
        return self._login

    async def ensure_repo(self, slug: str, description: str) -> str:
        """Create `slug` as a private repository unless it exists. Returns its html url."""
        r = await self._req("GET", f"/repos/{slug}")
        if r.status_code == 200:
            return r.json()["html_url"]
        owner, name = slug.split("/", 1)
        # GitHub refuses a description with control characters (a brief of several lines) or longer than 350 characters
        body = {"name": name, "private": True, "description": " ".join(description.split())[:340], "auto_init": False,
                "has_wiki": False, "has_projects": False}
        login = await self.login()
        path = "/user/repos" if login and login.lower() == owner.lower() else f"/orgs/{owner}/repos"
        r = await self._req("POST", path, json=body)
        if r.status_code not in (201, 202):
            raise GitHubUnavailable(f"creating {slug} failed: HTTP {r.status_code} {r.text[:300]}")
        return r.json()["html_url"]

    async def open_pr(self, slug: str, head: str, title: str, body: str) -> tuple[int, str] | None:
        """Open (or find) the pull request for `head` into main."""
        r = await self._req("POST", f"/repos/{slug}/pulls",
                            json={"title": title[:250], "head": head, "base": "main", "body": body[:60000]})
        if r.status_code == 201:
            return r.json()["number"], r.json()["html_url"]
        if r.status_code == 422:   # already open for this branch
            f = await self._req("GET", f"/repos/{slug}/pulls", params={"head": f"{slug.split('/')[0]}:{head}", "state": "open"})
            if f.status_code == 200 and f.json():
                return f.json()[0]["number"], f.json()[0]["html_url"]
        log.warning("opening PR for %s failed: HTTP %s %s", head, r.status_code, r.text[:200])
        return None

    async def comment(self, slug: str, number: int, body: str) -> None:
        r = await self._req("POST", f"/repos/{slug}/issues/{number}/comments", json={"body": body[:60000]})
        if r.status_code != 201:
            log.warning("commenting on PR #%s failed: HTTP %s", number, r.status_code)

    async def set_status(self, slug: str, sha: str, state: str, description: str, context: str = "factory/gate") -> None:
        r = await self._req("POST", f"/repos/{slug}/statuses/{sha}",
                            json={"state": state, "description": description[:140], "context": context})
        if r.status_code != 201:
            log.debug("commit status on %s failed: HTTP %s", sha[:10], r.status_code)
