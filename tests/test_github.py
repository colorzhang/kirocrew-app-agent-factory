"""What the factory sends to GitHub (no network: the HTTP layer is replaced)."""
from __future__ import annotations

import json

import httpx

from factory.github import GitHub


async def test_a_brief_of_several_lines_becomes_a_one_line_repository_description():
    """Regression: the first run with a real token and a multi-line brief could not publish — GitHub answered 422,
    "description control characters are not allowed", to every attempt to create the repository."""
    sent: list[dict] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path == "/user":
            return httpx.Response(200, json={"login": "owner"})
        if request.method == "GET":
            return httpx.Response(404, json={})
        sent.append(json.loads(request.content))
        return httpx.Response(201, json={"html_url": "https://github.com/owner/af-run"})

    gh = GitHub(lambda: "token")
    gh._http = httpx.AsyncClient(base_url="https://api.github.com", transport=httpx.MockTransport(handler))
    try:
        brief = "一句话需求。\n\n【玩法】\n- 草坪 5 行 × 9 列\t阳光是货币\r\n" + "很长的说明" * 200
        assert await gh.ensure_repo("owner/af-run", f"Built by Agent Factory run r: {brief}") == "https://github.com/owner/af-run"
    finally:
        await gh.close()
    description = sent[0]["description"]
    assert description.startswith("Built by Agent Factory run r: 一句话需求。 【玩法】 - 草坪 5 行 × 9 列 阳光是货币 很长的说明")
    assert len(description) <= 350 and not any(ord(ch) < 32 for ch in description)
