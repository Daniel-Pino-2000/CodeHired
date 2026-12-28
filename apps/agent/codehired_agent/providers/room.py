"""How much of a minute's tokens a structured call takes, and the room that leaves it (#329).

Groq's free plan allows 8,000 tokens a minute, and a prompt and its answer limit that pass them
together are a 413, however long one waits. So the size of a prompt is estimated before it is sent:
the provider gives the answer what is left (openai_compat.py), and a caller that can say the same
in less does so when that is too little (structured.py).

The estimate counts pieces of words, as a tokenizer does. Bytes were too coarse: English prose takes
5.4 bytes a token and a resume's lines 3.4, so a limit safe for one wasted a third of the other's
room. On this project's prompts, schemas, postings and resumes the count is 0.93 to 1.10 of the
model's tokenizer (o200k, measured 2026-12-28), and Groq's own count of a whole tailoring was that
tokenizer's plus 18.
"""

import json
import math
import re
from collections.abc import Sequence

from codehired_agent.providers.base import JsonSchema, Message

# The free plan's tokens a minute for the hosted model
MINUTE_TOKENS = 8_000
# With less room than this no answer gets finished, so the call isn't made
LEAST_ROOM = 1_200

# For whole prompts: the count's error, and what the chat format adds around each message
_MARGIN = 1.05
_PER_MESSAGE = 10
_PIECE = re.compile(
    r"[A-Z]?[a-z]+|[A-Z]+| ?[0-9]{1,3}|[!-/:-@\[-`{-~]+\n*|\n+|[^\x00-\x7f]+", re.ASCII
)


def estimated_tokens(text: str) -> int:
    """About how many tokens the model reads in `text`."""
    count = 0
    for match in _PIECE.finditer(text):
        piece = match.group()
        if not piece.isascii():
            count += 1 if len(piece) == 1 else math.ceil(len(piece.encode()) / 2)
        elif piece[-1].isdigit():
            # " 40" is two tokens: no token joins a space and a digit
            count += 1 + (piece[0] == " ")
        elif piece.isalpha():
            # Common words are one token; capitals ("USAJOBS") are cut shorter
            count += 1 + (len(piece) - 1) // (10 if piece[-1].islower() else 3)
        else:
            count += 1 + (len(piece) - 1) // 4
    return count


def prompt_tokens(messages: Sequence[Message], schema: JsonSchema) -> int:
    """About what a structured call's prompt takes, a little over: the server puts the schema in
    it too."""
    texts = [*(m.content for m in messages), json.dumps(schema.schema)]
    return math.ceil(sum(map(estimated_tokens, texts)) * _MARGIN) + _PER_MESSAGE * len(texts)


def room_for_answer(messages: Sequence[Message], schema: JsonSchema) -> int:
    """The tokens the minute leaves for the answer and its reasoning. Zero or less: the prompt
    alone is too large."""
    return MINUTE_TOKENS - prompt_tokens(messages, schema)
