"""POST /agent/tailor/questions and POST /agent/tailor with a scripted model."""

import json

import httpx
import respx

from codehired_agent.providers.scripted import ScriptedProvider, answer
from tests.conftest import job_detail_json, me_json
from tests.test_fit_check_endpoint import COOKIE, JOB_ID, REPORT, AgentFactory, make_agent

__all__ = ["make_agent"]

RESUME = "Ana Smith\nBackend Engineer, Initech, 2020 - 2024\n- Built Python APIs on AWS and Docker"
LETTER = json.dumps(
    {
        "cover_letter": [
            {"text": "At Initech I built Python APIs on AWS.", "sources": ["L2", "L3"]}
        ],
        "suggestions": [],
    }
)
# What a letter this short is asked for again with (#407), and an answer that is no letter
NO_SECOND = answer('{"cover_letter": []}')
CHECKED = json.dumps({"items": [{"id": "C1", "supported": True, "unsupported": ""}]})


REVIEWED = {
    "uploadedAt": "x",
    "reviewedAt": "2026-12-14T10:00:00Z",
    "resume": {
        "name": "Ana Smith",
        "headline": "",
        "summary": [],
        "experience": [
            {
                "id": "r1",
                "title": "Backend Engineer",
                "company": "Initech",
                "location": "",
                "start": "2020",
                "end": "2024",
                "bullets": [{"id": "b1", "text": "Built Python APIs on AWS and Docker"}],
            }
        ],
        "education": [],
        "skills": [],
        "sections": [],
    },
}


def mock_api(
    api: respx.MockRouter,
    resume: str | None = RESUME,
    user_id: int = 7,
    reviewed: dict[str, object] | None = None,
) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(
        json=job_detail_json(
            technologies=["python", "aws", "kafka"], description="Python, AWS and Kafka."
        )
    )
    if resume is None:
        api.get("/me/resume/text").respond(404, json={"error": "No resume file"})
    else:
        api.get("/me/resume/text").respond(
            json={"fileName": "cv.pdf", "uploadedAt": "x", "text": resume, "truncated": False}
        )
    api.get("/me/resume/facts").respond(
        json={
            "facts": [
                {
                    "topic": "kafka",
                    "question": "Kafka?",
                    "answer": "Yes, at Initech",
                    "updatedAt": "x",
                }
            ]
        }
    )
    if reviewed is None:
        api.get("/me/resume/structured").respond(404, json={"error": "Not reviewed yet"})
    else:
        api.get("/me/resume/structured").respond(json=reviewed)
    api.get("/me/profile").respond(
        json={
            "skills": ["python"],
            "otherSkills": ["Figma"],
            "desiredLevels": [],
            "desiredWorkplaces": [],
        }
    )
    api.get("/auth/me").respond(json={"user": {"id": user_id, "email": "a@b.c", "name": "A"}})


async def post(agent: httpx.AsyncClient, path: str, cookie: bool = True) -> httpx.Response:
    return await agent.post(path, json={"job_id": JOB_ID}, headers=COOKIE if cookie else {})


async def test_questions_start_from_the_fit_check_and_fill_in_saved_answers(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_api(api)
    provider = ScriptedProvider([answer(REPORT)])
    agent = make_agent(provider)

    first = await post(agent, "/agent/tailor/questions")
    second = await post(agent, "/agent/fit-check")

    assert first.status_code == 200
    body = first.json()
    assert [(q["topic"], q["answer"]) for q in body["questions"]] == [("kafka", "Yes, at Initech")]
    assert body["fit_cached"] is False
    # The job page's fit check shares the cache: one model call for both
    assert second.json()["cached"] is True
    assert len(provider.requests) == 1


async def test_tailors_from_the_resume_and_answers(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_api(api)
    agent = make_agent(ScriptedProvider([answer(LETTER), NO_SECOND, answer(CHECKED)]))

    response = await post(agent, "/agent/tailor")

    assert response.status_code == 200
    body = response.json()
    # The model wrote one sentence: and no second letter came (#407): code gives the
    # letter its opening and its close
    assert body["cover_letter"] == [
        {
            "text": "I am applying for the Senior Python Engineer role at Acme. At Initech I "
            "built Python APIs on AWS.",
            "sources": ["L2", "L3"],
            "posting": [],
        },
        {
            "text": "I would welcome the chance to discuss the Senior Python Engineer role and my "
            "work at Initech. Thank you for considering my application.",
            "sources": [],
            "posting": [],
        },
    ]
    assert body["answers_used"] == 1
    assert body["removed"] == []
    assert body["resume_reviewed_at"] is None


async def test_tailors_from_the_reviewed_resume_with_profile_skills_as_background(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_api(api, reviewed=REVIEWED)
    letter = json.dumps(
        {
            "cover_letter": [{"text": "At Initech I built Python APIs on AWS.", "sources": ["b1"]}],
            "suggestions": [
                {
                    "sources": ["b1", "A1"],
                    "text": "Built Python APIs on AWS and Docker, with Kafka events",
                    "why": "Kafka",
                }
            ],
        }
    )
    checked = json.dumps(
        {
            "items": [
                {"id": "C1", "supported": True, "unsupported": ""},
                {"id": "S1", "supported": True, "unsupported": ""},
            ]
        }
    )
    provider = ScriptedProvider([answer(letter), NO_SECOND, answer(checked)])

    response = await post(make_agent(provider), "/agent/tailor")

    assert response.status_code == 200
    body = response.json()
    assert body["resume_reviewed_at"] == "2026-12-14T10:00:00Z"
    # The bullet brings the role it is under
    assert body["cover_letter"][0]["sources"] == ["b1", "r1"]
    assert body["suggestions"][0]["replaces"] == "b1"
    request = provider.requests[0].messages[-1].content
    assert "r1: Backend Engineer at Initech, 2020 - 2024" in request
    assert "  b1: Built Python APIs on AWS and Docker" in request
    assert "Python, Figma" in request


async def test_signed_out_no_model_and_no_resume_are_clear_errors(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_api(api, resume=None)
    for path in ("/agent/tailor/questions", "/agent/tailor"):
        assert (await post(make_agent(ScriptedProvider([])), path, cookie=False)).status_code == 401
        assert (await post(make_agent(None), path)).status_code == 503
        no_resume = await post(make_agent(ScriptedProvider([])), path)
        assert no_resume.status_code == 422
        assert "Upload your resume" in no_resume.json()["detail"]


async def test_tailoring_takes_two_of_the_users_daily_messages(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_api(api)
    script = [answer(LETTER), NO_SECOND, answer(CHECKED)] * 2
    agent = make_agent(ScriptedProvider(script), agent_chats_per_user_per_day=3)

    assert (await post(agent, "/agent/tailor")).status_code == 200
    used_up = await post(agent, "/agent/tailor")

    assert used_up.status_code == 429
    assert "2 of your 3 daily agent messages" in used_up.json()["detail"]


async def test_tailoring_that_fails_takes_no_messages(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_api(api)
    script = [answer("?"), answer("?"), answer(LETTER), NO_SECOND, answer(CHECKED)]
    agent = make_agent(ScriptedProvider(script), agent_chats_per_user_per_day=2)

    assert (await post(agent, "/agent/tailor")).status_code == 502
    assert (await post(agent, "/agent/tailor")).status_code == 200


async def test_a_verifier_that_cannot_answer_returns_nothing(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    mock_api(api)
    agent = make_agent(ScriptedProvider([answer(LETTER), NO_SECOND, answer("?"), answer("??")]))

    response = await post(agent, "/agent/tailor")

    assert response.status_code == 502
    assert "nothing is shown" in response.json()["detail"]


async def test_an_unverified_account_gets_403_without_a_model_call(
    make_agent: AgentFactory, api: respx.MockRouter
) -> None:
    """#182: tailoring spends the shared model quota, so it needs a verified email."""
    mock_api(api)
    api.get("/auth/me").respond(json=me_json(7, verification_required=True))
    provider = ScriptedProvider([answer(REPORT)])
    agent = make_agent(provider)

    for path in ("/agent/tailor", "/agent/tailor/questions"):
        response = await post(agent, path)
        assert response.status_code == 403, path
        assert response.json()["code"] == "email_unverified"
    assert provider.requests == []
