"""Shared fixtures. Every test gets a data directory of its own — the control database, the team databases, the
repositories and the agents' workspaces are all files in it — and no test reaches a real Kiro Crew gateway or AWS."""
from __future__ import annotations

import pytest


@pytest.fixture
def control_db(tmp_path, monkeypatch):
    """A new control database (and nothing left over from an earlier test: every test's run is called `t-run`);
    settings point at this test's data directory, and at no Kiro Crew gateway."""
    monkeypatch.setenv("AF_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("AF_DEV", "1")
    # a test started from a shell that Kiro Crew spawned must not find the real gateway
    for name in ("KIROCREW_GATEWAY_ORIGIN", "KIROCREW_PROXY_SECRET", "KIROCREW_APP_NAME"):
        monkeypatch.delenv(name, raising=False)
    from factory import config
    from factory.orchestrator import Orchestrator

    # ... and no run is published: the GitHub token is a parameter in AWS
    monkeypatch.setattr(Orchestrator, "github_token", lambda self: None)

    config.settings.cache_clear()
    yield
    config.settings.cache_clear()


@pytest.fixture
async def crew(control_db, monkeypatch):
    """A stand-in for the Kiro Crew gateway with scripted agents (tests/fakecrew.py), and a control plane that paces
    its agents in fractions of a second instead of minutes. Whatever control planes the test started on it are ended
    with it; a control plane that used the gateway in a way the real one punishes fails the test."""
    from fakecrew import FakeCrew

    from factory import runtime
    from factory.gateway import session

    for name, value in (("POLL_S", 0.05), ("CARRY_ON_S", 0.2), ("CREW_RETRY_S", 0.2), ("GLANCE_S", 0.5)):
        monkeypatch.setattr(session, name, value)
    for name, value in (("LOOK_AGAIN_S", 0.05), ("QUIET_SETTLE_S", 0.3)):
        monkeypatch.setattr(runtime, name, value)
    # An agent that waits is called by what changes. Under that is the heartbeat: 15 minutes by default, 0.4 s here,
    # so that a scripted agent whose turns only look keeps getting turns. A run that names its own keeps it (0: none).
    monkeypatch.setattr(session, "heartbeat_s", lambda cfg: 0.4 if cfg.idle_heartbeat_s == 900 else float(cfg.idle_heartbeat_s) or None)
    fake = FakeCrew()
    await fake.start()
    try:
        yield fake
    finally:
        await fake.stop()
    assert not fake.errors, fake.errors
