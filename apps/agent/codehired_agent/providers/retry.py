"""One short retry after the provider's 429, for the agent service (#127).

Groq's free plan allows about 8,000 tokens a minute, and one chat can pass that: its 429 then says
in `retry-after` how many seconds to wait. A wait up to `max_wait_seconds` is honoured once; a
longer one (a daily limit) or a second 429 goes up as `ProviderRateLimited`, which the service
turns into a clear message. The evaluation runner has its own, patient retry (evals/runner.py).
"""

import asyncio
from collections.abc import Awaitable, Callable

from codehired_agent.providers.base import (
    ChatProvider,
    ChatResponse,
    JsonSchema,
    Message,
    ProviderRateLimited,
    ToolSpec,
)

DEFAULT_MAX_WAIT_SECONDS = 20.0


class RetryOnceOnRateLimit:
    def __init__(
        self,
        provider: ChatProvider,
        max_wait_seconds: float = DEFAULT_MAX_WAIT_SECONDS,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._provider = provider
        self._max_wait = max_wait_seconds
        self._sleep = sleep

    @property
    def model(self) -> str:
        return self._provider.model

    async def complete(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        *,
        response_schema: JsonSchema | None = None,
    ) -> ChatResponse:
        try:
            return await self._provider.complete(messages, tools, response_schema=response_schema)
        except ProviderRateLimited as exc:
            if exc.retry_after is None or exc.retry_after > self._max_wait:
                raise
            await self._sleep(exc.retry_after)
        return await self._provider.complete(messages, tools, response_schema=response_schema)
