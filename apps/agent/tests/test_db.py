"""The agent's database (db.py) and the hosted demo's daily limits (usage.py)."""

import asyncio
import json
import sqlite3
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path

import httpx
import pytest
import respx

from codehired_agent.db import (
    SCHEMA,
    DatabaseError,
    Result,
    SqliteDatabase,
    TursoDatabase,
    Value,
    database_from_url,
)
from codehired_agent.usage import ChatsUsedUp, DailyUsage

MIGRATIONS = Path(__file__).resolve().parents[2] / "api" / "src" / "db" / "migrations"
# The migrations that create the agent's tables
AGENT_MIGRATIONS = (
    "016_agent.sql",
    "019_job_requirements.sql",
    "020_agent_user_data.sql",
    "026_agent_model_calls.sql",
    "028_agent_feedback.sql",
)
# One table of this migration is the agent's too: it writes the readings of pasted postings (#359)
PASTED = "031_pasted_postings_and_job_tagging.sql"


def table_shapes(script: str) -> dict[str, list[tuple[object, ...]]]:
    connection = sqlite3.connect(":memory:")
    connection.executescript(script)
    names = [
        row[0]
        for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
        )
    ]
    return {name: connection.execute(f"PRAGMA table_info({name})").fetchall() for name in names}


def test_the_schema_matches_the_api_migration() -> None:
    # The API's migration creates the tables in production; the agent's copy, in memory elsewhere
    script = "\n".join((MIGRATIONS / name).read_text(encoding="utf-8") for name in AGENT_MIGRATIONS)
    pasted = table_shapes((MIGRATIONS / PASTED).read_text(encoding="utf-8"))["pasted_postings"]
    assert table_shapes(SCHEMA) == {**table_shapes(script), "pasted_postings": pasted}


def test_a_remote_url_means_turso_and_anything_else_memory() -> None:
    assert isinstance(database_from_url("libsql://codehired-me.turso.io", "t"), TursoDatabase)
    assert isinstance(database_from_url(""), SqliteDatabase)
    assert isinstance(database_from_url("file:./data/codehired.db"), SqliteDatabase)


async def test_turso_sends_one_pipeline_request_and_reads_typed_values() -> None:
    with respx.mock(assert_all_mocked=True) as router:
        route = router.post("https://codehired-me.turso.io/v2/pipeline").respond(
            json={
                "baton": None,
                "results": [
                    {
                        "type": "ok",
                        "response": {
                            "type": "execute",
                            "result": {
                                "cols": [{"name": "a"}, {"name": "b"}, {"name": "c"}],
                                "rows": [
                                    [
                                        {"type": "integer", "value": "42"},
                                        {"type": "text", "value": "hi"},
                                        {"type": "null"},
                                    ]
                                ],
                                "affected_row_count": 1,
                            },
                        },
                    },
                    {"type": "ok", "response": {"type": "close"}},
                ],
            }
        )
        db = TursoDatabase("libsql://codehired-me.turso.io", "secret-token")

        result = await db.execute("SELECT ?, ?, ?, ?", (7, "x", 1.5, None))

    assert result.rows == [(42, "hi", None)]
    assert result.rows_affected == 1
    request = route.calls.last.request
    assert request.headers["authorization"] == "Bearer secret-token"
    stmt = json.loads(request.content)["requests"][0]["stmt"]
    assert stmt["args"] == [
        {"type": "integer", "value": "7"},
        {"type": "text", "value": "x"},
        {"type": "float", "value": 1.5},
        {"type": "null"},
    ]


async def test_turso_errors_name_no_secret() -> None:
    with respx.mock(assert_all_mocked=True) as router:
        router.post("https://db.example/v2/pipeline").respond(
            json={"results": [{"type": "error", "error": {"message": "no such table: x"}}]}
        )
        with pytest.raises(DatabaseError, match="no such table"):
            await TursoDatabase("https://db.example", "secret-token").execute("SELECT * FROM x")

        router.post("https://down.example/v2/pipeline").mock(
            side_effect=httpx.ConnectError("refused")
        )
        with pytest.raises(DatabaseError) as error:
            await TursoDatabase("https://down.example", "secret-token").execute("SELECT 1")
    assert "secret-token" not in str(error.value)


class Clock:
    def __init__(self, iso: str) -> None:
        self.now = datetime.fromisoformat(iso).timestamp()

    def __call__(self) -> float:
        return self.now


async def test_the_day_budget_counts_every_request_until_midnight_utc() -> None:
    clock = Clock("2026-12-09T23:59:00+00:00")
    usage = DailyUsage(SqliteDatabase(), token_budget=20_000, clock=clock)

    assert await usage.tokens_left() == 20_000
    await usage.add_tokens(9_000)
    total = await usage.add_tokens(4_000)
    assert (total.day, total.tokens, total.requests) == ("2026-12-09", 13_000, 2)
    assert await usage.tokens_left() == 7_000
    assert usage.seconds_until_reset() == 60

    clock.now += 120  # a new UTC day
    assert await usage.tokens_left() == 20_000


class FailingCounts:
    """SQLite, except that while `down` the token count can't be written."""

    def __init__(self) -> None:
        self.sqlite = SqliteDatabase()
        self.down = True

    async def execute(self, sql: str, args: Sequence[Value] = ()) -> Result:
        if self.down and sql.startswith("INSERT INTO agent_daily_usage"):
            raise DatabaseError("Could not reach the agent's database.")
        return await self.sqlite.execute(sql, args)


async def test_tokens_that_cannot_be_counted_are_kept_for_the_next_count() -> None:
    clock = Clock("2026-12-09T12:00:00+00:00")
    db = FailingCounts()
    usage = DailyUsage(db, token_budget=20_000, clock=clock)

    for tokens in (3_000, 4_000):
        with pytest.raises(DatabaseError):
            await usage.add_tokens(tokens)
    assert await usage.tokens_left() == 13_000

    db.down = False
    assert (await usage.add_tokens(1_000)).tokens == 8_000
    assert (await usage.add_tokens(1_000)).tokens == 9_000  # added once
    assert await usage.tokens_left() == 11_000

    db.down = True
    with pytest.raises(DatabaseError):
        await usage.add_tokens(5_000)
    clock.now += 24 * 3600  # they belong to the day they were used
    assert await usage.tokens_left() == 20_000


async def test_a_stopped_count_keeps_only_the_tokens_of_earlier_requests() -> None:
    db = FailingCounts()
    usage = DailyUsage(db, token_budget=20_000)
    with pytest.raises(DatabaseError):
        await usage.add_tokens(3_000)

    async def stopped(sql: str, args: Sequence[Value] = ()) -> Result:
        raise asyncio.CancelledError

    execute, db.execute = db.execute, stopped
    with pytest.raises(asyncio.CancelledError):
        await usage.add_tokens(500)
    db.execute = execute

    assert await usage.tokens_left() == 17_000


async def test_a_count_that_hangs_is_given_up_and_kept() -> None:
    class Hanging(FailingCounts):
        async def execute(self, sql: str, args: Sequence[Value] = ()) -> Result:
            if sql.startswith("INSERT INTO agent_daily_usage"):
                await asyncio.sleep(3600)
            return await self.sqlite.execute(sql, args)

    usage = DailyUsage(Hanging(), token_budget=20_000, write_timeout=0.01)
    with pytest.raises(DatabaseError, match="took longer"):
        await usage.add_tokens(3_000)
    assert await usage.tokens_left() == 17_000


async def test_without_a_budget_nothing_is_limited() -> None:
    usage = DailyUsage(SqliteDatabase())
    await usage.add_tokens(1_000_000)
    assert await usage.tokens_left() is None
    assert await usage.take_chat(1) is None


async def test_each_user_gets_their_own_chats_a_day() -> None:
    clock = Clock("2026-12-09T12:00:00+00:00")
    usage = DailyUsage(SqliteDatabase(), chats_per_user=2, clock=clock)

    assert [await usage.take_chat(1), await usage.take_chat(1)] == [1, 0]
    with pytest.raises(ChatsUsedUp, match="2 messages"):
        await usage.take_chat(1)
    assert await usage.take_chat(2) == 1

    clock.now += 24 * 3600
    assert await usage.take_chat(1) == 1


async def test_a_request_that_fails_gives_its_messages_back() -> None:
    clock = Clock("2026-12-09T23:59:00+00:00")
    usage = DailyUsage(SqliteDatabase(), chats_per_user=3, clock=clock)
    await usage.take_chat(1)

    with pytest.raises(RuntimeError):
        async with usage.chats_for(1, 2):
            with pytest.raises(ChatsUsedUp):
                await usage.take_chat(1)  # counted while it runs
            raise RuntimeError
    async with usage.chats_for(1, 2):
        pass
    with pytest.raises(ChatsUsedUp):
        await usage.take_chat(1)  # one that worked stays counted

    # A user who stops the request still used it
    with pytest.raises(asyncio.CancelledError):
        async with usage.chats_for(2, 2):
            raise asyncio.CancelledError
    assert await usage.take_chat(2) == 0

    # Given back to the day it was taken from, not the one it failed on
    with pytest.raises(RuntimeError):
        async with usage.chats_for(3):
            clock.now += 120
            await usage.take_chat(3)
            raise RuntimeError
    assert await usage.take_chat(3) == 1


async def test_messages_that_cannot_be_given_back_leave_the_first_error() -> None:
    db = SqliteDatabase()
    usage = DailyUsage(db, chats_per_user=3)
    with pytest.raises(RuntimeError, match="the model"):
        async with usage.chats_for(1):
            await db.execute("DROP TABLE agent_user_chats")
            raise RuntimeError("the model")


async def test_old_days_are_dropped() -> None:
    db = SqliteDatabase()
    clock = Clock("2026-11-01T12:00:00+00:00")
    usage = DailyUsage(db, chats_per_user=5, clock=clock)
    await usage.take_chat(1)
    await usage.add_tokens(10)

    clock.now = datetime(2026, 12, 9, tzinfo=UTC).timestamp()
    await usage.take_chat(1)

    days = await db.execute(
        "SELECT day FROM agent_user_chats UNION SELECT day FROM agent_daily_usage"
    )
    assert sorted(r[0] for r in days.rows) == ["2026-12-09"]
