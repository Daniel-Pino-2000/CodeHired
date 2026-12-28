"""The OpenAI-compatible provider against a mocked chat-completions endpoint."""

import json
from collections.abc import AsyncIterator
from dataclasses import replace
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
from pydantic import BaseModel

from codehired_agent.config import Settings
from codehired_agent.fitcheck import FitCheckError, extract_requirements
from codehired_agent.hosted import GROQ_BASE_URL
from codehired_agent.models import JobDetail
from codehired_agent.providers import OpenAICompatProvider, provider_from_settings
from codehired_agent.providers.base import (
    MAX_ANSWER_TOKENS,
    JsonSchema,
    Message,
    ProviderError,
    ProviderRateLimited,
    ProviderTooLarge,
    ProviderUnavailable,
    ToolCall,
    ToolSpec,
    Usage,
)
from codehired_agent.resume_parse import parse_resume
from codehired_agent.structured import CUT_OFF_MESSAGE, ask_json
from codehired_agent.tailor import OVER_BUDGET, RESUME_TOO_LARGE, UNREADABLE, TailorError
from tests.conftest import job_detail_json

BASE_URL = "http://llm.test/v1/"
SEARCH = ToolSpec(
    name="search_jobs",
    description="Search jobs.",
    parameters={"type": "object", "properties": {"text": {"type": "string"}}},
)
SIGNATURE = {"extra_content": {"google": {"thought_signature": "c2lnbmF0dXJl"}}}


def completion(message: dict[str, Any], usage: dict[str, int] | None = None) -> dict[str, Any]:
    return {
        "choices": [{"index": 0, "message": message, "finish_reason": "stop"}],
        "usage": usage or {"prompt_tokens": 120, "completion_tokens": 15},
    }


@pytest.fixture
def llm() -> Any:
    with respx.mock(base_url=BASE_URL, assert_all_mocked=True) as router:
        yield router


async def test_sends_messages_and_tools_and_parses_tool_calls(llm: respx.MockRouter) -> None:
    route = llm.post("chat/completions").respond(
        json=completion(
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "search_jobs", "arguments": '{"text": "python"}'},
                        **SIGNATURE,
                    }
                ],
            }
        )
    )
    provider = OpenAICompatProvider(BASE_URL, "gemini-test", "key-123")
    earlier = ToolCall(
        id="call_0", name="search_jobs", arguments={}, raw_arguments="{}", extra=SIGNATURE
    )
    response = await provider.complete(
        [
            Message(role="system", content="Be brief."),
            Message(role="user", content="python jobs"),
            Message(role="assistant", tool_calls=(earlier,)),
            Message(role="tool", content="[]", tool_call_id="call_0", name="search_jobs"),
        ],
        [SEARCH],
    )

    request = route.calls.last.request
    assert request.headers["authorization"] == "Bearer key-123"
    body = json.loads(request.content)
    assert body["model"] == "gemini-test"
    assert body["tool_choice"] == "auto"
    assert body["tools"][0]["function"]["name"] == "search_jobs"
    system, user, assistant, tool = body["messages"]
    assert system == {"role": "system", "content": "Be brief."}
    assert user == {"role": "user", "content": "python jobs"}
    # The thought signature goes back exactly as it came
    assert assistant["tool_calls"][0]["extra_content"] == SIGNATURE["extra_content"]
    assert assistant["content"] is None
    assert tool == {
        "role": "tool",
        "tool_call_id": "call_0",
        "name": "search_jobs",
        "content": "[]",
    }

    (tool_call,) = response.tool_calls
    assert tool_call.name == "search_jobs"
    assert tool_call.arguments == {"text": "python"}
    assert tool_call.extra == SIGNATURE
    assert response.usage.input_tokens == 120
    assert response.usage.output_tokens == 15


async def test_parses_a_text_answer_without_an_api_key(llm: respx.MockRouter) -> None:
    route = llm.post("chat/completions").respond(
        json=completion({"role": "assistant", "content": "Hello"})
    )
    response = await OpenAICompatProvider(BASE_URL, "qwen3").complete(
        [Message(role="user", content="hi")], []
    )

    assert response.text == "Hello"
    assert response.tool_calls == ()
    assert "authorization" not in route.calls.last.request.headers
    assert "tools" not in json.loads(route.calls.last.request.content)
    assert "response_format" not in json.loads(route.calls.last.request.content)


async def test_asks_for_structured_output_with_a_schema(llm: respx.MockRouter) -> None:
    route = llm.post("chat/completions").respond(
        json=completion({"role": "assistant", "content": '{"ok": true}'})
    )
    schema = JsonSchema(name="answer", schema={"type": "object"})
    response = await OpenAICompatProvider(BASE_URL, "gpt-oss").complete(
        [Message(role="user", content="hi")], [], response_schema=schema
    )

    assert response.text == '{"ok": true}'
    body = json.loads(route.calls.last.request.content)
    assert body["response_format"] == {
        "type": "json_schema",
        "json_schema": {"name": "answer", "schema": {"type": "object"}, "strict": False},
    }


async def test_invalid_argument_json_is_kept_raw_for_the_loop(llm: respx.MockRouter) -> None:
    llm.post("chat/completions").respond(
        json=completion(
            {
                "role": "assistant",
                "tool_calls": [{"function": {"name": "get_job", "arguments": '{"job_id": '}}],
            }
        )
    )
    response = await OpenAICompatProvider(BASE_URL, "m").complete([], [SEARCH])

    (tool_call,) = response.tool_calls
    assert tool_call.id == "call_0"
    assert tool_call.arguments is None
    assert tool_call.raw_arguments == '{"job_id": '


def tool_use_failed(failed_generation: str) -> dict[str, Any]:
    """Groq's 400 for a tool call whose arguments break the tool's schema."""
    return {
        "error": {
            "message": "Tool call validation failed: parameters for tool search_jobs did not "
            "match schema: errors: [`/state`: 'Texas' does not match pattern '^[A-Za-z]{2}$']",
            "type": "invalid_request_error",
            "code": "tool_use_failed",
            "failed_generation": failed_generation,
        }
    }


async def test_a_tool_call_the_server_refused_goes_back_to_the_loop(
    llm: respx.MockRouter,
) -> None:
    generated = '{"name": "search_jobs", "arguments": {\n  "state": "Texas"\n}}'
    llm.post("chat/completions").respond(400, json=tool_use_failed(generated))

    response = await OpenAICompatProvider(BASE_URL, "m").complete([], [SEARCH])

    (tool_call,) = response.tool_calls
    assert tool_call.id.startswith("call_")
    assert tool_call.name == "search_jobs"
    assert tool_call.arguments == {"state": "Texas"}
    assert json.loads(tool_call.raw_arguments) == {"state": "Texas"}
    assert response.text == ""
    assert response.usage.input_tokens == 0


@pytest.mark.parametrize(
    "body",
    [
        tool_use_failed("I will search for jobs in Texas"),
        tool_use_failed('{"arguments": {"state": "Texas"}}'),
        {"error": {"code": "invalid_request_error", "message": "bad model"}},
        {"error": "not an object"},
    ],
)
async def test_any_other_400_is_still_an_error(llm: respx.MockRouter, body: Any) -> None:
    llm.post("chat/completions").respond(400, json=body)
    with pytest.raises(ProviderError, match="answered 400"):
        await OpenAICompatProvider(BASE_URL, "m").complete([], [SEARCH])


async def test_rate_limit_is_its_own_error(llm: respx.MockRouter) -> None:
    llm.post("chat/completions").respond(429, headers={"Retry-After": "7"})
    with pytest.raises(ProviderRateLimited) as error:
        await OpenAICompatProvider(BASE_URL, "m").complete([], [])
    assert error.value.retry_after == 7
    assert not error.value.daily


def groq_limit(per: str) -> dict[str, Any]:
    return {
        "error": {
            "message": f"Rate limit reached for model `openai/gpt-oss-120b` on tokens per {per}: "
            "Limit 8000, Used 7000, Requested 2700. Please try again in 14.2s.",
            "type": "tokens",
            "code": "rate_limit_exceeded",
        }
    }


@pytest.mark.parametrize(
    ("body", "headers", "daily"),
    [
        (groq_limit("minute (TPM)"), {"x-ratelimit-remaining-requests": "990"}, False),
        (groq_limit("day (TPD)"), {}, True),
        ({"error": "not an object"}, {"x-ratelimit-remaining-requests": "0"}, True),
        ("not json", {}, False),
    ],
)
async def test_a_429_says_whether_a_daily_limit_ran_out(
    llm: respx.MockRouter, body: Any, headers: dict[str, str], daily: bool
) -> None:
    content = {"json": body} if not isinstance(body, str) else {"text": body}
    llm.post("chat/completions").respond(429, headers={"Retry-After": "14", **headers}, **content)
    with pytest.raises(ProviderRateLimited) as error:
        await OpenAICompatProvider(BASE_URL, "m").complete([], [])
    assert error.value.daily is daily


async def test_a_5xx_or_a_timeout_is_unavailable_and_keeps_the_rate_limit_headers(
    llm: respx.MockRouter,
) -> None:
    headers = {
        "Retry-After": "3",
        "x-ratelimit-remaining-requests": "998",
        "x-ratelimit-remaining-tokens": "0",
        "x-request-id": "req_1",
    }
    llm.post("chat/completions").respond(503, headers=headers)
    with pytest.raises(ProviderUnavailable) as error:
        await OpenAICompatProvider(BASE_URL, "m").complete([], [])
    assert not isinstance(error.value, ProviderRateLimited)
    assert error.value.retry_after == 3
    assert error.value.rate_limits == {
        "x-ratelimit-remaining-requests": "998",
        "x-ratelimit-remaining-tokens": "0",
    }

    llm.post("chat/completions").mock(side_effect=httpx.ReadTimeout("slow"))
    with pytest.raises(ProviderUnavailable, match="too long"):
        await OpenAICompatProvider(BASE_URL, "m").complete([], [])


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(500, json={"error": "boom key-123"}),
        httpx.Response(200, text="not json"),
        httpx.Response(200, json={"choices": []}),
    ],
)
async def test_bad_answers_become_readable_errors(
    llm: respx.MockRouter, response: httpx.Response
) -> None:
    llm.post("chat/completions").mock(return_value=response)
    with pytest.raises(ProviderError) as error:
        await OpenAICompatProvider(BASE_URL, "m", "key-123").complete([], [])
    assert "key-123" not in str(error.value)


async def test_an_unreachable_model_is_a_provider_error(llm: respx.MockRouter) -> None:
    llm.post("chat/completions").mock(side_effect=httpx.ConnectError("refused"))
    with pytest.raises(ProviderError, match="could not be reached"):
        await OpenAICompatProvider(BASE_URL, "m").complete([], [])


def test_settings_choose_the_provider() -> None:
    def settings(**values: str) -> Settings:
        return Settings(_env_file=None, **values)  # pyright: ignore[reportCallIssue]

    assert provider_from_settings(settings()) is None
    provider = provider_from_settings(
        settings(agent_base_url="http://localhost:11434/v1/", agent_model="qwen3")
    )
    assert isinstance(provider, OpenAICompatProvider)
    assert provider.model == "qwen3"


# Streaming (#235)


def sse_body(*chunks: Any, done: bool = True) -> bytes:
    lines = [f"data: {json.dumps(chunk)}\n\n" for chunk in chunks]
    if done:
        lines.append("data: [DONE]\n\n")
    return "".join(lines).encode()


def delta(**fields: Any) -> dict[str, Any]:
    return {"choices": [{"index": 0, "delta": fields, "finish_reason": None}]}


def streamed(body: bytes) -> httpx.Response:
    return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, content=body)


async def collect(provider: OpenAICompatProvider, messages: list[Message] | None = None) -> Any:
    items = [item async for item in provider.stream(messages or [], [SEARCH])]
    return [i for i in items if isinstance(i, str)], items[-1]


async def test_streams_text_pieces_then_the_whole_answer(llm: respx.MockRouter) -> None:
    route = llm.post("chat/completions").mock(
        return_value=streamed(
            sse_body(
                delta(role="assistant", content=""),
                delta(content="One remote"),
                delta(content=" job."),
                {"choices": [], "usage": {"prompt_tokens": 200, "completion_tokens": 4}},
            )
        )
    )

    pieces, response = await collect(OpenAICompatProvider(BASE_URL, "m", "key"))

    assert pieces == ["One remote", " job."]
    assert response.text == "One remote job."
    assert response.tool_calls == ()
    assert (response.usage.input_tokens, response.usage.output_tokens) == (200, 4)
    sent = json.loads(route.calls.last.request.content)
    assert sent["stream"] is True
    assert sent["stream_options"] == {"include_usage": True}
    assert sent["tools"][0]["function"]["name"] == "search_jobs"


async def test_puts_streamed_tool_calls_together(llm: respx.MockRouter) -> None:
    first = {"index": 0, "id": "call_a", "type": "function", **SIGNATURE}
    llm.post("chat/completions").mock(
        return_value=streamed(
            sse_body(
                delta(tool_calls=[{**first, "function": {"name": "search_jobs", "arguments": ""}}]),
                delta(tool_calls=[{"index": 0, "function": {"arguments": '{"text": '}}]),
                delta(tool_calls=[{"index": 0, "function": {"arguments": '"python"}'}}]),
                delta(tool_calls=[{"index": 1, "id": "call_b", "function": {"name": "get_job"}}]),
                # Groq sends the usage under `x_groq` in the last chunk
                {**delta(), "x_groq": {"usage": {"prompt_tokens": 90, "completion_tokens": 12}}},
            )
        )
    )

    pieces, response = await collect(OpenAICompatProvider(BASE_URL, "m"))

    assert pieces == []
    search, get_job = response.tool_calls
    assert (search.id, search.name, search.arguments) == (
        "call_a",
        "search_jobs",
        {"text": "python"},
    )
    assert search.raw_arguments == '{"text": "python"}'
    assert search.extra == SIGNATURE
    assert (get_job.id, get_job.name, get_job.arguments) == ("call_b", "get_job", {})
    assert (response.usage.input_tokens, response.usage.output_tokens) == (90, 12)


async def test_a_stream_without_usage_estimates_it(llm: respx.MockRouter) -> None:
    llm.post("chat/completions").mock(
        return_value=streamed(sse_body(delta(content="Hi"), delta(content=" there"), done=False))
    )

    _, response = await collect(
        OpenAICompatProvider(BASE_URL, "m"), [Message(role="user", content="x" * 400)]
    )

    assert response.text == "Hi there"
    assert (response.usage.input_tokens, response.usage.output_tokens) == (100, 2)


async def test_a_refused_stream_raises_before_any_piece(llm: respx.MockRouter) -> None:
    llm.post("chat/completions").respond(
        429, headers={"Retry-After": "14"}, json=groq_limit("day (TPD)")
    )
    with pytest.raises(ProviderRateLimited) as error:
        await collect(OpenAICompatProvider(BASE_URL, "m"))
    assert error.value.daily

    llm.post("chat/completions").respond(503)
    with pytest.raises(ProviderUnavailable, match="answered 503"):
        await collect(OpenAICompatProvider(BASE_URL, "m"))


async def test_a_refused_tool_call_in_a_stream_goes_back_to_the_loop(
    llm: respx.MockRouter,
) -> None:
    generated = '{"name": "search_jobs", "arguments": {"state": "Texas"}}'
    llm.post("chat/completions").mock(
        return_value=streamed(sse_body(tool_use_failed(generated), done=False))
    )

    _, response = await collect(OpenAICompatProvider(BASE_URL, "m"))

    (tool_call,) = response.tool_calls
    assert (tool_call.name, tool_call.arguments) == ("search_jobs", {"state": "Texas"})

    llm.post("chat/completions").respond(400, json=tool_use_failed(generated))
    _, response = await collect(OpenAICompatProvider(BASE_URL, "m"))
    assert response.tool_calls[0].name == "search_jobs"


@pytest.mark.parametrize(
    "body",
    [
        sse_body({"error": {"message": "overloaded"}}),
        b"data: not json\n\n",
        sse_body(delta(tool_calls=[{"index": 0, "function": {"arguments": "{}"}}])),
    ],
)
async def test_a_stream_in_an_unknown_shape_is_an_error(llm: respx.MockRouter, body: bytes) -> None:
    llm.post("chat/completions").mock(return_value=streamed(body))
    with pytest.raises(ProviderError):
        await collect(OpenAICompatProvider(BASE_URL, "m"))


class _BreaksMidway(httpx.AsyncByteStream):
    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield sse_body(delta(content="One remote"), done=False)
        raise httpx.ReadError("connection reset")


async def test_a_stream_cut_off_midway_is_unavailable_after_its_pieces(
    llm: respx.MockRouter,
) -> None:
    llm.post("chat/completions").mock(
        return_value=httpx.Response(
            200, headers={"Content-Type": "text/event-stream"}, stream=_BreaksMidway()
        )
    )
    pieces: list[Any] = []
    with pytest.raises(ProviderUnavailable, match="cut off"):
        async for item in OpenAICompatProvider(BASE_URL, "m").stream([], [SEARCH]):
            pieces.append(item)
    assert pieces == ["One remote"]


# Groq's 400 for a structured answer that didn't parse against `response_format` (#279), in the
# shape its API documents: the model's answer comes back in `failed_generation`
JSON_VALIDATE_FAILED: dict[str, Any] = json.loads(
    (Path(__file__).parent / "fixtures" / "groq_json_validate_failed.json").read_text("utf-8")
)
COUNT_SCHEMA = JsonSchema(
    "answer",
    {"type": "object", "properties": {"count": {"type": "integer"}}, "required": ["count"]},
)
LOW_EFFORT = replace(COUNT_SCHEMA, reasoning_effort="low")


JOB = JobDetail.model_validate(job_detail_json(description="Python and SQL, 3 years."))


class Count(BaseModel):
    count: int


def json_validate_failed(failed_generation: Any) -> dict[str, Any]:
    error = {**JSON_VALIDATE_FAILED["error"], "failed_generation": failed_generation}
    return {"error": error}


async def test_an_answer_the_server_refused_goes_back_to_the_caller_to_check(
    llm: respx.MockRouter, caplog: pytest.LogCaptureFixture
) -> None:
    llm.post("chat/completions").respond(400, json=JSON_VALIDATE_FAILED)

    response = await OpenAICompatProvider(BASE_URL, "m").complete(
        [Message(role="user", content="How many?")], [], response_schema=COUNT_SCHEMA
    )

    assert response.text == JSON_VALIDATE_FAILED["error"]["failed_generation"]
    assert response.tool_calls == ()
    assert response.usage.total == 0
    # The log says which error it was, and nothing the body could have echoed
    assert "answered 400 (code json_validate_failed, type invalid_request_error)" in caplog.text
    assert "seven years" not in caplog.text
    assert "schema" not in caplog.text


@pytest.mark.parametrize("generated", [None, 7, ""])
async def test_a_refused_answer_without_text_comes_back_empty(
    llm: respx.MockRouter, generated: Any
) -> None:
    llm.post("chat/completions").respond(400, json=json_validate_failed(generated))
    response = await OpenAICompatProvider(BASE_URL, "m").complete(
        [], [], response_schema=COUNT_SCHEMA
    )
    assert response.text == ""


@pytest.mark.parametrize(
    ("body", "logged"),
    [
        (
            {"error": {"code": "model_not_found", "type": "invalid_request_error", "message": "x"}},
            "(code model_not_found, type invalid_request_error)",
        ),
        # Only short identifiers are logged: text in their place could echo the request
        (
            {"error": {"code": "the resume says: Jane Doe", "type": ["a"], "message": "x"}},
            "(code -, type -)",
        ),
        ({"error": "not an object"}, "(code -, type -)"),
        ("not json", "(code -, type -)"),
    ],
)
async def test_any_other_400_is_logged_by_its_code_and_type_only(
    llm: respx.MockRouter, caplog: pytest.LogCaptureFixture, body: Any, logged: str
) -> None:
    if isinstance(body, str):
        llm.post("chat/completions").respond(400, text=body)
    else:
        llm.post("chat/completions").respond(400, json=body)
    with pytest.raises(ProviderError, match="answered 400"):
        await OpenAICompatProvider(BASE_URL, "m").complete([], [], response_schema=COUNT_SCHEMA)
    assert f"answered 400 {logged}" in caplog.text
    assert "Jane Doe" not in caplog.text


async def test_a_refused_answer_that_is_valid_needs_no_second_call(llm: respx.MockRouter) -> None:
    route = llm.post("chat/completions").respond(400, json=json_validate_failed('{"count": 7}'))

    answer, usage = await ask_json(
        OpenAICompatProvider(BASE_URL, "m"),
        [Message(role="user", content="How many?")],
        COUNT_SCHEMA,
        Count,
        Usage(),
        10_000,
        UNREADABLE,
        error=TailorError,
        over_budget=OVER_BUDGET,
        too_large=RESUME_TOO_LARGE,
    )

    assert answer.count == 7
    assert usage.total == 0
    assert route.call_count == 1


async def test_a_refused_answer_that_is_not_valid_is_asked_for_once_more(
    llm: respx.MockRouter,
) -> None:
    route = llm.post("chat/completions").mock(
        side_effect=[
            httpx.Response(400, json=json_validate_failed('{"count": "seven"}')),
            httpx.Response(200, json=completion({"role": "assistant", "content": '{"count": 7}'})),
        ]
    )

    answer, _ = await ask_json(
        OpenAICompatProvider(BASE_URL, "m"),
        [Message(role="user", content="How many?")],
        COUNT_SCHEMA,
        Count,
        Usage(),
        10_000,
        UNREADABLE,
        error=TailorError,
        over_budget=OVER_BUDGET,
        too_large=RESUME_TOO_LARGE,
    )

    assert answer.count == 7
    retry = json.loads(route.calls.last.request.content)["messages"]
    # The refused answer goes back with the correction
    assert [m["role"] for m in retry] == ["user", "assistant", "user"]
    assert "not valid" in retry[-1]["content"]


# --- Answers cut off at the completion limit (#316) --------------------------------------------


def cut_off_with_200(content: str) -> httpx.Response:
    """Groq's other answer to a cut-off: 200, `finish_reason: "length"`, the JSON closed for the
    model, so it reads as a whole one."""
    body = completion({"role": "assistant", "content": content})
    body["choices"][0]["finish_reason"] = "length"
    return httpx.Response(200, json=body)


@pytest.fixture
def groq() -> Any:
    with respx.mock(base_url=GROQ_BASE_URL, assert_all_mocked=True) as router:
        yield router


async def ask_count(base_url: str, schema: JsonSchema = COUNT_SCHEMA) -> int:
    answer, _ = await ask_json(
        OpenAICompatProvider(base_url, "m"),
        [Message(role="user", content="How many?")],
        schema,
        Count,
        Usage(),
        10_000,
        UNREADABLE,
        error=TailorError,
        over_budget=OVER_BUDGET,
        too_large=RESUME_TOO_LARGE,
    )
    return answer.count


def sent(route: respx.Route) -> list[dict[str, Any]]:
    return [json.loads(c.request.content) for c in route.calls]


async def test_groq_is_told_the_limit_and_the_effort_of_a_structured_answer(
    groq: respx.MockRouter,
) -> None:
    route = groq.post("chat/completions").respond(
        json=completion({"role": "assistant", "content": '{"count": 7}'})
    )
    await ask_count(GROQ_BASE_URL)
    await ask_count(GROQ_BASE_URL, replace(COUNT_SCHEMA, max_tokens=900, reasoning_effort="low"))
    await OpenAICompatProvider(GROQ_BASE_URL, "m").complete([], [SEARCH])

    default, low, chat = sent(route)
    # No effort sent: the model's default
    assert default["max_completion_tokens"] == MAX_ANSWER_TOKENS
    assert "reasoning_effort" not in default
    assert (low["max_completion_tokens"], low["reasoning_effort"]) == (900, "low")
    # A chat step is as before
    assert "max_completion_tokens" not in chat


async def test_a_long_prompt_leaves_room_for_itself_in_the_minute(groq: respx.MockRouter) -> None:
    """Groq answers 413 when the prompt and the limit pass the free plan's 8,000 tokens a minute."""
    route = groq.post("chat/completions").respond(
        json=completion({"role": "assistant", "content": '{"count": 7}'})
    )
    provider = OpenAICompatProvider(GROQ_BASE_URL, "m")
    for size in (3_000, 6_000):
        message = Message(role="user", content="code " * size)
        await provider.complete([message], [], response_schema=COUNT_SCHEMA)
    await provider.complete([message], [], response_schema=LOW_EFFORT.after_cut_off())

    # With little room, a schema that asks for it reasons briefly from the start (#318)
    brief = replace(COUNT_SCHEMA, brief_when_tight=True)
    for size in (600, 6_000):
        message = Message(role="user", content="code " * size)
        await provider.complete([message], [], response_schema=brief)

    *plain, roomy, tight = sent(route)
    assert "reasoning_effort" not in plain[1]
    assert "reasoning_effort" not in roomy
    long, longer, retry = [body["max_completion_tokens"] for body in plain]
    assert 4_600 < long < 5_000
    assert 1_400 < longer < 2_000
    # Asking again doesn't ask for more than there is (#329)
    assert retry == longer
    assert (tight["reasoning_effort"], tight["max_completion_tokens"]) == ("low", longer)


async def test_a_prompt_that_leaves_no_room_is_not_sent(groq: respx.MockRouter) -> None:
    message = Message(role="user", content="code " * 7_500)
    with pytest.raises(ProviderTooLarge, match="too much text"):
        await OpenAICompatProvider(GROQ_BASE_URL, "m").complete(
            [message], [], response_schema=COUNT_SCHEMA
        )
    assert not groq.calls


async def test_a_413_says_so_in_plain_words(llm: respx.MockRouter) -> None:
    llm.post("chat/completions").respond(413, json={"error": {"message": "Request too large"}})
    provider = OpenAICompatProvider(BASE_URL, "m")
    with pytest.raises(ProviderTooLarge) as failed:
        await provider.complete([], [])
    assert "413" not in str(failed.value)
    with pytest.raises(ProviderTooLarge):
        async for _ in provider.stream([], []):
            pass


async def test_other_servers_get_neither(llm: respx.MockRouter) -> None:
    """Ollama refuses `reasoning_effort` on models without effort levels, and has no low limit."""
    route = llm.post("chat/completions").mock(
        side_effect=[
            cut_off_with_200('{"count": 1}'),
            httpx.Response(200, json=completion({"role": "assistant", "content": '{"count": 7}'})),
        ]
    )
    assert await ask_count(BASE_URL, replace(COUNT_SCHEMA, reasoning_effort="low")) == 7
    for body in sent(route):
        assert set(body) == {"model", "messages", "response_format"}


@pytest.mark.parametrize(
    "first",
    [
        # The reasoning took it all, or the JSON stops midway
        httpx.Response(400, json=json_validate_failed("")),
        httpx.Response(400, json=json_validate_failed('{"count": 7, "note": "a } in')),
        httpx.Response(400, json=json_validate_failed('{"notes": [{"a": 1}')),
        # Valid on its face, but it isn't what the model was going to say
        cut_off_with_200('{"count": 1}'),
        cut_off_with_200(""),
    ],
    ids=["empty", "open string", "open bracket", "closed for it", "empty 200"],
)
async def test_a_cut_off_answer_is_asked_for_again_with_less_reasoning(
    groq: respx.MockRouter, first: httpx.Response
) -> None:
    route = groq.post("chat/completions").mock(
        side_effect=[
            first,
            httpx.Response(200, json=completion({"role": "assistant", "content": '{"count": 7}'})),
        ]
    )
    assert await ask_count(GROQ_BASE_URL) == 7

    before, retry = sent(route)
    assert "reasoning_effort" not in before
    assert retry["reasoning_effort"] == "low"
    assert retry["max_completion_tokens"] == before["max_completion_tokens"]
    # Half an answer isn't sent back
    assert retry["messages"] == [
        *before["messages"],
        {"role": "user", "content": CUT_OFF_MESSAGE},
    ]


async def test_with_little_reasoning_already_the_retry_gets_more_room(
    groq: respx.MockRouter,
) -> None:
    route = groq.post("chat/completions").mock(
        side_effect=[
            cut_off_with_200('{"count": 1}'),
            httpx.Response(200, json=completion({"role": "assistant", "content": '{"count": 7}'})),
        ]
    )
    assert await ask_count(GROQ_BASE_URL, LOW_EFFORT) == 7

    before, retry = sent(route)
    assert retry["reasoning_effort"] == before["reasoning_effort"] == "low"
    # All the minute's, less the prompt
    assert before["max_completion_tokens"] < retry["max_completion_tokens"] < 8_000


async def test_an_answer_cut_off_twice_is_an_error(groq: respx.MockRouter) -> None:
    route = groq.post("chat/completions").mock(
        side_effect=[cut_off_with_200('{"count": 1}'), cut_off_with_200('{"count": 1}')]
    )
    with pytest.raises(TailorError, match="could not be read"):
        await ask_count(GROQ_BASE_URL)
    assert route.call_count == 2


async def test_the_fit_check_asks_a_cut_off_answer_again_with_less_reasoning(
    groq: respx.MockRouter,
) -> None:
    report = completion({"role": "assistant", "content": '{"findings": [], "not_stated": []}'})
    route = groq.post("chat/completions").mock(
        side_effect=[
            cut_off_with_200('{"findings": [], "not_stated": []}'),
            httpx.Response(200, json=report),
        ]
    )
    await extract_requirements(OpenAICompatProvider(GROQ_BASE_URL, "m"), JOB, token_budget=24_000)

    before, retry = sent(route)
    assert "reasoning_effort" not in before
    assert retry["reasoning_effort"] == "low"


async def test_a_resume_is_read_with_little_reasoning(groq: respx.MockRouter) -> None:
    route = groq.post("chat/completions").respond(
        json=completion({"role": "assistant", "content": '{"name": "Ana Smith"}'})
    )
    provider = OpenAICompatProvider(GROQ_BASE_URL, "m")
    await parse_resume(provider, "Ana Smith", uploaded_at="", token_budget=24_000)

    [body] = sent(route)
    assert body["reasoning_effort"] == "low"
    assert body["max_completion_tokens"] == MAX_ANSWER_TOKENS


async def test_the_fit_check_asks_once_more_after_a_refused_answer(llm: respx.MockRouter) -> None:
    route = llm.post("chat/completions").mock(
        side_effect=[
            httpx.Response(400, json=json_validate_failed("")),
            httpx.Response(400, json=json_validate_failed("")),
        ]
    )
    with pytest.raises(FitCheckError, match="could not be read"):
        await extract_requirements(OpenAICompatProvider(BASE_URL, "m"), JOB, token_budget=100_000)
    assert route.call_count == 2
    assert [m["role"] for m in json.loads(route.calls.last.request.content)["messages"]] == [
        "system",
        "user",
        "user",
    ]
