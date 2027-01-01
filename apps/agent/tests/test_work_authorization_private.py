"""What the user says about their work authorization (#358) is compared in code. It reaches no
model, log or database row, whatever the AI feature."""

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx

from codehired_agent.app import create_app
from codehired_agent.config import Settings
from codehired_agent.db import SqliteDatabase
from codehired_agent.models import Profile
from codehired_agent.pending import PendingActionStore
from codehired_agent.providers.scripted import ScriptedProvider, answer, call, tools
from codehired_agent.tools.fit import Candidate
from codehired_agent.trajectory import TrajectoryLog
from codehired_agent.work_authorization import LABELS, STATUSES, WorkAuthorization
from tests.conftest import API_URL
from tests.test_fit_check_endpoint import COOKIE, JOB_ID, PROFILE, REPORT, mock_job_and_profile
from tests.test_resume_parse import mock_api as mock_resume_api
from tests.test_resume_parse import reading
from tests.test_strengthen_endpoint import CHANGES, mock_targets
from tests.test_strengthen_endpoint import CHECKED as STRENGTHEN_CHECKED
from tests.test_tailor_endpoint import CHECKED, LETTER, NO_SECOND, REVIEWED
from tests.test_tailor_endpoint import mock_api as mock_tailor_api

NO_RESUME = {"uploadsEnabled": True, "maxSizeBytes": 5_000_000, "file": None}
JOB = {"job_id": JOB_ID}
ASK = {"message": "What do you know about me, and how well do I fit this job?"}
LOOK_UP = tools(call("get_my_profile"), call("score_fit", job_ids=[JOB_ID]))

# Every route that calls a model: its body and what the model answers
FEATURES: dict[str, tuple[dict[str, Any], list[Any]]] = {
    "/agent/fit-check": (JOB, [answer(REPORT)]),
    "/agent/tailor/questions": (JOB, [answer(REPORT)]),
    "/agent/tailor": (JOB, [answer(LETTER), NO_SECOND, answer(CHECKED)]),
    "/agent/strengthen": ({}, [answer(CHANGES), answer(STRENGTHEN_CHECKED)]),
    "/agent/resume/parse": ({}, [answer(reading())]),
    "/agent/chat": (ASK, [LOOK_UP, answer("You know Python.")]),
    "/agent/chat/stream": (ASK, [LOOK_UP, answer("You know Python.")]),
}


def mock_feature(api: respx.MockRouter, path: str, said: WorkAuthorization | None) -> respx.Route:
    if path == "/agent/strengthen":
        mock_targets(api, reviewed=REVIEWED)
    elif path == "/agent/resume/parse":
        mock_resume_api(api)
    elif path == "/agent/tailor":
        mock_tailor_api(api)
    else:
        mock_job_and_profile(api)
        api.get("/me/resume/text").respond(json={"text": "Ana Smith\nPython", "uploadedAt": "x"})
        api.get("/me/resume/facts").respond(json={"facts": []})
        api.get("/me/resume").respond(json=NO_RESUME)
    return api.get("/me/profile").respond(json={**PROFILE, "workAuthorization": said})


async def run(path: str, log: Path) -> tuple[httpx.Response, ScriptedProvider, SqliteDatabase]:
    body, script = FEATURES[path]
    provider = ScriptedProvider(script)
    db = SqliteDatabase()
    app = create_app(
        Settings(codehired_api_url=API_URL, _env_file=None),  # pyright: ignore[reportCallIssue]
        PendingActionStore(),
        provider,
        TrajectoryLog(log),
        db=db,
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://agent.test") as agent:
        return await agent.post(path, json=body, headers=COOKIE), provider, db


@pytest.mark.parametrize("path", FEATURES)
async def test_every_answer_gives_the_model_the_same_text(
    api: respx.MockRouter, tmp_path: Path, caplog: pytest.LogCaptureFixture, path: str
) -> None:
    sent: set[str] = set()
    unset = ""
    for said in (None, *STATUSES):
        mock_feature(api, path, said)
        log = tmp_path / f"{said}.jsonl"
        caplog.clear()
        with caplog.at_level("DEBUG"):
            response, provider, db = await run(path, log)

        assert response.status_code == 200, response.text
        assert provider.requests
        sent.add(str(provider.requests))
        kept = caplog.text + (log.read_text(encoding="utf-8") if log.exists() else "")
        tables = await db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        for (table,) in tables.rows:
            kept += json.dumps((await db.execute(f"SELECT * FROM {table}")).rows)
        if said is None:
            unset = kept
        else:
            assert said not in kept
            # The posting itself may say "US citizen", as often as when nothing is set
            assert kept.count(LABELS[said]) == unset.count(LABELS[said])
    # Not a word differs, so nothing the model reads depends on the answer
    assert len(sent) == 1


async def test_the_chat_asked_for_the_profile_and_the_score(
    api: respx.MockRouter, tmp_path: Path
) -> None:
    profile = mock_feature(api, "/agent/chat", "permanent_resident")
    _, provider, _ = await run("/agent/chat", tmp_path / "log.jsonl")

    assert profile.called
    results = [m.content for m in provider.requests[-1].messages if m.role == "tool"]
    assert len(results) == 2
    assert '"skills"' in results[0]
    assert not any("authorization" in result for result in results)


async def test_the_fit_check_compares_it_and_tells_only_the_user(
    api: respx.MockRouter, tmp_path: Path
) -> None:
    expected = {
        None: ("unknown", None, "work_authorization"),
        "us_citizen": ("meets", LABELS["us_citizen"], None),
        "needs_sponsorship": ("gap", LABELS["needs_sponsorship"], None),
    }
    for said, outcome in expected.items():
        mock_feature(api, "/agent/fit-check", said)  # pyright: ignore[reportArgumentType]
        response, _, _ = await run("/agent/fit-check", tmp_path / "log.jsonl")
        (finding,) = response.json()["findings"]
        compared = finding["compared"]
        assert (finding["candidate"], compared and compared["text"], finding["needs"]) == outcome


async def test_a_logged_profile_or_candidate_leaves_it_out() -> None:
    profile = Profile(work_authorization="us_citizen")
    candidate = Candidate(skills=[], source="profile", work_authorization="us_citizen")
    assert "us_citizen" not in f"{profile!r} {profile} {candidate!r} {candidate}"
