"""One provider for every OpenAI-compatible chat-completions endpoint.

Gemini (Google's OpenAI compatibility layer), Ollama, Groq and OpenRouter all accept this format, so
`AGENT_BASE_URL`, `AGENT_MODEL` and `AGENT_API_KEY` pick the model. Plain httpx, no SDK: the
request and response shapes are the part worth seeing.
"""

import json
import uuid
from typing import Any, cast

import httpx

from codehired_agent.providers.base import (
    ChatResponse,
    JsonSchema,
    Message,
    ProviderError,
    ProviderRateLimited,
    ProviderUnavailable,
    ToolCall,
    ToolSpec,
    Usage,
)

DEFAULT_TIMEOUT = httpx.Timeout(90.0, connect=10.0)

# Server-side failures that a later attempt can get past
_TRANSIENT_STATUSES = frozenset({500, 502, 503, 504})

# A tool call's standard fields; anything else is provider data to send back as it came
_CALL_FIELDS = ("id", "type", "function", "index")


class OpenAICompatProvider:
    def __init__(
        self,
        base_url: str,
        model: str,
        api_key: str = "",
        *,
        timeout: httpx.Timeout = DEFAULT_TIMEOUT,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._url = base_url.rstrip("/") + "/chat/completions"
        self._model = model
        self._api_key = api_key
        self._timeout = timeout
        self._transport = transport

    @property
    def model(self) -> str:
        return self._model

    async def complete(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        *,
        response_schema: JsonSchema | None = None,
    ) -> ChatResponse:
        body: dict[str, Any] = {
            "model": self._model,
            "messages": [_message_json(m) for m in messages],
        }
        if tools:
            body["tools"] = [_tool_json(t) for t in tools]
            body["tool_choice"] = "auto"
        if response_schema:
            # OpenAI's structured outputs, which Groq, Ollama and Gemini's compatibility layer
            # accept. Not strict: strict mode needs every field required and refuses some schema
            # keywords on some models, and the caller validates the answer anyway.
            body["response_format"] = {
                "type": "json_schema",
                "json_schema": {
                    "name": response_schema.name,
                    "schema": response_schema.schema,
                    "strict": False,
                },
            }
        headers = {"Authorization": f"Bearer {self._api_key}"} if self._api_key else {}
        try:
            async with httpx.AsyncClient(timeout=self._timeout, transport=self._transport) as http:
                response = await http.post(self._url, json=body, headers=headers)
        except httpx.TimeoutException as exc:
            raise ProviderUnavailable("The model took too long to answer.") from exc
        except httpx.HTTPError as exc:
            raise ProviderUnavailable("The model could not be reached.") from exc

        if response.status_code == 429:
            limits = _rate_limits(response)
            raise ProviderRateLimited(
                "The model's rate limit was reached. Try again in a minute.",
                _retry_after(response),
                limits,
                daily=_is_daily_limit(response, limits),
            )
        if response.status_code in _TRANSIENT_STATUSES:
            raise ProviderUnavailable(
                f"The model's API answered {response.status_code}.",
                _retry_after(response),
                _rate_limits(response),
            )
        if response.status_code == 400:
            rejected = _rejected_tool_call(response)
            if rejected:
                return rejected
        if response.status_code >= 400:
            # The status only: error bodies can echo the request, and the request is not a log
            raise ProviderError(f"The model's API answered {response.status_code}.")
        try:
            return _parse_response(response.json())
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise ProviderError("The model's API sent an answer in an unknown format.") from exc


def _tool_json(tool: ToolSpec) -> dict[str, Any]:
    return {
        "type": "function",
        "function": {
            "name": tool.name,
            "description": tool.description,
            "parameters": tool.parameters,
        },
    }


def _message_json(message: Message) -> dict[str, Any]:
    if message.role == "tool":
        return {
            "role": "tool",
            "tool_call_id": message.tool_call_id,
            "name": message.name,
            "content": message.content,
        }
    data: dict[str, Any] = {"role": message.role, "content": message.content}
    if message.tool_calls:
        data["content"] = message.content or None
        data["tool_calls"] = [
            {
                "id": call.id,
                "type": "function",
                "function": {"name": call.name, "arguments": call.raw_arguments},
                **call.extra,
            }
            for call in message.tool_calls
        ]
    return data


def _parse_response(data: Any) -> ChatResponse:
    body = cast(dict[str, Any], data)
    message = cast(dict[str, Any], body["choices"][0]["message"])
    calls: list[ToolCall] = []
    for index, raw in enumerate(cast(list[dict[str, Any]], message.get("tool_calls") or [])):
        function = cast(dict[str, Any], raw["function"])
        raw_arguments = function.get("arguments")
        if isinstance(raw_arguments, dict):
            # Some servers send an object instead of a JSON string
            raw_arguments = json.dumps(raw_arguments)
        raw_arguments = str(raw_arguments or "{}")
        calls.append(
            ToolCall(
                id=str(raw.get("id") or f"call_{index}"),
                name=str(function["name"]),
                arguments=_parse_arguments(raw_arguments),
                raw_arguments=raw_arguments,
                extra={
                    k: v for k, v in raw.items() if k not in ("id", "type", "function", "index")
                },
            )
        )
    usage = cast(dict[str, Any], body.get("usage") or {})
    return ChatResponse(
        text=str(message.get("content") or ""),
        tool_calls=tuple(calls),
        usage=Usage(
            input_tokens=int(usage.get("prompt_tokens") or 0),
            output_tokens=int(usage.get("completion_tokens") or 0),
        ),
    )


def _rejected_tool_call(response: httpx.Response) -> ChatResponse | None:
    """The tool call a server refused because its arguments broke the tool's schema.

    Groq checks tool arguments itself and answers 400 `tool_use_failed`, with the model's call in
    `failed_generation`. Other servers pass such a call through, and the MCP server answers it with
    a validation error that the model can correct. Handing the call back keeps that path the same
    on every server: the bad arguments count against the model, not as an outage. The answer
    carries no usage, so the tokens of these calls are not counted."""
    try:
        error: Any = response.json().get("error")
        if not isinstance(error, dict):
            return None
        fields = cast(dict[str, Any], error)
        if fields.get("code") != "tool_use_failed":
            return None
        generated: Any = json.loads(str(fields["failed_generation"]))
    except (ValueError, KeyError, TypeError, AttributeError):
        return None
    raw_calls = cast(list[Any], generated if isinstance(generated, list) else [generated])
    calls: list[ToolCall] = []
    for raw in raw_calls:
        if not isinstance(raw, dict):
            return None
        call = cast(dict[str, Any], raw)
        if not isinstance(call.get("name"), str):
            return None
        arguments: Any = call.get("arguments") or {}
        raw_arguments = arguments if isinstance(arguments, str) else json.dumps(arguments)
        calls.append(
            ToolCall(
                id=f"call_{uuid.uuid4().hex[:12]}",
                name=str(call["name"]),
                arguments=_parse_arguments(raw_arguments),
                raw_arguments=raw_arguments,
            )
        )
    return ChatResponse(tool_calls=tuple(calls)) if calls else None


def _parse_arguments(raw: str) -> dict[str, Any] | None:
    try:
        parsed: Any = json.loads(raw)
    except ValueError:
        return None
    return cast(dict[str, Any], parsed) if isinstance(parsed, dict) else None


def _retry_after(response: httpx.Response) -> float | None:
    try:
        return float(response.headers.get("retry-after", ""))
    except ValueError:
        return None


def _is_daily_limit(response: httpx.Response, limits: dict[str, str]) -> bool:
    """Whether a 429 is for a per-day limit. Groq names the limit in the error message ("on tokens
    per day (TPD)", "on requests per day (RPD)"), and its `x-ratelimit-*-requests` headers count
    requests per day, so none left means the day's requests are used up."""
    if limits.get("x-ratelimit-remaining-requests") == "0":
        return True
    try:
        error: Any = response.json().get("error")
        message = (
            str(cast(dict[str, Any], error).get("message", "")) if isinstance(error, dict) else ""
        )
    except (ValueError, AttributeError):
        return False
    return "per day" in message.lower()


def _rate_limits(response: httpx.Response) -> dict[str, str]:
    """Groq's `x-ratelimit-limit-*`, `-remaining-*` and `-reset-*` headers: counts and times,
    nothing secret."""
    return {
        name.lower(): value
        for name, value in response.headers.items()
        if name.lower().startswith("x-ratelimit-")
    }
