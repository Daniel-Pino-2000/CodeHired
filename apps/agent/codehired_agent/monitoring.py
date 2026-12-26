"""One anonymous row per model call, in production (#232).

Every model call the agent makes goes through one `MonitoredProvider`, which wraps the provider
(and its 429 waits, providers/retry.py) and writes a row to `agent_model_calls`
(`apps/api/src/db/migrations/026_agent_model_calls.sql`): when, which feature, which step (the
structured answer it asked for, or `tools` for a chat step), the prompt version, the model, the
tokens, the latency, the outcome and the per-minute 429s waited out. Requests the pause switch
refuses (pause.py) get a `paused` row with no tokens, and tailoring and strengthening add to their
last call how many lines the code checks and the verifier removed. The admin page reads the rows
(`GET /api/admin/ai` in the API, `/admin/ai` in the web app).

What a row never holds: prompt or response text, resume content or a user id. The row is built
only from the names below, numbers and the model's name; nothing a user or the model wrote
reaches it, and tests/test_monitoring.py checks that.

The feature comes from the request's path (`FeatureTagMiddleware`), or from `monitored()` around
a run with no request (digest_reader.py). Writing the row is best effort: a database that fails or
is slow loses the row and is logged, but never fails or holds up the user's request.
"""

import asyncio
import logging
import time
from collections.abc import AsyncGenerator, Callable, Generator, Iterable
from contextlib import contextmanager, suppress
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Protocol

import anyio
from starlette.types import ASGIApp, Receive, Scope, Send

from codehired_agent.db import Database, Row, Value
from codehired_agent.prompts import (
    FIT_CHECK_PROMPT_VERSION,
    RESUME_PARSE_PROMPT_VERSION,
    STRENGTHEN_PROMPT_VERSION,
    SYSTEM_PROMPT_VERSION,
    TAILOR_PROMPT_VERSION,
)
from codehired_agent.providers.base import (
    ChatResponse,
    JsonSchema,
    Message,
    ProviderRateLimited,
    StreamingChatProvider,
    StreamItem,
    ToolSpec,
    Usage,
)
from codehired_agent.providers.retry import retry_waits

logger = logging.getLogger(__name__)

# The agent's routes that call the model: the feature each records, and its prompt version
ROUTE_FEATURES: dict[str, tuple[str, str]] = {
    "/agent/chat": ("chat", SYSTEM_PROMPT_VERSION),
    "/agent/chat/stream": ("chat", SYSTEM_PROMPT_VERSION),
    "/agent/fit-check": ("fit-check", FIT_CHECK_PROMPT_VERSION),
    # Its one model call is the fit check's reading of the posting
    "/agent/tailor/questions": ("tailor-questions", FIT_CHECK_PROMPT_VERSION),
    "/agent/tailor": ("tailor", TAILOR_PROMPT_VERSION),
    "/agent/strengthen": ("strengthen", STRENGTHEN_PROMPT_VERSION),
    "/agent/resume/parse": ("resume-parse", RESUME_PARSE_PROMPT_VERSION),
}
DIGEST_READ = ("digest-read", FIT_CHECK_PROMPT_VERSION)
# A call outside any of those (none today): still counted, under its own name
UNTAGGED = ("other", "-")

# How long rows are kept, and at most how many (pruned by digest-read, in the Ingest workflow)
KEEP_DAYS = 90
MAX_ROWS = 100_000
# A row write that takes longer is given up: the user's answer comes first
WRITE_TIMEOUT_SECONDS = 3.0

OK = "ok"
RATE_LIMITED = "rate-limited"
DAILY_LIMIT = "daily-limit"
ERROR = "error"
PAUSED = "paused"
# The step of a streamed call the user stopped (#235): its outcome is `ok` (the model did nothing
# wrong) and its tokens are estimates, since the usage comes only in a stream's last chunk
STOPPED_STEP = "stopped"


@dataclass
class CallContext:
    """The feature the calls of one request (or run) belong to, and the rows written so far."""

    feature: str
    prompt_version: str
    row_ids: list[int] = field(default_factory=lambda: [])


_context: ContextVar[CallContext | None] = ContextVar("model_call_context", default=None)


@contextmanager
def monitored(feature: str, prompt_version: str) -> Generator[CallContext]:
    """Records the model calls made inside under this feature."""
    context = CallContext(feature, prompt_version)
    token = _context.set(context)
    try:
        yield context
    finally:
        _context.reset(token)


class FeatureTagMiddleware:
    """Tags each request to a route that calls the model with its feature (`ROUTE_FEATURES`)."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        tag = None
        if scope["type"] == "http":
            path: str = scope["path"]
            tag = ROUTE_FEATURES.get(path.rstrip("/") or path)
        if tag is None:
            await self.app(scope, receive, send)
            return
        with monitored(*tag):
            await self.app(scope, receive, send)


class _Removal(Protocol):
    @property
    def by(self) -> str: ...


class CallRecorder:
    """Writes the call rows. Never raises: a row that can't be written is logged and lost."""

    def __init__(
        self,
        db: Database,
        clock: Callable[[], float] = time.time,
        timeout: float = WRITE_TIMEOUT_SECONDS,
    ) -> None:
        self._db = db
        self._clock = clock
        self._timeout = timeout

    def now(self) -> float:
        return self._clock()

    async def record(
        self,
        *,
        at: float,
        step: str,
        model: str,
        outcome: str,
        input_tokens: int = 0,
        output_tokens: int = 0,
        latency_ms: int = 0,
        retries: int = 0,
    ) -> None:
        context = _context.get()
        feature, prompt_version = (
            (context.feature, context.prompt_version) if context is not None else UNTAGGED
        )
        found = await self._run(
            "INSERT INTO agent_model_calls (at, feature, step, prompt_version, model,"
            " input_tokens, output_tokens, latency_ms, outcome, retries)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
            (
                at,
                feature,
                step[:32],
                prompt_version[:16],
                model[:100],
                input_tokens,
                output_tokens,
                latency_ms,
                outcome,
                retries,
            ),
        )
        if context is not None and found:
            context.row_ids.append(int(found[0][0] or 0))

    async def record_paused(self, model: str) -> None:
        """A request the pause switch refused before any model call."""
        if _context.get() is None:
            return
        await self.record(at=self.now(), step="none", model=model, outcome=PAUSED)

    async def note_removals(self, removed: Iterable[_Removal]) -> None:
        """How many lines of a tailored or strengthened document the code checks and the
        verifier removed, on the request's last call row."""
        context = _context.get()
        if context is None or not context.row_ids:
            return
        by = [item.by for item in removed]
        await self._run(
            "UPDATE agent_model_calls SET claims_removed = ?, verifier_removed = ? WHERE id = ?",
            (by.count("code"), by.count("verifier"), context.row_ids[-1]),
        )

    async def prune(self, keep_days: int = KEEP_DAYS, max_rows: int = MAX_ROWS) -> None:
        """Rows older than `keep_days`, and the oldest past `max_rows`, go."""
        oldest = self.now() - keep_days * 86_400
        await self._run("DELETE FROM agent_model_calls WHERE at < ?", (oldest,))
        await self._run(
            "DELETE FROM agent_model_calls WHERE id <= (SELECT id FROM agent_model_calls"
            " ORDER BY id DESC LIMIT 1 OFFSET ?)",
            (max_rows,),
        )

    async def _run(self, sql: str, args: tuple[Value, ...]) -> list[Row]:
        try:
            result = await asyncio.wait_for(self._db.execute(sql, args), self._timeout)
        except Exception as exc:  # noqa: BLE001 - monitoring never fails the request
            # The exception's type only: its message could quote the statement's values
            logger.warning("Model call monitoring: couldn't write the row (%s)", type(exc).__name__)
            return []
        return list(result.rows)


class _RequestScoped(StreamingChatProvider, Protocol):
    def for_request(self) -> "_RequestScoped": ...


class MonitoredProvider:
    """Records each `complete` call of the provider it wraps, then answers or raises as it did."""

    def __init__(
        self,
        provider: _RequestScoped,
        recorder: CallRecorder,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._provider = provider
        self._recorder = recorder
        self._clock = clock

    @property
    def model(self) -> str:
        return self._provider.model

    def for_request(self) -> "MonitoredProvider":
        return MonitoredProvider(self._provider.for_request(), self._recorder, self._clock)

    async def complete(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        *,
        response_schema: JsonSchema | None = None,
    ) -> ChatResponse:
        step = response_schema.name if response_schema is not None else "tools"
        at = self._recorder.now()
        started = self._clock()
        waits: list[float] = []
        token = retry_waits.set(waits)

        async def record(outcome: str, response: ChatResponse | None = None) -> None:
            usage = response.usage if response is not None else None
            await self._recorder.record(
                at=at,
                step=step,
                model=self.model,
                outcome=outcome,
                input_tokens=usage.input_tokens if usage else 0,
                output_tokens=usage.output_tokens if usage else 0,
                latency_ms=round((self._clock() - started) * 1000),
                retries=len(waits),
            )

        try:
            response = await self._provider.complete(
                messages, tools, response_schema=response_schema
            )
        except ProviderRateLimited as exc:
            await record(DAILY_LIMIT if exc.daily else RATE_LIMITED)
            raise
        except Exception:
            await record(ERROR)
            raise
        finally:
            retry_waits.reset(token)
        # A structured answer the server refused, or cut off at the completion limit, is a failure
        # even though the caller may read it or ask again (#316)
        failed = response_schema is not None and (response.refused or response.cut_off)
        await record(ERROR if failed else OK, response)
        return response

    async def stream(
        self, messages: list[Message], tools: list[ToolSpec]
    ) -> AsyncGenerator[StreamItem]:
        """`complete`'s row for a streamed chat step (#235): one row when the stream ends, with
        the usage of its last item. A stream the user stopped (its task cancelled) is recorded as
        step `stopped`, with the tokens estimated: about 4 characters a token in, a text piece a
        token out."""
        at = self._recorder.now()
        started = self._clock()
        waits: list[float] = []
        token = retry_waits.set(waits)
        pieces = 0
        recorded = False

        async def record(outcome: str, step: str = "tools", usage: Usage | None = None) -> None:
            await self._recorder.record(
                at=at,
                step=step,
                model=self.model,
                outcome=outcome,
                input_tokens=usage.input_tokens if usage else 0,
                output_tokens=usage.output_tokens if usage else 0,
                latency_ms=round((self._clock() - started) * 1000),
                retries=len(waits),
            )

        try:
            async for item in self._provider.stream(messages, tools):
                if isinstance(item, ChatResponse):
                    recorded = True
                    await record(OK, usage=item.usage)
                else:
                    pieces += 1
                yield item
        except ProviderRateLimited as exc:
            await record(DAILY_LIMIT if exc.daily else RATE_LIMITED)
            raise
        except (asyncio.CancelledError, GeneratorExit):
            if recorded:
                raise
            estimate = Usage(sum(len(m.content) for m in messages) // 4, pieces)
            # The cancelled task must still write its row
            with anyio.CancelScope(shield=True):
                await record(OK, STOPPED_STEP, estimate)
            raise
        except Exception:
            if not recorded:
                await record(ERROR)
            raise
        finally:
            # A generator closed late may run this in another context, where the token is unknown
            with suppress(ValueError):
                retry_waits.reset(token)
