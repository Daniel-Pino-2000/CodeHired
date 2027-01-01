"""Waiting out the provider's per-minute 429, for the agent service (#127, #173).

Groq's free plan allows about 8,000 tokens a minute, and one chat passes that in three or four
model calls: each carries about 2,700 tokens of instructions and tool schemas plus the tool
results so far. Its 429 then says in `retry-after` how many seconds to wait. Those waits are
honoured, as many times as needed, until they add up to `max_total_wait_seconds` for one request,
or would end later than `deadline_seconds` after its first call: the Vercel function stops at 120
seconds (`maxDuration` in vercel.json), and the chat still has to answer. A daily-limit 429, a 429
with no `retry-after`, or one that would pass those limits goes up as `ProviderRateLimited`, which
the service turns into a clear message. The evaluation runner has its own, patient retry
(evals/runner.py).
"""

import asyncio
import time
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextvars import ContextVar

from codehired_agent.providers.base import (
    ChatProvider,
    ChatResponse,
    JsonSchema,
    Message,
    ProviderRateLimited,
    StreamItem,
    ToolSpec,
)

# The waits of the call in progress, for the call record (monitoring.py): whoever wants the count
# sets a fresh list, and each wait appends to it
retry_waits: ContextVar[list[float] | None] = ContextVar("retry_waits", default=None)
# Told of each wait, in seconds, before it starts: the streamed chat shows it (#235), since a wait
# of half a minute with nothing on screen looks like a hang
wait_listener: ContextVar[Callable[[float], None] | None] = ContextVar(
    "wait_listener", default=None
)

# The longest one wait may be, for a call that isn't worth more: the letter's second try (#407) goes
# up as rate limited right away instead of sleeping through the time it has
longest_wait: ContextVar[float | None] = ContextVar("longest_wait", default=None)

DEFAULT_MAX_TOTAL_WAIT_SECONDS = 60.0
# From the request's first model call; leaves the last call and the answer time before 120 s
DEFAULT_DEADLINE_SECONDS = 90.0


class _WaitBudget:
    """The waits one request has made, and when its first model call started."""

    def __init__(self) -> None:
        self.waited = 0.0
        self.started: float | None = None


class RetryOnRateLimit:
    """Retries a per-minute 429 after its `retry-after`. Calls through one wrapper share one wait
    budget: `for_request()` gives a wrapper with a fresh budget for a request that makes several
    model calls (a chat). Without it each `complete` call has a budget of its own."""

    def __init__(
        self,
        provider: ChatProvider,
        max_total_wait_seconds: float = DEFAULT_MAX_TOTAL_WAIT_SECONDS,
        deadline_seconds: float = DEFAULT_DEADLINE_SECONDS,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        clock: Callable[[], float] = time.monotonic,
        _budget: _WaitBudget | None = None,
    ) -> None:
        self._provider = provider
        self._max_total_wait = max_total_wait_seconds
        self._deadline = deadline_seconds
        self._sleep = sleep
        self._clock = clock
        self._budget = _budget

    @property
    def model(self) -> str:
        return self._provider.model

    def for_request(self) -> "RetryOnRateLimit":
        return RetryOnRateLimit(
            self._provider,
            self._max_total_wait,
            self._deadline,
            self._sleep,
            self._clock,
            _WaitBudget(),
        )

    async def stream(
        self, messages: list[Message], tools: list[ToolSpec]
    ) -> AsyncGenerator[StreamItem]:
        """`complete`'s waits for a streamed call (#235). A 429 comes before the first item, so
        the call starts again from nothing; once items have been yielded no retry is made. A
        provider that can't stream is asked with `complete`, and its answer yielded whole."""
        stream = getattr(self._provider, "stream", None)
        if stream is None:
            yield await self.complete(messages, tools)
            return
        budget = self._budget or _WaitBudget()
        if budget.started is None:
            budget.started = self._clock()
        while True:
            started = False
            try:
                async for item in stream(messages, tools):
                    started = True
                    yield item
                return
            except ProviderRateLimited as exc:
                if started:
                    raise
                await self._wait_or_raise(exc, budget)

    async def _wait_or_raise(self, exc: ProviderRateLimited, budget: _WaitBudget) -> None:
        wait = exc.retry_after
        if exc.daily or wait is None:
            raise exc
        assert budget.started is not None
        ends_at = self._clock() - budget.started + wait
        if budget.waited + wait > self._max_total_wait or ends_at > self._deadline:
            raise exc
        longest = longest_wait.get()
        if longest is not None and wait > longest:
            raise exc
        listener = wait_listener.get()
        if listener is not None:
            listener(wait)
        await self._sleep(wait)
        budget.waited += wait
        waits = retry_waits.get()
        if waits is not None:
            waits.append(wait)

    async def complete(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        *,
        response_schema: JsonSchema | None = None,
    ) -> ChatResponse:
        budget = self._budget or _WaitBudget()
        if budget.started is None:
            budget.started = self._clock()
        while True:
            try:
                return await self._provider.complete(
                    messages, tools, response_schema=response_schema
                )
            except ProviderRateLimited as exc:
                await self._wait_or_raise(exc, budget)
