"""The control plane's services, built once at startup and shared by the API, the agents' sessions and the background jobs."""
from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from .aggregator import Aggregator
from .config import Settings, settings
from .db import Database
from .events import EventBus
from .history import History
from .ledger import Ledger

if TYPE_CHECKING:
    from .orchestrator import Orchestrator

log = logging.getLogger("factory.core")


class Core:
    def __init__(self, s: Settings | None = None) -> None:
        self.settings = s or settings()
        self.db = Database()
        self.bus = EventBus(self.db)
        self.ledger = Ledger(self.db, self.bus)
        self.aggregator = Aggregator(self.db, self.bus)
        self.orchestrator: Orchestrator | None = None
        # what answers a real run's drill-downs when there is no orchestrator to ask: what the run left on disk
        self.history = History(self)
        # run id -> object answering the drill-down endpoints for that run instead of the orchestrator
        # (development simulations: factory/devsim.py)
        self.views: dict[str, Any] = {}

    async def start(self, *, with_orchestrator: bool = True) -> None:
        await self.db.open()
        await self.db.migrate()
        self.bus.start()
        self.aggregator.start()
        self.settings.data_dir.mkdir(parents=True, exist_ok=True)
        if with_orchestrator:
            from .orchestrator import Orchestrator

            self.orchestrator = Orchestrator(self)
            await self.orchestrator.start()
        log.info("control plane up (data dir %s)", self.settings.data_dir)

    async def stop(self) -> None:
        if self.orchestrator is not None:
            await self.orchestrator.stop()
        await self.history.close()
        await self.bus.flush()
        await self.aggregator.stop()
        await self.bus.close()
        await self.db.close()
