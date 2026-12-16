"""The pause switch for the AI features (#220).

While the owner runs long evals on the shared free model quota, or works on the agent, the AI
features can be paused for visitors instead of failing at random with "budget used" errors:

- `AI_FEATURES=paused` refuses, before any model call, every request that would call the model
  (chat, fit check, tailoring, strengthening, resume reading) with
  `503 {detail, code: "ai_paused"}`. Unset, or any other value, means on: nothing changes.
- `AI_FEATURES_ALLOWLIST`: user ids (comma-separated) that keep the features while paused, so the
  owner and testers can still try them on the live site. Ids, never email addresses.
- `AI_FEATURES_BACK_BY`: optional text ("December 20") the notice adds as "back by ...".
- `GET /agent/status` tells the web app whether the features are paused for the caller, so it shows
  the notice instead of the buttons.
- `digest-read` (the daily digest's model readings) skips while paused (digest_reader.py).
"""

import logging
import re
from dataclasses import dataclass

from codehired_agent.config import Settings

logger = logging.getLogger(__name__)

PAUSED_VALUE = "paused"
AI_PAUSED_CODE = "ai_paused"
AI_PAUSED_MESSAGE = (
    "The AI assistant is paused while we test a new version. Everything else works as usual."
)


@dataclass(frozen=True)
class AiPause:
    paused: bool = False
    allowlist: frozenset[int] = frozenset()
    back_by: str = ""

    @classmethod
    def from_settings(cls, settings: Settings) -> "AiPause":
        return cls(
            paused=settings.ai_features.strip().lower() == PAUSED_VALUE,
            allowlist=parse_allowlist(settings.ai_features_allowlist),
            back_by=settings.ai_features_back_by.strip(),
        )

    @property
    def message(self) -> str:
        if not self.back_by:
            return AI_PAUSED_MESSAGE
        return f"{AI_PAUSED_MESSAGE} It should be back by {self.back_by.rstrip('.')}."

    def allows(self, user_id: int | None) -> bool:
        """Whether this user may use the AI features: always while on; while paused, only the
        allowlist."""
        return not self.paused or (user_id is not None and user_id in self.allowlist)


def parse_allowlist(value: str) -> frozenset[int]:
    ids: set[int] = set()
    for entry in re.split(r"[\s,;]+", value.strip()):
        if not entry:
            continue
        if entry.isdigit():
            ids.add(int(entry))
        else:
            # Never logged: an entry that isn't an id may be an email address
            logger.warning("AI_FEATURES_ALLOWLIST: an entry that isn't a user id was ignored")
    return frozenset(ids)


class AiPaused(Exception):
    """A request that would call the model while the AI features are paused for its caller.
    Answered `503 {detail, code: "ai_paused", back_by}`, the code the web app checks."""

    def __init__(self, pause: AiPause) -> None:
        super().__init__(pause.message)
        self.pause = pause
