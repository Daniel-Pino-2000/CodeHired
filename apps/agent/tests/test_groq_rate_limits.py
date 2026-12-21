"""The chat with Groq's own 429 answers (#173): the HTTP provider, the retry and the loop together.

test_hosted.py raises `ProviderRateLimited` from a scripted model; here a mock transport answers as
Groq does (status, `retry-after`, `x-ratelimit-*` headers and its error body), so the way a 429 is
read as per-minute or daily is tested on the whole chat path. Waits are real but short.
"""

import json
import time
from collections.abc import AsyncIterator, Callable
from typing import Any

import httpx
import pytest
import respx

from codehired_agent.app import create_app
from codehired_agent.config import Settings
from codehired_agent.db import SqliteDatabase
from codehired_agent.hosted import GROQ_BASE_URL, GROQ_MODEL
from codehired_agent.loop import MODEL_BUSY_MESSAGE, model_daily_limit_message
from codehired_agent.providers.openai_compat import OpenAICompatProvider
from codehired_agent.trajectory import TrajectoryLog
from tests.conftest import API_URL, job_json, page_json
from tests.test_hosted import COOKIE, signed_in

GroqReply = Callable[[], httpx.Response]

# The owner's message from #95 step 14, as the model turns it into a search
SEARCH_ARGUMENTS = {
    "text": "AI Engineer",
    "level": ["junior", "intern"],
    "workplace": ["remote", "onsite"],
    "state": "Florida",
}


def completion(content: str | None = None, tool_call: dict[str, Any] | None = None) -> GroqReply:
    message: dict[str, Any] = {"role": "assistant", "content": content}
    if tool_call is not None:
        message["tool_calls"] = [
            {
                "id": "call_1",
                "type": "function",
                "function": {"name": "search_jobs", "arguments": json.dumps(tool_call)},
            }
        ]
    body = {
        "id": "chatcmpl-1",
        "object": "chat.completion",
        "model": GROQ_MODEL,
        "choices": [{"index": 0, "message": message, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 2_700, "completion_tokens": 50, "total_tokens": 2_750},
    }
    return lambda: httpx.Response(200, json=body)


def rate_limited(limit: str, retry_after: str | None, requests_left: str = "990") -> GroqReply:
    """Groq's 429: `limit` is how its message names the limit, e.g. "tokens per minute (TPM)"."""
    body = {
        "error": {
            "message": f"Rate limit reached for model `{GROQ_MODEL}` in organization `org_1` "
            f"service tier `on_demand` on {limit}: Limit 8000, Used 7900, Requested 2750. "
            "Please try again in 1.5s.",
            "type": "tokens",
            "code": "rate_limit_exceeded",
        }
    }
    headers = {"x-ratelimit-remaining-requests": requests_left}
    if retry_after is not None:
        headers["retry-after"] = retry_after
    return lambda: httpx.Response(429, json=body, headers=headers)


class Groq:
    """Answers each chat-completions request with the next scripted reply."""

    def __init__(self, replies: list[GroqReply]) -> None:
        self.replies = replies
        self.calls = 0

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.calls += 1
        return self.replies.pop(0)()


@pytest.fixture
async def chat(api: respx.MockRouter) -> AsyncIterator[Callable[[Groq], Any]]:
    signed_in(api)
    clients: list[httpx.AsyncClient] = []

    async def send(groq: Groq) -> tuple[dict[str, Any], float]:
        provider = OpenAICompatProvider(
            GROQ_BASE_URL, GROQ_MODEL, "test-key", transport=httpx.MockTransport(groq)
        )
        settings = Settings(  # pyright: ignore[reportCallIssue]
            _env_file=None, codehired_api_url=API_URL, agent_log_path=""
        )
        app = create_app(
            settings, provider=provider, trajectory_log=TrajectoryLog(""), db=SqliteDatabase()
        )
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://agent.test"
        )
        clients.append(client)
        started = time.monotonic()
        response = await client.post(
            "/agent/chat",
            json={"message": "AI Engineer jobs, junior or intern, remote or onsite, in Florida"},
            headers=COOKIE,
        )
        assert response.status_code == 200, response.text
        return response.json(), time.monotonic() - started

    yield send
    for client in clients:
        await client.aclose()


async def test_two_per_minute_429s_are_waited_out_and_florida_is_searched(
    chat: Callable[[Groq], Any], api: respx.MockRouter
) -> None:
    jobs = api.get("/jobs").respond(json=page_json(job_json(location="Tampa, FL"), total=1))
    groq = Groq(
        [
            rate_limited("tokens per minute (TPM)", "0.2"),
            completion(tool_call=SEARCH_ARGUMENTS),
            rate_limited("tokens per minute (TPM)", "0.3"),
            completion("One junior AI Engineer job in Tampa."),
        ]
    )

    reply, elapsed = await chat(groq)

    assert reply["answer"] == "One junior AI Engineer job in Tampa."
    assert reply["stop_reason"] == "answer"
    assert groq.calls == 4
    assert elapsed >= 0.5
    assert dict(jobs.calls.last.request.url.params) == {
        "text": "AI Engineer",
        "level": "junior,intern",
        "workplace": "remote,onsite",
        "state": "FL",
        "limit": "10",
        "offset": "0",
    }


@pytest.mark.parametrize(
    "groq_429",
    [
        rate_limited("tokens per day (TPD)", "535"),
        # Groq's 24 hours roll, so a spent token limit asks for a few seconds, the time until a few
        # tokens free up (seen 2026-12-19): it is still not waited for
        rate_limited("tokens per day (TPD)", "3"),
        # The requests-per-day count is only in the headers; 864 s frees one of 100 requests
        rate_limited("requests per day (RPD)", "864", requests_left="0"),
    ],
)
async def test_a_daily_429_ends_the_chat_at_once(
    chat: Callable[[Groq], Any], groq_429: GroqReply
) -> None:
    groq = Groq([groq_429, completion("never sent")])

    reply, elapsed = await chat(groq)

    # A chat needs about three requests: the wait said is an hour, not the 429's few seconds
    assert reply["answer"] == model_daily_limit_message()
    assert "try again in about an hour" in reply["answer"]
    assert reply["stop_reason"] == "provider_error"
    assert groq.calls == 1
    assert elapsed < 2


@pytest.mark.parametrize("retry_after", ["61", None])
async def test_a_per_minute_429_that_cant_be_waited_out_says_busy_at_once(
    chat: Callable[[Groq], Any], retry_after: str | None
) -> None:
    groq = Groq([rate_limited("tokens per minute (TPM)", retry_after), completion("never sent")])

    reply, elapsed = await chat(groq)

    assert reply["answer"] == MODEL_BUSY_MESSAGE
    assert groq.calls == 1
    assert elapsed < 2
