"""get_my_profile (#172): the user's saved profile for the model, or a signed-out answer."""

from pathlib import Path

import respx
from mcp import Client

from codehired_agent.api_client import ApiClient
from codehired_agent.mcp_server import build_server
from codehired_agent.tools.profile import SIGNED_OUT_MESSAGE, get_my_profile
from tests.conftest import API_URL

RESUME = Path(__file__).parent / "fixtures" / "resume.md"

NO_RESUME = {"uploadsEnabled": True, "maxSizeBytes": 5_000_000, "file": None}


def resume_status(reviewed_at: str | None = None, has_text: bool = True) -> dict[str, object]:
    return {
        "uploadsEnabled": True,
        "maxSizeBytes": 5_000_000,
        "file": {
            "fileName": "cv.pdf",
            "contentType": "application/pdf",
            "sizeBytes": 1000,
            "uploadedAt": "2026-12-09T10:00:00Z",
            "hasText": has_text,
            "suggestedSkills": [],
            "reviewedAt": reviewed_at,
        },
    }


def signed_in() -> ApiClient:
    return ApiClient(API_URL, session_token="t")


async def test_returns_the_saved_profile_and_the_resume_status(api: respx.MockRouter) -> None:
    api.get("/me/profile").respond(
        json={
            "skills": ["python", "react"],
            "desiredLevels": ["junior", "mid"],
            "desiredWorkplaces": ["remote"],
            "location": "Miami, FL",
            "yearsOfExperience": 2,
            "bio": "Not for the model",
        }
    )
    api.get("/me/resume").respond(json=resume_status(reviewed_at="2026-12-10T08:00:00Z"))
    text = api.get("/me/resume/text")

    result = await get_my_profile(signed_in())

    assert result.signed_in is True
    assert (result.skills, result.skills_source) == (["python", "react"], "profile")
    assert (result.desired_levels, result.desired_workplaces) == (["junior", "mid"], ["remote"])
    assert (result.location, result.years_of_experience) == ("Miami, FL", 2)
    assert (result.resume_uploaded, result.resume_reviewed) == (True, True)
    assert "Not saved" not in result.message
    # Profile skills are enough: the resume's text is never read
    assert not text.called


async def test_returns_the_other_skills_apart_from_the_technologies(
    api: respx.MockRouter,
) -> None:
    api.get("/me/profile").respond(
        json={"skills": ["python"], "otherSkills": ["Figma", "Salesforce"], "location": "Ohio"}
    )
    api.get("/me/resume").respond(json=NO_RESUME)

    result = await get_my_profile(signed_in())

    assert (result.skills, result.other_skills) == (["python"], ["Figma", "Salesforce"])
    assert "never search with them" in result.message


async def test_other_skills_alone_are_not_reported_as_no_skills(api: respx.MockRouter) -> None:
    api.get("/me/profile").respond(json={"otherSkills": ["Figma"], "location": "Ohio"})
    api.get("/me/resume").respond(json=NO_RESUME)
    api.get("/me/resume/text").respond(404, json={"error": "No resume file"})

    result = await get_my_profile(signed_in())

    assert (result.skills, result.other_skills) == ([], ["Figma"])
    assert "Not saved" not in result.message


async def test_without_profile_skills_the_resume_gives_them(api: respx.MockRouter) -> None:
    api.get("/me/profile").respond(json={"skills": [], "desiredLevels": ["senior"]})
    api.get("/me/resume").respond(json=resume_status())
    api.get("/me/resume/text").respond(
        json={"text": "Backend developer: Python, Kafka and AWS", "truncated": False}
    )

    result = await get_my_profile(signed_in())

    assert (set(result.skills), result.skills_source) == ({"python", "aws", "kafka"}, "resume")
    assert (result.resume_uploaded, result.resume_reviewed) == (True, False)
    assert "read from their resume" in result.message
    assert "Not saved: location." in result.message
    # The resume's text never reaches the model
    assert "Backend developer" not in result.model_dump_json()


async def test_an_empty_profile_says_what_to_ask_for(api: respx.MockRouter) -> None:
    api.get("/me/profile").respond(json={})
    api.get("/me/resume").respond(json=NO_RESUME)
    api.get("/me/resume/text").respond(404, json={"error": "No resume file"})

    result = await get_my_profile(signed_in())

    assert result.signed_in is True
    assert (result.skills, result.skills_source, result.resume_uploaded) == ([], None, False)
    assert "Not saved: skills and location." in result.message


async def test_signed_out_is_an_answer_not_an_error(api: respx.MockRouter) -> None:
    result = await get_my_profile(ApiClient(API_URL))

    assert result.signed_in is False
    assert result.skills == []
    assert result.message == SIGNED_OUT_MESSAGE
    assert len(api.calls) == 0


async def test_an_expired_session_reads_as_signed_out(api: respx.MockRouter) -> None:
    api.get("/me/profile").respond(401, json={"error": "Unauthorized"})

    result = await get_my_profile(signed_in())

    assert (result.signed_in, result.message) == (False, SIGNED_OUT_MESSAGE)


async def test_signed_out_over_stdio_reads_the_local_resume_s_skills(
    api: respx.MockRouter,
) -> None:
    result = await get_my_profile(ApiClient(API_URL), str(RESUME))

    assert result.signed_in is False
    assert result.skills_source == "resume"
    assert "python" in result.skills
    assert "local resume file" in result.message


async def test_an_unreadable_local_resume_is_no_skills(
    api: respx.MockRouter, tmp_path: Path
) -> None:
    result = await get_my_profile(ApiClient(API_URL), str(tmp_path / "missing.md"))

    assert (result.signed_in, result.skills) == (False, [])


async def test_get_my_profile_over_mcp(api: respx.MockRouter) -> None:
    api.get("/me/profile").respond(json={"skills": ["go"], "location": "Austin, TX"})
    api.get("/me/resume").respond(json=NO_RESUME)
    async with Client(build_server(signed_in())) as mcp:
        tools = {t.name: t for t in (await mcp.list_tools()).tools}
        result = await mcp.call_tool("get_my_profile", {})

    tool = tools["get_my_profile"]
    assert tool.input_schema.get("properties", {}) == {}
    assert tool.annotations is not None and tool.annotations.read_only_hint is True
    assert result.is_error is False
    assert result.structured_content is not None
    assert result.structured_content["skills"] == ["go"]
    assert result.structured_content["location"] == "Austin, TX"


async def test_signed_out_over_mcp_is_not_an_error_result(api: respx.MockRouter) -> None:
    async with Client(build_server(ApiClient(API_URL))) as mcp:
        result = await mcp.call_tool("get_my_profile", {})

    assert result.is_error is False
    assert result.structured_content is not None
    assert result.structured_content["signed_in"] is False
