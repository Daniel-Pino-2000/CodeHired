"""The second try of a structured call whose first answer can't be used (tailoring, strengthening
and resume parsing through `tailor.ask_json`, the fit check in fitcheck.py).

An answer that breaks the schema goes back to the model with what is wrong. One that was cut off
(#316) is another matter: a reasoning model can spend its whole completion limit thinking, and the
same request would end the same way. So its retry changes the request: less reasoning or, when it
had little already, more room.

A cut-off answer never counts, even one that reads as valid JSON: Groq answers some with a 200 and
the JSON closed for the model (seen 2026-12-26), so a resume came back without its skills and
projects and nothing said so.
"""

from collections.abc import Callable

from codehired_agent.providers.base import ChatResponse, JsonSchema, Message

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
