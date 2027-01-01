"""A database or an API that is slow for a moment (#355): once the model has answered, the user
gets the answer, whatever happens to the counts and the stored reading; before a model call, a
database that can't be read still stops the request."""

import asyncio
from collections.abc import AsyncIterator, Callable, Sequence
from typing import Any

import httpx
import pytest
import respx

from codehired_agent.app import create_app
from codehired_agent.config import Settings
from codehired_agent.db import DatabaseError, Result, SqliteDatabase, Value
from codehired_agent.pending import PendingActionStore
from codehired_agent.providers.scripted import ScriptedProvider, answer
from codehired_agent.trajectory import TrajectoryLog
from tests.conftest import API_URL, job_detail_json, me_json
from tests.test_chat_stream import events
from tests.test_fit_check_endpoint import (
    COOKIE,
    DESCRIPTION,
    JOB_ID,
    REPORT,
    TOKEN,
    mock_job_and_profile,
)
from tests.test_resume_parse import mock_api as mock_resume_api
from tests.test_resume_parse import reading
from tests.test_strengthen_endpoint import CHANGES, mock_targets
from tests.test_strengthen_endpoint import CHECKED as STRENGTHEN_CHECKED
from tests.test_tailor_endpoint import CHECKED, LETTER, NO_SECOND, REVIEWED
from tests.test_tailor_endpoint import mock_api as mock_tailor_api

BUSY = "CodeHired is busy right now. Try again in a minute."
OTHER_JOB_ID = "6f0c6a9e-1b2c-4d3e-8f90-123456789abc"

COUNT = "INSERT INTO agent_daily_usage"
STORE_READING = "INSERT INTO agent_job_requirements"
FORGET_READINGS = "DELETE FROM agent_job_requirements"
CALL_ROW = "INSERT INTO agent_model_calls"
READ_BUDGET = "SELECT tokens FROM agent_daily_usage"
READ_READING = "SELECT findings FROM agent_job_requirements"
TAKE_MESSAGE = "INSERT INTO agent_user_chats"


class SlowDatabase:
    """The app's database, except that the statements that start with one of `slow` time out, or
    hang when `hang` is set."""

    def __init__(self, *slow: str, hang: bool = False) -> None:
        self.slow = slow
        self.sqlite = SqliteDatabase()
        self._hang = hang

    async def execute(self, sql: str, args: Sequence[Value] = ()) -> Result:
        if sql.startswith(self.slow):
            if self._hang:
                await asyncio.sleep(3600)
            raise DatabaseError("Could not reach the agent's database.")
        return await self.sqlite.execute(sql, args)


MakeAgent = Callable[..., httpx.AsyncClient]


@pytest.fixture
async def make_agent() -> AsyncIterator[MakeAgent]:
    clients: list[httpx.AsyncClient] = []

    def make(provider: ScriptedProvider, db: SlowDatabase, **settings: Any) -> httpx.AsyncClient:
        app = create_app(
            Settings(codehired_api_url=API_URL, agent_log_path="", _env_file=None, **settings),  # pyright: ignore[reportCallIssue]
            PendingActionStore(),
            provider,
            TrajectoryLog(""),
            db=db,
        )
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://agent.test"
        )
        clients.append(client)
        return client

    yield make
    for client in clients:
        await client.aclose()


async def check(agent: httpx.AsyncClient, job_id: str = JOB_ID) -> httpx.Response:
    return await agent.post("/agent/fit-check", json={"job_id": job_id}, headers=COOKIE)


# After the model has answered


@pytest.mark.parametrize(
    "slow",
    [(COUNT,), (STORE_READING,), (FORGET_READINGS,), (CALL_ROW,)],
    ids=["token count", "stored reading", "old readings", "monitoring row"],
)
async def test_a_failed_write_does_not_cost_the_user_the_fit_check(
    make_agent: MakeAgent,
    api: respx.MockRouter,
    caplog: pytest.LogCaptureFixture,
    slow: tuple[str, ...],
) -> None:
    mock_job_and_profile(api)
    agent = make_agent(ScriptedProvider([answer(REPORT)]), SlowDatabase(*slow))

    response = await check(agent)

    assert response.status_code == 200
    assert response.json()["findings"][0]["quote"] in DESCRIPTION
    warnings = [r.getMessage() for r in caplog.records if r.levelname == "WARNING"]
    assert len(warnings) == 1
    # Neither the session nor the posting's text
    assert TOKEN not in caplog.text
    assert "sponsorship" not in caplog.text


async def test_writes_that_hang_hold_up_the_answer_only_so_long(
    make_agent: MakeAgent, api: respx.MockRouter, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("codehired_agent.app.WRITE_TIMEOUT_SECONDS", 0.01)
    mock_job_and_profile(api)
    db = SlowDatabase(COUNT, FORGET_READINGS, hang=True)

    async with asyncio.timeout(10):
        response = await check(make_agent(ScriptedProvider([answer(REPORT)]), db))

    assert response.status_code == 200


async def test_a_reading_that_was_not_stored_is_read_again(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    mock_job_and_profile(api)
    provider = ScriptedProvider([answer(REPORT), answer(REPORT)])
    db = SlowDatabase(STORE_READING)
    agent = make_agent(provider, db)

    await check(agent)
    db.slow = ("nothing",)

    assert (await check(agent)).json()["cached"] is False
    assert (await check(agent)).json()["cached"] is True
    assert len(provider.requests) == 2


async def test_a_failed_count_does_not_cost_the_user_the_tailoring_questions(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    mock_tailor_api(api)
    agent = make_agent(ScriptedProvider([answer(REPORT)]), SlowDatabase(COUNT, STORE_READING))

    response = await agent.post("/agent/tailor/questions", json={"job_id": JOB_ID}, headers=COOKIE)

    assert response.status_code == 200
    assert response.json()["questions"]


async def test_a_failed_count_does_not_cost_the_user_a_tailoring(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    mock_tailor_api(api)
    agent = make_agent(
        ScriptedProvider([answer(LETTER), NO_SECOND, answer(CHECKED)]), SlowDatabase(COUNT)
    )

    response = await agent.post("/agent/tailor", json={"job_id": JOB_ID}, headers=COOKIE)

    assert response.status_code == 200
    assert response.json()["cover_letter"]


async def test_a_failed_count_does_not_cost_the_user_a_strengthening(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    mock_targets(api, reviewed=REVIEWED)
    agent = make_agent(
        ScriptedProvider([answer(CHANGES), answer(STRENGTHEN_CHECKED)]), SlowDatabase(COUNT)
    )

    response = await agent.post("/agent/strengthen", json={}, headers=COOKIE)

    assert response.status_code == 200
    assert response.json()["targets"]


async def test_a_failed_count_does_not_cost_the_user_a_resume_reading(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    mock_resume_api(api)
    agent = make_agent(ScriptedProvider([answer(reading())]), SlowDatabase(COUNT))

    response = await agent.post("/agent/resume/parse", headers=COOKIE)

    assert response.status_code == 200


async def test_a_failed_count_does_not_cost_the_user_a_chat_answer(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json())
    agent = make_agent(ScriptedProvider([answer("Hello."), answer("Hello.")]), SlowDatabase(COUNT))

    whole = await agent.post("/agent/chat", json={"message": "hi"}, headers=COOKIE)
    streamed = await agent.post("/agent/chat/stream", json={"message": "hi"}, headers=COOKIE)

    assert whole.status_code == 200
    assert whole.json()["answer"] == "Hello."
    name, data = events(streamed.text)[-1]
    assert (name, data.get("answer")) == ("done", "Hello.")


async def test_tokens_that_could_not_be_counted_still_count_against_the_day(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    mock_job_and_profile(api)
    api.get(f"/jobs/{OTHER_JOB_ID}").respond(
        json=job_detail_json(id=OTHER_JOB_ID, description=DESCRIPTION)
    )
    provider = ScriptedProvider([answer(REPORT), answer(REPORT)])
    # One reading takes 110 tokens
    agent = make_agent(
        provider, SlowDatabase(COUNT), agent_daily_token_budget=200, agent_min_tokens_to_start=100
    )

    assert (await check(agent)).status_code == 200
    second = await check(agent, OTHER_JOB_ID)

    assert second.status_code == 429
    assert len(provider.requests) == 1


# Before a model call


@pytest.mark.parametrize("slow", [READ_BUDGET, READ_READING])
async def test_a_fit_check_that_cannot_read_the_database_calls_no_model(
    make_agent: MakeAgent, api: respx.MockRouter, slow: str
) -> None:
    mock_job_and_profile(api)
    provider = ScriptedProvider([])
    agent = make_agent(provider, SlowDatabase(slow), agent_daily_token_budget=100_000)

    response = await check(agent)

    assert response.status_code == 503
    assert response.json()["detail"] == BUSY
    assert provider.requests == []


@pytest.mark.parametrize("path", ["/agent/chat", "/agent/chat/stream", "/agent/tailor"])
async def test_a_message_that_cannot_be_counted_calls_no_model(
    make_agent: MakeAgent, api: respx.MockRouter, path: str
) -> None:
    mock_tailor_api(api)
    provider = ScriptedProvider([])
    agent = make_agent(provider, SlowDatabase(TAKE_MESSAGE), agent_chats_per_user_per_day=5)

    response = await agent.post(path, json={"message": "hi", "job_id": JOB_ID}, headers=COOKIE)

    assert response.status_code == 503
    assert response.json()["detail"] == BUSY
    assert provider.requests == []


# The CodeHired API


async def test_a_fit_check_survives_one_slow_answer_of_the_api(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    mock_job_and_profile(api)
    job = httpx.Response(200, json=job_detail_json(description=DESCRIPTION))
    api.get(f"/jobs/{JOB_ID}").mock(side_effect=[httpx.ReadTimeout("slow"), job])
    agent = make_agent(ScriptedProvider([answer(REPORT)]), SlowDatabase("nothing"))

    assert (await check(agent)).status_code == 200


@pytest.mark.parametrize(
    "failure",
    [httpx.ReadTimeout("slow"), httpx.ConnectError("refused"), httpx.Response(500, json={})],
    ids=["timeout", "unreachable", "500"],
)
@pytest.mark.parametrize("path", [f"/jobs/{JOB_ID}", "/auth/me"])
async def test_an_api_that_does_not_answer_is_a_plain_message(
    make_agent: MakeAgent,
    api: respx.MockRouter,
    path: str,
    failure: httpx.Response | Exception,
) -> None:
    mock_job_and_profile(api)
    api.get(path).mock(side_effect=lambda _request: _raise_or_return(failure))
    provider = ScriptedProvider([])
    agent = make_agent(provider, SlowDatabase("nothing"))

    response = await check(agent)

    assert response.status_code == 502
    assert response.json()["detail"] == BUSY
    assert provider.requests == []


def _raise_or_return(failure: httpx.Response | Exception) -> httpx.Response:
    if isinstance(failure, Exception):
        raise failure
    return failure
