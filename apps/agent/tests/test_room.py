"""The estimate of a prompt's tokens (providers/room.py, #329), against the model's tokenizer."""

import json
from datetime import date
from pathlib import Path

import pytest

from codehired_agent.models import ReviewedResume
from codehired_agent.providers.base import JsonSchema, Message
from codehired_agent.providers.room import (
    MINUTE_TOKENS,
    estimated_tokens,
    prompt_tokens,
    room_for_answer,
)
from codehired_agent.tailor import structured_view

FIXTURES = Path(__file__).parent / "fixtures"
POSTING = (FIXTURES / "long_posting.txt").read_text("utf-8")
RESUME = json.loads((FIXTURES / "dense_resume.json").read_text("utf-8"))
LISTING = "\n".join(
    structured_view(ReviewedResume.model_validate(RESUME), date(2026, 12, 28)).listing
)


@pytest.mark.parametrize(
    ("text", "counted"),
    [
        # Counted with tiktoken's o200k_base, whose counts are Groq's for this model
        pytest.param(POSTING, 1767, id="posting"),
        pytest.param(LISTING, 1069, id="resume"),
        pytest.param(json.dumps(RESUME["resume"]["experience"]), 864, id="json"),
    ],
)
def test_the_estimate_is_close_to_the_tokenizer(text: str, counted: int) -> None:
    assert 0.92 <= estimated_tokens(text) / counted <= 1.12


def test_text_that_is_not_english_is_not_taken_for_short() -> None:
    assert estimated_tokens("") == 0
    assert estimated_tokens("Zoë Müller") >= 4
    assert estimated_tokens("東京都の求人") >= 6


def test_the_room_is_what_the_prompt_and_the_schema_leave() -> None:
    schema = JsonSchema("x", {"type": "object"})
    messages = [Message(role="user", content=LISTING)]
    assert room_for_answer(messages, schema) == MINUTE_TOKENS - prompt_tokens(messages, schema)
    # A little over the real count, so that the two together stay within the minute
    assert prompt_tokens(messages, schema) > 1069
