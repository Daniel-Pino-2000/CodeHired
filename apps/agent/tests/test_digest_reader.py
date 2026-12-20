import json
from typing import Any

import httpx
import pytest
import respx

from codehired_agent.api_client import ApiClient
from codehired_agent.config import Settings
from codehired_agent.db import SqliteDatabase
from codehired_agent.digest_reader import (
    UNSET_VARIABLE_WARNING,
    ReadSummary,
    read_shortlisted,
    run,
    shortlisted_job_ids,
    site_says_paused,
)
from codehired_agent.fitcheck import RequirementsStore
from codehired_agent.models import JobDetail
from codehired_agent.providers.base import ChatProvider, Message, ProviderRateLimited
from codehired_agent.providers.scripted import ScriptedProvider, answer
from codehired_agent.usage import DailyUsage
from tests.conftest import API_URL, job_detail_json

# 2026-12-11T12:00:00Z
NOW = 1_796_990_400.0
TODAY = "2026-12-11"
DESCRIPTION = "Build our APIs in Python. Must be authorized to work in the US without sponsorship."
REPORT = json.dumps(
    {
        "findings": [
            {
                "category": "work_authorization",
                "requirement": "No visa sponsorship",
                "quote": "Must be authorized to work in the US without sponsorship.",
                "required": True,
            }
        ],
        "not_stated": ["salary"],
    }
)
DIGESTS_TABLE = """
CREATE TABLE digests (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, day TEXT NOT NULL, since TEXT NOT NULL,
  until TEXT NOT NULL, job_ids TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL, created_at TEXT, sent_at TEXT, UNIQUE (user_id, day)
)
"""


async def make_db(*digests: tuple[list[str], str, str]) -> SqliteDatabase:
    """Rows of `digests` as (job ids, status, day)."""
    db = SqliteDatabase()
    await db.execute(DIGESTS_TABLE)
    for user_id, (ids, status, day) in enumerate(digests, start=1):
        await db.execute(
            "INSERT INTO digests (user_id, day, since, until, job_ids, status)"
            " VALUES (?, ?, 'a', 'b', ?, ?)",
            (user_id, day, json.dumps(ids), status),
        )
    return db


def job_detail(job_id: str) -> JobDetail:
    return JobDetail.model_validate(job_detail_json(id=job_id, description=DESCRIPTION))


def mock_jobs(api: respx.MockRouter, *ids: str) -> None:
    for job_id in ids:
        api.get(f"/jobs/{job_id}").respond(json=job_detail_json(id=job_id, description=DESCRIPTION))


async def read(
    db: SqliteDatabase,
    provider: ChatProvider,
    *,
    budget: int = 0,
    max_reads: int = 10,
    store: RequirementsStore | None = None,
) -> tuple[ReadSummary, DailyUsage]:
    usage = DailyUsage(db, token_budget=budget, clock=lambda: NOW)
    summary = await read_shortlisted(
        db=db,
        client=ApiClient(API_URL),
        provider=provider,
        store=store or RequirementsStore(db, clock=lambda: NOW),
        usage=usage,
        max_reads=max_reads,
        min_tokens_to_start=1_000,
        token_budget=16_000,
    )
    return summary, usage


async def test_orders_each_digests_best_jobs_first_and_lists_each_once() -> None:
    db = await make_db(
        (["a1", "a2", "shared"], "pending", TODAY),
        (["b1", "shared"], "pending", TODAY),
        (["sent1"], "sent", TODAY),
        (["old1"], "pending", "2026-12-10"),
    )
    assert await shortlisted_job_ids(db, TODAY) == ["a1", "b1", "a2", "shared"]


async def test_reads_each_unread_posting_once_and_counts_its_tokens(
    api: respx.MockRouter,
) -> None:
    db = await make_db((["job-1", "job-2"], "pending", TODAY), (["job-2"], "pending", TODAY))
    mock_jobs(api, "job-1", "job-2")
    provider = ScriptedProvider([answer(REPORT), answer(REPORT)])

    summary, usage = await read(db, provider, budget=100_000)

    assert summary == ReadSummary(shortlisted=2, read=2, tokens=220)
    assert len(provider.requests) == 2
    store = RequirementsStore(db, clock=lambda: NOW)
    stored = await store.get(job_detail("job-1"))
    assert stored is not None
    assert [r.category for r in stored.requirements] == ["work_authorization"]
    assert await usage.tokens_left() == 100_000 - 220

    # A second run finds them read: no model call
    again, _ = await read(db, ScriptedProvider([]), budget=100_000)
    assert again == ReadSummary(shortlisted=2, already_read=2)


async def test_stops_after_the_runs_readings_and_leaves_the_rest_for_tomorrow(
    api: respx.MockRouter,
) -> None:
    db = await make_db((["job-1", "job-2", "job-3"], "pending", TODAY))
    mock_jobs(api, "job-1", "job-2", "job-3")

    summary, _ = await read(db, ScriptedProvider([answer(REPORT)]), max_reads=1)

    assert summary.read == 1
    assert summary.left == 2
    assert summary.stopped == "this run's 1 readings are done"


async def test_stops_when_the_days_budget_is_used(api: respx.MockRouter) -> None:
    db = await make_db((["job-1", "job-2"], "pending", TODAY))
    mock_jobs(api, "job-1", "job-2")
    # 1,900 tokens: the first reading may start (1,000 needed), and leaves 890: the second may not
    summary, usage = await read(db, ScriptedProvider([answer(REPORT, tokens=1_000)]), budget=1_900)

    assert summary.read == 1
    assert summary.left == 1
    assert summary.stopped == "today's model budget is used up"
    assert await usage.tokens_left() == 1_900 - 1_010


async def test_a_rate_limited_model_stops_the_run(api: respx.MockRouter) -> None:
    db = await make_db((["job-1", "job-2"], "pending", TODAY))
    mock_jobs(api, "job-1", "job-2")

    def limited(_: list[Message]) -> Any:
        raise ProviderRateLimited("busy")

    summary, _ = await read(db, ScriptedProvider([limited]))

    assert summary == ReadSummary(shortlisted=2, left=2, stopped="the model's rate limit")


async def test_skips_closed_jobs_and_unreadable_answers(api: respx.MockRouter) -> None:
    db = await make_db((["gone", "job-1", "job-2"], "pending", TODAY))
    api.get("/jobs/gone").respond(404, json={"error": "Job not found"})
    mock_jobs(api, "job-1", "job-2")
    # job-1's answer can't be read, twice (the retry); job-2's can
    provider = ScriptedProvider([answer("hmm"), answer("still no"), answer(REPORT)])

    summary, _ = await read(db, provider)

    assert (summary.gone, summary.failed, summary.read) == (1, 1, 1)


@pytest.mark.parametrize(
    ("settings", "missing"),
    [
        (
            Settings(agent_base_url="", agent_model="", database_url="libsql://db.turso.io"),
            "AGENT_BASE_URL and AGENT_MODEL",
        ),
        (
            Settings(agent_base_url="http://model.test", agent_model="m", database_url=""),
            "a hosted DATABASE_URL",
        ),
    ],
)
async def test_does_nothing_without_a_model_or_a_hosted_database(
    settings: Settings, missing: str, capsys: pytest.CaptureFixture[str]
) -> None:
    assert await run(settings) is None
    assert f"set {missing}" in capsys.readouterr().out


# While paused, only the call rows' pruning runs: tests/test_monitoring.py


async def test_the_api_down_counts_as_failed(api: respx.MockRouter) -> None:
    db = await make_db((["job-1"], "pending", TODAY))
    api.get("/jobs/job-1").mock(side_effect=httpx.ConnectError("down"))

    summary, _ = await read(db, ScriptedProvider([]))

    assert summary.failed == 1


SITE_URL = "https://site.test"
TURSO_URL = "https://codehired.turso.io/v2/pipeline"


def turso_ok(request: httpx.Request) -> httpx.Response:
    result = {"cols": [], "rows": [], "affected_row_count": 0}
    return httpx.Response(
        200, json={"results": [{"type": "ok", "response": {"type": "execute", "result": result}}]}
    )


@pytest.mark.parametrize(
    ("response", "expected"),
    [
        (httpx.Response(200, json={"ai_paused": True, "message": "Paused."}), True),
        (httpx.Response(200, json={"ai_paused": False}), False),
        # No agent deployed at that site, or something else answers there: it can't say
        (httpx.Response(404, json={"detail": "Not Found"}), None),
        (httpx.Response(200, text="<!doctype html>"), None),
        (httpx.Response(200, json=["paused"]), None),
        (httpx.Response(200, json={"ai_paused": "yes"}), None),
    ],
)
async def test_asks_the_site_whether_the_ai_features_are_paused(
    response: httpx.Response, expected: bool | None
) -> None:
    with respx.mock(assert_all_mocked=True) as router:
        router.get(f"{SITE_URL}/agent/status").mock(return_value=response)
        # A trailing slash on SITE_URL changes nothing
        assert await site_says_paused(f"{SITE_URL}/") is expected


async def test_a_site_that_cant_be_reached_cant_say() -> None:
    with respx.mock(assert_all_mocked=True) as router:
        router.get(f"{SITE_URL}/agent/status").mock(side_effect=httpx.ConnectError("down"))
        assert await site_says_paused(SITE_URL) is None


async def test_a_paused_site_skips_the_readings_when_the_variable_is_unset(
    capsys: pytest.CaptureFixture[str],
) -> None:
    # #268: Vercel paused, the repository variable AI_FEATURES forgotten. The model and the API
    # aren't mocked, so a reading would fail the test
    with respx.mock(assert_all_mocked=True) as router:
        router.post(TURSO_URL).mock(side_effect=turso_ok)
        status = router.get(f"{SITE_URL}/agent/status").respond(json={"ai_paused": True})
        settings = Settings(
            agent_base_url="http://model.test",
            agent_model="m",
            database_url="libsql://codehired.turso.io",
            site_url=SITE_URL,
            _env_file=None,  # pyright: ignore[reportCallIssue]
        )
        assert await run(settings) is None

    assert status.called
    out = capsys.readouterr().out
    # One GitHub warning on the run's page, naming the variable, then the skip line
    assert UNSET_VARIABLE_WARNING in out
    assert UNSET_VARIABLE_WARNING.startswith("::warning title=")
    assert "AI_FEATURES" in UNSET_VARIABLE_WARNING
    assert "Digest readings skipped: the AI features are paused on the site" in out


async def test_the_variable_alone_skips_without_asking_the_site(
    capsys: pytest.CaptureFixture[str],
) -> None:
    with respx.mock(assert_all_mocked=True, assert_all_called=False) as router:
        router.post(TURSO_URL).mock(side_effect=turso_ok)
        status = router.get(f"{SITE_URL}/agent/status").respond(json={"ai_paused": True})
        settings = Settings(
            agent_base_url="http://model.test",
            agent_model="m",
            database_url="libsql://codehired.turso.io",
            ai_features="paused",
            site_url=SITE_URL,
            _env_file=None,  # pyright: ignore[reportCallIssue]
        )
        assert await run(settings) is None

    assert not status.called
    out = capsys.readouterr().out
    assert "::warning" not in out
    assert "Digest readings skipped: the AI features are paused (AI_FEATURES=paused)" in out
