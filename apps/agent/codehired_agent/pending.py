"""Pending actions: writes the model asked for that wait for the user's own confirmation.

`save_application` never writes. It stores the exact request here, bound to the user's session,
and the model gets back an id and a summary to show. Only `POST /agent/actions/{id}/confirm`
(app.py), sent by the user's client with the same session, takes the action out and performs it.
No tool can take an action out of this store, so no prompt can make the model write.

In memory, for one process: a restart loses pending actions and the user is asked again.
"""

import secrets
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from threading import Lock

from codehired_agent.api_client import NewApplication

# Long enough to read the summary and click; short enough that an old id is useless
PENDING_TTL_SECONDS = 10 * 60
# How long a confirmed id is remembered, so a second confirm says "already confirmed"
USED_MEMORY_SECONDS = 60 * 60


class PendingActionError(Exception):
    """The action can't be confirmed. The message is meant for the user."""


class PendingActionNotFound(PendingActionError):
    def __init__(self) -> None:
        super().__init__("There is no pending action with this id for this session.")


class PendingActionExpired(PendingActionError):
    def __init__(self) -> None:
        super().__init__("This confirmation expired. Ask the agent again.")


class PendingActionUsed(PendingActionError):
    def __init__(self) -> None:
        super().__init__("This action was already confirmed.")


@dataclass(frozen=True)
class PendingAction:
    id: str
    # sha256 of the session token (ApiClient.session_key), never the token itself
    session_key: str
    # The exact request the confirm endpoint will send: nothing the model says later changes it
    application: NewApplication
    # What the user is asked to confirm, e.g. 'Save "Backend Engineer" at Acme as applied'
    summary: str
    expires_at: float

    @property
    def expires_at_iso(self) -> str:
        return datetime.fromtimestamp(self.expires_at, UTC).isoformat(timespec="seconds")


class PendingActionStore:
    def __init__(
        self,
        ttl_seconds: float = PENDING_TTL_SECONDS,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._ttl = ttl_seconds
        self._clock = clock
        self._lock = Lock()
        self._pending: dict[str, PendingAction] = {}
        # Confirmed ids, with when to forget them
        self._used: dict[str, float] = {}

    def add(self, session_key: str, application: NewApplication, summary: str) -> PendingAction:
        action = PendingAction(
            # 128 random bits: an id can't be guessed, only read from the conversation
            id=secrets.token_urlsafe(16),
            session_key=session_key,
            application=application,
            summary=summary,
            expires_at=self._clock() + self._ttl,
        )
        with self._lock:
            self._forget_old()
            self._pending[action.id] = action
        return action

    def take(self, action_id: str, session_key: str) -> PendingAction:
        """Remove the action and return it, once: a second call for the same id fails.

        Another session's id reads as unknown (and stays pending for its owner), so an id that
        leaked into someone else's hands can neither be confirmed nor probed by them."""
        with self._lock:
            self._forget_old()
            if action_id in self._used:
                raise PendingActionUsed()
            action = self._pending.get(action_id)
            if action is None or not secrets.compare_digest(action.session_key, session_key):
                raise PendingActionNotFound()
            del self._pending[action_id]
            if action.expires_at <= self._clock():
                raise PendingActionExpired()
            self._used[action_id] = self._clock() + USED_MEMORY_SECONDS
            return action

    def _forget_old(self) -> None:
        # Expired actions stay until a take() reports them; an hour later they are dropped
        now = self._clock()
        for action_id in [
            i for i, a in self._pending.items() if a.expires_at + USED_MEMORY_SECONDS <= now
        ]:
            del self._pending[action_id]
        for action_id in [i for i, until in self._used.items() if until <= now]:
            del self._used[action_id]
