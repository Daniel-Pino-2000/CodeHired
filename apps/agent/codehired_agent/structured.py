"""Structured calls (`ask_json`: tailoring, strengthening and resume parsing), and the second try of
one whose first answer can't be used (the fit check in fitcheck.py makes its own calls).

An answer that breaks the schema goes back to the model with what is wrong. One that was cut off
(#316) is another matter: a reasoning model can spend its whole completion limit thinking, and the
same request would end the same way. So its retry changes the request: less reasoning or, when it
had little already, more room.

A cut-off answer never counts, even one that reads as valid JSON: Groq answers some with a 200 and
the JSON closed for the model (seen 2026-12-26), so a resume came back without its skills and
projects and nothing said so.
"""

from collections.abc import Callable

from pydantic import BaseModel, ValidationError

from codehired_agent.providers.base import ChatProvider, ChatResponse, JsonSchema, Message, Usage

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
        return [*messages, Message(role="user", content=CUT_OFF_MESSAGE)], schema.after_cut_off()
    return [
        *messages,
        # No empty assistant turn: a refused answer (#279) can come back with no text
        *([Message(role="assistant", content=response.text[:4000])] if response.text else []),
        Message(
            role="user",
            content=f"That answer is not valid ({error}). Answer again with the JSON object only, "
            "in the shape the instructions give.",
        ),
    ], schema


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
) -> tuple[T, Usage]:
    """One structured call, retried once on an answer that isn't valid when the budget allows
    (`second_try` says what the retry changes). Raises `error` with `failure` or `over_budget`."""
    if usage.total >= token_budget:
        raise error(over_budget)
    spent_before = usage.total
    for attempt in range(2):
        response = await provider.complete(messages, [], response_schema=schema)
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
            messages, schema = second_try(messages, schema, response, exc)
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
