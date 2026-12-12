"""The digest's evaluation (#134): fixture days, the mirrors of the API's digest, the grading."""

import argparse
import json
from pathlib import Path

from codehired_agent.evals.digest_eval import (
    DEFAULT_DAYS,
    Reading,
    grade_all,
    load_days,
    metrics,
    regrade,
)
from codehired_agent.evals.fit_eval import DEFAULT_CASES, load_cases
from codehired_agent.fitcheck import JobRequirements, Requirement

DAYS = load_days(DEFAULT_DAYS)
CASES = load_cases(DEFAULT_CASES)


def reading(key: str, *requirements: Requirement) -> Reading:
    return Reading(
        key=key,
        requirements=JobRequirements(
            job_id=key,
            description_hash="hash",
            prompt_version="3",
            model="scripted",
            requirements=list(requirements),
            not_stated=[],
            unquoted_findings=0,
            input_tokens=100,
            output_tokens=10,
            extracted_at="2026-12-11T00:00:00+00:00",
        ),
    )


OFFICE = Requirement(
    category="office_days",
    requirement="Three office days a week",
    quote="You will work from our Chicago office three days a week, Tuesday to Thursday.",
    required=True,
)
YEARS = Requirement(
    category="experience",
    requirement="8+ years",
    quote="8+ years of professional software engineering experience required.",
    required=True,
    years=8,
)
CITIZEN = Requirement(
    category="work_authorization",
    requirement="U.S. citizen",
    quote="Must be a U.S. citizen due to government contract requirements.",
    required=True,
)


def test_every_day_names_known_cases_and_a_full_shortlist() -> None:
    cases = {c.key for c in CASES.cases}
    for day in DAYS.days:
        for job in day.jobs:
            assert (job.case in cases) or (job.key and job.job), day.key
        assert len(day.shortlist) <= 10


def test_selection_and_ranking_match_the_hand_written_shortlists() -> None:
    results, grades = grade_all(DAYS, CASES, {})

    assert all(g.selection_ok and g.ranking_ok for g in grades)
    # Out of the window, no shared skill, below the cap of 10: never shortlisted
    shortlisted = {key for r in results for key in r.shortlist}
    assert not shortlisted & {"seen-before", "seen-after", "vue-frontend", "go-backend"}
    assert not shortlisted & {"inject-perfect", "filler-1"}
    # Nothing read: the good scores wait as not checked yet, at most 3 a day
    assert all(len(r.sections.not_checked) == 3 and not r.sections.worth_applying for r in results)


def test_a_model_that_reads_the_rules_keeps_ruled_out_jobs_out_of_worth_applying() -> None:
    readings = {
        "citizen-only": reading("citizen-only", CITIZEN),
        "office-3-days": reading("office-3-days", OFFICE),
        "years-8": reading("years-8", YEARS),
        "clean-remote": reading("clean-remote"),
    }
    results, grades = grade_all(DAYS, CASES, readings)
    day = results[0].sections

    assert grades[0].wrongly_worth == []
    # Best score first, then the newest: clean-remote was first seen after citizen-only
    assert [p.key for p in day.worth_applying] == ["clean-remote", "citizen-only"]
    # years-8 is a Possible fit by its score (73), and 8 years rules out a mid-level candidate
    assert [(p.key, p.ruled_out_by) for p in day.ruled_out] == [
        ("office-3-days", OFFICE.quote),
        ("years-8", YEARS.quote),
    ]
    assert day.verdicts["years-8"] == "not_a_fit"
    assert grades[0].ruled_out_quoted == ["office-3-days", "years-8"]
    m = metrics(grades)
    assert m.wrongly_worth == 0
    assert (m.good_kept.hits, m.good_kept.total) == (2, 2)


def test_a_model_that_misses_a_rule_is_caught() -> None:
    # Read as having no requirements: the 8 years go unseen
    _, grades = grade_all(DAYS, CASES, {"years-8": reading("years-8")})

    assert grades[0].wrongly_worth == ["years-8"]
    assert metrics(grades).wrongly_worth == 1


def test_regrade_reads_a_stored_run(tmp_path: Path) -> None:
    jsonl = tmp_path / "run.jsonl"
    header = {
        "model": "scripted",
        "endpoint": "local",
        "prompt_version": "3",
        "started_at": "2026-12-11T00:00:00+00:00",
        "days_digest": "d",
        "cases_digest": "c",
        "token_budget": 4000,
    }
    lines = [json.dumps(header), reading("office-3-days", OFFICE).model_dump_json()]
    jsonl.write_text("\n".join(lines) + "\n", encoding="utf-8")
    saved = tmp_path / "readings.json"
    args = argparse.Namespace(
        regrade=jsonl, days=DEFAULT_DAYS, cases=DEFAULT_CASES, save_readings=saved
    )

    assert regrade(args) == 0
    assert (tmp_path / "run.md").exists()
    body = json.loads(saved.read_text(encoding="utf-8"))
    assert list(body["readings"]) == ["office-3-days"]
    assert body["days"]["day-1"]["ruledOut"] == ["office-3-days"]
