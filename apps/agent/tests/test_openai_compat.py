"""The OpenAI-compatible provider against a mocked chat-completions endpoint."""

import json
from typing import Any

import httpx
import pytest
import respx

from codehired_agent.config import Settings
from codehired_agent.providers import OpenAICompatProvider, provider_from_settings
from codehired_agent.providers.base import (
    JsonSchema,
    Message,
    ProviderError,
    ProviderRateLimited,
    ProviderUnavailable,
    ToolCall,
    ToolSpec,
)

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
