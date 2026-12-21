"""The streamed chat (#235): the event format of POST /agent/chat/stream, the loop's events, the
checks that refuse before a stream opens, a model that fails midway, the stop (a client that goes
away) and the call rows of streamed calls."""

import asyncio
import json
from collections.abc import AsyncGenerator, AsyncIterator, Callable
from typing import Any

import httpx
import pytest
import respx
from mcp import Client
from pydantic import BaseModel

from codehired_agent.api_client import SESSION_COOKIE, ApiClient
from codehired_agent.app import create_app
from codehired_agent.chat_stream import STREAM_ERROR_MESSAGE, chat_events
from codehired_agent.config import Settings
from codehired_agent.db import SqliteDatabase
from codehired_agent.loop import (
    PROVIDER_ERROR_MESSAGE,
    AgentEvent,
    StepFinished,
    TextDelta,
    TextReset,
    ToolFinished,
    ToolStarted,
    model_daily_limit_message,
    run_agent,
)
from codehired_agent.mcp_server import build_server
from codehired_agent.monitoring import CallRecorder, MonitoredProvider, monitored
from codehired_agent.pending import PendingActionStore
from codehired_agent.prompts import SYSTEM_PROMPT_VERSION
from codehired_agent.providers.base import (
    ChatResponse,
    JsonSchema,
    Message,
    ProviderRateLimited,
    StreamItem,
    ToolSpec,
    Usage,
)
from codehired_agent.providers.retry import RetryOnRateLimit, wait_listener
from codehired_agent.providers.scripted import Broken, ScriptedProvider, answer, call, tools
from codehired_agent.trajectory import Trajectory, TrajectoryLog
from tests.conftest import API_URL, job_json, me_json, page_json

COOKIE = {"Cookie": f"{SESSION_COOKIE}=user-session-token"}
COLUMNS = "feature, step, prompt_version, model, input_tokens, output_tokens, outcome, retries"

MakeAgent = Callable[..., tuple[httpx.AsyncClient, SqliteDatabase]]


@pytest.fixture
async def make_agent() -> AsyncIterator[MakeAgent]:
    clients: list[httpx.AsyncClient] = []

    def make(
        provider: Any, log: TrajectoryLog | None = None, **settings: Any
    ) -> tuple[httpx.AsyncClient, SqliteDatabase]:
        db = SqliteDatabase()
        app = create_app(
            Settings(codehired_api_url=API_URL, agent_log_path="", _env_file=None, **settings),  # pyright: ignore[reportCallIssue]
            PendingActionStore(),
            provider,
            log or TrajectoryLog(""),
            db=db,
        )
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://agent.test"
        )
        clients.append(client)
        return client, db

    yield make
    for client in clients:
        await client.aclose()


def events(body: str) -> list[tuple[str, Any]]:
    """The server-sent events of a response body, as (event, data) pairs; comments left out."""
    found: list[tuple[str, Any]] = []
    for block in body.split("\n\n"):
        lines = [line for line in block.split("\n") if line and not line.startswith(":")]
        if not lines:
            continue
        name = next(line[7:] for line in lines if line.startswith("event: "))
        data = next(line[6:] for line in lines if line.startswith("data: "))
        found.append((name, json.loads(data)))
    return found


def streamed_text(found: list[tuple[str, Any]]) -> str:
    text = ""
    for name, data in found:
        if name == "text":
            text += data["text"]
        elif name == "text_reset":
            text = ""
    return text


async def rows(db: SqliteDatabase) -> list[tuple[Any, ...]]:
    return (await db.execute(f"SELECT {COLUMNS} FROM agent_model_calls ORDER BY id")).rows


def ok_row(step: str = "tools", tokens: tuple[int, int] = (100, 10)) -> tuple[Any, ...]:
    return ("chat", step, SYSTEM_PROMPT_VERSION, "scripted", *tokens, "ok", 0)


# The event format


async def test_streams_the_tools_then_the_answer_then_the_reply(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/jobs").respond(json=page_json(job_json()))
    api.get("/auth/me").respond(json=me_json())
    search = call("search_jobs", technology="python")
    agent, db = make_agent(ScriptedProvider([tools(search), answer("One remote job: Acme.")]))

    response = await agent.post(
        "/agent/chat/stream", json={"message": "python jobs?"}, headers=COOKIE
    )

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    assert response.headers["cache-control"] == "no-cache, no-transform"
    found = events(response.text)
    names = [name for name, _ in found]
    assert names[:3] == ["start", "tool", "tool_result"]
    assert set(names[3:-1]) == {"text"}
    assert names[-1] == "done"
    assert found[0][1] == {"chats_left_today": None}
    assert found[1][1] == {"id": search.id, "name": "search_jobs", "arguments": search.arguments}
    assert found[2][1] == {"id": search.id, "name": "search_jobs", "ok": True}
    # A word at a time, as the model wrote it
    assert [data["text"] for name, data in found if name == "text"] == [
        "One ",
        "remote ",
        "job: ",
        "Acme.",
    ]
    done = found[-1][1]
    assert done["answer"] == streamed_text(found) == "One remote job: Acme."
    assert done["stop_reason"] == "answer"
    assert done["tool_calls"] == [
        {"name": "search_jobs", "arguments": {"technology": "python"}, "ok": True}
    ]
    assert done["steps"] == 2
    # One row per streamed model call, with its tokens, under the chat's feature
    assert await rows(db) == [ok_row(), ok_row()]


async def test_text_before_tool_calls_is_taken_back(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/jobs").respond(json=page_json(job_json()))
    api.get("/auth/me").respond(json=me_json())
    preamble = ChatResponse(
        text="Let me look. ", tool_calls=(call("search_jobs"),), usage=Usage(100, 10)
    )
    agent, _ = make_agent(ScriptedProvider([preamble, answer("Acme.")]))

    response = await agent.post("/agent/chat/stream", json={"message": "jobs?"}, headers=COOKIE)

    names = [name for name, _ in events(response.text)]
    assert names == [
        "start",
        "text",
        "text",
        "text",
        "text_reset",
        "tool",
        "tool_result",
        "text",
        "done",
    ]
    assert streamed_text(events(response.text)) == "Acme."


async def test_the_messages_left_today_come_first_and_last(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json())
    agent, _ = make_agent(
        ScriptedProvider([answer("Hi.")]),
        agent_require_sign_in=True,
        agent_chats_per_user_per_day=5,
    )

    found = events(
        (await agent.post("/agent/chat/stream", json={"message": "hi"}, headers=COOKIE)).text
    )

    assert found[0] == ("start", {"chats_left_today": 4})
    assert found[-1][1]["chats_left_today"] == 4


# Refused before the stream opens: the same HTTP errors as POST /agent/chat


async def test_paused_refuses_with_the_503_and_opens_no_stream(make_agent: MakeAgent) -> None:
    provider = ScriptedProvider([answer("never")])
    agent, db = make_agent(provider, ai_features="paused")

    response = await agent.post("/agent/chat/stream", json={"message": "hi"})

    assert response.status_code == 503
    assert response.headers["content-type"] == "application/json"
    assert response.json()["code"] == "ai_paused"
    assert provider.requests == []
    assert [row[1] for row in await rows(db)] == ["none"]
    assert (await rows(db))[0][6] == "paused"


async def test_a_used_up_day_refuses_with_the_429(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json())
    agent, _ = make_agent(
        ScriptedProvider([answer("Hi.")]),
        agent_require_sign_in=True,
        agent_chats_per_user_per_day=1,
    )

    first = await agent.post("/agent/chat/stream", json={"message": "hi"}, headers=COOKIE)
    second = await agent.post("/agent/chat/stream", json={"message": "hi"}, headers=COOKIE)

    assert first.status_code == 200
    assert second.status_code == 429
    assert "retry-after" in second.headers
    assert "detail" in second.json()


async def test_signed_out_where_sign_in_is_required_is_a_401(make_agent: MakeAgent) -> None:
    agent, _ = make_agent(ScriptedProvider([]), agent_require_sign_in=True)
    response = await agent.post("/agent/chat/stream", json={"message": "hi"})
    assert response.status_code == 401


# Failures once the stream is open


async def test_a_model_that_breaks_midway_ends_with_its_message(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json())
    agent, db = make_agent(ScriptedProvider([Broken("One remote")]))

    found = events(
        (await agent.post("/agent/chat/stream", json={"message": "hi"}, headers=COOKIE)).text
    )

    assert [data["text"] for name, data in found if name == "text"] == ["One ", "remote"]
    name, done = found[-1]
    assert name == "done"
    # The reply's answer replaces the text that came before the break
    assert done["stop_reason"] == "provider_error"
    assert done["answer"] == PROVIDER_ERROR_MESSAGE.format(error="The model's answer was cut off.")
    assert [row[6] for row in await rows(db)] == ["error"]


class _RateLimitedStream:
    model = "scripted"

    async def complete(self, *_: Any, **__: Any) -> ChatResponse:
        raise AssertionError("the chat streams")

    async def stream(self, *_: Any) -> AsyncGenerator[StreamItem]:
        raise ProviderRateLimited("429", daily=True)
        yield ""  # pragma: no cover - makes this a generator


async def test_a_daily_limit_at_the_start_ends_with_its_message(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json())
    agent, db = make_agent(_RateLimitedStream())

    found = events(
        (await agent.post("/agent/chat/stream", json={"message": "hi"}, headers=COOKIE)).text
    )

    assert [name for name, _ in found] == ["start", "done"]
    assert found[-1][1]["answer"] == model_daily_limit_message()
    assert [row[6] for row in await rows(db)] == ["daily-limit"]


async def test_a_wait_for_the_model_is_announced(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json())
    agent, _ = make_agent(_Flaky(retry_after=0.01))

    found = events(
        (await agent.post("/agent/chat/stream", json={"message": "hi"}, headers=COOKIE)).text
    )

    # Whole seconds, rounded up: "waiting 1 s", never "waiting 0 s"
    assert [name for name, _ in found] == ["start", "wait", "text", "done"]
    assert found[1][1] == {"seconds": 1}
    assert found[-1][1]["answer"] == "Hi"


class _BrokenLog(TrajectoryLog):
    def write(self, record: Trajectory) -> None:
        raise RuntimeError("disk full")


async def test_an_unexpected_failure_sends_an_error_event_and_no_reply(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json())
    agent, _ = make_agent(ScriptedProvider([answer("Hi.")]), log=_BrokenLog(""))

    found = events(
        (await agent.post("/agent/chat/stream", json={"message": "hi"}, headers=COOKIE)).text
    )

    assert found[-1] == ("error", {"detail": STREAM_ERROR_MESSAGE})
    assert "done" not in [name for name, _ in found]


# The loop's events


async def test_the_loop_reports_tools_and_text_and_gives_the_same_result(
    api: respx.MockRouter,
) -> None:
    api.get("/jobs").respond(json=page_json(job_json()))
    search = call("search_jobs", technology="python")
    script = [tools(search), answer("Acme it is.")]
    seen: list[AgentEvent] = []
    server = build_server(ApiClient(API_URL), "", pending=PendingActionStore())

    async with Client(server) as session:
        streamed = await run_agent(ScriptedProvider(script), session, "jobs?", on_event=seen.append)
        quiet = await run_agent(ScriptedProvider(script), session, "jobs?")

    assert seen == [
        StepFinished(100, 10),
        ToolStarted(search.id, "search_jobs", {"technology": "python"}),
        ToolFinished(search.id, "search_jobs", True),
        TextDelta("Acme "),
        TextDelta("it "),
        TextDelta("is."),
        StepFinished(100, 10),
    ]
    assert streamed.answer == quiet.answer == "Acme it is."
    assert streamed.stop_reason == quiet.stop_reason == "answer"
    assert TextReset() not in seen


# The wrappers: 429 waits and call rows for a streamed call


class _Flaky:
    """Streams after one per-minute 429."""

    model = "flaky"

    def __init__(self, retry_after: float = 2) -> None:
        self.calls = 0
        self.retry_after = retry_after

    async def complete(self, *_: Any, **__: Any) -> ChatResponse:
        raise AssertionError("streams")

    async def stream(self, *_: Any) -> AsyncGenerator[StreamItem]:
        self.calls += 1
        if self.calls == 1:
            raise ProviderRateLimited("429", retry_after=self.retry_after)
        yield "Hi"
        yield ChatResponse(text="Hi", usage=Usage(50, 1))


async def test_a_429_before_the_stream_is_waited_out_and_counted() -> None:
    db = SqliteDatabase()
    slept: list[float] = []

    async def sleep(seconds: float) -> None:
        slept.append(seconds)

    flaky = _Flaky()
    told: list[float] = []
    provider = MonitoredProvider(RetryOnRateLimit(flaky, sleep=sleep), CallRecorder(db))
    listening = wait_listener.set(told.append)
    try:
        with monitored("chat", SYSTEM_PROMPT_VERSION):
            items = [item async for item in provider.for_request().stream([], [])]
    finally:
        wait_listener.reset(listening)

    assert items[0] == "Hi"
    assert isinstance(items[-1], ChatResponse)
    assert slept == [2]
    # The chat is told of the wait before it starts
    assert told == [2]
    assert flaky.calls == 2
    assert await rows(db) == [("chat", "tools", SYSTEM_PROMPT_VERSION, "flaky", 50, 1, "ok", 1)]


class _NoStream:
    """A provider with `complete` only: the retry wrapper yields its answer whole."""

    model = "plain"

    async def complete(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        *,
        response_schema: JsonSchema | None = None,
    ) -> ChatResponse:
        return ChatResponse(text="Whole.", usage=Usage(10, 2))


async def test_a_provider_that_cannot_stream_answers_whole() -> None:
    items = [item async for item in RetryOnRateLimit(_NoStream()).stream([], [])]
    assert items == [ChatResponse(text="Whole.", usage=Usage(10, 2))]


class _Hangs:
    """Sends one piece, then waits forever: a stream the user stops."""

    model = "hangs"

    async def complete(self, *_: Any, **__: Any) -> ChatResponse:
        raise AssertionError("streams")

    async def stream(self, *_: Any) -> AsyncGenerator[StreamItem]:
        yield "One"
        await asyncio.Event().wait()
        yield ChatResponse()  # pragma: no cover


async def test_a_stopped_stream_is_recorded_with_estimated_tokens() -> None:
    db = SqliteDatabase()
    provider = MonitoredProvider(RetryOnRateLimit(_Hangs()), CallRecorder(db))
    got_one = asyncio.Event()

    async def consume() -> None:
        with monitored("chat", SYSTEM_PROMPT_VERSION):
            async for _ in provider.for_request().stream(
                [Message(role="user", content="x" * 80)], []
            ):
                got_one.set()

    task = asyncio.create_task(consume())
    await got_one.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert await rows(db) == [("chat", "stopped", SYSTEM_PROMPT_VERSION, "hangs", 20, 1, "ok", 0)]


# The stop: the client goes away mid-stream


class _Reply(BaseModel):
    answer: str


async def test_closing_the_stream_cancels_the_run_and_counts_its_tokens() -> None:
    cancelled = asyncio.Event()
    counted: list[int] = []

    async def run(on_event: Callable[[AgentEvent], None]) -> BaseModel:
        on_event(StepFinished(300, 20))
        on_event(TextDelta("One"))
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled.set()
            raise
        return _Reply(answer="never")  # pragma: no cover

    async def stopped(tokens: int) -> None:
        counted.append(tokens)

    stream = chat_events(run, 3, stopped)
    assert await anext(stream) == 'event: start\ndata: {"chats_left_today":3}\n\n'
    assert await anext(stream) == 'event: text\ndata: {"text":"One"}\n\n'
    # What Starlette does when the client goes away
    await stream.aclose()

    assert cancelled.is_set()
    assert counted == [320]


async def test_a_quiet_stream_sends_keepalive_comments() -> None:
    async def run(on_event: Callable[[AgentEvent], None]) -> BaseModel:
        await asyncio.sleep(0.05)
        return _Reply(answer="Done.")

    async def stopped(tokens: int) -> None:
        raise AssertionError("finished, not stopped")

    frames = [frame async for frame in chat_events(run, None, stopped, keepalive_seconds=0.01)]

    assert ": keepalive\n\n" in frames
    assert frames[-1] == 'event: done\ndata: {"answer":"Done."}\n\n'


async def test_a_client_the_server_cannot_see_leave_is_asked_for(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("codehired_agent.chat_stream.DISCONNECT_CHECK_SECONDS", 0)
    cancelled = asyncio.Event()
    counted: list[int] = []
    asked: list[bool] = []

    async def run(on_event: Callable[[AgentEvent], None]) -> BaseModel:
        on_event(StepFinished(50, 5))
        on_event(TextDelta("One"))
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled.set()
            raise
        return _Reply(answer="never")  # pragma: no cover

    async def stopped(tokens: int) -> None:
        counted.append(tokens)

    async def is_disconnected() -> bool:
        asked.append(True)
        # Still there for the first two looks, then gone
        return len(asked) > 2

    frames = [frame async for frame in chat_events(run, None, stopped, is_disconnected)]

    assert [frame.split("\n")[0] for frame in frames] == ["event: start", "event: text"]
    assert cancelled.is_set()
    assert counted == [55]
