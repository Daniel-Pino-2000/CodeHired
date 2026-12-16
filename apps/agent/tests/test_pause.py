"""The pause switch for the AI features (#220): while `AI_FEATURES=paused`, no request from a
user outside the allowlist reaches the model, and GET /agent/status says so."""

from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx

from codehired_agent.api_client import SESSION_COOKIE
from codehired_agent.app import create_app
from codehired_agent.config import Settings
from codehired_agent.pause import AI_PAUSED_MESSAGE, AiPause, parse_allowlist
from codehired_agent.pending import PendingActionStore
from codehired_agent.providers.scripted import ScriptedProvider, answer
from codehired_agent.trajectory import TrajectoryLog
from tests.conftest import API_URL, me_json

TOKEN = "user-session-token"
COOKIE = {"Cookie": f"{SESSION_COOKIE}={TOKEN}"}
JOB_ID = "5f0c6a9e-1b2c-4d3e-8f90-123456789abc"
OWNER_ID = 7

# Every route that may call the model, with a valid body
MODEL_ROUTES: list[tuple[str, dict[str, Any] | None]] = [
    ("/agent/chat", {"message": "find python jobs"}),
    ("/agent/fit-check", {"job_id": JOB_ID}),
    ("/agent/tailor/questions", {"job_id": JOB_ID}),
    ("/agent/tailor", {"job_id": JOB_ID}),
    ("/agent/strengthen/questions", None),
    ("/agent/strengthen", None),
    ("/agent/resume/parse", None),
]

AgentFactory = Callable[..., tuple[httpx.AsyncClient, ScriptedProvider]]


@pytest.fixture
async def make_agent(tmp_path: Path) -> AsyncIterator[AgentFactory]:
    clients: list[httpx.AsyncClient] = []

    def make(
        script: list[Any] | None = None, **settings: Any
    ) -> tuple[httpx.AsyncClient, ScriptedProvider]:
        provider = ScriptedProvider(script or [])
        app = create_app(
            Settings(codehired_api_url=API_URL, _env_file=None, **settings),  # pyright: ignore[reportCallIssue]
            PendingActionStore(),
            provider,
            TrajectoryLog(tmp_path / "trajectories.jsonl"),
        )
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://agent.test"
        )
        clients.append(client)
        return client, provider

    yield make
    for client in clients:
        await client.aclose()


# The switch itself


@pytest.mark.parametrize("value", ["", "on", "off", "pause", "true"])
def test_anything_but_paused_means_on(value: str) -> None:
    assert not AiPause.from_settings(Settings(_env_file=None, ai_features=value)).paused  # pyright: ignore[reportCallIssue]


@pytest.mark.parametrize("value", ["paused", "PAUSED", " Paused "])
def test_paused_in_any_case(value: str) -> None:
    assert AiPause.from_settings(Settings(_env_file=None, ai_features=value)).paused  # pyright: ignore[reportCallIssue]


def test_the_allowlist_takes_ids_and_ignores_anything_else() -> None:
    assert parse_allowlist("7, 12;30\n 41") == frozenset({7, 12, 30, 41})
    assert parse_allowlist("7,someone@example.com,,-3") == frozenset({7})
    assert parse_allowlist("") == frozenset()


def test_the_notice_adds_the_back_by_text() -> None:
    assert AiPause(paused=True).message == AI_PAUSED_MESSAGE
    assert AiPause(paused=True, back_by="December 20.").message == (
        f"{AI_PAUSED_MESSAGE} It should be back by December 20."
    )


def test_allows_everyone_while_on_and_only_the_allowlist_while_paused() -> None:
    assert AiPause().allows(None)
    paused = AiPause(paused=True, allowlist=frozenset({OWNER_ID}))
    assert paused.allows(OWNER_ID)
    assert not paused.allows(OWNER_ID + 1)
    assert not paused.allows(None)


# The routes


@pytest.mark.parametrize(("path", "body"), MODEL_ROUTES)
async def test_paused_refuses_a_signed_out_visitor_before_anything_else(
    make_agent: AgentFactory, api: respx.MockRouter, path: str, body: dict[str, Any] | None
) -> None:
    agent, provider = make_agent(ai_features="paused", ai_features_back_by="December 20")

    response = await agent.post(path, json=body)

    assert response.status_code == 503
    assert response.json() == {
        "detail": f"{AI_PAUSED_MESSAGE} It should be back by December 20.",
        "code": "ai_paused",
        "back_by": "December 20",
    }
    assert provider.requests == []
    assert not api.calls


@pytest.mark.parametrize(("path", "body"), MODEL_ROUTES)
async def test_paused_refuses_a_signed_in_user_outside_the_allowlist(
    make_agent: AgentFactory, api: respx.MockRouter, path: str, body: dict[str, Any] | None
) -> None:
    me = api.get("/auth/me").respond(json=me_json(OWNER_ID + 1))
    agent, provider = make_agent(ai_features="paused", ai_features_allowlist=str(OWNER_ID))

    response = await agent.post(path, json=body, headers=COOKIE)

    assert response.status_code == 503
    assert response.json()["code"] == "ai_paused"
    assert provider.requests == []
    # Only asked who is signed in: no job, resume or profile read either
    assert [call.request.url.path for call in api.calls] == ["/auth/me"]
    assert me.called


async def test_paused_without_an_allowlist_asks_nobody(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    agent, provider = make_agent(ai_features="paused")

    response = await agent.post("/agent/chat", json={"message": "hi"}, headers=COOKIE)

    assert response.status_code == 503
    assert provider.requests == []
    assert not api.calls


async def test_paused_counts_an_api_it_cant_reach_as_not_allowlisted(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    api.get("/auth/me").mock(side_effect=httpx.ConnectError("down"))
    agent, provider = make_agent(ai_features="paused", ai_features_allowlist=str(OWNER_ID))

    response = await agent.post("/agent/chat", json={"message": "hi"}, headers=COOKIE)

    assert response.status_code == 503
    assert response.json()["code"] == "ai_paused"
    assert provider.requests == []


async def test_paused_still_lets_an_allowlisted_user_chat(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json(OWNER_ID))
    agent, provider = make_agent(
        [answer("Hello.")], ai_features="paused", ai_features_allowlist=f"1, {OWNER_ID}"
    )

    response = await agent.post("/agent/chat", json={"message": "hi"}, headers=COOKIE)

    assert response.status_code == 200
    assert response.json()["answer"] == "Hello."
    assert len(provider.requests) == 1


# GET /agent/status


async def test_status_while_on_asks_nobody(make_agent: AgentFactory, api: respx.MockRouter) -> None:
    agent, _ = make_agent(ai_features_allowlist=str(OWNER_ID))

    response = await agent.get("/agent/status", headers=COOKIE)

    assert response.status_code == 200
    assert response.json() == {"ai_paused": False, "message": None, "back_by": None}
    assert not api.calls


async def test_status_while_paused_for_a_visitor(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    agent, _ = make_agent(ai_features="paused", ai_features_back_by="Monday")

    response = await agent.get("/agent/status")

    assert response.json() == {
        "ai_paused": True,
        "message": f"{AI_PAUSED_MESSAGE} It should be back by Monday.",
        "back_by": "Monday",
    }


@pytest.mark.parametrize(("user_id", "paused"), [(OWNER_ID, False), (OWNER_ID + 1, True)])
async def test_status_while_paused_for_a_signed_in_user(
    make_agent: AgentFactory, api: respx.MockRouter, user_id: int, paused: bool
) -> None:
    api.get("/auth/me").respond(json=me_json(user_id))
    agent, _ = make_agent(ai_features="paused", ai_features_allowlist=str(OWNER_ID))

    response = await agent.get("/agent/status", headers=COOKIE)

    assert response.json()["ai_paused"] is paused
