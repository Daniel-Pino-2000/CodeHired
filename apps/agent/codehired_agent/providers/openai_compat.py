"""One provider for every OpenAI-compatible chat-completions endpoint.

Gemini (Google's OpenAI compatibility layer), Ollama, Groq and OpenRouter all accept this format, so
`AGENT_BASE_URL`, `AGENT_MODEL` and `AGENT_API_KEY` pick the model. Plain httpx, no SDK: the
request and response shapes are the part worth seeing.
"""

import json
import logging
import math
import re
import uuid
from collections.abc import AsyncGenerator
from typing import Any, cast
from urllib.parse import urlsplit

import httpx

from codehired_agent.providers.base import (
    ChatResponse,
    JsonSchema,
    Message,
    ProviderError,
    ProviderRateLimited,
    ProviderUnavailable,
    StreamItem,
    ToolCall,
    ToolSpec,
    Usage,
)

logger = logging.getLogger(__name__)

DEFAULT_TIMEOUT = httpx.Timeout(90.0, connect=10.0)

# Server-side failures that a later attempt can get past
_TRANSIENT_STATUSES = frozenset({500, 502, 503, 504})

# The server whose completion limit and reasoning effort are set for structured answers (#316).
# Others get neither: Ollama has no low default to get past, and refuses `reasoning_effort` on
# models without effort levels.
_GROQ_HOST = "api.groq.com"
# Before a call, Groq sets aside its prompt plus as many tokens as some recent answer took, up to
# the call's limit (measured 2026-12-26). More than the free plan's tokens a minute is a 413,
# however long one waits, so prompt and limit together stay under it. The limit is never less than
# Groq's own default, which is what a call with none gets.
_GROQ_TOKENS_PER_MINUTE = 8_000
_GROQ_DEFAULT_LIMIT = 3_072
# What a tailoring may take at the default effort: 2,900 to 4,300 for a dense resume (#316)
_ROOM_TO_REASON = 4_000
# Measured with their schema: 3.7 to 3.9 on 15 resumes to read, 3.2 to 3.9 on one tailoring sent
# three times (Groq doesn't always count a prompt the same)
_BYTES_PER_TOKEN = 3.4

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
        self._is_groq = urlsplit(base_url).hostname == _GROQ_HOST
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
        body = self._body(messages, tools, response_schema)
        try:
            async with httpx.AsyncClient(timeout=self._timeout, transport=self._transport) as http:
                response = await http.post(self._url, json=body, headers=self._headers())
        except httpx.TimeoutException as exc:
            raise ProviderUnavailable("The model took too long to answer.") from exc
        except httpx.HTTPError as exc:
            raise ProviderUnavailable("The model could not be reached.") from exc

        rejected = _refused(response)
        if rejected:
            return rejected
        try:
            return _parse_response(response.json())
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise ProviderError("The model's API sent an answer in an unknown format.") from exc

    async def stream(
        self, messages: list[Message], tools: list[ToolSpec]
    ) -> AsyncGenerator[StreamItem]:
        """The same request with `stream: true` (#235): the server sends the answer as
        server-sent events, one `data:` chunk per few tokens. Text pieces are yielded as they
        come; tool calls come in fragments (by `index`) and are put together; the usage comes in
        the last chunk (`stream_options.include_usage`, or Groq's `x_groq.usage`). A refusal (429,
        5xx, 400) comes before any chunk, as the same errors `complete` raises."""
        body = self._body(messages, tools, None)
        body["stream"] = True
        body["stream_options"] = {"include_usage": True}
        try:
            async with (
                httpx.AsyncClient(timeout=self._timeout, transport=self._transport) as http,
                http.stream("POST", self._url, json=body, headers=self._headers()) as response,
            ):
                if response.status_code >= 400:
                    await response.aread()
                    rejected = _refused(response)
                    if rejected:
                        yield rejected
                    return
                assembler = _StreamAssembler()
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    if not data:
                        continue
                    text = assembler.add(_chunk_json(data))
                    if text:
                        yield text
                    if assembler.rejected is not None:
                        break
                yield assembler.response(messages)
        except httpx.TimeoutException as exc:
            raise ProviderUnavailable("The model took too long to answer.") from exc
        except httpx.HTTPError as exc:
            raise ProviderUnavailable("The model's answer was cut off.") from exc

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._api_key}"} if self._api_key else {}

    def _body(
        self, messages: list[Message], tools: list[ToolSpec], response_schema: JsonSchema | None
    ) -> dict[str, Any]:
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
            if self._is_groq:
                limit = _groq_limit(messages, response_schema)
                body["max_completion_tokens"] = limit
                tight = response_schema.brief_when_tight and limit < _ROOM_TO_REASON
                effort = response_schema.reasoning_effort or ("low" if tight else None)
                if effort:
                    body["reasoning_effort"] = effort
        return body


def _groq_limit(messages: list[Message], schema: JsonSchema) -> int:
    """The completion limit of a structured call: the schema's, or what the prompt leaves of the
    minute's tokens."""
    if not schema.fit_the_minute:
        return schema.max_tokens
    texts = [*(m.content for m in messages), json.dumps(schema.schema)]
    prompt = math.ceil(sum(len(t.encode()) for t in texts) / _BYTES_PER_TOKEN)
    return min(schema.max_tokens, max(_GROQ_TOKENS_PER_MINUTE - prompt, _GROQ_DEFAULT_LIMIT))


def _refused(response: httpx.Response) -> ChatResponse | None:
    """Raises the error a failed response stands for; a 400 that is a refused tool call comes back
    as that call. None for a success."""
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
    if response.status_code >= 400:
        error = _error_object(response)
        # The error's code and type only (#279): its message and `failed_generation` can echo
        # the request, and the request is not a log
        logger.warning(
            "The model's API answered %s (code %s, type %s)",
            response.status_code,
            _error_field(error, "code"),
            _error_field(error, "type"),
        )
        if response.status_code == 400:
            rejected = _rejected_from_error(error) or _rejected_answer(error)
            if rejected:
                return rejected
        raise ProviderError(f"The model's API answered {response.status_code}.")
    return None


def _error_object(response: httpx.Response) -> dict[str, Any] | None:
    """The `error` object of an error response's body, if it has one."""
    try:
        error: Any = response.json().get("error")
    except (ValueError, AttributeError):
        return None
    return cast(dict[str, Any], error) if isinstance(error, dict) else None


_ERROR_WORD = re.compile(r"[A-Za-z0-9_.-]{1,64}")


def _error_field(error: dict[str, Any] | None, name: str) -> str:
    """An error's `code` or `type`, for the log: a short identifier such as
    `json_validate_failed`, or "-". Anything else is left out, so no text from the body gets in."""
    value = (error or {}).get(name)
    return value if isinstance(value, str) and _ERROR_WORD.fullmatch(value) else "-"


def _rejected_answer(error: dict[str, Any] | None) -> ChatResponse | None:
    """The answer a server refused because it didn't parse against `response_format` (#279).

    Groq checks a structured answer itself and answers 400 `json_validate_failed`, with the model's
    answer in `failed_generation`; other servers pass such an answer through. Handing it back as
    the answer keeps every server the same: the caller validates it as it validates any answer and,
    when it isn't valid, asks once more (`structured.ask_json`, `fitcheck.extract_requirements`).
    The answer carries no usage, so the tokens of these calls are not counted.

    An answer that reached the completion limit is refused with the same code and nothing that says
    so (#316): `failed_generation` is empty when the reasoning took it all, or stops midway."""
    if error is None or error.get("code") != "json_validate_failed":
        return None
    generated = error.get("failed_generation")
    text = generated if isinstance(generated, str) else ""
    return ChatResponse(text=text, refused=True, cut_off=_stops_midway(text))


def _stops_midway(text: str) -> bool:
    """Whether a JSON object never ends: no object at all, or one with a string or a bracket left
    open."""
    start = text.find("{")
    if start == -1:
        return not text.strip()
    depth, in_string, escaped = 0, False, False
    for char in text[start:]:
        if escaped:
            escaped = False
        elif in_string:
            escaped = char == "\\"
            in_string = char != '"'
        elif char == '"':
            in_string = True
        elif char in "{[":
            depth += 1
        elif char in "}]":
            depth -= 1
            if depth == 0:
                return False
    return True


def _chunk_json(data: str) -> dict[str, Any]:
    try:
        parsed: Any = json.loads(data)
    except ValueError as exc:
        raise ProviderError("The model's API sent an answer in an unknown format.") from exc
    if not isinstance(parsed, dict):
        raise ProviderError("The model's API sent an answer in an unknown format.")
    return cast(dict[str, Any], parsed)


class _StreamAssembler:
    """Puts a streamed answer back together: its text, its tool calls (sent in fragments, keyed
    by `index`) and its usage."""

    def __init__(self) -> None:
        self.text: list[str] = []
        self.calls: dict[int, dict[str, Any]] = {}
        self.usage: dict[str, Any] | None = None
        self.chunks = 0
        self.rejected: ChatResponse | None = None

    def add(self, chunk: dict[str, Any]) -> str:
        """Takes one chunk; returns its text, if any."""
        error = chunk.get("error")
        if error is not None:
            # An error sent inside the stream (Groq does so for a tool call that broke the
            # tool's schema, `tool_use_failed`)
            self.rejected = _rejected_from_error(error)
            if self.rejected is None:
                fields = cast(dict[str, Any], error) if isinstance(error, dict) else None
                logger.warning(
                    "The model's API stopped with an error (code %s, type %s)",
                    _error_field(fields, "code"),
                    _error_field(fields, "type"),
                )
                raise ProviderError("The model's API stopped with an error.")
            return ""
        usage = chunk.get("usage") or cast(dict[str, Any], chunk.get("x_groq") or {}).get("usage")
        if isinstance(usage, dict):
            self.usage = cast(dict[str, Any], usage)
        choices = cast(list[dict[str, Any]], chunk.get("choices") or [])
        if not choices:
            return ""
        self.chunks += 1
        delta = cast(dict[str, Any], choices[0].get("delta") or {})
        for raw in cast(list[dict[str, Any]], delta.get("tool_calls") or []):
            index = int(raw.get("index") or 0)
            call = self.calls.setdefault(
                index, {"id": "", "name": "", "arguments": [], "extra": {}}
            )
            if raw.get("id"):
                call["id"] = str(raw["id"])
            function = cast(dict[str, Any], raw.get("function") or {})
            if function.get("name"):
                call["name"] += str(function["name"])
            arguments = function.get("arguments")
            if isinstance(arguments, dict):
                call["arguments"].append(json.dumps(arguments))
            elif arguments:
                call["arguments"].append(str(arguments))
            call["extra"].update({k: v for k, v in raw.items() if k not in _CALL_FIELDS})
        text = str(delta.get("content") or "")
        if text:
            self.text.append(text)
        return text

    def response(self, messages: list[Message]) -> ChatResponse:
        if self.rejected is not None:
            return self.rejected
        calls = tuple(
            ToolCall(
                id=call["id"] or f"call_{index}",
                name=call["name"],
                arguments=_parse_arguments("".join(call["arguments"]) or "{}"),
                raw_arguments="".join(call["arguments"]) or "{}",
                extra=call["extra"],
            )
            for index, call in sorted(self.calls.items())
        )
        if any(not call.name for call in calls):
            raise ProviderError("The model's API sent an answer in an unknown format.")
        if self.usage is not None:
            usage = Usage(
                input_tokens=int(self.usage.get("prompt_tokens") or 0),
                output_tokens=int(self.usage.get("completion_tokens") or 0),
            )
        else:
            # A server that sends no usage: about 4 characters a token in, a chunk a token out,
            # so the token budget still counts something
            usage = Usage(sum(len(m.content) for m in messages) // 4, self.chunks)
        return ChatResponse(text="".join(self.text), tool_calls=calls, usage=usage)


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
    choice = cast(dict[str, Any], body["choices"][0])
    message = cast(dict[str, Any], choice["message"])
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
        cut_off=choice.get("finish_reason") == "length",
    )


def _rejected_from_error(error: Any) -> ChatResponse | None:
    """The tool call a server refused because its arguments broke the tool's schema.

    Groq checks tool arguments itself and answers 400 `tool_use_failed`, with the model's call in
    `failed_generation`. Other servers pass such a call through, and the MCP server answers it with
    a validation error that the model can correct. Handing the call back keeps that path the same
    on every server: the bad arguments count against the model, not as an outage. The answer
    carries no usage, so the tokens of these calls are not counted. The `error` object comes from
    the 400's body or, in a stream, as a chunk."""
    try:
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
    message = str((_error_object(response) or {}).get("message", ""))
    return "per day" in message.lower()


def _rate_limits(response: httpx.Response) -> dict[str, str]:
    """Groq's `x-ratelimit-limit-*`, `-remaining-*` and `-reset-*` headers: counts and times,
    nothing secret."""
    return {
        name.lower(): value
        for name, value in response.headers.items()
        if name.lower().startswith("x-ratelimit-")
    }
