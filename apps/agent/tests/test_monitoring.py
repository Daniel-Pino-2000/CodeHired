"""Model call monitoring (#232): one anonymous row per model call, from every feature, with the
scripted model. The privacy line (no text, no resume, no user id) and the rule that monitoring
never fails a request are tested here too."""

import asyncio
import contextlib
import json
import sqlite3
from collections.abc import AsyncIterator, Callable, Sequence
from dataclasses import replace
from typing import Any

import httpx
import pytest
import respx

from codehired_agent.api_client import ApiClient
from codehired_agent.app import create_app
from codehired_agent.config import Settings
from codehired_agent.db import SCHEMA, Database, Result, SqliteDatabase, Value
from codehired_agent.digest_reader import read_shortlisted, run
from codehired_agent.fitcheck import RequirementsStore
from codehired_agent.monitoring import (
    KEEP_DAYS,
    CallRecorder,
    MonitoredProvider,
    monitored,
)
from codehired_agent.pending import PendingActionStore
from codehired_agent.prompts import (
    FIT_CHECK_PROMPT_VERSION,
    RESUME_PARSE_PROMPT_VERSION,
    STRENGTHEN_PROMPT_VERSION,
    SYSTEM_PROMPT_VERSION,
    TAILOR_PROMPT_VERSION,
)
from codehired_agent.providers.base import (
    ChatProvider,
    ChatResponse,
    JsonSchema,
    Message,
    ProviderError,
    ProviderRateLimited,
    ToolSpec,
)
from codehired_agent.providers.retry import RetryOnRateLimit
from codehired_agent.providers.scripted import ScriptedProvider, answer, call, tools
from codehired_agent.resume_parse import PARSE_SCHEMA
from codehired_agent.trajectory import TrajectoryLog
from codehired_agent.usage import DailyUsage
from tests.conftest import API_URL, job_json, me_json, page_json
from tests.test_digest_reader import REPORT as DIGEST_REPORT
from tests.test_digest_reader import TODAY, make_db, mock_jobs
from tests.test_fit_check_endpoint import (
    COOKIE,
    DEGREE,
    DEGREE_REPORT,
    JOB_ID,
    REPORT,
    SCHOOL,
    mock_degree_job,
    mock_job_and_profile,
)
from tests.test_fit_check_endpoint import RESUME as DEGREE_RESUME
from tests.test_resume_parse import mock_api as mock_resume_api
from tests.test_resume_parse import reading
from tests.test_strengthen_endpoint import CHANGES, mock_targets
from tests.test_strengthen_endpoint import CHECKED as STRENGTHEN_CHECKED
from tests.test_tailor_endpoint import CHECKED, LETTER, NO_SECOND, REVIEWED
from tests.test_tailor_endpoint import mock_api as mock_tailor_api

COLUMNS = (
    "feature, step, prompt_version, model, input_tokens, output_tokens, outcome, retries,"
    " claims_removed, verifier_removed"
)


@pytest.fixture
async def make_agent() -> AsyncIterator[Callable[..., tuple[httpx.AsyncClient, SqliteDatabase]]]:
    clients: list[httpx.AsyncClient] = []

    def make(
        provider: ChatProvider | None, db: Database | None = None, **settings: Any
    ) -> tuple[httpx.AsyncClient, SqliteDatabase]:
        sqlite = SqliteDatabase()
        app = create_app(
            Settings(codehired_api_url=API_URL, agent_log_path="", _env_file=None, **settings),  # pyright: ignore[reportCallIssue]
            PendingActionStore(),
            provider,
            TrajectoryLog(""),
            db=db or sqlite,
        )
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://agent.test"
        )
        clients.append(client)
        return client, sqlite

    yield make
    for client in clients:
        await client.aclose()


MakeAgent = Callable[..., tuple[httpx.AsyncClient, SqliteDatabase]]


def ok(
    feature: str,
    step: str,
    version: str,
    tokens: int = 100,
    removed: tuple[Value, Value] = (None, None),
) -> tuple[Value, ...]:
    """A row of a call that answered, as `rows` reads it."""
    return (feature, step, version, "scripted", tokens, 10, "ok", 0, *removed)


async def rows(db: Database) -> list[tuple[Value, ...]]:
    found = await db.execute(f"SELECT {COLUMNS} FROM agent_model_calls ORDER BY id")
    return found.rows


# One row per model call, from every feature


async def test_a_chat_writes_a_row_per_model_call(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    api.get("/jobs").respond(json=page_json(job_json()))
    api.get("/auth/me").respond(json=me_json())
    provider = ScriptedProvider([tools(call("search_jobs", technology="python")), answer("Acme.")])
    agent, db = make_agent(provider)

    response = await agent.post("/agent/chat", json={"message": "python jobs?"}, headers=COOKIE)

    assert response.status_code == 200
    assert await rows(db) == [
        ok("chat", "tools", SYSTEM_PROMPT_VERSION),
        ok("chat", "tools", SYSTEM_PROMPT_VERSION),
    ]


async def test_a_fit_check_writes_one_row_and_a_cached_one_none(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    mock_job_and_profile(api)
    agent, db = make_agent(ScriptedProvider([answer(REPORT, tokens=900)]))

    first = await agent.post("/agent/fit-check", json={"job_id": JOB_ID}, headers=COOKIE)
    second = await agent.post("/agent/fit-check", json={"job_id": JOB_ID}, headers=COOKIE)

    assert first.status_code == second.status_code == 200
    assert await rows(db) == [
        (
            "fit-check",
            "fit_check",
            FIT_CHECK_PROMPT_VERSION,
            "scripted",
            900,
            10,
            "ok",
            0,
            None,
            None,
        )
    ]


async def test_tailoring_questions_and_tailoring_write_their_own_features(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    mock_tailor_api(api)
    agent, db = make_agent(
        ScriptedProvider([answer(REPORT), answer(LETTER), NO_SECOND, answer(CHECKED)])
    )

    questions = await agent.post("/agent/tailor/questions", json={"job_id": JOB_ID}, headers=COOKIE)
    tailored = await agent.post("/agent/tailor", json={"job_id": JOB_ID}, headers=COOKIE)

    assert questions.status_code == tailored.status_code == 200
    assert await rows(db) == [
        (
            "tailor-questions",
            "fit_check",
            FIT_CHECK_PROMPT_VERSION,
            "scripted",
            100,
            10,
            "ok",
            0,
            None,
            None,
        ),
        ok("tailor", "tailoring", TAILOR_PROMPT_VERSION),
        # A letter this short is asked for again (#407)
        ok("tailor", "letter_rewrite", TAILOR_PROMPT_VERSION),
        # The request's last call carries the document's removals: none here
        ok("tailor", "verification", TAILOR_PROMPT_VERSION, removed=(0, 0)),
    ]


async def test_tailoring_counts_the_lines_the_verifier_removed(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    mock_tailor_api(api)
    rejected = json.dumps({"items": [{"id": "C1", "supported": False, "unsupported": "AWS"}]})
    agent, db = make_agent(ScriptedProvider([answer(LETTER), NO_SECOND, answer(rejected)]))

    response = await agent.post("/agent/tailor", json={"job_id": JOB_ID}, headers=COOKIE)

    assert response.status_code == 200
    by = [item["by"] for item in response.json()["removed"]]
    assert by.count("verifier") >= 1
    last = (await rows(db))[-1]
    assert last[-2:] == (by.count("code"), by.count("verifier"))


async def test_strengthening_writes_its_rows(make_agent: MakeAgent, api: respx.MockRouter) -> None:
    mock_targets(api, reviewed=REVIEWED)
    agent, db = make_agent(ScriptedProvider([answer(CHANGES), answer(STRENGTHEN_CHECKED)]))

    response = await agent.post("/agent/strengthen", json={}, headers=COOKIE)

    assert response.status_code == 200
    removed = response.json()["removed"]
    assert await rows(db) == [
        (
            "strengthen",
            "strengthening",
            STRENGTHEN_PROMPT_VERSION,
            "scripted",
            100,
            10,
            "ok",
            0,
            None,
            None,
        ),
        (
            "strengthen",
            "verification",
            STRENGTHEN_PROMPT_VERSION,
            "scripted",
            100,
            10,
            "ok",
            0,
            sum(r["by"] == "code" for r in removed),
            sum(r["by"] == "verifier" for r in removed),
        ),
    ]


async def test_reading_a_resume_writes_its_row(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    mock_resume_api(api)
    agent, db = make_agent(ScriptedProvider([answer(reading())]))

    response = await agent.post("/agent/resume/parse", headers=COOKIE)

    assert response.status_code == 200
    assert await rows(db) == [
        (
            "resume-parse",
            "resume",
            RESUME_PARSE_PROMPT_VERSION,
            "scripted",
            100,
            10,
            "ok",
            0,
            None,
            None,
        )
    ]


async def test_the_digest_readings_write_their_rows(api: respx.MockRouter) -> None:
    db = await make_db((["job-1"], "pending", TODAY))
    mock_jobs(api, "job-1")
    recorder = CallRecorder(db)
    provider = MonitoredProvider(
        RetryOnRateLimit(ScriptedProvider([answer(DIGEST_REPORT)])), recorder
    )
    usage = DailyUsage(db, clock=lambda: 1_796_990_400.0)

    summary = await read_shortlisted(
        db=db,
        client=ApiClient(API_URL),
        provider=provider,
        store=RequirementsStore(db),
        usage=usage,
        max_reads=5,
        min_tokens_to_start=0,
        token_budget=8_000,
    )

    assert summary.read == 1
    assert await rows(db) == [
        (
            "digest-read",
            "fit_check",
            FIT_CHECK_PROMPT_VERSION,
            "scripted",
            100,
            10,
            "ok",
            0,
            None,
            None,
        )
    ]


async def test_a_paused_request_writes_a_paused_row_with_no_tokens(make_agent: MakeAgent) -> None:
    provider = ScriptedProvider([])
    agent, db = make_agent(provider, ai_features="paused")

    response = await agent.post("/agent/chat", json={"message": "hi"})

    assert response.status_code == 503
    assert provider.requests == []
    assert await rows(db) == [
        ("chat", "none", SYSTEM_PROMPT_VERSION, "scripted", 0, 0, "paused", 0, None, None)
    ]


async def test_routes_without_a_model_call_write_nothing(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    mock_targets(api, reviewed=REVIEWED)
    agent, db = make_agent(ScriptedProvider([]))

    assert (await agent.get("/agent/health")).status_code == 200
    assert (
        await agent.post("/agent/strengthen/questions", json={}, headers=COOKIE)
    ).status_code == 200
    assert await rows(db) == []


# Outcomes and retries


class Flaky:
    """Raises the given errors in turn, then answers."""

    def __init__(self, *errors: Exception) -> None:
        self._errors = list(errors)

    @property
    def model(self) -> str:
        return "flaky"

    async def complete(
        self,
        messages: list[Message],
        tools: list[ToolSpec],
        *,
        response_schema: JsonSchema | None = None,
    ) -> ChatResponse:
        if self._errors:
            raise self._errors.pop(0)
        return answer("ok", tokens=50)


async def no_sleep(_: float) -> None:
    return None


async def outcomes(*errors: Exception) -> list[tuple[Value, ...]]:
    db = SqliteDatabase()
    retrying = RetryOnRateLimit(Flaky(*errors), sleep=no_sleep)
    provider = MonitoredProvider(retrying, CallRecorder(db))
    with monitored("chat", "3"), contextlib.suppress(ProviderError):
        await provider.complete([], [])
    found = await db.execute("SELECT outcome, retries, input_tokens FROM agent_model_calls")
    return found.rows


async def test_per_minute_429s_waited_out_count_as_retries() -> None:
    minute = ProviderRateLimited("busy", retry_after=1.0)
    assert await outcomes(minute, minute) == [("ok", 2, 50)]


async def test_each_failure_has_its_outcome() -> None:
    assert await outcomes(ProviderRateLimited("busy", retry_after=None)) == [("rate-limited", 0, 0)]
    assert await outcomes(ProviderRateLimited("day", retry_after=9.0, daily=True)) == [
        ("daily-limit", 0, 0)
    ]
    assert await outcomes(ProviderError("down")) == [("error", 0, 0)]


@pytest.mark.parametrize(
    ("response", "outcome"),
    [
        # Groq's 400 `json_validate_failed`, which reports no tokens, and its 200 that stops early
        (ChatResponse(refused=True, cut_off=True), "error"),
        (ChatResponse(text='{"a": "b"}', refused=True), "error"),
        (answer('{"a": 1}'), "ok"),
        (replace(answer('{"a": 1}'), cut_off=True), "error"),
    ],
)
async def test_a_refused_or_cut_off_structured_answer_is_an_error(
    response: ChatResponse, outcome: str
) -> None:
    """#316: /admin/ai showed no errors while every reading of a resume failed. The caller still
    gets the answer, and the row still counts its tokens."""
    db = SqliteDatabase()
    provider = MonitoredProvider(RetryOnRateLimit(ScriptedProvider([response])), CallRecorder(db))
    with monitored("resume-parse", "1"):
        assert await provider.complete([], [], response_schema=PARSE_SCHEMA) == response
    found = await db.execute("SELECT step, outcome, input_tokens FROM agent_model_calls")
    assert found.rows == [("resume", outcome, response.usage.input_tokens)]


async def test_a_chat_step_that_reaches_its_limit_is_not_an_error() -> None:
    db = SqliteDatabase()
    step = replace(answer("One remote job fits"), cut_off=True)
    provider = MonitoredProvider(RetryOnRateLimit(ScriptedProvider([step])), CallRecorder(db))
    with monitored("chat", "3"):
        await provider.complete([], [])
    assert (await db.execute("SELECT outcome FROM agent_model_calls")).rows == [("ok",)]


# The privacy line: no text, no resume, no user id


SECRET = "Zanzibar-quokka-4417"
# The only text columns: names the code picks, never anything a user or the model wrote
TEXT_COLUMNS = {"feature", "step", "prompt_version", "model", "outcome"}


def call_table_columns() -> list[tuple[str, str]]:
    connection = sqlite3.connect(":memory:")
    connection.executescript(SCHEMA)
    info = connection.execute("PRAGMA table_info(agent_model_calls)").fetchall()
    return [(str(row[1]), str(row[2]).upper()) for row in info]


def test_the_table_has_no_text_user_or_resume_fields() -> None:
    columns = call_table_columns()
    names = [name for name, _ in columns]
    assert {name for name, kind in columns if kind == "TEXT"} == TEXT_COLUMNS
    for name in names:
        for word in ("user", "text", "prompt_text", "response", "resume", "content", "message"):
            assert word not in name, name
    # The text columns are short by constraint: no prose fits
    connection = sqlite3.connect(":memory:")
    connection.executescript(SCHEMA)
    with pytest.raises(sqlite3.IntegrityError):
        connection.execute(
            "INSERT INTO agent_model_calls (at, feature, step, prompt_version, model, outcome)"
            " VALUES (0, ?, 'x', '1', 'm', 'ok')",
            ("a resume line that is far too long to be a feature name",),
        )
    with pytest.raises(sqlite3.IntegrityError):
        connection.execute(
            "INSERT INTO agent_model_calls (at, feature, step, prompt_version, model, outcome)"
            " VALUES (0, 'chat', 'x', '1', 'm', 'Here is your letter')"
        )


async def test_no_resume_or_model_text_reaches_the_rows(
    make_agent: MakeAgent, api: respx.MockRouter
) -> None:
    # The resume, the model's answer and the user's id all carry a marker; no row may
    mock_tailor_api(
        api,
        resume=f"Ana Smith {SECRET}\nBackend Engineer, Initech, 2020 - 2024\n"
        "- Built Python APIs on AWS and Docker",
        user_id=4417,
    )
    letter = LETTER.replace("At Initech", f"At Initech ({SECRET})")
    agent, db = make_agent(
        ScriptedProvider([answer(letter), NO_SECOND, answer(CHECKED)], model="groq-test")
    )

    response = await agent.post("/agent/tailor", json={"job_id": JOB_ID}, headers=COOKIE)

    assert response.status_code == 200
    found = await db.execute("SELECT * FROM agent_model_calls")
    assert len(found.rows) == 3
    dumped = json.dumps(found.rows)
    assert SECRET not in dumped
    assert "Initech" not in dumped
    assert "4417" not in dumped


async def test_no_degree_reaches_the_database(make_agent: MakeAgent, api: respx.MockRouter) -> None:
    mock_degree_job(api)
    api.get("/me/resume/structured").respond(json=DEGREE_RESUME)
    agent, db = make_agent(ScriptedProvider([answer(DEGREE_REPORT)]))

    response = await agent.post("/agent/fit-check", json={"job_id": JOB_ID}, headers=COOKIE)

    assert DEGREE in response.text
    # Neither the call rows nor the stored reading, which every user shares
    for table in ("agent_model_calls", "agent_job_requirements"):
        found = await db.execute(f"SELECT * FROM {table}")
        assert len(found.rows) == 1
        assert "BSc" not in json.dumps(found.rows)
        assert SCHOOL not in json.dumps(found.rows)


# Monitoring never fails or holds up a request


class BrokenCalls:
    """The app's database, except that every statement on the call table fails or hangs."""

    def __init__(self, hang: bool = False) -> None:
        self._db = SqliteDatabase()
        self._hang = hang

    async def execute(self, sql: str, args: Sequence[Value] = ()) -> Result:
        if "agent_model_calls" in sql:
            if self._hang:
                await asyncio.sleep(3600)
            raise sqlite3.OperationalError("no such table: agent_model_calls")
        return await self._db.execute(sql, args)


async def test_a_failing_write_never_fails_the_request(
    make_agent: MakeAgent, api: respx.MockRouter, caplog: pytest.LogCaptureFixture
) -> None:
    mock_job_and_profile(api)
    agent, _ = make_agent(ScriptedProvider([answer(REPORT)]), db=BrokenCalls())

    response = await agent.post("/agent/fit-check", json={"job_id": JOB_ID}, headers=COOKIE)

    assert response.status_code == 200
    assert "couldn't write the row (OperationalError)" in caplog.text


async def test_a_hanging_write_is_given_up() -> None:
    recorder = CallRecorder(BrokenCalls(hang=True), timeout=0.01)
    provider = MonitoredProvider(RetryOnRateLimit(ScriptedProvider([answer("ok")])), recorder)
    with monitored("chat", "3"):
        response = await asyncio.wait_for(provider.complete([], []), 1.0)
    assert response.text == "ok"


# Pruning


async def test_pruning_keeps_90_days_and_at_most_the_row_cap() -> None:
    now = 1_796_990_400.0
    db = SqliteDatabase()
    recorder = CallRecorder(db, clock=lambda: now)
    with monitored("chat", "3"):
        for days_ago in (KEEP_DAYS + 1, KEEP_DAYS - 1, 2, 1, 0):
            await recorder.record(at=now - days_ago * 86_400, step="tools", model="m", outcome="ok")

    await recorder.prune(max_rows=3)

    found = await db.execute("SELECT at FROM agent_model_calls ORDER BY at")
    assert [round((now - float(str(r[0]))) / 86_400) for r in found.rows] == [2, 1, 0]


async def test_digest_read_prunes_even_while_paused(capsys: pytest.CaptureFixture[str]) -> None:
    # Paused: no model call and no reading, only the pruning statements reach the database
    sent: list[str] = []

    def turso(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content)["requests"][0]["stmt"]["sql"])
        result = {"cols": [], "rows": [], "affected_row_count": 0}
        return httpx.Response(
            200,
            json={"results": [{"type": "ok", "response": {"type": "execute", "result": result}}]},
        )

    with respx.mock(assert_all_mocked=True) as router:
        router.post("https://codehired.turso.io/v2/pipeline").mock(side_effect=turso)
        settings = Settings(
            agent_base_url="http://model.test",
            agent_model="m",
            database_url="libsql://codehired.turso.io",
            ai_features="paused",
            _env_file=None,  # pyright: ignore[reportCallIssue]
        )
        assert await run(settings) is None

    assert "AI features are paused" in capsys.readouterr().out
    # The model call rows and the feedback rows (#234)
    assert len(sent) == 4
    assert all(sql.startswith("DELETE FROM agent_model_calls") for sql in sent[:2])
    assert all(sql.startswith("DELETE FROM agent_feedback") for sql in sent[2:])
