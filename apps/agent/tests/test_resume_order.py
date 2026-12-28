"""The order of the resume's parts (#331): the tailored resume put Projects last, under Experience
and Skills, though the uploaded one opened with them. Read from where the lines stand in the file,
never from the order of the model's answer. All on made-up resumes and model answers."""

from typing import Any

import pytest

from codehired_agent.evals.parse_eval import ParseCase
from codehired_agent.models import ReviewedResume, StructuredResume
from tests.test_resume_lines_kept import file_lines, outcome, right_reading, wrong_readings
from tests.test_resume_missed_lines import (
    CASES,
    DEGREE,
    EACH,
    ENGINEER,
    ENTRIES,
    RESUME,
    TITLES,
    read,
)


def parts(resume: StructuredResume) -> list[str]:
    """The order, with each section's heading for its id."""
    headings = {s.id: s.heading for s in resume.sections}
    return [headings.get(part, part) for part in resume.order or []]


def test_projects_first_stay_first() -> None:
    resume = read(
        RESUME,
        **ENTRIES,
        # The model's order isn't the file's
        sections=[
            {"heading": "Awards", "items": [["- Hackathon winner"]]},
            {"heading": "Projects", "items": [[t] for t in TITLES]},
        ],
    ).resume

    order = ["Projects", "summary", "experience", "education", "skills", "Awards"]
    assert sorted(parts(resume)) == sorted(order)
    shown = [p for p in parts(resume) if p not in ("summary", "skills")]
    assert shown == ["Projects", "experience", "education", "Awards"]
    # The review page lists them in the file's order too
    assert [s.heading for s in resume.sections] == ["Projects", "Awards"]


def test_a_section_the_model_left_out_keeps_its_place() -> None:
    resume = read(RESUME, **ENTRIES, sections=[]).resume

    shown = [p for p in parts(resume) if p not in ("summary", "skills")]
    assert shown == ["Projects", "experience", "education", "Awards"]


SKILLS_FIRST = """Ana Smith
Python | AWS
ana@example.com
Technical Skills
Languages: Python, SQL
Cloud: AWS
Certifications
- Cloud Practitioner
Education
BSc Computer Science, State University, 2018
Experience
Backend Engineer, Initech, 2020 - 2024
- Built the ledger service
Summary
Builds billing systems for small shops."""


@pytest.mark.parametrize("cited", [["Languages: Python, SQL", "Cloud: AWS"], []])
def test_every_part_is_where_the_file_has_it(cited: list[str]) -> None:
    ids = {"Languages: Python, SQL": "L5", "Cloud: AWS": "L6"}
    reading: dict[str, Any] = {
        "headline": "Python | AWS",
        "summary": [["Builds billing systems for small shops."]],
        "experience": [
            {
                **ENGINEER,
                "header": ["Backend Engineer, Initech, 2020 - 2024"],
                "bullets": [["- Built the ledger service"]],
            }
        ],
        "education": [{**DEGREE, "header": ["BSc Computer Science, State University, 2018"]}],
        "skills": ["Python", "SQL", "AWS"],
        "skills_lines": [ids[line] for line in cited],
        "sections": [{"heading": "Certifications", "items": [["- Cloud Practitioner"]]}],
    }

    assert parts(read(SKILLS_FIRST, **reading).resume) == [
        "skills",
        "Certifications",
        "education",
        "experience",
        "summary",
    ]


def test_a_part_the_file_does_not_have_goes_after_the_one_it_usually_follows() -> None:
    resume = read(
        "Ana Smith\nProjects\n- Built a meal planner\nExperience\n"
        "Backend Engineer, Initech, 2020 - 2024\n- Built the ledger service",
        experience=[{**ENGINEER, "header": ["Backend Engineer, Initech, 2020 - 2024"]}],
        sections=[{"heading": "Projects", "items": [["- Built a meal planner"]]}],
    ).resume

    assert parts(resume) == ["summary", "Projects", "experience", "education", "skills"]


@EACH
def test_the_order_has_every_part_once_however_wrong_the_model_is(case: ParseCase) -> None:
    lines = file_lines(case)
    right = right_reading(case, lines)
    for name, reading in [("right", right), *wrong_readings(right, lines)]:
        resume = outcome(reading, lines).resume
        wanted = ["summary", "experience", "education", "skills", *(s.id for s in resume.sections)]
        assert sorted(resume.order or []) == sorted(wanted), name


@pytest.mark.parametrize(
    ("key", "order"),
    [
        (
            "bootcamp-projects-certs",
            "summary education PROJECTS experience CERTIFICATIONS LANGUAGES skills",
        ),
        ("grad-student-details", "summary education experience Publications skills"),
        ("career-changer-teacher", "summary experience Volunteering education skills"),
        # Its headline is a role's title too, and "TECHNICAL SKILLS" its last heading
        ("dense-projects-bracketed-skills", "summary PROJECTS experience education skills"),
        ("word-projects", "summary PROJECTS experience education skills"),
    ],
)
def test_the_evaluation_s_resumes_keep_their_order(key: str, order: str) -> None:
    case = next(c for c in CASES if c.key == key)
    lines = file_lines(case)
    assert parts(outcome(right_reading(case, lines), lines).resume) == order.split()


def test_a_resume_saved_without_an_order_is_still_read() -> None:
    resume = {
        **dict.fromkeys(("name", "headline"), ""),
        **{k: [] for k in ("summary", "experience", "education", "skills", "sections")},
    }
    saved = {"uploadedAt": "2026-12-01", "reviewedAt": "2026-12-02"}

    assert ReviewedResume.model_validate({**saved, "resume": resume}).resume.order is None
    ordered = {**resume, "order": ["experience", "summary", "education", "skills"]}
    read_back = ReviewedResume.model_validate({**saved, "resume": ordered}).resume
    assert read_back.order == ordered["order"]


def test_a_headline_cited_as_a_role_s_header_does_not_move_the_roles_up() -> None:
    resume = read(
        "Ana Smith\nBackend Engineer\nEducation\nBSc Computer Science, State University, 2018\n"
        "Projects\n- Built a meal planner\nExperience\nBackend Engineer, Initech, 2020 - 2024\n"
        "- Built the ledger service",
        headline="Backend Engineer",
        experience=[
            {**ENGINEER, "header": ["Backend Engineer", "Backend Engineer, Initech, 2020 - 2024"]}
        ],
        education=[{**DEGREE, "header": ["BSc Computer Science, State University, 2018"]}],
        sections=[{"heading": "Projects", "items": [["- Built a meal planner"]]}],
    ).resume

    assert parts(resume) == ["summary", "education", "skills", "Projects", "experience"]
