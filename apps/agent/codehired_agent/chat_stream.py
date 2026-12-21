"""The streamed chat's wire format (#235): `POST /agent/chat/stream` sends server-sent events.

Each event is one `event:` line and one `data:` line of JSON, then a blank line:

    start        {"chats_left_today": 4}       the checks passed; the run begins
    tool         {"id", "name", "arguments"}   a tool call started ("Searching jobs…")
    tool_result  {"id", "name", "ok"}          that tool call finished
    wait         {"seconds": 34}               waiting out the model's per-minute limit
    text         {"text": "One remote"}        a piece of the answer, as the model writes it
    text_reset   {}                            the text so far led up to tool calls: drop it
    done         {...}                         the whole reply, as `POST /agent/chat` gives it
    error        {"detail": "..."}             the run failed; nothing more follows

`done.answer` is the answer to keep: it is the streamed text, trimmed, or the message for a run that
stopped early (the step limit, the token budget, a model that failed midway), which the text events
never carry. A comment line (`: keepalive`) goes out when nothing else has for `KEEPALIVE_SECONDS`,
so proxies don't close a stream while a tool runs.

The run goes on in its own task and sends its events through a queue. When the client goes away
(the stop button), the stream is closed: the task is cancelled, which cancels the model call
(recorded as `stopped`, monitoring.py), and the tokens of the finished model calls still count
against the day's budget.
"""

import asyncio
import json
import logging
import math
import time
from collections.abc import AsyncGenerator, Awaitable, Callable
from typing import Any

import anyio
from pydantic import BaseModel

from codehired_agent.loop import (
    AgentEvent,
    ModelWaiting,
    OnEvent,
    StepFinished,
    TextDelta,
    TextReset,
    ToolFinished,
    ToolStarted,
)

logger = logging.getLogger(__name__)

STREAM_HEADERS = {
    # Nothing between here and the browser may hold the events back or rewrite them
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
}
KEEPALIVE_SECONDS = 15.0
# How often the stream asks whether the client is still there, when the server can't tell it
DISCONNECT_CHECK_SECONDS = 1.0
# How long a stopped run gets to write its rows
STOP_GRACE_SECONDS = 5.0
STREAM_ERROR_MESSAGE = "Something went wrong while answering. Try again."


class _End:
    """The run's task finished (with a reply or an exception)."""


def sse(event: str, data: Any) -> str:
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n"


def event_frame(event: AgentEvent) -> str | None:
    match event:
        case TextDelta(text=text):
            return sse("text", {"text": text})
        case TextReset():
            return sse("text_reset", {})
        case ToolStarted(id=call_id, name=name, arguments=arguments):
            return sse("tool", {"id": call_id, "name": name, "arguments": arguments})
        case ToolFinished(id=call_id, name=name, ok=ok):
            return sse("tool_result", {"id": call_id, "name": name, "ok": ok})
        case ModelWaiting(seconds=seconds):
            return sse("wait", {"seconds": math.ceil(seconds)})
        case StepFinished():
            return None


async def chat_events(
    run: Callable[[OnEvent], Awaitable[BaseModel]],
    chats_left: int | None,
    stopped: Callable[[int], Awaitable[None]],
    is_disconnected: Callable[[], Awaitable[bool]] | None = None,
    keepalive_seconds: float = KEEPALIVE_SECONDS,
) -> AsyncGenerator[str]:
    """The events of one chat. `run` runs the agent with the event callback and gives the reply;
    `stopped` gets the tokens a run used before the client went away.

    Starlette closes the stream when the client goes away, under servers of ASGI spec 2.3
    (uvicorn's); under 2.4 it learns only when a send fails, and some servers drop sends to a gone
    client silently. `is_disconnected` (the request's) is asked about once a second as well."""
    queue: asyncio.Queue[AgentEvent | _End] = asyncio.Queue()
    used = 0

    def on_event(event: AgentEvent) -> None:
        nonlocal used
        if isinstance(event, StepFinished):
            used += event.input_tokens + event.output_tokens
        queue.put_nowait(event)

    async def runner() -> BaseModel:
        try:
            return await run(on_event)
        finally:
            queue.put_nowait(_End())

    task = asyncio.create_task(runner())
    checked = time.monotonic()
    try:
        yield sse("start", {"chats_left_today": chats_left})
        while True:
            if (
                is_disconnected is not None
                and time.monotonic() - checked >= DISCONNECT_CHECK_SECONDS
            ):
                checked = time.monotonic()
                if await is_disconnected():
                    return
            try:
                item = await asyncio.wait_for(queue.get(), keepalive_seconds)
            except TimeoutError:
                yield ": keepalive\n\n"
                continue
            if isinstance(item, _End):
                break
            frame = event_frame(item)
            if frame is not None:
                yield frame
        try:
            reply = task.result()
        except Exception:
            logger.exception("The streamed chat failed")
            yield sse("error", {"detail": STREAM_ERROR_MESSAGE})
            return
        yield sse("done", reply.model_dump(mode="json"))
    finally:
        if not task.done():
            task.cancel()
            # The response's own task may be cancelled too: the rows must still be written
            with anyio.CancelScope(shield=True):
                await asyncio.wait({task}, timeout=STOP_GRACE_SECONDS)
                await stopped(used)
        elif not task.cancelled():
            # Marks a failure as seen: it was logged above, unless the client had gone by then
            task.exception()
