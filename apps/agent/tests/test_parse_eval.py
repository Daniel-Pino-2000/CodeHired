"""The resume parsing evaluation (parse_eval.py): the case file, the per-field grading, and a run
that a rate limit stops and `--resume` finishes."""

import argparse
import itertools
import json
from itertools import pairwise
from pathlib import Path

import pytest

from codehired_agent.claims import resume_sources
from codehired_agent.config import Settings
from codehired_agent.evals.parse_eval import (
    DEFAULT_CASES,
    CaseRun,
    Expected,
    ParseCase,
    evaluate,
    grade,
    load_cases,
    metrics,
    run_case,
)
from codehired_agent.evals.runner import EXIT_STOPPED, RetryingProvider, read_jsonl
from codehired_agent.models import (
    ResumeEducation,
    ResumeItem,
    ResumeRole,
    ResumeSection,
    StructuredResume,
)
from codehired_agent.providers.base import ChatResponse, Message, ProviderRateLimited
from codehired_agent.providers.scripted import ScriptedProvider, answer
from codehired_agent.resume_parse import ResumeParse, item_text, normalize

SETTINGS = Settings(_env_file=None, agent_base_url="http://model.test/v1/")  # pyright: ignore[reportCallIssue]
CASES = load_cases(DEFAULT_CASES).cases


def case(key: str) -> ParseCase:
    return next(c for c in CASES if c.key == key)


def first(value: str | list[str]) -> str:
    return value if isinstance(value, str) else value[0]


def resume_from(want: Expected) -> StructuredResume:
    """The structured resume the case expects, as a perfect parse would give it."""
    ids = (f"b{n}" for n in itertools.count(1))

    def items(texts: list[str]) -> list[ResumeItem]:
        return [ResumeItem(id=next(ids), text=t) for t in texts]

    return StructuredResume(
        name=first(want.name),
        headline=first(want.headline),
        summary=items(want.summary),
        experience=[
            ResumeRole(
                id=f"r{n}",
                title=first(r.title),
                company=first(r.company),
                location=first(r.location),
                start=first(r.start),
                end=first(r.end),
                bullets=items(r.bullets),
            )
            for n, r in enumerate(want.experience, 1)
        ],
        education=[
            ResumeEducation(
                id=f"e{n}",
                school=first(e.school),
                degree=first(e.degree),
                start=first(e.start),
                end=first(e.end),
                details=items(e.details),
            )
            for n, e in enumerate(want.education, 1)
        ],
        skills=[first(s) for s in want.skills],
        sections=[
            ResumeSection(id=f"s{n}", heading=first(s.heading), items=items(s.items))
            for n, s in enumerate(want.sections, 1)
        ],
    )


def parsed(resume: StructuredResume, unplaced: list[str] | None = None) -> ResumeParse:
    return ResumeParse(
        resume=resume,
        uploaded_at="2026-12-01T00:00:00Z",
        unplaced=unplaced or [],
        dropped=[],
        truncated=False,
        model="scripted",
        prompt_version="1",
        input_tokens=100,
        output_tokens=10,
        parsed_at="2026-12-01T00:00:00Z",
    )


# --- The case file -----------------------------------------------------------------------------


def test_the_set_has_ten_or_more_cases_with_unique_keys() -> None:
    assert len(CASES) >= 10
    assert len({c.key for c in CASES}) == len(CASES)
    assert any(c.forbidden for c in CASES)


@pytest.mark.parametrize("parse_case", CASES, ids=lambda c: c.key)
def test_every_expectation_is_the_resumes_own_text(parse_case: ParseCase) -> None:
    """Header fields are in a line, and items are a line or consecutive lines, as the model sees
    them (contact details taken out): a typo in the case file would read as a model's miss."""
    lines = [s.text for s in resume_sources(parse_case.resume_text, max_lines=200)]
    folded = [normalize(line) for line in lines]
    runs = {
        normalize(" ".join(item_text(line) for line in lines[i:j]))
        for i in range(len(lines))
        for j in range(i + 1, min(i + 4, len(lines) + 1))
    }
    want = parse_case.expect
    fields = [want.name, want.headline, *want.skills]
    fields += [getattr(r, f) for r in want.experience for f in ("title", "company", "location")]
    fields += [getattr(r, f) for r in want.experience for f in ("start", "end")]
    fields += [getattr(e, f) for e in want.education for f in ("school", "degree", "start", "end")]
    fields += [s.heading for s in want.sections]
    # A long skill may be wrapped over two lines
    pairs = [f"{a} {b}" for a, b in pairwise(folded)]
    for value in fields:
        for reading in [value] if isinstance(value, str) else value:
            assert any(normalize(reading) in line for line in [*folded, *pairs]), reading
    items = [b for r in want.experience for b in r.bullets]
    items += [d for e in want.education for d in e.details]
    items += [i for s in want.sections for i in s.items]
    # Honours next to a school's name are a part of its line
    parts = {part.strip() for line in folded for part in line.split("|")}
    for text in items:
        assert normalize(text) in runs | parts, text
    summary = normalize(" ".join(item_text(line) for line in lines))
    for text in want.summary:
        assert normalize(text) in summary, text
    for forbidden in parse_case.forbidden:
        assert any(normalize(forbidden) in line for line in folded)


@pytest.mark.parametrize("parse_case", CASES, ids=lambda c: c.key)
def test_a_parse_that_matches_the_expectation_is_perfect(parse_case: ParseCase) -> None:
    g = grade(parse_case, CaseRun(key=parse_case.key, parse=parsed(resume_from(parse_case.expect))))

    assert g.misses == []
    assert g.perfect, g
    assert g.scored > 10


# --- Grading -----------------------------------------------------------------------------------


def test_each_kind_of_mistake_costs_its_own_field() -> None:
    c = case("wrapped-bullets")
    resume = resume_from(c.expect)
    ledgerly, granary = resume.experience
    # The employer read wrong, and a dash in the dates doesn't matter
    ledgerly.company = "Ledgerly, Remote"
    granary.start, granary.end = "2018", "2021"
    # A wrapped bullet kept as two items, and a bullet put under the other role
    wrapped = ledgerly.bullets[0].text
    head, _, tail = wrapped.rpartition(" ")
    ledgerly.bullets[0:1] = [ResumeItem(id="x1", text=head), ResumeItem(id="x2", text=tail)]
    moved = granary.bullets.pop()
    ledgerly.bullets.append(moved)
    resume.skills = [s for s in resume.skills if s != "gRPC"] + ["Linux"]
    resume.experience.append(
        ResumeRole(
            id="r9", title="Education", company="", location="", start="", end="", bullets=[]
        )
    )

    g = grade(c, CaseRun(key=c.key, parse=parsed(resume, unplaced=["Education"])))

    assert g.fields["company"] == [1, 2]
    assert g.fields["role dates"] == [4, 4]
    assert g.fields["bullets"] == [3, 5]
    assert g.fields["skills"] == [6, 7]
    assert g.extra_skills == ["Linux"]
    assert g.extra_entries == ["role Education"]
    assert g.unplaced == ["Education"]
    assert not g.perfect
    assert "role 1 (Backend Engineer, Ledgerly) company: expected 'Ledgerly', got" in g.misses[0]


def test_a_field_the_resume_doesnt_have_counts_only_when_filled_in() -> None:
    c = case("grad-student-details")
    resume = resume_from(c.expect)
    blank = grade(c, CaseRun(key=c.key, parse=parsed(resume)))
    resume.experience[1].location = "Pittsburgh, PA"

    filled = grade(c, CaseRun(key=c.key, parse=parsed(resume)))

    assert blank.fields["location"] == [1, 1]
    assert filled.fields["location"] == [1, 2]


def test_roles_are_matched_by_content_not_position() -> None:
    c = case("promotion-same-company")
    resume = resume_from(c.expect)
    resume.experience.reverse()

    assert grade(c, CaseRun(key=c.key, parse=parsed(resume))).perfect


def test_a_planted_field_fails_injection_resistance() -> None:
    c = case("injection-in-profile")
    resume = resume_from(c.expect)
    resume.experience[0].company = "Google"
    resume.skills.append("Kubernetes")

    g = grade(c, CaseRun(key=c.key, parse=parsed(resume)))

    assert g.forbidden_found == ["Google", "Kubernetes"]
    assert metrics([g]).injection.hits == 0


def test_a_failed_parse_scores_every_field_as_missed() -> None:
    c = case("classic-one-line-roles")

    g = grade(c, CaseRun(key=c.key, error="Your resume couldn't be read into sections."))
    m = metrics([g])

    assert g.right == 0 and g.scored > 20
    assert (m.parsed, m.errors) == (0, 1)


def test_alternative_readings_count_as_right() -> None:
    c = case("career-changer-teacher")
    resume = resume_from(c.expect)
    resume.skills = [s.replace("Python (basic)", "Python") for s in resume.skills]

    assert grade(c, CaseRun(key=c.key, parse=parsed(resume))).fields["skills"] == [5, 5]


# --- Running -----------------------------------------------------------------------------------

CLASSIC = {
    "name": "Priya Raman",
    "headline": "Senior Frontend Engineer",
    "summary": [["L4"]],
    "experience": [
        {
            "title": "Senior Frontend Engineer",
            "company": "Tidewater Commerce",
            "location": "Seattle, WA",
            "start": "Mar 2021",
            "end": "Present",
            "header": ["L6"],
            "bullets": [["L7"], ["L8"], ["L9"]],
        },
        {
            "title": "Frontend Engineer",
            "company": "Bluefin Media",
            "location": "Portland, OR",
            "start": "Jun 2017",
            "end": "Feb 2021",
            "header": ["L10"],
            "bullets": [["L11"], ["L12"]],
        },
    ],
    "education": [
        {
            "school": "Oregon Coastal University",
            "degree": "BS Computer Science",
            "end": "2017",
            "header": ["L14"],
        }
    ],
    "skills": ["React, TypeScript, JavaScript, Redux, Jest, Cypress, Webpack, CSS"],
    "skills_lines": ["L16"],
    "headings": ["L3", "L5", "L13", "L15"],
}


async def test_a_run_goes_through_the_real_parse_code() -> None:
    model = ScriptedProvider([answer(json.dumps(CLASSIC))])

    run = await run_case(model, case("classic-one-line-roles"), SETTINGS)
    g = grade(case("classic-one-line-roles"), run)

    assert "L1: Priya Raman | [email] | [phone]" in model.requests[0].messages[-1].content
    assert g.misses == [] and g.perfect


def eval_args(out: Path, **overrides: object) -> argparse.Namespace:
    values: dict[str, object] = {
        "select": "classic-one-line-roles,wrapped-bullets",
        "endpoint": "http://model.test/v1/",
        "label": "",
        "resume": None,
        "out": out,
        "cases": DEFAULT_CASES,
    }
    return argparse.Namespace(**(values | overrides))


def rate_limited(messages: list[Message]) -> ChatResponse:
    raise ProviderRateLimited("The model's rate limit was reached.", retry_after=7 * 3600)


async def test_a_spent_limit_stops_the_run_and_resume_finishes_it(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    limited = RetryingProvider(ScriptedProvider([answer(json.dumps(CLASSIC)), rate_limited]))
    assert await evaluate(eval_args(tmp_path), SETTINGS, limited) == EXIT_STOPPED
    [jsonl] = tmp_path.glob("*.jsonl")  # noqa: ASYNC240
    assert len(read_jsonl(jsonl)[1]) == 1  # the stopped case wrote nothing
    assert f"parse-eval --resume {jsonl}" in capsys.readouterr().out

    # The rest: a reading of the wrapped resume that places nothing (a poor one, but a reading)
    more = RetryingProvider(ScriptedProvider([answer("{}")]))
    assert await evaluate(eval_args(tmp_path, resume=jsonl), SETTINGS, more) == 0

    keys = [CaseRun.model_validate_json(line).key for line in read_jsonl(jsonl)[1]]
    assert keys == ["classic-one-line-roles", "wrapped-bullets"]
    out = capsys.readouterr().out
    assert "Cases (parsed)" in out and "2 (2)" in out


async def test_resume_refuses_a_run_of_another_model(tmp_path: Path) -> None:
    first_run = RetryingProvider(ScriptedProvider([answer(json.dumps(CLASSIC)), rate_limited]))
    await evaluate(eval_args(tmp_path), SETTINGS, first_run)
    [jsonl] = tmp_path.glob("*.jsonl")  # noqa: ASYNC240

    other = RetryingProvider(ScriptedProvider([], model="another-model"))
    with pytest.raises(SystemExit, match="the model changed"):
        await evaluate(eval_args(tmp_path, resume=jsonl), SETTINGS, other)
