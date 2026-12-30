"""POST /agent/strengthen/questions and POST /agent/strengthen with a scripted model."""

import json
from typing import Any

import httpx
import respx

from codehired_agent.providers.scripted import ScriptedProvider, answer
from tests.conftest import job_json, me_json
from tests.test_fit_check_endpoint import COOKIE, AgentFactory, make_agent
from tests.test_tailor_endpoint import REVIEWED, mock_api

__all__ = ["make_agent"]


def recommended(*technologies: list[str]) -> dict[str, Any]:
    jobs = [
        job_json(id=f"5f0c6a9e-1b2c-4d3e-8f90-12345678900{n}", technologies=t)
        for n, t in enumerate(technologies, 1)
    ]
    return {"data": jobs, "total": len(jobs), "limit": 10, "offset": 0, "needsSkills": False}


TARGETS = recommended(["python", "kafka"], ["python", "kafka", "go"], ["aws", "go"])
CHANGES = json.dumps(
    {
        "suggestions": [
            {
                "kind": "replace",
                "sources": ["b1", "A1"],
                "text": "Built Python APIs on AWS and Docker, with Kafka events",
            }
        ]
    }
)
CHECKED = json.dumps({"items": [{"id": "S1", "supported": True, "unsupported": ""}]})


def mock_targets(api: respx.MockRouter, body: dict[str, Any] = TARGETS, **extra: Any) -> None:
    mock_api(api, **extra)
    api.get("/me/recommendations", params={"limit": "10"}).respond(json=body)


async def post(agent: httpx.AsyncClient, path: str, cookie: bool = True) -> httpx.Response:
    return await agent.post(path, json={}, headers=COOKIE if cookie else {})


async def test_questions_come_from_the_recommended_jobs_with_no_model_call(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_targets(api, reviewed=REVIEWED)
    provider = ScriptedProvider([])

    response = await post(make_agent(provider), "/agent/strengthen/questions")

    assert response.status_code == 200
    body = response.json()
    assert len(body["targets"]["jobs"]) == 3
    demand = {d["topic"]: d for d in body["targets"]["demand"]}
    assert demand["python"]["found_in"] == ["Backend Engineer at Initech, 2020 - 2024"]
    # Kafka has a saved answer; Go is in two of three jobs and nowhere in the resume
    assert [(q["topic"], q["answer"]) for q in body["questions"]] == [
        ("kafka", "Yes, at Initech"),
        ("go", None),
    ]
    assert provider.requests == []


async def test_strengthens_from_the_reviewed_resume(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_targets(api, reviewed=REVIEWED)
    provider = ScriptedProvider([answer(CHANGES), answer(CHECKED)])

    response = await post(make_agent(provider), "/agent/strengthen")

    assert response.status_code == 200
    body = response.json()
    assert [(s["kind"], s["replaces"]) for s in body["suggestions"]] == [("replace", "b1")]
    assert body["resume_reviewed_at"] == "2026-12-14T10:00:00Z"
    assert body["answers_used"] == 1
    assert "Python, Figma" in provider.requests[0].messages[-1].content


async def test_no_skills_no_matching_jobs_and_no_resume_are_clear_errors(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    for body, expected in (
        ({**recommended(), "needsSkills": True}, "Add your skills"),
        (recommended(), "No jobs on CodeHired match"),
    ):
        mock_targets(api, body)
        for path in ("/agent/strengthen/questions", "/agent/strengthen"):
            response = await post(make_agent(ScriptedProvider([])), path)
            assert response.status_code == 422, path
            assert expected in response.json()["detail"]

    mock_targets(api, resume=None)
    for path in ("/agent/strengthen/questions", "/agent/strengthen"):
        agent = make_agent(ScriptedProvider([]))
        assert (await post(agent, path, cookie=False)).status_code == 401
        assert (await post(make_agent(None), path)).status_code == 503
        no_resume = await post(agent, path)
        assert no_resume.status_code == 422
        assert "Upload your resume" in no_resume.json()["detail"]


async def test_strengthening_takes_the_same_daily_messages_as_tailoring(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_targets(api)
    changes = json.dumps(
        {"suggestions": [{"kind": "replace", "sources": ["L3"], "text": "Built Python APIs"}]}
    )
    script = [answer(changes), answer(CHECKED)] * 2
    agent = make_agent(ScriptedProvider(script), agent_chats_per_user_per_day=3)

    assert (await post(agent, "/agent/strengthen")).status_code == 200
    used_up = await post(agent, "/agent/strengthen")

    assert used_up.status_code == 429
    assert "Strengthening your resume counts as 2 of your 3" in used_up.json()["detail"]


async def test_strengthening_that_fails_takes_no_messages(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_targets(api)
    script = [answer("?"), answer("?"), answer('{"suggestions": []}')]
    agent = make_agent(ScriptedProvider(script), agent_chats_per_user_per_day=2)

    assert (await post(agent, "/agent/strengthen")).status_code == 502
    assert (await post(agent, "/agent/strengthen")).status_code == 200


async def test_an_unverified_account_gets_403_without_a_model_call(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_targets(api)
    api.get("/auth/me").respond(json=me_json(7, verification_required=True))
    provider = ScriptedProvider([])

    response = await post(make_agent(provider), "/agent/strengthen")

    assert response.status_code == 403
    assert response.json()["code"] == "email_unverified"
    assert provider.requests == []
