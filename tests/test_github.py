"""What the factory sends to GitHub (no network: the HTTP layer is replaced), and where it has its token from."""
from __future__ import annotations

import json

import httpx
import pytest
from botocore.exceptions import ClientError, NoCredentialsError, ProfileNotFound

from factory.config import Secrets
from factory.github import GitHub

TOKEN = "/agent-factory/github/token"


@pytest.mark.parametrize("outcome, value", [
    (NoCredentialsError(), None),                                                           # no AWS credentials on this machine
    (ProfileNotFound(profile="factory"), None),                                             # aws_profile names none of them
    (ClientError({"Error": {"Code": "AccessDeniedException"}}, "GetParameter"), None),      # not this identity's to read
    (ClientError({"Error": {"Code": "ParameterNotFound"}}, "GetParameter"), None),          # nobody has put it there
    ("ghp_from_ssm", "ghp_from_ssm"),
])
def test_a_control_plane_that_cannot_ask_aws_has_no_token_and_carries_on(outcome, value, monkeypatch):
    """Nothing but the secrets is read from AWS: a factory without it runs, with its repositories on this machine."""
    monkeypatch.delenv("AF_SECRET_AGENT_FACTORY_GITHUB_TOKEN", raising=False)
    asked: list[str] = []

    class Ssm:
        def get_parameter(self, **parameter):
            asked.append(parameter["Name"])
            if isinstance(outcome, Exception):
                raise outcome
            return {"Parameter": {"Value": outcome}}

    def client(self):
        if isinstance(outcome, ProfileNotFound):            # that one fails where the client is made
            asked.append(TOKEN)
            raise outcome
        return Ssm()

    monkeypatch.setattr(Secrets, "_client", client)
    secrets = Secrets("us-west-2")
    assert secrets.param(TOKEN) == value and secrets.param(TOKEN) == value
    assert asked == [TOKEN]                                 # and it is not asked again for a while
    monkeypatch.setenv("AF_SECRET_AGENT_FACTORY_GITHUB_TOKEN", "ghp_from_the_environment")
    assert Secrets("us-west-2").param(TOKEN) == "ghp_from_the_environment" and asked == [TOKEN]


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
