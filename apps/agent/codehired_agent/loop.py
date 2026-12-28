"""The agent loop: the model reads the request, picks tools, reads their results, and repeats until
it answers.

    messages + tool schemas -> model -> tool calls? run them all (concurrently), append the
    results, call the model again : final answer

A step is one model call plus the tool calls it asked for. The guards:
- at most `max_steps` steps; tool calls asked for on the last step are not run (the model would
  never read their results, and a write request would reach the user unannounced);
- a token budget, checked before each model call: the call that crosses it finishes, no later one
  starts;
- tool errors, unknown tools, invalid arguments and timeouts go back to the model as tool results,
  never as exceptions, so it can correct itself;
- tool results are cut to `MAX_TOOL_RESULT_CHARS`: context is the agent's memory and its cost;
- the answer's fit scores are checked against the request's score_fit results, and the ones no
  result backs are corrected (fit_scores.py, #259).

The tools are reached through an MCP client session (the same tool list outside clients see), and
every step is recorded in a `Trajectory`.
"""

import asyncio
import math
import time
import uuid
from collections.abc import Callable
from contextlib import aclosing
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Protocol, cast

from mcp.types import CallToolResult, ListToolsResult, TextContent
from pydantic import ValidationError

from codehired_agent.fit_scores import ToolFacts, repair, unverified_scores
from codehired_agent.mcp_server import TOOLS_VERSION
from codehired_agent.prompts import SYSTEM_PROMPT_VERSION, system_prompt
from codehired_agent.providers.base import (
    ChatProvider,
    ChatResponse,
    Message,
    ProviderError,
    ProviderRateLimited,
    ProviderTooLarge,
    StreamingChatProvider,
    ToolCall,
    ToolSpec,
)
from codehired_agent.providers.retry import wait_listener
from codehired_agent.tools.applications import PendingActionInfo
from codehired_agent.trajectory import (
    ModelCallRecord,
    StepRecord,
    StopReason,
    ToolCallRecord,
    Trajectory,
)

DEFAULT_MAX_STEPS = 8
DEFAULT_TOKEN_BUDGET = 60_000
TOOL_TIMEOUT_SECONDS = 30.0
MAX_TOOL_RESULT_CHARS = 12_000

STEP_LIMIT_MESSAGE = (
    "I stopped after {steps} steps without reaching an answer. Try a narrower request, for "
    "example one technology or one job at a time."
)
TOKEN_BUDGET_MESSAGE = (
    "I stopped because this request used up its budget of {budget} tokens before I reached an "
    "answer. Try a narrower request."
)
PROVIDER_ERROR_MESSAGE = "I could not reach the language model: {error}"
# The provider's 429 that the waits didn't cure (providers/retry.py): per minute, or per day
MODEL_BUSY_MESSAGE = "The model is busy; try again in a minute."
# Groq's free plan counts requests (100) and tokens over a rolling 24 hours (#261): they free up a
# little at a time, not at midnight. Its 429's `retry-after` is when the next request or the next
# few tokens free up (864 s, or a few seconds), while a chat needs about three requests and 10,000
# tokens: about an hour of refill. So the wait said is an hour, or the 429's when that is longer.
DAILY_LIMIT_WAIT_SECONDS = 3600
MODEL_DAILY_LIMIT_MESSAGE = (
    "The free model's limit for the last 24 hours is used up. It frees up gradually: try again "
    "in {wait}."
)


def model_daily_limit_message(retry_after: float | None = None) -> str:
    """What the user reads when the provider's 24-hour limit is spent, with the 429's
    `retry-after` when it asks for more than an hour."""
    hours = math.ceil(max(retry_after or 0, DAILY_LIMIT_WAIT_SECONDS) / 3600)
    return MODEL_DAILY_LIMIT_MESSAGE.format(
        wait="about an hour" if hours == 1 else f"about {hours} hours"
    )


EMPTY_ANSWER_MESSAGE = "I have no answer to that. Could you rephrase the request?"


class ToolSession(Protocol):
    """What the loop needs from an MCP client session (`mcp.Client` fits)."""

    async def list_tools(self) -> ListToolsResult: ...

    async def call_tool(
        self, name: str, arguments: dict[str, Any] | None = None
    ) -> CallToolResult: ...


@dataclass(frozen=True)
class Guards:
    max_steps: int = DEFAULT_MAX_STEPS
    token_budget: int = DEFAULT_TOKEN_BUDGET
    tool_timeout_seconds: float = TOOL_TIMEOUT_SECONDS


@dataclass
class AgentResult:
    answer: str
    stop_reason: StopReason
    trajectory: Trajectory
    # Writes waiting for the user's confirmation (save_application)
    pending_actions: list[PendingActionInfo] = field(default_factory=lambda: [])


# What a streamed run tells its caller as it goes (#235): the chat shows a status line while a
# tool runs, and the answer's text as the model writes it


@dataclass(frozen=True)
class TextDelta:
    """A piece of the model's text."""

    text: str


@dataclass(frozen=True)
class TextReset:
    """The text streamed so far was a preamble to tool calls, not the answer: drop it."""


@dataclass(frozen=True)
class ToolStarted:
    id: str
    name: str
    arguments: dict[str, Any] | str


@dataclass(frozen=True)
class ToolFinished:
    id: str
    name: str
    ok: bool


@dataclass(frozen=True)
class ModelWaiting:
    """The model's per-minute limit ran out: the next call waits this many seconds first
    (providers/retry.py)."""

    seconds: float


@dataclass(frozen=True)
class StepFinished:
    """A model call finished, with these tokens: what a stopped run has used so far."""

    input_tokens: int
    output_tokens: int


AgentEvent = TextDelta | TextReset | ToolStarted | ToolFinished | ModelWaiting | StepFinished
OnEvent = Callable[[AgentEvent], None]


@dataclass(frozen=True)
class _ToolOutcome:
    text: str
    record: ToolCallRecord
    pending_action: PendingActionInfo | None = None
    structured: dict[str, Any] | None = None


async def list_tool_specs(session: ToolSession) -> list[ToolSpec]:
    return [
        ToolSpec(name=t.name, description=t.description or "", parameters=t.input_schema)
        for t in (await session.list_tools()).tools
    ]


async def run_agent(
    provider: ChatProvider,
    session: ToolSession,
    user_message: str,
    history: list[Message] | None = None,
    guards: Guards = Guards(),
    on_event: OnEvent | None = None,
) -> AgentResult:
    """With `on_event`, each model call is streamed (where the provider can) and the run's
    progress is reported as it happens (#235); the result is the same either way."""
    history = history or []
    started = time.perf_counter()
    trajectory = Trajectory(
        id=uuid.uuid4().hex,
        started_at=datetime.now(UTC).isoformat(timespec="seconds"),
        model=provider.model,
        tools_version=TOOLS_VERSION,
        prompt_version=SYSTEM_PROMPT_VERSION,
        user_message=user_message,
        history_messages=len(history),
    )
    tools = await list_tool_specs(session)
    messages = [
        Message(role="system", content=system_prompt()),
        *history,
        Message(role="user", content=user_message),
    ]
    pending: list[PendingActionInfo] = []
    facts = ToolFacts()

    def finish(stop_reason: StopReason, answer: str) -> AgentResult:
        trajectory.stop_reason = stop_reason
        trajectory.answer = answer
        trajectory.latency_ms = _ms_since(started)
        trajectory.pending_action_ids = [p.id for p in pending]
        return AgentResult(answer, stop_reason, trajectory, pending)

    for index in range(1, guards.max_steps + 1):
        if trajectory.input_tokens + trajectory.output_tokens >= guards.token_budget:
            return finish("token_budget", TOKEN_BUDGET_MESSAGE.format(budget=guards.token_budget))

        call_started = time.perf_counter()
        listening = (
            wait_listener.set(lambda seconds: on_event(ModelWaiting(seconds)))
            if on_event is not None
            else None
        )
        try:
            if on_event is not None and hasattr(provider, "stream"):
                streaming = cast(StreamingChatProvider, provider)
                response = await _streamed(streaming, messages, tools, on_event)
            else:
                response = await provider.complete(messages, tools)
        except ProviderRateLimited as exc:
            trajectory.error = str(exc)
            return finish(
                "provider_error",
                model_daily_limit_message(exc.retry_after) if exc.daily else MODEL_BUSY_MESSAGE,
            )
        except ProviderTooLarge as exc:
            # It was reached: the chat is too long for it (#329)
            trajectory.error = str(exc)
            return finish("provider_error", str(exc))
        except ProviderError as exc:
            trajectory.error = str(exc)
            return finish("provider_error", PROVIDER_ERROR_MESSAGE.format(error=exc))
        finally:
            if listening is not None:
                wait_listener.reset(listening)
        trajectory.input_tokens += response.usage.input_tokens
        trajectory.output_tokens += response.usage.output_tokens
        step = StepRecord(
            index=index,
            model=ModelCallRecord(
                latency_ms=_ms_since(call_started),
                input_tokens=response.usage.input_tokens,
                output_tokens=response.usage.output_tokens,
                text=response.text,
                tool_calls=[c.name for c in response.tool_calls],
            ),
        )
        trajectory.steps.append(step)
        if on_event is not None:
            on_event(StepFinished(response.usage.input_tokens, response.usage.output_tokens))

        if not response.tool_calls:
            answer = response.text.strip()
            earlier = [m.content for m in history if m.role == "assistant"]
            found = unverified_scores(answer, facts, earlier)
            trajectory.unverified_scores = [problem for _, problem in found]
            return finish("answer", repair(answer, found) or EMPTY_ANSWER_MESSAGE)

        if index == guards.max_steps:
            step.tools = [_skipped(c) for c in response.tool_calls]
            break

        messages.append(
            Message(role="assistant", content=response.text, tool_calls=response.tool_calls)
        )
        # Every call the model asked for, concurrently; results go back in the order it asked
        outcomes = await asyncio.gather(
            *(
                _run_tool(session, c, guards.tool_timeout_seconds, on_event)
                for c in response.tool_calls
            )
        )
        for call, outcome in zip(response.tool_calls, outcomes, strict=True):
            step.tools.append(outcome.record)
            if outcome.pending_action is not None:
                pending.append(outcome.pending_action)
            if outcome.record.ok:
                facts.add(call.name, outcome.structured or outcome.text)
                if call.name == "score_fit":
                    outcome.record.scores = _scores(outcome.structured or outcome.text)
            messages.append(
                Message(role="tool", content=outcome.text, tool_call_id=call.id, name=call.name)
            )

    return finish("step_limit", STEP_LIMIT_MESSAGE.format(steps=guards.max_steps))


async def _streamed(
    provider: StreamingChatProvider,
    messages: list[Message],
    tools: list[ToolSpec],
    on_event: OnEvent,
) -> ChatResponse:
    """One model call, streamed: its text goes to `on_event` as it comes. Text before tool calls
    is not the answer (the non-streamed chat never shows it), so a `TextReset` takes it back."""
    response: ChatResponse | None = None
    sent_text = False
    async with aclosing(provider.stream(messages, tools)) as items:
        async for item in items:
            if isinstance(item, ChatResponse):
                response = item
            elif item:
                sent_text = True
                on_event(TextDelta(item))
    if response is None:
        raise ProviderError("The model's answer was cut off.")
    if response.tool_calls and sent_text:
        on_event(TextReset())
    return response


async def _run_tool(
    session: ToolSession, call: ToolCall, limit_seconds: float, on_event: OnEvent | None = None
) -> _ToolOutcome:
    if on_event is None:
        return await _run_tool_quietly(session, call, limit_seconds)
    on_event(
        ToolStarted(
            call.id, call.name, call.arguments if call.arguments is not None else call.raw_arguments
        )
    )
    outcome = await _run_tool_quietly(session, call, limit_seconds)
    on_event(ToolFinished(call.id, call.name, outcome.record.ok))
    return outcome


async def _run_tool_quietly(
    session: ToolSession, call: ToolCall, limit_seconds: float
) -> _ToolOutcome:
    started = time.perf_counter()

    def outcome(text: str, ok: bool, error: str | None = None) -> _ToolOutcome:
        record = ToolCallRecord(
            id=call.id,
            name=call.name,
            arguments=call.arguments if call.arguments is not None else call.raw_arguments,
            ok=ok,
            result_chars=len(text),
            latency_ms=_ms_since(started),
            error=error,
        )
        return _ToolOutcome(text, record)

    if call.arguments is None:
        error = "The arguments were not a JSON object. Call the tool again with valid JSON."
        return outcome(f"Error: {error}", ok=False, error=error)
    try:
        async with asyncio.timeout(limit_seconds):
            result = await session.call_tool(call.name, call.arguments)
    except TimeoutError:
        error = f"The tool {call.name} took longer than {limit_seconds:g} seconds."
        return outcome(f"Error: {error}", ok=False, error=error)
    except Exception as exc:  # A protocol error must reach the model, not end the request
        error = f"The tool {call.name} failed: {exc}"
        return outcome(f"Error: {error}", ok=False, error=error)

    text = _result_text(result)
    if result.is_error:
        return outcome(text, ok=False, error=text[:500])
    done = outcome(text, ok=True)
    return _ToolOutcome(
        done.text, done.record, _pending_action(call.name, result), result.structured_content
    )


def _scores(result: dict[str, Any] | str) -> dict[str, int | None]:
    facts = ToolFacts()
    facts.add("score_fit", result)
    return facts.scores


def _result_text(result: CallToolResult) -> str:
    text = "\n".join(c.text for c in result.content if isinstance(c, TextContent))
    if len(text) > MAX_TOOL_RESULT_CHARS:
        text = text[:MAX_TOOL_RESULT_CHARS] + "\n[Result cut short: it was too long.]"
    return text


def _pending_action(tool: str, result: CallToolResult) -> PendingActionInfo | None:
    if tool != "save_application" or not result.structured_content:
        return None
    try:
        return PendingActionInfo.model_validate(result.structured_content.get("pending_action"))
    except ValidationError:
        return None


def _skipped(call: ToolCall) -> ToolCallRecord:
    return ToolCallRecord(
        id=call.id,
        name=call.name,
        arguments=call.arguments if call.arguments is not None else call.raw_arguments,
        ok=False,
        result_chars=0,
        latency_ms=0,
        skipped=True,
    )


def _ms_since(start: float) -> int:
    return round((time.perf_counter() - start) * 1000)
