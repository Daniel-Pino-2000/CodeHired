"""How users treat the suggestions (#234): the feedback routes and their anonymous rows. The privacy
line (no text, no user id) and the rule that feedback never fails the user's action are tested
here, like monitoring's in test_monitoring.py."""

import asyncio
import json
import sqlite3
from collections.abc import AsyncIterator, Callable, Sequence
from typing import Any

import httpx
import pytest
import respx

from codehired_agent.app import create_app
from codehired_agent.config import Settings
from codehired_agent.db import SCHEMA, Database, Result, SqliteDatabase, Value
from codehired_agent.feedback import (
    KEEP_DAYS,
    FeedbackRecorder,
    OutcomesRequest,
    RatingRequest,
    RegeneratedRequest,
    hour,
)
from codehired_agent.pending import PendingActionStore
from codehired_agent.trajectory import TrajectoryLog
from tests.conftest import API_URL, me_json
from tests.test_fit_check_endpoint import COOKIE

KEY = "k7f3q9x2m4p8w1z6"
REF = {
    "feature": "tailor",
    "result_key": KEY,
    "prompt_version": "5",
    "model": "openai/gpt-oss-120b",
}
COLUMNS = "feature, result_key, prompt_version, model, part, outcome, edit_distance, reason"

MakeAgent = Callable[..., tuple[httpx.AsyncClient, Database]]


@pytest.fixture
async def make_agent() -> AsyncIterator[MakeAgent]:
    clients: list[httpx.AsyncClient] = []

    def make(db: Database | None = None) -> tuple[httpx.AsyncClient, Database]:
        database = db or SqliteDatabase()
        app = create_app(
            Settings(
                codehired_api_url=API_URL, agent_log_path="", ai_features="paused", _env_file=None
            ),  # pyright: ignore[reportCallIssue]
            PendingActionStore(),
            None,
            TrajectoryLog(""),
            db=database,
        )
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://agent.test"
        )
        clients.append(client)
        return client, database

    yield make
    for client in clients:
        await client.aclose()


async def rows(db: Database) -> list[tuple[Value, ...]]:
    found = await db.execute(f"SELECT {COLUMNS} FROM agent_feedback ORDER BY id")
    return found.rows


def outcomes(*items: tuple[str, str, int | None], scope: str = "resume") -> dict[str, Any]:
    return {
        **REF,
        "scope": scope,
        "outcomes": [
            {"part": part, "outcome": outcome, "edit_distance": distance}
            for part, outcome, distance in items
        ],
    }


# What is recorded, and when


async def test_a_download_records_each_suggestion_and_replaces_the_last_one(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json(4417))
    # Paused for visitors and no model set up: feedback still works, it calls no model
    agent, db = make_agent()

    first = await agent.post(
        "/agent/feedback/outcomes",
        json=outcomes(("replace", "kept", None), ("add", "rejected", None)),
        headers=COOKIE,
    )
    assert first.status_code == 204
    # The user edits a line and downloads again: that snapshot replaces the first
    second = await agent.post(
        "/agent/feedback/outcomes",
        json=outcomes(("replace", "edited", 12), ("add", "rejected", None), ("skills", "kept", 99)),
        headers=COOKIE,
    )
    assert second.status_code == 204

    base = ("tailor", KEY, "5", "openai/gpt-oss-120b")
    assert await rows(db) == [
        (*base, "replace", "edited", 12, None),
        (*base, "add", "rejected", None, None),
        # A distance only for an edit
        (*base, "skills", "kept", None, None),
    ]


async def test_the_letter_and_the_resume_are_separate_snapshots(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json())
    agent, db = make_agent()

    await agent.post(
        "/agent/feedback/outcomes", json=outcomes(("replace", "kept", None)), headers=COOKIE
    )
    await agent.post(
        "/agent/feedback/outcomes",
        json=outcomes(("paragraph", "edited", 40), ("paragraph", "kept", None), scope="letter"),
        headers=COOKIE,
    )
    # A part that isn't the scope's is left out
    await agent.post(
        "/agent/feedback/outcomes",
        json=outcomes(
            ("paragraph", "kept", None),
            ("paragraph", "rejected", None),
            ("add", "kept", None),
            scope="letter",
        ),
        headers=COOKIE,
    )

    assert [(r[4], r[5]) for r in await rows(db)] == [
        ("replace", "kept"),
        ("paragraph", "kept"),
        ("paragraph", "rejected"),
    ]


async def test_a_regenerated_letter_and_a_thumb_are_one_row_each(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json())
    agent, db = make_agent()

    for _ in range(2):
        await agent.post("/agent/feedback/regenerated", json=REF, headers=COOKIE)
    await agent.post(
        "/agent/feedback/rating", json={**REF, "rating": "up", "reason": None}, headers=COOKIE
    )
    # Changed to a thumb down with a reason: the thumb up goes
    await agent.post(
        "/agent/feedback/rating",
        json={**REF, "rating": "down", "reason": "invented"},
        headers=COOKIE,
    )
    assert [(r[4], r[5], r[7]) for r in await rows(db)] == [
        ("letter", "regenerated", None),
        ("result", "down", "invented"),
    ]

    # A reason goes with a thumb down only; null takes the thumb back
    await agent.post(
        "/agent/feedback/rating", json={**REF, "rating": "up", "reason": "tone"}, headers=COOKIE
    )
    assert (await rows(db))[-1][5:] == ("up", None, None)
    await agent.post("/agent/feedback/rating", json={**REF, "rating": None}, headers=COOKIE)
    assert [r[4] for r in await rows(db)] == ["letter"]


async def test_a_fit_check_can_be_rated(make_agent: MakeAgent, api: respx.MockRouter) -> None:
    api.get("/auth/me").respond(json=me_json())
    agent, db = make_agent()

    response = await agent.post(
        "/agent/feedback/rating",
        json={
            **REF,
            "feature": "fit-check",
            "prompt_version": "3",
            "rating": "down",
            "reason": "generic",
        },
        headers=COOKIE,
    )

    assert response.status_code == 204
    assert (await rows(db))[0][:3] == ("fit-check", KEY, "3")


async def test_signed_out_requests_are_refused(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json={"user": None})
    agent, db = make_agent()

    assert (await agent.post("/agent/feedback/regenerated", json=REF)).status_code == 401
    expired = await agent.post("/agent/feedback/regenerated", json=REF, headers=COOKIE)
    assert expired.status_code == 401
    assert await rows(db) == []


async def test_at_is_rounded_down_to_the_hour() -> None:
    db = SqliteDatabase()
    now = 1_796_990_400.0 + 59 * 60 + 17
    await FeedbackRecorder(db, clock=lambda: now).rating(
        RatingRequest.model_validate({**REF, "rating": "up"})
    )
    found = await db.execute("SELECT at FROM agent_feedback")
    assert found.rows == [(1_796_990_400.0,)]
    assert hour(now) == 1_796_990_400.0


# The privacy line: no text, no user id

SECRET = "Zanzibar-quokka-4417"
# The only text columns: names the code picks and the random result key
TEXT_COLUMNS = {"feature", "result_key", "prompt_version", "model", "part", "outcome", "reason"}


def test_the_table_has_no_text_user_or_resume_fields() -> None:
    connection = sqlite3.connect(":memory:")
    connection.executescript(SCHEMA)
    info = connection.execute("PRAGMA table_info(agent_feedback)").fetchall()
    columns = [(str(row[1]), str(row[2]).upper()) for row in info]
    assert {name for name, kind in columns if kind == "TEXT"} == TEXT_COLUMNS
    for name, _ in columns:
        for word in ("user", "text", "resume", "letter", "content", "message", "comment"):
            assert word not in name, name
    # The text columns take only their names: no prose fits
    insert = (
        "INSERT INTO agent_feedback (at, feature, result_key, prompt_version, model, part,"
        " outcome, reason) VALUES (0, 'tailor', ?, '5', 'm', ?, ?, ?)"
    )
    for args in (
        (KEY, "result", "down", "It said I led a team of 12"),
        (KEY, "Built Python APIs on AWS", "kept", None),
        (KEY, "replace", "I changed it to my own words", None),
        ("a resume line that is far too long to be a key", "replace", "kept", None),
    ):
        with pytest.raises(sqlite3.IntegrityError):
            connection.execute(insert, args)


@pytest.mark.parametrize(
    "body",
    [
        # Text in a field the app doesn't know
        {**outcomes(("replace", "edited", 3)), "text": SECRET},
        {**REF, "rating": "down", "reason": "invented", "comment": SECRET},
        outcomes(("replace", "edited", 3))
        | {
            "outcomes": [
                {"part": "replace", "outcome": "edited", "edit_distance": 3, "before": SECRET}
            ]
        },
        # Text in a field it knows
        {**REF, "rating": "down", "reason": SECRET},
        {**REF, "prompt_version": f"5 {SECRET}", "rating": "up"},
        {**REF, "model": f"gpt {SECRET} said", "rating": "up"},
        {**REF, "result_key": SECRET + " and more text", "rating": "up"},
        {**REF, "user_id": 4417, "rating": "up"},
    ],
)
async def test_no_text_or_user_id_reaches_the_rows(
    make_agent: MakeAgent, api: respx.MockRouter, body: dict[str, Any]
) -> None:
    api.get("/auth/me").respond(json=me_json(4417))
    agent, db = make_agent()

    path = "/agent/feedback/outcomes" if "outcomes" in body else "/agent/feedback/rating"
    response = await agent.post(path, json=body, headers=COOKIE)

    assert response.status_code == 422
    assert await rows(db) == []


async def test_a_valid_request_records_nothing_of_the_user(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").respond(json=me_json(4417))
    agent, db = make_agent()

    await agent.post(
        "/agent/feedback/outcomes", json=outcomes(("replace", "edited", 7)), headers=COOKIE
    )
    await agent.post(
        "/agent/feedback/rating", json={**REF, "rating": "down", "reason": "tone"}, headers=COOKIE
    )

    found = await db.execute("SELECT * FROM agent_feedback")
    dumped = json.dumps(found.rows)
    assert len(found.rows) == 2
    assert "4417" not in dumped
    assert "ana@example.com" not in dumped
    assert "Ana" not in dumped


# Feedback never fails or holds up the user's action


class BrokenFeedback:
    """A database whose every statement on the feedback table fails or hangs."""

    def __init__(self, hang: bool = False) -> None:
        self._db = SqliteDatabase()
        self._hang = hang

    async def execute(self, sql: str, args: Sequence[Value] = ()) -> Result:
        if "agent_feedback" in sql:
            if self._hang:
                await asyncio.sleep(3600)
            raise sqlite3.OperationalError("no such table: agent_feedback")
        return await self._db.execute(sql, args)


async def test_a_failing_write_still_answers_204(
    make_agent: MakeAgent, api: respx.MockRouter, caplog: pytest.LogCaptureFixture
) -> None:
    api.get("/auth/me").respond(json=me_json())
    agent, _ = make_agent(BrokenFeedback())

    response = await agent.post("/agent/feedback/regenerated", json=REF, headers=COOKIE)

    assert response.status_code == 204
    assert "couldn't write the rows (OperationalError)" in caplog.text


async def test_an_api_that_cannot_say_who_is_signed_in_loses_only_the_feedback(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/auth/me").mock(side_effect=httpx.ConnectError("down"))
    agent, db = make_agent()

    response = await agent.post("/agent/feedback/regenerated", json=REF, headers=COOKIE)

    assert response.status_code == 204
    assert await rows(db) == []


async def test_a_hanging_write_is_given_up() -> None:
    recorder = FeedbackRecorder(BrokenFeedback(hang=True), timeout=0.01)
    request = OutcomesRequest.model_validate(outcomes(("replace", "kept", None)))
    await asyncio.wait_for(recorder.outcomes(request), 1.0)


# Pruning


async def test_pruning_keeps_a_year_and_at_most_the_row_cap() -> None:
    now = 1_796_990_400.0
    db = SqliteDatabase()
    for index, days_ago in enumerate((KEEP_DAYS + 1, KEEP_DAYS - 1, 2, 1, 0)):
        at = now - days_ago * 86_400
        # Each its own result, so none replaces another
        request = RegeneratedRequest.model_validate({**REF, "result_key": f"{KEY}{index}"})
        await FeedbackRecorder(db, clock=lambda at=at: at).regenerated(request)

    await FeedbackRecorder(db, clock=lambda: now).prune(max_rows=3)

    found = await db.execute("SELECT at FROM agent_feedback ORDER BY at")
    assert [round((now - float(str(r[0]))) / 86_400) for r in found.rows] == [2, 1, 0]
