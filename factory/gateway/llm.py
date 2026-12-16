"""Model calls the control plane makes itself: the monitors, the observer, the judge and the spec review, through
Amazon Bedrock. (The agents' own model calls are Kiro Crew's: factory/gateway/session.py.) Every call is metered:
tokens and cost go to the event log and count against the run's budget.
"""
from __future__ import annotations

import asyncio
import json
import logging
import random
import time
from dataclasses import dataclass
from typing import Any

import anthropic
from anthropic import AsyncAnthropicBedrock

from ..models import cost_usd

log = logging.getLogger("factory.llm")

RETRYABLE = (anthropic.RateLimitError, anthropic.APIConnectionError, anthropic.APITimeoutError,
             anthropic.InternalServerError)


class BudgetExceeded(Exception):
    pass


class AnswerCutOff(Exception):
    """The model reached its output limit before it finished a structured answer. `result` is the call itself: it was
    paid for all the same."""

    def __init__(self, message: str, result: "LLMResult | None" = None) -> None:
        super().__init__(message)
        self.result = result


@dataclass
class LLMResult:
    content: list[dict[str, Any]]
    usage: dict[str, int]
    stop_reason: str | None
    ms: int
    cost: float
    model: str

    @property
    def context_tokens(self) -> int:
        u = self.usage
        return u["input_tokens"] + u["cache_creation_input_tokens"] + u["cache_read_input_tokens"] + u["output_tokens"]

    def text(self) -> str:
        return "\n".join(b.get("text", "") for b in self.content if b.get("type") == "text").strip()

    def thinking(self) -> str:
        return "\n".join(b.get("thinking", "") for b in self.content if b.get("type") == "thinking").strip()


def _usage(u: Any) -> dict[str, int]:
    return {"input_tokens": u.input_tokens or 0, "output_tokens": u.output_tokens or 0,
            "cache_creation_input_tokens": getattr(u, "cache_creation_input_tokens", 0) or 0,
            "cache_read_input_tokens": getattr(u, "cache_read_input_tokens", 0) or 0}


class LLM:
    def __init__(self, region: str, concurrency: int = 256) -> None:
        self.client = AsyncAnthropicBedrock(aws_region=region, max_retries=0, timeout=900.0)
        self._gate = asyncio.Semaphore(concurrency)

    async def _create(self, patience_s: float, **kw: Any) -> tuple[Any, int]:
        """One request, retried through throttling and transient failures for up to `patience_s`."""
        t0 = time.monotonic()
        delay = 2.0
        while True:
            try:
                async with self._gate:
                    t = time.monotonic()
                    msg = await self.client.messages.create(**kw)
                    return msg, int((time.monotonic() - t) * 1000)
            except RETRYABLE as e:
                status = getattr(e, "status_code", None)
                if time.monotonic() - t0 + delay > patience_s:
                    raise
                log.warning("model call %s failed (%s %s); retrying in %.0f s", kw.get("model"), type(e).__name__, status, delay)
            except anthropic.APIStatusError as e:
                if e.status_code not in (408, 409, 429, 500, 502, 503, 504, 529) or time.monotonic() - t0 + delay > patience_s:
                    raise
                log.warning("model call %s failed (HTTP %s); retrying in %.0f s", kw.get("model"), e.status_code, delay)
            await asyncio.sleep(delay + random.uniform(0, delay / 2))
            delay = min(delay * 1.8, 60.0)

    async def json(self, *, model: str, system: str, user: str, schema: dict[str, Any], max_tokens: int = 2000,
                   reasoning_tokens: int = 4000, patience_s: float = 60.0, cache_system: bool = True,
                   effort: str | None = None) -> tuple[dict[str, Any], LLMResult]:
        """A structured answer (monitors, observer, judge, spec review). `max_tokens` is the room for the answer itself.
        A model may reason before it answers, and what it spends on that counts against the same limit, so
        `reasoning_tokens` is allowed for on top: without it a model that thinks for long enough never gets a word of
        its answer out. `effort` (low / medium / high) is how hard it is asked to think; left out, the model's default."""
        sys_blocks: Any = [{"type": "text", "text": system, **({"cache_control": {"type": "ephemeral"}} if cache_system else {})}]
        limit = max_tokens + reasoning_tokens
        msg, ms = await self._create(
            patience_s, model=model, max_tokens=limit, system=sys_blocks,
            messages=[{"role": "user", "content": user}],
            output_config={"format": {"type": "json_schema", "schema": schema}, **({"effort": effort} if effort else {})})
        content = [b.model_dump(exclude_none=True) for b in msg.content]
        usage = _usage(msg.usage)
        res = LLMResult(content, usage, msg.stop_reason, ms, cost_usd(model, usage), model)
        if msg.stop_reason == "max_tokens":
            raise AnswerCutOff(f"{model} reached its limit of {limit:,} output tokens (reasoning included) before "
                               f"finishing its answer; {len(res.text()):,} characters of the answer were written", res)
        return json.loads(res.text()), res
