"""score_fit: the scoring rules, the resume fallback, several jobs at once and the MCP tool."""

from pathlib import Path
from typing import Any

import pytest
import respx
from mcp import Client
from mcp.types import TextContent

from codehired_agent.api_client import ApiClient, ApiError
from codehired_agent.mcp_server import build_server
from codehired_agent.models import Job
from codehired_agent.tools.fit import (
    LEVEL_MISMATCH_CAP,
    Candidate,
    load_candidate,
    score,
    score_fit,
    score_fits,
)
from codehired_agent.tools.technologies import tag_technologies, technology_mentions
from tests.conftest import API_URL, job_detail_json, job_json

JOB_ID = "5f0c6a9e-1b2c-4d3e-8f90-123456789abc"
OTHER_ID = "6a1d7b0f-2c3d-4e5f-9a01-23456789abcd"
MISSING_ID = "7b2e8c1a-3d4e-4f60-8b12-3456789abcde"
RESUME = Path(__file__).parent / "fixtures" / "resume.md"


def job(**overrides: Any) -> Job:
    return Job.model_validate(job_json(**overrides))


def candidate(**overrides: Any) -> Candidate:
    values: dict[str, Any] = {
        "skills": ["python", "django", "postgresql", "docker"],
        "levels": ["senior"],
        "workplaces": ["remote"],
        "source": "profile",
    }
    return Candidate(**{**values, **overrides})


def test_tagger_uses_the_shared_dictionary() -> None:
    assert tag_technologies("We use PostgreSQL, Node.js and C++; Python too.") == [
        "postgresql",
        "node",
        "c++",
        "python",
    ]
    assert "sql" not in tag_technologies("PostgreSQL only")


def test_go_is_tagged_at_the_end_of_a_sentence_and_not_as_a_word() -> None:
    for text in (
        "Python or Go",
        "experience with Go.",
        "Go; Kubernetes",
        "Languages: Go: expert",
        "Skills\nGo\nRust",
        "Python, Go",
        "Go or Rust",
        "Go\r\nAWS",
    ):
        assert "go" in tag_technologies(text), text
    for text in (
        "go-to-market",
        "Go live",
        "Go to market",
        "Let's go",
        "Let's go.",
        "Go-getter",
        "Go.js",
        "Go far",
    ):
        assert "go" not in tag_technologies(text), text


def test_dotnet_is_tagged_in_any_case_and_web_addresses_are_not() -> None:
    for text in (".Net Senior Architect", "ASP.Net", "asp.net", "C#/.Net", "Java, .net, Python"):
        assert ".net" in tag_technologies(text), text
    for text in ("example.net", "https://jobs.example.net/en", "jobs@example.net", "net revenue"):
        assert ".net" not in tag_technologies(text), text


def test_dotnet_joined_to_a_language_is_tagged_beside_it() -> None:
    # #380
    for text in ("C#.NET", "c#.net", "Senior C#.Net Developer", "(C#.NET, SQL)", "C#/. Net"):
        assert tag_technologies(text)[:2] == ["c#", ".net"], text
        assert [slug for _, _, slug in technology_mentions(text)][:2] == ["c#", ".net"], text
    for text in ("VB.Net", "VB.NET, SQL", "Dot Net developer", "dot net"):
        assert ".net" in tag_technologies(text), text
    for text in (
        "Vb.network",
        "https://vb.example.net",
        "myvb.net",
        "https://www.vb.net/jobs",
        "jobs@vb.net",
        "abc#.net",
        "page#.net",
        "polka dot network",
        "the dot. Net pay",
        "pay/. Net 30",
        "C++.net",
        "F.net",
    ):
        assert ".net" not in tag_technologies(text), text


def test_missing_skill_is_listed_and_matched_ones_too() -> None:
    result = score(job(), candidate())
    assert result.matched_skills == ["python", "django", "postgresql", "docker"]
    assert result.missing_skills == ["aws", "redis", "kafka"]
    assert result.level_match == "match"
    assert result.workplace_match == "match"
    assert result.score is not None and 0 < result.score < 100


def test_same_input_same_score() -> None:
    assert score(job(), candidate()) == score(job(), candidate())


def test_other_skills_never_change_the_score() -> None:
    # "Kafka" typed as an other skill is still missing: scores read the dictionary's skills (#187)
    with_other = candidate().model_copy(update={"other_skills": ["Kafka", "Figma"]})
    assert score(job(), with_other) == score(job(), candidate())


def test_core_technology_in_the_title_counts_double() -> None:
    posting = job(title="Python Engineer", technologies=["python", "aws"])
    with_python = score(posting, candidate(skills=["python"], levels=[], workplaces=[]))
    with_aws = score(posting, candidate(skills=["aws"], levels=[], workplaces=[]))
    assert (with_python.score, with_aws.score) == (67, 33)


def test_level_two_steps_away_caps_the_score() -> None:
    posting = job(level="intern", technologies=["python"])
    result = score(posting, candidate(skills=["python"]))
    assert result.level_match == "mismatch"
    assert result.score == LEVEL_MISMATCH_CAP
    assert "caps" in result.reason


def test_one_step_is_close_and_hybrid_is_close() -> None:
    result = score(job(level="mid", workplace="hybrid"), candidate())
    assert (result.level_match, result.workplace_match) == ("close", "close")


def test_any_wanted_level_or_workplace_counts() -> None:
    wants = candidate(levels=["intern", "junior"], workplaces=["remote", "hybrid"])
    assert score(job(level="junior", workplace="hybrid"), wants).level_match == "match"
    assert score(job(level="junior", workplace="hybrid"), wants).workplace_match == "match"
    nearest = score(job(level="mid", workplace="onsite"), wants)
    assert (nearest.level_match, nearest.workplace_match) == ("close", "close")
    assert "they want junior" not in nearest.reason
    assert "they want intern or junior" in nearest.reason
    assert "they want remote or hybrid" in nearest.reason


def test_level_far_from_every_wanted_one_caps_the_score() -> None:
    wants = candidate(skills=["python"], levels=["intern", "junior"])
    result = score(job(level="senior", technologies=["python"]), wants)
    assert result.level_match == "mismatch"
    assert result.score == LEVEL_MISMATCH_CAP


def test_job_without_technologies_has_no_score() -> None:
    # Not 100 for its matching level and workplace alone (#319)
    result = score(job(technologies=[]), candidate())
    assert result.score is None
    assert result.matched_skills == result.missing_skills == []
    assert "no technologies" in result.reason


def test_nothing_to_compare_gives_no_score() -> None:
    result = score(job(technologies=[]), candidate(levels=[], workplaces=[]))
    assert result.score is None
    assert "unavailable" in result.reason


async def test_resume_file_is_the_fallback(api: respx.MockRouter, client: ApiClient) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json())

    result = await score_fit(client, JOB_ID, str(RESUME))

    assert result.skills_source == "resume"
    assert result.matched_skills == ["python", "django", "postgresql", "docker"]
    assert result.missing_skills == ["aws", "redis", "kafka"]
    assert result.level_match == "unknown"


async def test_profile_skills_win_over_the_resume(api: respx.MockRouter) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json())
    api.get("/me/profile").respond(
        json={
            "skills": ["aws", "kafka"],
            "desiredLevels": ["senior"],
            "desiredWorkplaces": ["onsite"],
        }
    )

    result = await score_fit(ApiClient(API_URL, session_token="t"), JOB_ID, str(RESUME))

    assert result.skills_source == "profile"
    assert result.matched_skills == ["aws", "kafka"]
    assert result.workplace_match == "mismatch"


async def test_the_candidate_carries_the_profile_s_location_and_years(
    api: respx.MockRouter,
) -> None:
    api.get("/me/profile").respond(
        json={"skills": ["java"], "location": "Miami, FL", "yearsOfExperience": 3}
    )

    candidate = await load_candidate(ApiClient(API_URL, session_token="t"), "")

    assert (candidate.location, candidate.years_of_experience) == ("Miami, FL", 3)


async def test_empty_profile_falls_back_to_the_resume(api: respx.MockRouter) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json())
    api.get("/me/profile").respond(json={"skills": [], "desiredLevels": ["mid"]})
    api.get("/me/resume/text").respond(404, json={"error": "No resume file"})

    result = await score_fit(ApiClient(API_URL, session_token="t"), JOB_ID, str(RESUME))

    assert result.skills_source == "resume"
    assert result.level_match == "close"


async def test_uploaded_resume_is_read_through_the_api(api: respx.MockRouter) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json())
    api.get("/me/profile").respond(json={"skills": [], "desiredLevels": ["senior"]})
    api.get("/me/resume/text").respond(
        json={
            "fileName": "cv.pdf",
            "uploadedAt": "2026-12-09T10:00:00Z",
            "text": "Ana Smith\nBackend developer: Python, Kafka and AWS",
            "truncated": False,
        }
    )

    # The uploaded resume wins over the local file
    result = await score_fit(ApiClient(API_URL, session_token="t"), JOB_ID, str(RESUME))

    assert result.skills_source == "resume"
    assert result.matched_skills == ["python", "aws", "kafka"]
    assert result.level_match == "match"


async def test_uploaded_resume_without_text_falls_back_to_the_file(
    api: respx.MockRouter,
) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json())
    api.get("/me/profile").respond(json={"skills": []})
    api.get("/me/resume/text").respond(json={"text": "", "truncated": False})

    result = await score_fit(ApiClient(API_URL, session_token="t"), JOB_ID, str(RESUME))

    assert result.matched_skills == ["python", "django", "postgresql", "docker"]


async def test_signed_in_without_skills_or_resume_is_a_readable_error(
    api: respx.MockRouter,
) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json())
    api.get("/me/profile").respond(json={"skills": []})
    api.get("/me/resume/text").respond(404, json={"error": "No resume file"})

    with pytest.raises(ApiError, match="upload their resume"):
        await score_fit(ApiClient(API_URL, session_token="t"), JOB_ID)


async def test_no_profile_and_no_resume_is_a_readable_error(
    api: respx.MockRouter, client: ApiClient
) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json())
    with pytest.raises(ApiError, match="No resume"):
        await score_fit(client, JOB_ID)


async def test_unreadable_resume_is_a_readable_error(
    api: respx.MockRouter, client: ApiClient, tmp_path: Path
) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json())
    with pytest.raises(ApiError, match="could not be read"):
        await score_fit(client, JOB_ID, str(tmp_path / "missing.md"))


async def test_several_jobs_score_against_one_reading_of_the_profile(
    api: respx.MockRouter,
) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json(id=JOB_ID))
    api.get(f"/jobs/{OTHER_ID}").respond(
        json=job_detail_json(id=OTHER_ID, technologies=["react"], title="React Developer")
    )
    profile = api.get("/me/profile").respond(json={"skills": ["python", "react"]})

    result = await score_fits(
        ApiClient(API_URL, session_token="t"), [JOB_ID, OTHER_ID, f" {JOB_ID} "]
    )

    # In the order asked, each job once
    assert [r.job_id for r in result.results] == [JOB_ID, OTHER_ID]
    assert result.results[1].score == 100
    assert result.not_scored == []
    assert profile.call_count == 1


async def test_a_job_the_api_lacks_is_not_scored_and_the_rest_are(
    api: respx.MockRouter, client: ApiClient
) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json(id=JOB_ID))
    api.get(f"/jobs/{MISSING_ID}").respond(404, json={"error": "Not found"})

    result = await score_fits(client, [MISSING_ID, JOB_ID], str(RESUME))

    assert [r.job_id for r in result.results] == [JOB_ID]
    assert [n.job_id for n in result.not_scored] == [MISSING_ID]
    assert MISSING_ID in result.not_scored[0].error


async def test_no_job_scored_is_an_error(api: respx.MockRouter, client: ApiClient) -> None:
    api.get(f"/jobs/{MISSING_ID}").respond(404, json={"error": "Not found"})
    with pytest.raises(ApiError, match=MISSING_ID):
        await score_fits(client, [MISSING_ID], str(RESUME))


async def test_score_fit_over_mcp(api: respx.MockRouter) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json(id=JOB_ID))
    api.get(f"/jobs/{OTHER_ID}").respond(json=job_detail_json(id=OTHER_ID))
    async with Client(build_server(ApiClient(API_URL), str(RESUME))) as mcp:
        tools = {t.name: t for t in (await mcp.list_tools()).tools}
        result = await mcp.call_tool("score_fit", {"job_ids": [JOB_ID, OTHER_ID]})
        # One id as a plain string, as before tools v16
        single = await mcp.call_tool("score_fit", {"job_ids": JOB_ID})

    schema = tools["score_fit"].input_schema
    assert schema["required"] == ["job_ids"]
    assert schema["properties"]["job_ids"]["maxItems"] == 10
    assert result.is_error is False
    assert result.structured_content is not None
    results = result.structured_content["results"]
    assert [r["job_id"] for r in results] == [JOB_ID, OTHER_ID]
    assert results[0]["missing_skills"] == ["aws", "redis", "kafka"]
    assert isinstance(result.content[0], TextContent)
    assert single.structured_content is not None
    assert len(single.structured_content["results"]) == 1


async def test_score_fit_without_a_resume_is_an_error_result(api: respx.MockRouter) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json())
    async with Client(build_server(ApiClient(API_URL))) as mcp:
        result = await mcp.call_tool("score_fit", {"job_ids": [JOB_ID]})
    assert result.is_error is True
