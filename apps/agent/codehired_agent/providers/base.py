"""The `ChatProvider` interface: what the agent loop needs from a chat model, and nothing more.

The loop speaks these small types; each provider translates them to its own API format. Swapping
models (Gemini, Ollama, Groq...) is a settings change, and the scripted provider in tests speaks the
same types without any network.
"""

from collections.abc import AsyncGenerator
from dataclasses import dataclass, field, replace
from typing import Any, Literal, Protocol


@dataclass(frozen=True)
class ToolSpec:
    """A tool as the model sees it: the MCP tool's name, description and input JSON schema."""

    name: str
    description: str
    parameters: dict[str, Any]


# How long a structured answer may be, its reasoning included (#316). Groq's own default was 3,072
# when measured, which a dense resume's reasoning used up alone. The provider lowers it for a long
# prompt, to stay within Groq's tokens a minute (openai_compat.py).
MAX_ANSWER_TOKENS = 6_000


@dataclass(frozen=True)
class JsonSchema:
    """The shape a structured answer must have (a name and a JSON schema), and what the model may
    spend on it. The provider sends the limit and the effort only where they are known to work
    (openai_compat.py)."""

    name: str
    schema: dict[str, Any]
    # Tokens the answer and the reasoning before it may take together
    max_tokens: int = MAX_ANSWER_TOKENS
    # None: the model's default
    reasoning_effort: Literal["low", "medium", "high"] | None = None
    # The room an answer needs, its reasoning included (#329). With less, a caller that can shorten
    # its prompt does (structured.py). 0: whatever the prompt leaves
    needs: int = 0
    # What asks for a shorter answer, said to the model after one was cut off
    shorter_answer: str = ""
    # Low effort from the start when a long prompt leaves too little room to reason at the default
    # one (#318): a tailoring of a dense resume was cut off every time, and asked again with low
    brief_when_tight: bool = False

    def after_cut_off(self) -> "JsonSchema":
        """For asking again after an answer was cut off: with less reasoning and, when it had little
        already, with all the room there is. A prompt that can be shorter is made as short as it
        gets (`needs`). The provider still keeps the call within the minute's tokens: asking for
        more is refused, however long one waits (#329)."""
        most = replace(self, reasoning_effort="low", needs=self.max_tokens if self.needs else 0)
        if self.reasoning_effort != "low":
            return most
        return replace(most, max_tokens=self.max_tokens * 2)


@dataclass(frozen=True)
class ToolCall:
    id: str
    name: str
    # Parsed arguments, or None when the model sent arguments that are not a JSON object
    arguments: dict[str, Any] | None
    # The arguments exactly as the model sent them (a JSON string in the OpenAI format)
    raw_arguments: str = "{}"
    # Provider data that must go back with this call on the next request, untouched (Gemini's
    # thought signature travels in `extra_content`)
    extra: dict[str, Any] = field(default_factory=lambda: {})


@dataclass(frozen=True)
class Usage:
    input_tokens: int = 0
    output_tokens: int = 0

    @property
    def total(self) -> int:
        return self.input_tokens + self.output_tokens


@dataclass(frozen=True)
class ChatResponse:
    text: str = ""
    tool_calls: tuple[ToolCall, ...] = ()
    usage: Usage = Usage()
    # The server refused the structured answer (#279): `text` is what it refused, or empty
    refused: bool = False
    # The answer ended at the completion limit, not where the model meant to end it (#316)
    cut_off: bool = False


@dataclass(frozen=True)
class Message:
    role: Literal["system", "user", "assistant", "tool"]
    content: str = ""
    # assistant messages: the tool calls the model asked for
    tool_calls: tuple[ToolCall, ...] = ()
    # tool messages: which call this result answers
    tool_call_id: str = ""
    name: str = ""


class ProviderError(Exception):
    """The model could not answer. The message is safe to show the user (no keys, no URLs with
    secrets)."""


TOO_LARGE_MESSAGE = (
    "That is too much text for the AI to read in one go. Try a shorter message or a new chat."
)


class ProviderTooLarge(ProviderError):
    """The prompt leaves no room for an answer in the tokens the plan allows a minute (Groq's 413),
    so waiting doesn't help (#329). Callers that know what was too long say so instead."""

    def __init__(self, message: str = TOO_LARGE_MESSAGE) -> None:
        super().__init__(message)


class ProviderUnavailable(ProviderError):
    """A failure that says nothing about the model and may pass if the same call is sent again:
    a 5xx, a timeout, a network error. `rate_limits` holds the response's `x-ratelimit-*` headers
    (Groq sends them), which say which limit ran out."""

    def __init__(
        self,
        message: str,
        retry_after: float | None = None,
        rate_limits: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.retry_after = retry_after
        self.rate_limits = rate_limits or {}


class ProviderRateLimited(ProviderUnavailable):
    """A 429. `daily` is true when the server says a per-day limit ran out (Groq's tokens or
    requests per day), which no short wait cures; otherwise it is a per-minute limit."""

    def __init__(
        self,
        message: str,
        retry_after: float | None = None,
        rate_limits: dict[str, str] | None = None,
        *,
        daily: bool = False,
    ) -> None:
        super().__init__(message, retry_after, rate_limits)
        self.daily = daily


class ChatProvider(Protocol):
    @property
    def model(self) -> str:
        """The model's name, for the trajectory log."""
        ...

    async def complete(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        *,
        response_schema: JsonSchema | None = None,
    ) -> ChatResponse:  # pragma: no cover - protocol
        """Send the conversation and the tools; get back text, tool calls or both. Raises
        `ProviderError`.

        With `response_schema` (a named JSON schema), the model is asked to answer with one JSON
        object of that shape: the provider's structured-output mode. The caller still validates
        the answer, since not every model keeps to the schema."""
        ...


# What a streamed call yields: pieces of the answer's text as the model writes them, then the
# whole `ChatResponse` (text, tool calls and usage) as the last item (#235)
StreamItem = str | ChatResponse


class StreamingChatProvider(ChatProvider, Protocol):
    def stream(
        self, messages: list[Message], tools: list[ToolSpec]
    ) -> AsyncGenerator[StreamItem]:  # pragma: no cover - protocol
        """`complete`, streamed: yields text as it arrives, then the whole response. Raises
        `ProviderError` as `complete` does, before the first item for a refused request (a 429)
        and at any point for a connection that breaks."""
        ...
