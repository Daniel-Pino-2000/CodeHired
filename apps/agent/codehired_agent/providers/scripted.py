"""A fake model that plays back pre-written responses, so CI tests the loop without any model.

Each step of the script is a `ChatResponse`, or a function of the conversation so far that returns
one (to answer with ids the tools returned). The provider records every request it got.
"""

import itertools
import json
import re
from collections.abc import AsyncGenerator, Callable, Iterable, Iterator
from dataclasses import dataclass
from typing import Any

from codehired_agent.providers.base import (
    ChatResponse,
    JsonSchema,
    Message,
    ProviderError,
    ProviderUnavailable,
    StreamItem,
    ToolCall,
    ToolSpec,
    Usage,
)


@dataclass(frozen=True)
class Broken:
    """A step whose connection breaks: a stream sends `text`, then fails; `complete` fails."""

    text: str = ""
    error: str = "The model's answer was cut off."


ScriptStep = ChatResponse | Broken | Callable[[list[Message]], ChatResponse]

_ids = itertools.count(1)


def call(name: str, **arguments: Any) -> ToolCall:
    """A tool call as a model would send it."""
    raw = json.dumps(arguments)
    return ToolCall(id=f"call_{next(_ids)}", name=name, arguments=arguments, raw_arguments=raw)


def tools(*calls: ToolCall, tokens: int = 100) -> ChatResponse:
    return ChatResponse(tool_calls=calls, usage=Usage(tokens, 10))


def answer(text: str, tokens: int = 100) -> ChatResponse:
    return ChatResponse(text=text, usage=Usage(tokens, 10))


@dataclass(frozen=True)
class Request:
    messages: list[Message]
    tools: list[ToolSpec]
    response_schema: JsonSchema | None = None


class ScriptedProvider:
    def __init__(self, script: Iterable[ScriptStep], model: str = "scripted") -> None:
        self._script: Iterator[ScriptStep] = iter(script)
        self._model = model
        self.requests: list[Request] = []

    @classmethod
    def repeat(cls, step: ScriptStep) -> "ScriptedProvider":
        """A model that gives the same response forever: for the step limit."""
        return cls(itertools.repeat(step))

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
        step = self._next(messages, tools, response_schema)
        if isinstance(step, Broken):
            raise ProviderUnavailable(step.error)
        return step

    async def stream(
        self, messages: list[Message], tools: list[ToolSpec]
    ) -> AsyncGenerator[StreamItem]:
        """The step's text a word at a time, then the whole response (#235)."""
        step = self._next(messages, tools, None)
        text = step.text
        for piece in re.findall(r"\S*\s*", text):
            if piece:
                yield piece
        if isinstance(step, Broken):
            raise ProviderUnavailable(step.error)
        yield step

    def _next(
        self, messages: list[Message], tools: list[ToolSpec], response_schema: JsonSchema | None
    ) -> ChatResponse | Broken:
        self.requests.append(Request(list(messages), list(tools), response_schema))
        step = next(self._script, None)
        if step is None:
            raise ProviderError("The scripted model has no more responses.")
        return step(messages) if callable(step) else step
