"""Structured calls (`ask_json`: tailoring, strengthening and resume parsing), and the second try of
one whose first answer can't be used (the fit check in fitcheck.py makes its own calls).

An answer that breaks the schema goes back to the model with what is wrong. One that was cut off
(#316) is another matter: a reasoning model can spend its whole completion limit thinking, and the
same request would end the same way. So its retry changes the request: less reasoning, a shorter
prompt where there is one (`Shorter`), and all the room the minute's tokens leave (#329).

A prompt is also made shorter before the first call, when it leaves the answer less than it needs
(`JsonSchema.needs`): a long posting left a tailoring 2,100 tokens, and it was cut off every time.

A cut-off answer never counts, even one that reads as valid JSON: Groq answers some with a 200 and
the JSON closed for the model (seen 2026-12-26), so a resume came back without its skills and
projects and nothing said so.
"""

from collections.abc import Callable

from pydantic import BaseModel, ValidationError

from codehired_agent.providers.base import (
    ChatProvider,
    ChatResponse,
    JsonSchema,
    Message,
    ProviderTooLarge,
    Usage,
)
from codehired_agent.providers.room import LEAST_ROOM, room_for_answer

# The prompt again with about so many tokens less, or as few as it can do with
Shorter = Callable[[int], list[Message]]

CUT_OFF_MESSAGE = (
    "Your last answer was cut off before its JSON object was complete. Answer again with the JSON "
    "object only, in the shape the instructions give, and think briefly."
)


def read_answer[T](response: ChatResponse, parse: Callable[[str], T]) -> T:
    """`parse` of the answer's text. Raises ValueError when it was cut off or isn't valid."""
    if response.cut_off:
        raise ValueError("The answer was cut off.")
    return parse(response.text)


def second_try(
    messages: list[Message], schema: JsonSchema, response: ChatResponse, error: ValueError
) -> tuple[list[Message], JsonSchema]:
    """The messages and the schema to ask again with, after `response` failed with `error`."""
    if response.cut_off:
        # Half an answer isn't worth its tokens: the model starts again
        ask = " ".join(part for part in (CUT_OFF_MESSAGE, schema.shorter_answer) if part)
        return [*messages, Message(role="user", content=ask)], schema.after_cut_off()
    correction = Message(
        role="user",
        content=f"That answer is not valid ({error}). Answer again with the JSON object only, "
        "in the shape the instructions give.",
    )
    with_answer = [
        *messages,
        # No empty assistant turn: a refused answer (#279) can come back with no text
        *([Message(role="assistant", content=response.text[:4000])] if response.text else []),
        correction,
    ]
    if room_for_answer(with_answer, schema) < max(schema.needs, LEAST_ROOM):
        # The answer sent back would take the room of the next one: only what was wrong is said
        return [*messages, correction], schema
    return with_answer, schema


def with_room(
    messages: list[Message], schema: JsonSchema, shorter: Shorter | None
) -> list[Message]:
    """The messages, or a shorter version when they leave the answer less room than it needs."""
    missing = schema.needs - room_for_answer(messages, schema)
    return shorter(missing) if shorter is not None and missing > 0 else messages


async def ask_json[T: BaseModel](
    provider: ChatProvider,
    messages: list[Message],
    schema: JsonSchema,
    model: type[T],
    usage: Usage,
    token_budget: int,
    failure: str,
    *,
    error: type[Exception],
    over_budget: str,
    too_large: str,
    shorter: Shorter | None = None,
) -> tuple[T, Usage]:
    """One structured call, retried once on an answer that isn't valid when the budget allows
    (`second_try` says what the retry changes). `shorter` gives the prompt again with fewer tokens,
    for when it leaves the answer too little room. Raises `error` with `failure`, `over_budget` or,
    when the prompt is too large at its shortest, `too_large`."""
    if usage.total >= token_budget:
        raise error(over_budget)
    spent_before = usage.total
    first = messages
    messages = with_room(first, schema, shorter)
    for attempt in range(2):
        try:
            response = await provider.complete(messages, [], response_schema=schema)
        except ProviderTooLarge as exc:
            raise error(too_large) from exc
        usage = Usage(
            usage.input_tokens + response.usage.input_tokens,
            usage.output_tokens + response.usage.output_tokens,
        )
        try:
            return read_answer(response, lambda text: _parse(model, text)), usage
        except ValueError as exc:
            this_call = usage.total - spent_before
            if attempt == 1 or usage.total + this_call > token_budget:
                raise error(failure) from exc
            again, schema = second_try(messages, schema, response, exc)
            added = again[len(messages) :]
            # Shortened from the whole prompt, counting what the retry adds to it
            messages = with_room(
                [*first, *added],
                schema,
                (lambda tokens, more=added: [*shorter(tokens), *more]) if shorter else None,
            )
    raise error(failure)  # pragma: no cover: the loop returns or raises


def _parse[T: BaseModel](model: type[T], text: str) -> T:
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end < start:
        raise ValueError("The answer holds no JSON object.")
    try:
        return model.model_validate_json(text[start : end + 1])
    except ValidationError as exc:
        raise ValueError(
            "; ".join(
                f"{'.'.join(str(p) for p in e['loc']) or 'answer'}: {e['msg']}"
                for e in exc.errors()[:5]
            )
        ) from exc
