"""The hosted demo's daily limits (#127), below the model provider's own.

Groq's free plan gives 100 requests a day (a rolling 24 hours, measured 2026-12-16) for everyone
who uses the demo and for the evaluations, and a chat costs about three of them and 9,000 to 10,000
tokens. So the agent keeps its own count, per UTC day, in its database (db.py), and every instance
of the hosted function shares it:

- `AGENT_DAILY_TOKEN_BUDGET`: model tokens a day, chats and fit checks together (cached fit checks
  cost nothing). A request starts only while at least `AGENT_MIN_TOKENS_TO_START` are left, and
  runs with what is left as its own token budget, which the loop checks before each model call
  (loop.py). Requests running at the same moment can each take what is left, so the day can end a
  few thousand tokens past the budget. The hosted 160,000 is about 30 to 60 model calls, which
  leaves room under the provider's 100 requests for that and for the evaluations
  (docs/deploy.md).
- `AGENT_CHATS_PER_USER_PER_DAY`: chat messages one account may send a day. Reading a resume,
  tailoring and strengthening count as some of them, given back when the request fails (#316).

A count that can't be written (#355) doesn't fail the request: the model has answered. This
instance keeps those tokens, takes them off what is left today and adds them to its next count.
A write that timed out may have worked, so they can count twice, never too little here; other
instances don't know of them until then.

Zero turns a limit off, the default outside the hosted demo.
"""

import asyncio
import logging
import math
import time
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from codehired_agent.db import Database, DatabaseError

logger = logging.getLogger(__name__)

# Days of counts to keep, for a look back at the demo's use
KEEP_DAYS = 30
# How long a write after the model has answered may hold up the answer
WRITE_TIMEOUT_SECONDS = 5.0

BUDGET_USED_MESSAGE = (
    "The demo has used today's free model budget; it resets at 00:00 UTC. Meanwhile, the README "
    "shows a recorded conversation with the agent."
)
CHATS_USED_MESSAGE = (
    "You have sent today's {limit} messages to the agent; they reset at 00:00 UTC. The fit "
    "check on each job page still works."
)


@dataclass(frozen=True)
class DayTotal:
    day: str
    tokens: int
    requests: int


class DailyUsage:
    def __init__(
        self,
        db: Database,
        token_budget: int = 0,
        chats_per_user: int = 0,
        clock: Callable[[], float] = time.time,
        write_timeout: float = WRITE_TIMEOUT_SECONDS,
    ) -> None:
        self._db = db
        self.token_budget = token_budget
        self.chats_per_user = chats_per_user
        self._clock = clock
        self._write_timeout = write_timeout
        # The day's tokens whose count failed, for the next count to add
        self._uncounted: dict[str, int] = {}

    def today(self) -> str:
        return datetime.fromtimestamp(self._clock(), UTC).date().isoformat()

    def seconds_until_reset(self) -> int:
        now = datetime.fromtimestamp(self._clock(), UTC)
        midnight = datetime(now.year, now.month, now.day, tzinfo=UTC) + timedelta(days=1)
        return max(math.ceil((midnight - now).total_seconds()), 1)

    async def tokens_left(self) -> int | None:
        """Tokens left today, or None without a budget."""
        if self.token_budget <= 0:
            return None
        day = self.today()
        found = await self._db.execute("SELECT tokens FROM agent_daily_usage WHERE day = ?", (day,))
        used = int(found.rows[0][0] or 0) if found.rows else 0
        return max(self.token_budget - used - self._uncounted.get(day, 0), 0)

    async def add_tokens(self, tokens: int) -> DayTotal:
        """Count one request's tokens; returns the day's total so far. Raises `DatabaseError` when
        they can't be written in time, and keeps them for the next count."""
        day = self.today()
        kept = self._uncounted.pop(day, 0)
        write = self._db.execute(
            "INSERT INTO agent_daily_usage (day, tokens, requests) VALUES (?, ?, 1)"
            " ON CONFLICT (day) DO UPDATE SET tokens = tokens + excluded.tokens,"
            " requests = requests + 1"
            " RETURNING tokens, requests",
            (day, tokens + kept),
        )
        try:
            found = await in_time(write, self._write_timeout)
        except DatabaseError:
            self._keep(day, tokens + kept)
            raise
        except asyncio.CancelledError:
            # A chat the user stopped counts its own tokens again (chat_stream.py), not these
            self._keep(day, kept)
            raise
        row = found.rows[0] if found.rows else (tokens, 1)
        return DayTotal(day, int(row[0] or 0), int(row[1] or 0))

    def _keep(self, day: str, tokens: int) -> None:
        # Only the latest day's: an earlier one no longer limits anything
        self._uncounted = {day: self._uncounted.get(day, 0) + tokens}

    async def take_chat(self, user_id: int, units: int = 1) -> int | None:
        """Count one chat message for the user (`units` of them for a request that costs more,
        such as tailoring). Returns how many they have left today (None without a cap), or raises
        `ChatsUsedUp` when they had too few left: the check and the count are one statement, so
        two messages at once can't both take the last one."""
        if self.chats_per_user <= 0:
            return None
        if units > self.chats_per_user:
            raise ChatsUsedUp(self.chats_per_user)
        day = self.today()
        await self._forget_old(day)
        found = await self._db.execute(
            "INSERT INTO agent_user_chats (day, user_id, chats) VALUES (?, ?, ?)"
            " ON CONFLICT (day, user_id) DO UPDATE SET chats = chats + excluded.chats"
            " WHERE chats + excluded.chats <= ?"
            " RETURNING chats",
            (day, user_id, units, self.chats_per_user),
        )
        if not found.rows:
            raise ChatsUsedUp(self.chats_per_user)
        return max(self.chats_per_user - int(found.rows[0][0] or 0), 0)

    @asynccontextmanager
    async def chats_for(self, user_id: int, units: int = 1) -> AsyncGenerator[None]:
        """Counts `units` messages (`take_chat`) for the work done inside, and gives them back when
        it fails: a reading or a tailoring the user never got costs them nothing (#316). Stopping
        the request (a cancelled task) is not a failure."""
        day = self.today()
        await self.take_chat(user_id, units)
        try:
            yield
        except Exception:
            await self._give_back(day, user_id, units)
            raise

    async def _give_back(self, day: str, user_id: int, units: int) -> None:
        if self.chats_per_user <= 0:
            return
        try:
            await self._db.execute(
                "UPDATE agent_user_chats SET chats = MAX(chats - ?, 0)"
                " WHERE day = ? AND user_id = ?",
                (units, day, user_id),
            )
        except DatabaseError as exc:
            # The failure that brought us here is the one to report
            logger.warning("Couldn't give back a failed request's messages: %s", exc)

    async def _forget_old(self, day: str) -> None:
        oldest = (datetime.fromisoformat(day) - timedelta(days=KEEP_DAYS)).date().isoformat()
        await self._db.execute("DELETE FROM agent_user_chats WHERE day < ?", (oldest,))
        await self._db.execute("DELETE FROM agent_daily_usage WHERE day < ?", (oldest,))


async def in_time[T](write: Awaitable[T], seconds: float) -> T:
    """The write's result, or a `DatabaseError` when it takes longer."""
    try:
        return await asyncio.wait_for(write, seconds)
    except TimeoutError as exc:
        raise DatabaseError(f"The agent's database took longer than {seconds:g} s.") from exc


class ChatsUsedUp(Exception):
    def __init__(self, limit: int) -> None:
        super().__init__(CHATS_USED_MESSAGE.format(limit=limit))
        self.limit = limit
