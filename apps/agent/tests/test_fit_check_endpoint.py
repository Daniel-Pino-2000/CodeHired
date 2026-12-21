"""POST /agent/fit-check with a scripted model: sign-in, errors, the answer and the stored
requirements (#151)."""

import json
from collections.abc import AsyncIterator, Callable
from typing import Any

import httpx
import pytest
import respx

from codehired_agent.api_client import SESSION_COOKIE
from codehired_agent.app import create_app
from codehired_agent.config import Settings
from codehired_agent.pending import PendingActionStore
from codehired_agent.providers.base import ChatProvider, ProviderRateLimited
from codehired_agent.providers.scripted import ScriptedProvider, answer
from codehired_agent.trajectory import TrajectoryLog
from tests.conftest import API_URL, job_detail_json, me_json

TOKEN = "user-session-token"
JOB_ID = "5f0c6a9e-1b2c-4d3e-8f90-123456789abc"
COOKIE = {"Cookie": f"{SESSION_COOKIE}={TOKEN}"}
PROFILE = {
    "skills": ["python", "django"],
    "desiredLevels": ["senior"],
    "desiredWorkplaces": ["remote"],
}
DESCRIPTION = "Build our APIs in Python. Must be authorized to work in the US without sponsorship."
REPORT = json.dumps(
    {
        "findings": [
            {
                "category": "work_authorization",
                "requirement": "No visa sponsorship",
                "quote": "Must be authorized to work in the US without sponsorship.",
                "required": True,
                "candidate": "unknown",
            }
        ],
        "not_stated": ["location"],
        "verdict": "possible",
    }
)

AgentFactory = Callable[..., httpx.AsyncClient]


@pytest.fixture
async def make_agent() -> AsyncIterator[AgentFactory]:
    clients: list[httpx.AsyncClient] = []

    def make(provider: ChatProvider | None, **settings: Any) -> httpx.AsyncClient:
        app = create_app(
            Settings(codehired_api_url=API_URL, agent_log_path="", _env_file=None, **settings),  # pyright: ignore[reportCallIssue]
            PendingActionStore(),
            provider,
            TrajectoryLog(""),
        )
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://agent.test"
        )
        clients.append(client)
        return client

    yield make
    for client in clients:
        await client.aclose()


def mock_job_and_profile(
    api: respx.MockRouter,
    profile: dict[str, Any] | None = None,
    *,
    verification_required: bool = False,
) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json(description=DESCRIPTION))
    api.get("/me/profile").respond(json=profile or PROFILE)
    api.get("/auth/me").respond(json=me_json(verification_required=verification_required))


async def check(agent: httpx.AsyncClient, cookie: bool = True) -> httpx.Response:
    return await agent.post(
        "/agent/fit-check", json={"job_id": JOB_ID}, headers=COOKIE if cookie else {}
    )


async def test_answers_a_signed_in_user_with_quoted_findings(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_job_and_profile(api)
    agent = make_agent(ScriptedProvider([answer(REPORT)]))

    response = await check(agent)

    assert response.status_code == 200
    body = response.json()
    assert body["verdict"] in ("strong", "possible", "stretch", "not_a_fit")
    assert body["score"] is not None
    (finding,) = body["findings"]
    assert finding["deal_breaker"] is True
    assert finding["quote"] in DESCRIPTION
    assert body["not_stated"] == ["location"]
    assert body["cached"] is False
    assert TOKEN in api.calls.last.request.headers["cookie"]


async def test_the_second_check_comes_from_the_cache(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_job_and_profile(api)
    provider = ScriptedProvider([answer(REPORT)])
    agent = make_agent(provider)

    first = (await check(agent)).json()
    second = (await check(agent)).json()

    assert len(provider.requests) == 1
    assert second["cached"] is True
    assert second["findings"] == first["findings"]


async def test_another_user_reuses_the_reading_and_gets_their_own_answer(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json(description=DESCRIPTION))
    profiles = api.get("/me/profile")
    profiles.side_effect = [
        httpx.Response(200, json=PROFILE),
        httpx.Response(200, json={**PROFILE, "skills": ["java"], "desiredLevels": ["intern"]}),
    ]
    api.get("/auth/me").respond(json=me_json())
    provider = ScriptedProvider([answer(REPORT)])
    agent = make_agent(provider)

    first = (await check(agent)).json()
    other = (
        await agent.post(
            "/agent/fit-check",
            json={"job_id": JOB_ID},
            headers={"Cookie": f"{SESSION_COOKIE}=another-user"},
        )
    ).json()

    # One model call for both users: the posting was read once
    assert len(provider.requests) == 1
    assert other["cached"] is True
    assert other["findings"] == first["findings"]
    assert other["score"] < first["score"]
    assert other["matched_skills"] == []


async def test_cached_checks_do_not_count_against_the_rate_limit(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_job_and_profile(api)
    agent = make_agent(ScriptedProvider([answer(REPORT)]), agent_rate_limit_per_minute=1)

    assert (await check(agent)).status_code == 200
    assert (await check(agent)).status_code == 200


async def test_signed_out_is_401_without_calling_anything(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    provider = ScriptedProvider([])
    response = await check(make_agent(provider), cookie=False)

    assert response.status_code == 401
    assert "Sign in" in response.json()["detail"]
    assert not api.calls
    assert provider.requests == []


async def test_an_expired_session_is_401(make_agent: AgentFactory, api: respx.MockRouter) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json())
    api.get("/me/profile").respond(401, json={"error": "Not signed in"})

    response = await check(make_agent(ScriptedProvider([])))

    assert response.status_code == 401


async def test_no_skills_asks_for_the_profile(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_job_and_profile(api, {"skills": []})
    api.get("/me/resume/text").respond(404, json={"error": "No resume file"})

    response = await check(make_agent(ScriptedProvider([])))

    assert response.status_code == 422
    assert "upload your resume" in response.json()["detail"]


async def test_an_unknown_job_is_404(make_agent: AgentFactory, api: respx.MockRouter) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(404, json={"error": "Not found"})

    response = await check(make_agent(ScriptedProvider([])))

    assert response.status_code == 404


async def test_no_model_is_503(make_agent: AgentFactory) -> None:
    response = await check(make_agent(None))

    assert response.status_code == 503


async def test_unreadable_model_answers_are_a_clear_502(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_job_and_profile(api)

    response = await check(make_agent(ScriptedProvider([answer("hmm"), answer("still no")])))

    assert response.status_code == 502
    assert "could not be read" in response.json()["detail"]


async def test_a_rate_limited_model_is_429_with_retry_after(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_job_and_profile(api)

    def limited(_: object) -> Any:
        raise ProviderRateLimited("429", retry_after=120)

    response = await check(make_agent(ScriptedProvider([limited])))

    assert response.status_code == 429
    assert response.headers["retry-after"] == "120"
    assert "Try again" in response.json()["detail"]


async def test_a_spent_daily_limit_is_429_saying_when_to_try_again(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    """#261: Groq's 24 hours roll, so the answer gives a wait, never a reset at midnight."""
    mock_job_and_profile(api)

    def spent(_: object) -> Any:
        raise ProviderRateLimited("429", retry_after=3 * 3600, daily=True)

    response = await check(make_agent(ScriptedProvider([spent])))

    assert response.status_code == 429
    assert response.json()["detail"].endswith("try again in about 3 hours.")


async def test_an_unverified_account_gets_403_before_any_model_call(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    """#182: a check that would call the model needs a verified email (or a grace period, which
    the API folds into `verificationRequired`)."""
    mock_job_and_profile(api, verification_required=True)
    provider = ScriptedProvider([answer(REPORT)])

    response = await check(make_agent(provider))

    assert response.status_code == 403
    assert response.json()["code"] == "email_unverified"
    assert "Verify your email" in response.json()["detail"]
    assert provider.requests == []


async def test_an_unverified_account_still_gets_a_cached_check(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    """A posting someone already read costs no model call, so it spends no shared quota."""
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json(description=DESCRIPTION))
    api.get("/me/profile").respond(json=PROFILE)
    me = api.get("/auth/me")
    me.side_effect = [
        httpx.Response(200, json=me_json()),
        httpx.Response(200, json=me_json(2, verification_required=True)),
    ]
    agent = make_agent(ScriptedProvider([answer(REPORT)]))

    assert (await check(agent)).status_code == 200
    cached = await check(agent)

    assert cached.status_code == 200
    assert cached.json()["cached"] is True
