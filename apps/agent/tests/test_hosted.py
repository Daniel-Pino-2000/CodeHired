"""The hosted demo (#127): its settings, its limits on the endpoints, the provider's 429 and the
Vercel function's packaging. All with a scripted model: no test calls Groq."""

import json
import tomllib
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx

from codehired_agent.api_client import SESSION_COOKIE
from codehired_agent.app import create_app
from codehired_agent.config import Settings
from codehired_agent.db import SqliteDatabase
from codehired_agent.hosted import GROQ_BASE_URL, GROQ_MODEL, create_hosted_app, hosted_settings
from codehired_agent.loop import MODEL_BUSY_MESSAGE, model_daily_limit_message
from codehired_agent.providers.base import ChatResponse, Message, ProviderRateLimited
from codehired_agent.providers.retry import RetryOnRateLimit
from codehired_agent.providers.scripted import ScriptedProvider, answer, call, tools
from codehired_agent.trajectory import TrajectoryLog
from tests.conftest import API_URL, page_json

REPO = Path(__file__).resolve().parents[3]
TOKEN = "user-session-token"
COOKIE = {"Cookie": f"{SESSION_COOKIE}={TOKEN}"}

AgentFactory = Callable[..., httpx.AsyncClient]


# Settings


def test_hosted_settings_use_groq_and_the_demo_limits() -> None:
    settings = hosted_settings(
        {
            "GROQ_API_KEY": "gsk-test",
            # The API's own Gemini settings must not leak into the agent
            "AGENT_API_KEY": "gemini-key",
            "AGENT_BASE_URL": "https://generativelanguage.googleapis.com/v1beta/openai/",
            "VERCEL_ENV": "production",
            "VERCEL_URL": "codehired-abc123.vercel.app",
            "VERCEL_PROJECT_PRODUCTION_URL": "codehired.vercel.app",
            "DATABASE_URL": "libsql://codehired-me.turso.io",
            "DATABASE_AUTH_TOKEN": "db-token",
        }
    )

    assert settings.agent_base_url == GROQ_BASE_URL
    assert settings.agent_model == GROQ_MODEL
    assert settings.agent_api_key == "gsk-test"
    assert settings.codehired_api_url == "https://codehired.vercel.app/api"
    assert settings.agent_require_sign_in
    assert settings.agent_daily_token_budget == 160_000
    assert settings.agent_chats_per_user_per_day == 5
    assert settings.agent_log_path == ""
    assert settings.database_url == "libsql://codehired-me.turso.io"


def test_without_a_groq_key_no_model_is_set_up() -> None:
    settings = hosted_settings({"VERCEL_ENV": "preview", "VERCEL_URL": "codehired-abc.vercel.app"})

    assert settings.agent_base_url == "" and settings.agent_model == ""
    # A preview calls its own deployment's API
    assert settings.codehired_api_url == "https://codehired-abc.vercel.app/api"


def test_the_limits_can_be_changed_by_environment() -> None:
    settings = hosted_settings(
        {"AGENT_DAILY_TOKEN_BUDGET": "50000", "AGENT_CHATS_PER_USER_PER_DAY": "2"}
    )
    assert (settings.agent_daily_token_budget, settings.agent_chats_per_user_per_day) == (50_000, 2)


def test_the_pause_switch_is_read_from_the_environment() -> None:
    # Unset: on (#220)
    assert hosted_settings({}).ai_features == ""
    settings = hosted_settings(
        {
            "AI_FEATURES": "paused",
            "AI_FEATURES_ALLOWLIST": "7",
            "AI_FEATURES_BACK_BY": "December 20",
        }
    )
    assert (settings.ai_features, settings.ai_features_allowlist, settings.ai_features_back_by) == (
        "paused",
        "7",
        "December 20",
    )


async def test_the_function_serves_api_paths_and_says_it_is_not_set_up() -> None:
    app = create_hosted_app({"VERCEL_ENV": "preview", "VERCEL_URL": "preview.vercel.app"})
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="https://codehired.test"
    ) as agent:
        for path in ("/agent/health", "/api/agent/health"):
            health = await agent.get(path)
            assert health.json() == {"status": "ok", "model_configured": False}

        chat = await agent.post("/api/agent/chat", json={"message": "hi"}, headers=COOKIE)
        assert chat.status_code == 503
        assert "isn't set up" in chat.json()["detail"]
        fit = await agent.post("/agent/fit-check", json={"job_id": "1"}, headers=COOKIE)
        assert fit.status_code == 503
        assert "isn't set up" in fit.json()["detail"]


async def test_the_client_address_comes_from_x_forwarded_for(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Settings other than the demo's own come from the process environment, as on Vercel
    monkeypatch.setenv("AGENT_RATE_LIMIT_PER_MINUTE", "1")
    app = create_hosted_app({"GROQ_API_KEY": "gsk-test"})
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="https://codehired.test"
    ) as agent:
        # Signed out: each request is refused after the rate limit, which counts per address
        def post(ip: str) -> Any:
            return agent.post(
                "/agent/chat",
                json={"message": "hi"},
                headers={"X-Forwarded-For": f"{ip}, 10.0.0.1"},
            )

        assert (await post("203.0.113.1")).status_code == 401
        assert (await post("203.0.113.1")).status_code == 429
        assert (await post("203.0.113.2")).status_code == 401


# The demo's limits on the endpoints


@pytest.fixture
async def make_agent() -> AsyncIterator[AgentFactory]:
    clients: list[httpx.AsyncClient] = []

    def make(provider: Any, db: SqliteDatabase | None = None, **settings: Any) -> httpx.AsyncClient:
        values: dict[str, Any] = {
            "codehired_api_url": API_URL,
            "agent_log_path": "",
            "agent_require_sign_in": True,
            **settings,
        }
        app = create_app(
            Settings(_env_file=None, **values),  # pyright: ignore[reportCallIssue]
            provider=provider,
            trajectory_log=TrajectoryLog(""),
            db=db or SqliteDatabase(),
        )
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://agent.test"
        )
        clients.append(client)
        return client

    yield make
    for client in clients:
        await client.aclose()


def signed_in(api: respx.MockRouter, user_id: int = 1) -> None:
    api.get("/auth/me").respond(json={"user": {"id": user_id, "email": "a@b.c", "name": "A"}})


async def test_signed_out_chats_are_refused(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json={"user": None})
    agent = make_agent(ScriptedProvider([answer("Hi.")]))

    no_cookie = await agent.post("/agent/chat", json={"message": "hi"})
    expired = await agent.post("/agent/chat", json={"message": "hi"}, headers=COOKIE)

    assert (no_cookie.status_code, expired.status_code) == (401, 401)
    assert expired.json()["detail"] == "Sign in to chat with the agent."


async def test_a_reply_shows_the_tools_used_and_the_chats_left(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    signed_in(api)
    api.get("/jobs").respond(json=page_json())
    provider = ScriptedProvider(
        [tools(call("search_jobs", technology="python")), answer("No python jobs today.")]
    )
    agent = make_agent(provider, agent_chats_per_user_per_day=5)

    reply = (await agent.post("/agent/chat", json={"message": "python?"}, headers=COOKIE)).json()

    assert reply["tool_calls"] == [
        {"name": "search_jobs", "arguments": {"technology": "python"}, "ok": True}
    ]
    assert reply["chats_left_today"] == 4


async def test_each_user_has_a_daily_chat_cap(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    signed_in(api)
    agent = make_agent(ScriptedProvider.repeat(answer("Hi.")), agent_chats_per_user_per_day=2)

    statuses = [
        (await agent.post("/agent/chat", json={"message": "hi"}, headers=COOKIE)).status_code
        for _ in range(3)
    ]

    assert statuses == [200, 200, 429]
    refused = await agent.post("/agent/chat", json={"message": "hi"}, headers=COOKIE)
    assert "today's 2 messages" in refused.json()["detail"]
    assert int(refused.headers["retry-after"]) > 0


async def test_the_daily_budget_stops_new_requests_and_bounds_a_running_one(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    signed_in(api)
    api.get("/jobs").respond(json=page_json())
    db = SqliteDatabase()
    # Each scripted call reports 6,000 + 10 tokens
    provider = ScriptedProvider.repeat(tools(call("search_jobs"), tokens=6_000))
    agent = make_agent(
        provider, db, agent_daily_token_budget=20_000, agent_min_tokens_to_start=10_000
    )

    first = (await agent.post("/agent/chat", json={"message": "go"}, headers=COOKIE)).json()
    # The request ran with what the day had left as its budget: it stopped after crossing it
    assert first["stop_reason"] == "token_budget"
    assert first["steps"] == 4

    second = await agent.post("/agent/chat", json={"message": "again"}, headers=COOKIE)
    assert second.status_code == 429
    assert "today's free model budget" in second.json()["detail"]
    used = await db.execute("SELECT tokens, requests FROM agent_daily_usage")
    assert used.rows == [(24_040, 1)]


def rate_limited(retry_after: float | None, *, daily: bool = False) -> Any:
    def limited(_: object) -> ChatResponse:
        raise ProviderRateLimited("429", retry_after=retry_after, daily=daily)

    return limited


async def test_per_minute_limits_are_waited_out_and_the_chat_answers(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    signed_in(api)
    api.get("/jobs").respond(json=page_json())
    # Two 429s in one chat, on different model calls (#173)
    script = [
        rate_limited(0.01),
        tools(call("search_jobs", text="AI Engineer")),
        rate_limited(0.02),
        answer("No AI Engineer jobs right now."),
    ]

    reply = (
        await make_agent(ScriptedProvider(script)).post(
            "/agent/chat", json={"message": "AI Engineer jobs in Florida"}, headers=COOKIE
        )
    ).json()

    assert reply["answer"] == "No AI Engineer jobs right now."
    assert reply["stop_reason"] == "answer"


async def test_a_per_minute_limit_too_long_to_wait_says_the_model_is_busy(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    signed_in(api)

    reply = (
        await make_agent(ScriptedProvider([rate_limited(3600)])).post(
            "/agent/chat", json={"message": "hi"}, headers=COOKIE
        )
    ).json()

    assert reply["answer"] == MODEL_BUSY_MESSAGE
    assert reply["stop_reason"] == "provider_error"


async def test_a_daily_limit_ends_the_chat_at_once_with_the_daily_message(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    signed_in(api)
    provider = ScriptedProvider([rate_limited(0.01, daily=True), answer("never reached")])

    reply = (
        await make_agent(provider).post("/agent/chat", json={"message": "hi"}, headers=COOKIE)
    ).json()

    assert reply["answer"] == model_daily_limit_message()
    # Groq's window rolls (#261): no reset at midnight is promised
    assert "00:00" not in reply["answer"]
    assert "24 hours" in reply["answer"]
    assert reply["stop_reason"] == "provider_error"


# The provider's 429


class Flaky:
    model = "flaky"

    def __init__(self, failures: list[float | None]) -> None:
        self.failures = failures
        self.calls = 0

    async def complete(self, messages: list[Message], tools: Any, **_: Any) -> ChatResponse:
        self.calls += 1
        if self.failures:
            raise ProviderRateLimited("429", retry_after=self.failures.pop(0))
        return answer("ok")


class FakeTime:
    """A clock that `sleep` moves forward, so waits take no real time."""

    def __init__(self) -> None:
        self.now = 0.0
        self.waits: list[float] = []

    def clock(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.waits.append(seconds)
        self.now += seconds


async def test_per_minute_429s_are_waited_out_more_than_once() -> None:
    time = FakeTime()
    flaky = Flaky([3.0, 20.0])
    response = await RetryOnRateLimit(flaky, sleep=time.sleep, clock=time.clock).complete([], [])
    assert response.text == "ok"
    assert (time.waits, flaky.calls) == ([3.0, 20.0], 3)


@pytest.mark.parametrize("failures", [[30.0, 31.0], [61.0], [None]])
async def test_a_429_past_the_wait_budget_goes_up(failures: list[float | None]) -> None:
    time = FakeTime()
    with pytest.raises(ProviderRateLimited):
        await RetryOnRateLimit(Flaky(failures), sleep=time.sleep, clock=time.clock).complete([], [])
    # The waits that fit were made; the one that didn't was not
    assert sum(time.waits) <= 60


async def test_a_daily_429_is_not_waited_for() -> None:
    class Daily(Flaky):
        async def complete(self, messages: list[Message], tools: Any, **_: Any) -> ChatResponse:
            self.calls += 1
            raise ProviderRateLimited("429", retry_after=1.0, daily=True)

    time = FakeTime()
    daily = Daily([])
    with pytest.raises(ProviderRateLimited):
        await RetryOnRateLimit(daily, sleep=time.sleep, clock=time.clock).complete([], [])
    assert (time.waits, daily.calls) == ([], 1)


async def test_one_request_shares_one_wait_budget_and_stops_before_the_deadline() -> None:
    time = FakeTime()
    flaky = Flaky([40.0])
    chat = RetryOnRateLimit(flaky, sleep=time.sleep, clock=time.clock).for_request()
    await chat.complete([], [])  # waits 40
    flaky.failures = [15.0]
    await chat.complete([], [])  # waits 15: 55 of 60
    flaky.failures = [10.0]
    with pytest.raises(ProviderRateLimited):
        await chat.complete([], [])  # 10 more would make 65
    assert time.waits == [40.0, 15.0]

    # A new request starts with a fresh budget
    time = FakeTime()
    fresh = RetryOnRateLimit(Flaky([10.0]), sleep=time.sleep, clock=time.clock).for_request()
    assert (await fresh.complete([], [])).text == "ok"

    # Model calls take time too: a wait that would end past the deadline goes up
    time = FakeTime()
    flaky = Flaky([])
    chat = RetryOnRateLimit(flaky, sleep=time.sleep, clock=time.clock).for_request()
    await chat.complete([], [])  # the request's first call, at 0 s
    time.now = 88.0
    flaky.failures = [5.0]  # would end at 93 s, past the 90 s deadline
    with pytest.raises(ProviderRateLimited):
        await chat.complete([], [])
    assert time.waits == []


# The Vercel function's packaging


def test_the_function_locks_the_same_versions_as_the_agent() -> None:
    def versions(lock: Path) -> dict[str, str]:
        with lock.open("rb") as file:
            return {p["name"]: p.get("version", "") for p in tomllib.load(file)["package"]}

    agent = versions(REPO / "apps" / "agent" / "uv.lock")
    function = versions(REPO / "api" / "uv.lock")
    shared = agent.keys() & function.keys()
    assert "fastapi" in shared and "codehired-agent" in shared
    assert {n: (agent[n], function[n]) for n in shared if agent[n] != function[n]} == {}


def test_vercel_routes_the_agent_before_the_api_catch_all() -> None:
    vercel = json.loads((REPO / "vercel.json").read_text(encoding="utf-8"))
    sources = [r["source"] for r in vercel["rewrites"]]
    assert sources.index("/agent/(.*)") < sources.index("/(.*)")
    assert sources.index("/api/agent/(.*)") < sources.index("/api/(.*)")
    assert vercel["functions"]["api/agent.py"]["maxDuration"] <= 300  # Hobby's maximum
