"""The agent loop with a scripted model: tool choice, parallel calls, guards and the trajectory."""

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest
import respx
from mcp import Client
from mcp.types import CallToolResult, ListToolsResult, TextContent, Tool

from codehired_agent.api_client import ApiClient
from codehired_agent.loop import Guards, model_daily_limit_message, run_agent
from codehired_agent.mcp_server import TOOLS_VERSION, build_server
from codehired_agent.pending import PendingActionStore
from codehired_agent.prompts import SYSTEM_PROMPT_VERSION
from codehired_agent.providers.base import (
    TOO_LARGE_MESSAGE,
    ChatResponse,
    Message,
    ProviderTooLarge,
    ToolCall,
)
from codehired_agent.providers.scripted import ScriptedProvider, answer, call, tools
from codehired_agent.trajectory import Trajectory, TrajectoryLog
from tests.conftest import API_URL, job_detail_json, job_json, me_json, page_json

TOKEN = "secret-session-token"
JOB_IDS = ["job-a", "job-b", "job-c"]
REQUEST = "Find remote Python jobs posted this week and tell me which fits me best"


def mock_jobs_api(api: respx.MockRouter) -> None:
    api.get("/jobs", name="search").respond(
        json=page_json(*(job_json(id=i, title=f"Python Engineer {i}") for i in JOB_IDS))
    )
    for job_id in JOB_IDS:
        api.get(f"/jobs/{job_id}").respond(json=job_detail_json(id=job_id))
    api.get("/jobs/missing").respond(404, json={"error": "Not found"})
    api.get("/me/profile").respond(
        json={"skills": ["python", "django"], "desiredLevels": [], "desiredWorkplaces": []}
    )


def server(token: str | None = TOKEN) -> Any:
    return build_server(ApiClient(API_URL, session_token=token), pending=PendingActionStore())


def last_tool_results(messages: list[Message]) -> list[str]:
    results: list[str] = []
    for message in reversed(messages):
        if message.role != "tool":
            break
        results.insert(0, message.content)
    return results


def score_every_job_found(messages: list[Message]) -> ChatResponse:
    """Step 2 of the example: one score_fit call for every job search_jobs returned."""
    found = json.loads(last_tool_results(messages)[0])
    return tools(call("score_fit", job_ids=[job["id"] for job in found["jobs"]]))


async def test_example_request_searches_then_scores_the_jobs_then_answers(
    api: respx.MockRouter, tmp_path: Path
) -> None:
    mock_jobs_api(api)
    provider = ScriptedProvider(
        [
            tools(call("search_jobs", technology="python", workplace="remote", posted_within="7d")),
            score_every_job_found,
            answer("Python Engineer job-a fits you best: 2 of its 7 skills match."),
        ]
    )
    async with Client(server()) as session:
        result = await run_agent(provider, session, REQUEST)

    assert result.stop_reason == "answer"
    assert result.answer.startswith("Python Engineer job-a fits you best")
    trajectory = result.trajectory
    assert trajectory.tool_names == ["search_jobs", "score_fit"]
    assert [len(s.tools) for s in trajectory.steps] == [1, 1, 0]
    assert trajectory.steps[0].tools[0].arguments == {
        "technology": "python",
        "workplace": "remote",
        "posted_within": "7d",
    }
    assert trajectory.steps[1].tools[0].arguments == {"job_ids": JOB_IDS}
    # The scores score_fit returned, which the answer's are checked against
    scored = trajectory.steps[1].tools[0].scores
    assert scored is not None and list(scored) == JOB_IDS
    assert trajectory.unverified_scores == []
    assert all(t.ok and t.result_chars > 0 for s in trajectory.steps for t in s.tools)
    assert trajectory.input_tokens == 300
    assert trajectory.output_tokens == 30
    assert trajectory.tools_version == TOOLS_VERSION
    assert trajectory.prompt_version == SYSTEM_PROMPT_VERSION
    assert api.routes["search"].calls.last.request.url.params["technology"] == "python"

    # The model saw the system prompt, the five tools, and every result before it answered
    first, last = provider.requests[0], provider.requests[-1]
    assert first.messages[0].role == "system"
    assert first.messages[-1].content == REQUEST
    assert {t.name for t in first.tools} == {
        "search_jobs",
        "get_job",
        "score_fit",
        "list_applications",
        "get_my_profile",
        "save_application",
    }
    (scores,) = [json.loads(text) for text in last_tool_results(last.messages)]
    assert [s["job_id"] for s in scores["results"]] == JOB_IDS

    # The record is one JSON line, with no session token in it
    log_path = tmp_path / "trajectories.jsonl"
    TrajectoryLog(log_path).write(trajectory)
    line = log_path.read_text(encoding="utf-8")
    assert TOKEN not in line
    assert Trajectory.model_validate_json(line).tool_names == trajectory.tool_names


def search_again(_: list[Message]) -> ChatResponse:
    return tools(call("search_jobs", text="python"))


async def test_a_model_that_keeps_calling_tools_stops_at_the_step_limit(
    api: respx.MockRouter,
) -> None:
    mock_jobs_api(api)
    provider = ScriptedProvider.repeat(search_again)
    async with Client(server()) as session:
        result = await run_agent(provider, session, REQUEST)

    assert result.stop_reason == "step_limit"
    assert result.answer.startswith("I stopped after 8 steps without reaching an answer.")
    assert len(provider.requests) == 8
    assert len(result.trajectory.steps) == 8
    # The calls asked for on the last step are logged but never run
    assert result.trajectory.steps[-1].tools[0].skipped
    assert api.routes["search"].call_count == 7


async def test_the_token_budget_stops_the_loop_before_the_next_model_call(
    api: respx.MockRouter,
) -> None:
    mock_jobs_api(api)
    provider = ScriptedProvider.repeat(search_again)
    async with Client(server()) as session:
        result = await run_agent(provider, session, REQUEST, guards=Guards(token_budget=250))

    # 110 tokens a call: the third crosses 250, so no fourth call starts
    assert result.stop_reason == "token_budget"
    assert "budget of 250 tokens" in result.answer
    assert len(provider.requests) == 3


async def test_tool_errors_go_back_to_the_model_as_results(api: respx.MockRouter) -> None:
    mock_jobs_api(api)
    bad_json = ToolCall(id="bad", name="get_job", arguments=None, raw_arguments='{"job_id": ')
    provider = ScriptedProvider(
        [
            tools(call("get_job", job_id="missing"), call("no_such_tool"), bad_json),
            answer("That job is gone."),
        ]
    )
    async with Client(server()) as session:
        result = await run_agent(provider, session, "Show me job missing")

    assert result.stop_reason == "answer"
    missing, unknown, invalid = result.trajectory.steps[0].tools
    assert not missing.ok and "No job with id missing" in (missing.error or "")
    assert not unknown.ok
    assert not invalid.ok and invalid.arguments == '{"job_id": '
    results = last_tool_results(provider.requests[1].messages)
    assert "No job with id missing" in results[0]
    assert "not a JSON object" in results[2]


async def test_a_provider_error_ends_the_request_with_a_readable_answer(
    api: respx.MockRouter,
) -> None:
    async with Client(server()) as session:
        result = await run_agent(ScriptedProvider([]), session, REQUEST)

    assert result.stop_reason == "provider_error"
    assert result.answer.startswith("I could not reach the language model")
    assert result.trajectory.error


async def test_a_chat_too_long_for_the_model_says_so(api: respx.MockRouter) -> None:
    class TooLarge(ScriptedProvider):
        async def complete(self, *args: Any, **kwargs: Any) -> Any:
            raise ProviderTooLarge

    async with Client(server()) as session:
        result = await run_agent(TooLarge([]), session, REQUEST)

    # The model was reached, so it isn't said to be out of reach (#329)
    assert result.stop_reason == "provider_error"
    assert result.answer == TOO_LARGE_MESSAGE


@pytest.mark.parametrize(
    ("retry_after", "wait"),
    [
        # No retry-after, or Groq's few seconds or 864 s until the next token or request frees up:
        # a chat needs about three requests, about an hour of refill
        (None, "about an hour"),
        (3.0, "about an hour"),
        (864.0, "about an hour"),
        (3600.0, "about an hour"),
        # A longer retry-after is said as it is, in whole hours
        (3601.0, "about 2 hours"),
        (7 * 3600.0, "about 7 hours"),
    ],
)
def test_the_daily_limit_message_says_the_window_rolls_and_how_long_to_wait(
    retry_after: float | None, wait: str
) -> None:
    message = model_daily_limit_message(retry_after)

    assert message.endswith(f"try again in {wait}.")
    assert "last 24 hours" in message
    assert "00:00" not in message


async def test_save_application_returns_a_pending_action_and_writes_nothing(
    api: respx.MockRouter,
) -> None:
    mock_jobs_api(api)
    api.get("/auth/me").respond(json=me_json())
    api.get("/me/applications").respond(json={"data": [], "total": 0})
    write = api.post("/me/applications")
    provider = ScriptedProvider(
        [
            tools(call("save_application", job_id="job-a", status="applied")),
            answer("Please confirm saving Python Engineer job-a as applied."),
        ]
    )
    async with Client(server()) as session:
        result = await run_agent(provider, session, "Save job-a as applied")

    assert len(result.pending_actions) == 1
    assert result.trajectory.pending_action_ids == [result.pending_actions[0].id]
    assert not write.called


class SlowTools:
    """A tool session that records how many calls run at once."""

    def __init__(self, delay: float = 0.05) -> None:
        self.delay = delay
        self.running = 0
        self.most_at_once = 0

    async def list_tools(self) -> ListToolsResult:
        return ListToolsResult(
            tools=[Tool(name="score_fit", input_schema={"type": "object", "properties": {}})]
        )

    async def call_tool(self, name: str, arguments: dict[str, Any] | None = None) -> CallToolResult:
        self.running += 1
        self.most_at_once = max(self.most_at_once, self.running)
        await asyncio.sleep(self.delay)
        self.running -= 1
        return CallToolResult(content=[TextContent(type="text", text=f"{name} {arguments}")])


async def test_several_tool_calls_in_one_step_run_concurrently() -> None:
    tools_session = SlowTools()
    provider = ScriptedProvider(
        [tools(*(call("score_fit", job_id=i) for i in JOB_IDS)), answer("Done.")]
    )
    result = await run_agent(provider, tools_session, REQUEST)

    assert tools_session.most_at_once == 3
    # Results come back in the order the model asked for them
    assert [m.content for m in provider.requests[1].messages if m.role == "tool"] == [
        f"score_fit {{'job_id': '{i}'}}" for i in JOB_IDS
    ]
    assert result.stop_reason == "answer"


async def test_a_slow_tool_times_out_into_an_error_result() -> None:
    provider = ScriptedProvider([tools(call("score_fit", job_id="a")), answer("Sorry.")])
    result = await run_agent(
        provider, SlowTools(delay=1), REQUEST, guards=Guards(tool_timeout_seconds=0.01)
    )

    record = result.trajectory.steps[0].tools[0]
    assert not record.ok
    assert "took longer than" in (record.error or "")


def rank_with_an_invented_fifth_job(messages: list[Message]) -> ChatResponse:
    """The answer of #259: the jobs score_fit scored, with their scores, and one it never scored."""
    (scored,) = [json.loads(text) for text in last_tool_results(messages)]
    rows = [
        f"| Python Engineer {r['job_id']} | Acme | {r['score']} | {' '.join(r['missing_skills'])} |"
        for r in scored["results"]
    ]
    return answer(
        "\n".join(
            [
                "| Job | Company | Fit score | Missing skills |",
                "| --- | --- | --- | --- |",
                *rows,
                "| Sr. Web Developer – React & Integrations | Concentrix | 37 | react |",
            ]
        )
    )


async def test_a_score_no_tool_returned_is_taken_out_of_the_answer(
    api: respx.MockRouter,
) -> None:
    mock_jobs_api(api)
    api.get("/jobs", name="search").respond(
        json=page_json(
            *(job_json(id=i, title=f"Python Engineer {i}") for i in JOB_IDS),
            job_json(
                id="job-x", title="Sr. Web Developer – React & Integrations", company="Concentrix"
            ),
        )
    )
    provider = ScriptedProvider(
        [
            tools(call("search_jobs", technology="python")),
            tools(call("score_fit", job_ids=JOB_IDS)),
            rank_with_an_invented_fifth_job,
        ]
    )
    async with Client(server()) as session:
        result = await run_agent(provider, session, REQUEST)

    said = result.trajectory.steps[-1].model.text
    assert "| Concentrix | 37 |" in said
    # The scored rows stay as the model wrote them; the invented score goes
    assert result.answer.splitlines()[2:5] == said.splitlines()[2:5]
    assert "| Concentrix | not scored |" in result.answer
    assert "corrected fit scores" in result.answer
    (problem,) = result.trajectory.unverified_scores
    assert (problem.problem, problem.said, problem.job_id) == ("not_scored", 37, "job-x")


async def test_a_score_from_an_earlier_answer_may_be_repeated(api: respx.MockRouter) -> None:
    mock_jobs_api(api)
    history = [
        Message(role="user", content=REQUEST),
        Message(role="assistant", content="Python Engineer job-a fits best: 64/100."),
    ]
    provider = ScriptedProvider([answer("As I said, job-a scored 64/100.")])
    async with Client(server()) as session:
        result = await run_agent(provider, session, "Which was best?", history)

    assert result.answer == "As I said, job-a scored 64/100."
    assert result.trajectory.unverified_scores == []
