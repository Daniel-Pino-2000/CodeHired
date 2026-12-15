"""POST /agent/chat with a scripted model: the reply, the session, the log and the rate limit."""

from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx

from codehired_agent.api_client import SESSION_COOKIE
from codehired_agent.app import create_app
from codehired_agent.config import Settings
from codehired_agent.pending import PendingActionStore
from codehired_agent.providers.base import ChatProvider
from codehired_agent.providers.scripted import ScriptedProvider, answer, call, tools
from codehired_agent.trajectory import Trajectory, TrajectoryLog
from tests.conftest import (
    API_URL,
    application_json,
    applications_json,
    job_detail_json,
    job_json,
    me_json,
    page_json,
)

TOKEN = "user-session-token"
JOB_ID = "5f0c6a9e-1b2c-4d3e-8f90-123456789abc"

AgentFactory = Callable[..., httpx.AsyncClient]


@pytest.fixture
async def make_agent(tmp_path: Path) -> AsyncIterator[AgentFactory]:
    clients: list[httpx.AsyncClient] = []

    def make(provider: ChatProvider | None, **settings: Any) -> httpx.AsyncClient:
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
        return client

    yield make
    for client in clients:
        await client.aclose()


def log_records(tmp_path: Path) -> list[Trajectory]:
    path = tmp_path / "trajectories.jsonl"
    return [Trajectory.model_validate_json(line) for line in path.read_text().splitlines()]


async def test_chat_answers_and_logs_the_trajectory(
    make_agent: AgentFactory, api: respx.MockRouter, tmp_path: Path
) -> None:
    api.get("/jobs").respond(json=page_json(job_json()))
    api.get("/auth/me").respond(json=me_json())
    provider = ScriptedProvider(
        [tools(call("search_jobs", technology="python")), answer("One job: Acme.")]
    )
    agent = make_agent(provider)

    response = await agent.post(
        "/agent/chat",
        json={
            "message": "and python ones?",
            "history": [
                {"role": "user", "content": "find react jobs"},
                {"role": "assistant", "content": "None found."},
            ],
        },
        headers={"Cookie": f"{SESSION_COOKIE}={TOKEN}"},
    )

    assert response.status_code == 200
    reply = response.json()
    assert reply["answer"] == "One job: Acme."
    assert reply["stop_reason"] == "answer"
    assert reply["steps"] == 2
    assert reply["pending_actions"] == []
    # The earlier turns reach the model between the system prompt and the new message
    roles = [m.role for m in provider.requests[0].messages]
    assert roles == ["system", "user", "assistant", "user"]
    (record,) = log_records(tmp_path)
    assert record.id == reply["trajectory_id"]
    assert record.tool_names == ["search_jobs"]
    assert TOKEN not in (tmp_path / "trajectories.jsonl").read_text()


async def test_a_proposed_write_comes_back_for_the_user_to_confirm(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json())
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json(title="Backend Engineer"))
    applications = api.get("/me/applications").respond(json=applications_json())
    write = api.post("/me/applications").respond(201, json=application_json())
    provider = ScriptedProvider(
        [
            tools(call("save_application", job_id=JOB_ID, status="applied")),
            answer("Confirm saving Backend Engineer at Acme as applied."),
        ]
    )
    agent = make_agent(provider)
    cookie = {"Cookie": f"{SESSION_COOKIE}={TOKEN}"}

    reply = (await agent.post("/agent/chat", json={"message": "save it"}, headers=cookie)).json()

    (action,) = reply["pending_actions"]
    assert "Backend Engineer" in action["summary"]
    assert not write.called
    # The tools act as the caller: the session cookie reached the API
    assert TOKEN in applications.calls.last.request.headers["cookie"]

    confirmed = await agent.post(f"/agent/actions/{action['id']}/confirm", headers=cookie)
    assert confirmed.status_code == 200
    assert write.call_count == 1


async def test_without_a_model_the_chat_is_unavailable(make_agent: AgentFactory) -> None:
    response = await make_agent(None).post("/agent/chat", json={"message": "hi"})
    assert response.status_code == 503


async def test_an_empty_message_is_rejected(make_agent: AgentFactory) -> None:
    agent = make_agent(ScriptedProvider([]))
    assert (await agent.post("/agent/chat", json={"message": ""})).status_code == 422


async def test_each_client_ip_is_rate_limited(make_agent: AgentFactory) -> None:
    agent = make_agent(ScriptedProvider.repeat(answer("Hi.")), agent_rate_limit_per_minute=2)
    statuses = [
        (await agent.post("/agent/chat", json={"message": "hi"})).status_code for _ in range(2)
    ]
    limited = await agent.post("/agent/chat", json={"message": "hi"})

    assert statuses == [200, 200]
    assert limited.status_code == 429
    assert int(limited.headers["retry-after"]) > 0


async def test_an_unverified_account_gets_403_without_a_model_call(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    """#182: signed in, the chat needs a verified email, whether or not sign-in is required."""
    api.get("/auth/me").respond(json=me_json(verification_required=True))
    for require_sign_in in (False, True):
        provider = ScriptedProvider([answer("Hi")])
        agent = make_agent(provider, agent_require_sign_in=require_sign_in)

        response = await agent.post(
            "/agent/chat",
            json={"message": "hi", "history": []},
            headers={"Cookie": f"{SESSION_COOKIE}={TOKEN}"},
        )

        assert response.status_code == 403
        assert response.json()["code"] == "email_unverified"
        assert provider.requests == []
