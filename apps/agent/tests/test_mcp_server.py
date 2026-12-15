"""The tools through an in-process MCP client, as Claude Desktop or the agent loop sees them."""

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
from mcp import Client
from mcp.types import CallToolResult, TextContent

from codehired_agent.api_client import ApiClient
from codehired_agent.mcp_server import TOOLS_VERSION, build_server
from codehired_agent.tools.job import DESCRIPTION_START
from codehired_agent.tools.search import US_STATES
from tests.conftest import API_URL, job_detail_json, job_json, page_json

JOB_ID = "5f0c6a9e-1b2c-4d3e-8f90-123456789abc"


async def call(name: str, arguments: dict[str, Any]) -> CallToolResult:
    async with Client(build_server(ApiClient(API_URL))) as client:
        return await client.call_tool(name, arguments)


def text_of(result: CallToolResult) -> str:
    assert len(result.content) == 1
    content = result.content[0]
    assert isinstance(content, TextContent)
    return content.text


async def test_lists_the_read_tools_with_enums_and_annotations() -> None:
    async with Client(build_server(ApiClient(API_URL))) as client:
        tools = {tool.name: tool for tool in (await client.list_tools()).tools}

    assert set(tools) == {
        "search_jobs",
        "get_job",
        "score_fit",
        "list_applications",
        "get_my_profile",
    }
    search = tools["search_jobs"]
    properties = search.input_schema["properties"]
    assert set(properties) == {
        "text",
        "technology",
        "level",
        "workplace",
        "employment_type",
        "posted_within",
        "state",
        "min_salary",
        "has_salary",
        "source",
        "company",
        "sort",
        "limit",
        "offset",
    }
    assert search.input_schema.get("required", []) == []
    assert '"remote"' in json.dumps(properties["workplace"])
    assert '"senior"' in json.dumps(properties["level"])
    assert '"7d"' in json.dumps(properties["posted_within"])
    assert tools["get_job"].input_schema["required"] == ["job_id"]
    assert search.output_schema is not None
    assert set(search.output_schema["properties"]) == {"total", "offset", "jobs"}
    for tool in tools.values():
        assert tool.description and "Use it" in tool.description
        assert tool.annotations is not None
        assert tool.annotations.read_only_hint is True
        assert tool.annotations.destructive_hint is False


async def test_server_reports_the_tools_version() -> None:
    async with Client(build_server(ApiClient(API_URL))) as client:
        assert client.server_info.version == TOOLS_VERSION  # pyright: ignore[reportOptionalMemberAccess]


async def test_remote_python_jobs_reach_the_api_as_filters(api: respx.MockRouter) -> None:
    route = api.get("/jobs").respond(json=page_json(job_json(), total=1))

    result = await call("search_jobs", {"technology": "python", "workplace": "remote"})

    assert not result.is_error
    assert dict(route.calls.last.request.url.params) == {
        "technology": "python",
        "workplace": "remote",
        "limit": "10",
        "offset": "0",
    }
    assert "\n" not in text_of(result)  # compact JSON
    body = json.loads(text_of(result))
    assert body["total"] == 1
    assert body["jobs"][0]["id"] == JOB_ID
    assert "description" not in body["jobs"][0]
    assert result.structured_content == body


async def test_search_with_several_technologies(api: respx.MockRouter) -> None:
    route = api.get("/jobs").respond(json=page_json())

    await call("search_jobs", {"technology": "Python, react", "posted_within": "7d"})

    params = route.calls.last.request.url.params
    assert params["technology"] == "python,react"
    assert params["postedWithin"] == "7d"


async def test_search_with_several_levels_and_workplaces(api: respx.MockRouter) -> None:
    route = api.get("/jobs").respond(json=page_json())

    result = await call(
        "search_jobs",
        {"level": ["intern", "junior"], "workplace": "remote, hybrid", "employment_type": []},
    )

    assert not result.is_error
    params = route.calls.last.request.url.params
    assert params["level"] == "intern,junior"
    assert params["workplace"] == "remote,hybrid"
    assert "employmentType" not in params


@pytest.mark.parametrize(
    ("state", "code"),
    [
        ("Florida", "FL"),
        ("new york", "NY"),
        ("fl", "FL"),
        ("D.C.", "DC"),
        ("new-york", "NY"),
        ("Washington DC", "DC"),
        ("Washington, D.C.", "DC"),
        ("washington", "WA"),
        ("north_carolina", "NC"),
        ("  North   Dakota ", "ND"),
    ],
)
async def test_a_state_name_or_code_searches_that_state(
    api: respx.MockRouter, state: str, code: str
) -> None:
    route = api.get("/jobs").respond(json=page_json())

    result = await call("search_jobs", {"text": "AI Engineer", "state": state})

    assert not result.is_error
    assert route.calls.last.request.url.params["state"] == code


async def test_an_unknown_state_is_an_error_that_gives_the_format(api: respx.MockRouter) -> None:
    result = await call("search_jobs", {"state": "Ontario"})

    assert result.is_error
    assert "two-letter US state code" in text_of(result)
    assert not api.calls


async def test_the_state_argument_has_no_pattern_for_the_provider_to_enforce() -> None:
    # Groq checks tool arguments against the schema; a pattern would refuse "Florida" there
    async with Client(build_server(ApiClient(API_URL))) as client:
        listed = await client.list_tools()
    search = next(t for t in listed.tools if t.name == "search_jobs")
    state = search.input_schema["properties"]["state"]
    assert "pattern" not in json.dumps(state)
    assert "Two-letter US state code" in json.dumps(state)


def test_the_state_table_matches_the_shared_one() -> None:
    shared = Path(__file__).parents[3] / "packages" / "shared" / "us-states.json"
    assert json.loads(shared.read_text(encoding="utf-8")) == US_STATES


async def test_an_invented_enum_value_is_an_error_result(api: respx.MockRouter) -> None:
    result = await call("search_jobs", {"workplace": "on the moon"})

    assert result.is_error
    assert "workplace" in text_of(result)
    assert not api.calls


async def test_get_job_returns_the_wrapped_posting(api: respx.MockRouter) -> None:
    api.get(f"/jobs/{JOB_ID}").respond(json=job_detail_json())

    result = await call("get_job", {"job_id": JOB_ID})

    assert not result.is_error
    assert DESCRIPTION_START in text_of(result)


async def test_unknown_job_is_a_readable_error_result(api: respx.MockRouter) -> None:
    api.get("/jobs/123").respond(404, json={"error": "Job not found"})

    result = await call("get_job", {"job_id": "123"})

    assert result.is_error
    assert "No job with id 123" in text_of(result)


async def test_api_down_is_a_readable_error_result(api: respx.MockRouter) -> None:
    api.get("/jobs").mock(side_effect=httpx.ConnectError("refused"))

    result = await call("search_jobs", {})

    assert result.is_error
    assert "Could not reach the CodeHired API" in text_of(result)
