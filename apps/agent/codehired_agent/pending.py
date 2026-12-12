"""Pending actions: writes the model asked for that wait for the user's own confirmation.

`save_application` never writes. It stores the exact request here, bound to the user's session,
and the model gets back an id and a summary to show. Only `POST /agent/actions/{id}/confirm`
(app.py), sent by the user's client with the same session, takes the action out and performs it.
No tool can take an action out of this store, so no prompt can make the model write.

Each action also carries the user's id, so deleting the account (DELETE /me in the API) removes
the actions of all their sessions (#156).

The daily digest (#134) suggests saves the same way, from the API (models/digest-save.ts): those
belong to the user rather than to one session, and are marked with `DIGEST_SESSION_KEY`. The same
confirm takes them out, for the signed-in user they belong to.

Kept in the agent's database (db.py): in memory for one process locally, in CodeHired's database
when hosted, where any instance of the function may get the confirm.
"""

import secrets
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime

from codehired_agent.api_client import NewApplication
from codehired_agent.db import Database, SqliteDatabase

# Long enough to read the summary and click; short enough that an old id is useless
PENDING_TTL_SECONDS = 10 * 60
# How long a confirmed id is remembered, so a second confirm says "already confirmed"
USED_MEMORY_SECONDS = 60 * 60
# The `session_key` of the saves the digest suggests (the API's DIGEST_SESSION_KEY): never a
# session's, which is a sha256 in hex
DIGEST_SESSION_KEY = "digest"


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
    # The signed-in user, so deleting their account deletes the action too (#156). None only for
    # an action saved by an agent from before it, still pending when it was deployed
    user_id: int | None
    # The exact request the confirm endpoint will send: nothing the model says later changes it
    application: NewApplication
    # What the user is asked to confirm, e.g. 'Save "Backend Engineer" at Acme as applied'
    summary: str
    expires_at: float

    @property
    def expires_at_iso(self) -> str:
        return datetime.fromtimestamp(self.expires_at, UTC).isoformat(timespec="seconds")


class PendingActionStore:
    """Pending actions in the agent's database (db.py), so the confirm can reach any instance of
    the hosted function, not only the one that ran the chat."""

    def __init__(
        self,
        db: Database | None = None,
        ttl_seconds: float = PENDING_TTL_SECONDS,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._db = db or SqliteDatabase()
        self._ttl = ttl_seconds
        self._clock = clock

    async def add(
        self, session_key: str, user_id: int, application: NewApplication, summary: str
    ) -> PendingAction:
        action = PendingAction(
            # 128 random bits: an id can't be guessed, only read from the conversation
            id=secrets.token_urlsafe(16),
            session_key=session_key,
            user_id=user_id,
            application=application,
            summary=summary,
            expires_at=self._clock() + self._ttl,
        )
        await self._forget_old()
        await self._db.execute(
            "INSERT INTO agent_pending_actions"
            " (id, session_key, user_id, application, summary, expires_at)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (
                action.id,
                session_key,
                user_id,
                application.model_dump_json(),
                summary,
                action.expires_at,
            ),
        )
        return action

    async def take(
        self,
        action_id: str,
        session_key: str,
        user_id: Callable[[], Awaitable[int | None]] | None = None,
    ) -> PendingAction:
        """Mark the action used and return it, once: a second call for the same id fails.

        Another session's id reads as unknown (and stays pending for its owner), so an id that
        leaked into someone else's hands can neither be confirmed nor probed by them. A save the
        digest suggested belongs to a user, not a session: `user_id` gives the signed-in user's id
        (asked only for those), and another user's reads as unknown too."""
        await self._forget_old()
        found = await self._db.execute(
            "SELECT session_key, user_id, application, summary, expires_at, used_at"
            " FROM agent_pending_actions WHERE id = ?",
            (action_id,),
        )
        if not found.rows:
            raise PendingActionNotFound()
        owner, owner_id, application, summary, expires_at, used_at = found.rows[0]
        if str(owner) == DIGEST_SESSION_KEY:
            signed_in = await user_id() if user_id is not None else None
            if signed_in is None or owner_id is None or int(owner_id) != signed_in:
                raise PendingActionNotFound()
        elif not secrets.compare_digest(str(owner), session_key):
            raise PendingActionNotFound()
        if used_at is not None:
            raise PendingActionUsed()
        now = self._clock()
        if float(expires_at or 0) <= now:
            await self._db.execute("DELETE FROM agent_pending_actions WHERE id = ?", (action_id,))
            raise PendingActionExpired()
        # Two confirms at once: only the one whose update finds the row unused goes on
        claimed = await self._db.execute(
            "UPDATE agent_pending_actions SET used_at = ? WHERE id = ? AND used_at IS NULL",
            (now, action_id),
        )
        if claimed.rows_affected != 1:
            raise PendingActionUsed()
        return PendingAction(
            id=action_id,
            session_key=str(owner),
            user_id=None if owner_id is None else int(owner_id),
            application=NewApplication.model_validate_json(str(application)),
            summary=str(summary),
            expires_at=float(expires_at or 0),
        )

    async def _forget_old(self) -> None:
        # An expired action stays until a take() reports it, a confirmed one is remembered so a
        # second confirm says "already confirmed"; an hour later both are dropped
        now = self._clock()
        await self._db.execute(
            "DELETE FROM agent_pending_actions WHERE expires_at + ? <= ?"
            " OR (used_at IS NOT NULL AND used_at + ? <= ?)",
            (USED_MEMORY_SECONDS, now, USED_MEMORY_SECONDS, now),
        )
