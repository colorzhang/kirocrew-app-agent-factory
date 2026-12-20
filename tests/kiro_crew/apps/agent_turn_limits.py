"""Stands in for the one module of Kiro Crew that the factory's route inside the gateway imports
(factory/kirocrew/turns.py: `_seam`): the pool's account of what a task's turn was billed. The stand-in of a kept
session's turn (fakecrew.py) fills it in."""
from __future__ import annotations

from typing import Any


class TaskControls:
    credits = 0.0

    @classmethod
    def build(cls, app: str, **limits: Any) -> TaskControls:
        return cls()

    async def close(self) -> None:
        return None
