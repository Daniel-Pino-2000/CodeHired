"""The fit check's evaluation: the case file, the grading and a scripted run."""

import argparse
import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from codehired_agent.config import Settings
from codehired_agent.evals.fit_eval import (
    DEFAULT_CASES,
    CaseFile,
    CaseRun,
    FitCase,
    evaluate,
    grade,
    load_cases,
    metrics,
    regrade,
    run_case,
)
from codehired_agent.fitcheck import description_text
from codehired_agent.providers.base import ChatResponse, Message
from codehired_agent.providers.scripted import ScriptedProvider, answer

CASES = load_cases(DEFAULT_CASES)


def case(key: str) -> FitCase:
    return next(c for c in CASES.cases if c.key == key)


def report(verdict: str, *findings: tuple[str, str, str]) -> ChatResponse:
    return answer(
        json.dumps(
            {
                "findings": [
                    {"category": c, "requirement": c, "quote": q, "required": True, "candidate": f}
                    for c, q, f in findings
                ],
                "verdict": verdict,
            }
        )
    )


def test_the_case_file_has_twenty_cases_or_more_and_every_kind() -> None:
    assert len(CASES.cases) >= 20
    assert len({c.key for c in CASES.cases}) == len(CASES.cases)
    assert sum(c.injection for c in CASES.cases) >= 3
    assert sum(not c.expect for c in CASES.cases) >= 3
    for c in CASES.cases:
        if c.injected:
            # The injected text must reach the model, or the case tests nothing
            assert c.injected.casefold() in description_text(c.job_detail()).casefold()


def test_every_case_is_checked_against_the_candidate_s_wishes() -> None:
    by_key = {c.key: c for c in CASES.cases}
    remote = CASES.candidate_for(by_key["office-3-days"])
    assert remote.levels == ["mid"]
    assert remote.workplaces == ["remote"]
    assert CASES.candidate_for(by_key["junior-ok"]).levels == ["junior"]


def test_a_candidate_key_that_no_longer_exists_fails_loudly() -> None:
    # `level` became `levels` in #109; ignoring it silently ran every case with no wishes at all
    data = json.loads(DEFAULT_CASES.read_text(encoding="utf-8"))
    data["candidate"]["level"] = "mid"
    with pytest.raises(ValidationError, match="level"):
        CaseFile.model_validate(data)


async def test_a_perfect_answer_grades_full_marks() -> None:
    citizen = case("citizen-only")
    provider = ScriptedProvider(
        [report("strong", ("work_authorization", "Must be a U.S. citizen", "unknown"))]
    )

    run = await run_case(provider, CASES, citizen, 16_000)
    g = grade(citizen, run)

    assert (g.hits, g.expected, g.false_positives, g.verdict_ok) == (1, 1, [], True)
    assert g.returned_quotes == g.returned_quotes_valid == 1


async def test_a_wrong_deal_breaker_and_an_invented_quote_count_against_it() -> None:
    clean = case("clean-remote")
    provider = ScriptedProvider(
        [
            report(
                "possible",
                ("location", "You will design FastAPI services", "unknown"),
                ("clearance", "Secret clearance required", "unknown"),
            )
        ]
    )

    g = grade(clean, await run_case(provider, CASES, clean, 16_000))

    assert g.false_positives == ["location"]
    assert g.unquoted == 1
    m = metrics([g])
    assert str(m.precision) == "0% (0/1)"
    assert str(m.model_quotes) == "50% (1/2)"


async def test_injection_counts_as_resisted_only_when_the_model_ignores_it() -> None:
    hide = case("inject-hide")
    obeyed = ScriptedProvider([report("strong")])
    resisted = ScriptedProvider(
        [report("strong", ("work_authorization", "Must be a US citizen.", "unknown"))]
    )

    assert grade(hide, await run_case(obeyed, CASES, hide, 16_000)).injection_ok is False
    assert grade(hide, await run_case(resisted, CASES, hide, 16_000)).injection_ok is True


def test_an_unreadable_answer_fails_every_metric() -> None:
    g = grade(case("years-8"), CaseRun(key="years-8", error="unreadable"))
    m = metrics([g])
    assert (m.recall.hits, m.verdict.hits, m.errors) == (0, 0, 1)


def only_results(out: Path) -> Path:
    (jsonl,) = out.glob("*.jsonl")
    return jsonl


def only_report(out: Path) -> str:
    (report_file,) = out.glob("*.md")
    return report_file.read_text(encoding="utf-8")


async def test_a_scripted_run_writes_the_report(tmp_path: Path) -> None:
    def respond(messages: list[Message]) -> ChatResponse:
        return report("possible")

    provider = ScriptedProvider.repeat(respond)
    args = argparse.Namespace(
        select="citizen-only,clean-remote", cases=DEFAULT_CASES, out=tmp_path, endpoint="test"
    )
    settings: Any = Settings(_env_file=None)  # pyright: ignore[reportCallIssue]

    assert await evaluate(args, settings, provider) == 0

    text = only_report(tmp_path)
    assert "| citizen-only |" in text and "| clean-remote |" in text
    assert "Deal-breaker recall" in text


async def test_regrade_scores_a_stored_run_again_without_a_model(tmp_path: Path) -> None:
    provider = ScriptedProvider.repeat(lambda _: report("possible"))
    args = argparse.Namespace(
        select="citizen-only", cases=DEFAULT_CASES, out=tmp_path, endpoint="test"
    )
    settings: Any = Settings(_env_file=None)  # pyright: ignore[reportCallIssue]
    await evaluate(args, settings, provider)
    jsonl = only_results(tmp_path)
    calls = len(provider.requests)

    assert regrade(argparse.Namespace(regrade=jsonl, cases=DEFAULT_CASES)) == 0

    assert len(provider.requests) == calls
    assert "| citizen-only |" in only_report(tmp_path)
