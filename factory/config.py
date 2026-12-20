"""Settings (environment, AF_*) and secrets (SSM Parameter Store, never on disk).

`set-env-factory.sh` (written by scripts/infra.sh) exports what a deployed control plane needs. The databases are
DuckDB files under AF_DATA_DIR. For tests and local development AF_DEV=1 relaxes the CloudFront origin check.
Agents run in Kiro Crew sessions: the KIROCREW_* variables are what Kiro Crew gives the app backend it spawns.
"""
from __future__ import annotations

import logging
import os
import time
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

log = logging.getLogger("factory.config")
ROOT = Path(__file__).resolve().parent.parent


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default)


@dataclass(frozen=True)
class Settings:
    region: str = field(default_factory=lambda: _env("AF_REGION", _env("AWS_REGION", "us-west-2")))
    host: str = field(default_factory=lambda: _env("AF_HOST", "0.0.0.0"))
    port: int = field(default_factory=lambda: int(_env("AF_PORT", "8100")))
    dev: bool = field(default_factory=lambda: _env("AF_DEV") == "1")
    public_url: str = field(default_factory=lambda: _env("AF_PUBLIC_URL"))
    data_dir: Path = field(default_factory=lambda: Path(_env("AF_DATA_DIR", str(ROOT / "data"))))

    # Agent sessions. Every agent of a run is a chat session on the Kiro Crew gateway this control plane is an app
    # backend of (factory/kirocrew/gateway.py): the gateway's loopback address, and the name the app is installed
    # under. Both come from Kiro Crew; anywhere else they are empty, and then no real run can be started.
    crew_origin: str = field(default_factory=lambda: _env("KIROCREW_GATEWAY_ORIGIN"))
    crew_app: str = field(default_factory=lambda: _env("KIROCREW_APP_NAME", "agent-factory"))
    # What one Kiro credit counts as in a run's budget (USD): agents' turns are metered in credits, not tokens.
    credit_usd: float = field(default_factory=lambda: float(_env("AF_CREDIT_USD", "0.04")))

    # edge / auth: "cloudfront" is the deployed edge (origin header + admin password); "kirocrew" is a Kiro Crew app
    # backend, where the gateway signs who is calling and the dashboard is framed on the app's web origin
    # (factory/kirocrew)
    edge: str = field(default_factory=lambda: _env("AF_EDGE", "cloudfront"))
    origin_auth_param: str = field(default_factory=lambda: _env("AF_ORIGIN_AUTH_PARAM", "/agent-factory/origin-auth"))
    admin_password_param: str = field(default_factory=lambda: _env("AF_ADMIN_PASSWORD_PARAM", "/agent-factory/admin-password"))

    # git: the GitHub account or organisation a new run's repository is created under (<owner>/af-<run>). With none,
    # a run's repository is kept on this host only, until a person names one for it (POST /repo)
    github_owner: str = field(default_factory=lambda: _env("AF_GITHUB_OWNER"))
    github_token_param: str = field(default_factory=lambda: _env("AF_GITHUB_TOKEN_PARAM", "/agent-factory/github/token"))

    @property
    def repos_dir(self) -> Path:
        return self.data_dir / "repos"

    @property
    def specs_dir(self) -> Path:
        return self.data_dir / "specs"

    @property
    def materials_dir(self) -> Path:
        return self.data_dir / "materials"

    @property
    def database_path(self) -> Path:
        """The control database (factory/db.py)."""
        return self.data_dir / "factory.duckdb"

    def teamdb_path(self, run_id: str) -> Path:
        """A run's team database (factory/gateway/sql.py)."""
        return self.data_dir / "teamdb" / f"{run_id}.duckdb"

    @property
    def work_dir(self) -> Path:
        """The agents' workspaces: work/<run>/<agent>/ holds the agent's clone and its tools (factory/workspace.py)."""
        return self.data_dir / "work"

    @property
    def grader_dir(self) -> Path:
        """Where the grader checks out, builds and starts what it grades (factory/grader.py)."""
        return self.data_dir / "grader"

    @property
    def agent_endpoint(self) -> Path:
        """The control plane's loopback address and hook key, for the agents' tools and hooks (factory/agentapi.py)."""
        return self.data_dir / "agent-endpoint"


@lru_cache(maxsize=1)
def settings() -> Settings:
    return Settings()


class Secrets:
    """SSM SecureString parameters, cached for a few minutes.

    A missing parameter is not an error here: callers that can work without it (GitHub publishing before the token is
    provided) get None and report the gap themselves. Neither is an AWS that cannot be asked — no credentials, a
    profile that is not there, a parameter this identity may not read: nothing else of the factory needs AWS, so a
    control plane without it runs, and has no secret.
    """

    TTL_S = 300.0

    def __init__(self, region: str) -> None:
        self._region = region
        self._cache: dict[str, tuple[float, str | None]] = {}
        self._ssm = None

    def _client(self):
        if self._ssm is None:
            import boto3

            self._ssm = boto3.client("ssm", region_name=self._region)
        return self._ssm

    def param(self, name: str, *, fresh: bool = False) -> str | None:
        env_override = os.environ.get("AF_SECRET_" + name.strip("/").replace("/", "_").replace("-", "_").upper())
        if env_override:
            return env_override
        hit = self._cache.get(name)
        if hit and not fresh and time.monotonic() - hit[0] < self.TTL_S:
            return hit[1]
        from botocore.exceptions import BotoCoreError, ClientError

        value: str | None = None
        try:
            value = self._client().get_parameter(Name=name, WithDecryption=True)["Parameter"]["Value"]
        except (BotoCoreError, ClientError) as e:
            if getattr(e, "response", {}).get("Error", {}).get("Code") != "ParameterNotFound":
                log.warning("the secret %s could not be read from AWS (%s: %s): going on without it", name, type(e).__name__, e)
        self._cache[name] = (time.monotonic(), value)
        return value


@lru_cache(maxsize=1)
def secrets() -> Secrets:
    return Secrets(settings().region)
