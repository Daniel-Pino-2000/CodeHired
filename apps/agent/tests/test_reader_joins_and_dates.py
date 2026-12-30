"""Two faults of the resume reader (#394): one date on a degree is when it ends, and a word the file
splits at its hyphen is one word again."""

from typing import Any

import pytest

from codehired_agent.claims import join_lines, resume_sources
from codehired_agent.evals.parse_eval import ParseCase
from codehired_agent.models import ResumeEducation
from codehired_agent.resume_parse import ModelResume, build, join_wrapped
from codehired_agent.tailor import line_view
from tests.test_periods import TODAY
from tests.test_resume_lines_kept import CASES, file_lines, first, right_reading

# --- One date on a degree ------------------------------------------------------------------------


def read(header: list[str], **fields: str) -> ResumeEducation:
    """The degree of a resume with these header lines, as a model with these fields reads it."""
    text = "\n".join(["Dana Reyes", "Education", *header, "Skills", "Python"])
    entry: dict[str, Any] = {
        "school": "State University",
        "degree": "BSc Computer Science",
        "header": [f"L{n}" for n in range(3, 3 + len(header))],
        **fields,
    }
    generated = ModelResume.model_validate(
        {"name": "Dana Reyes", "education": [entry], "headings": ["L2"]}
    )
    [school] = build(generated, resume_sources(text))[0].education
    return school


WHERE = "State University, BSc Computer Science"


@pytest.mark.parametrize(
    ("header", "date"),
    [
        ([f"{WHERE}, May 2024"], "May 2024"),
        ([f"{WHERE}, 2024"], "2024"),
        ([f"{WHERE} (2024)"], "2024"),
        ([f"{WHERE}, 05/2024"], "05/2024"),
        ([f"{WHERE}, Expected May 2027"], "Expected May 2027"),
        ([f"{WHERE}, Expected May 2027"], "May 2027"),
        ([f"{WHERE}, currently enrolled, expected May 2027"], "May 2027"),
        ([f"{WHERE}, Class of 2024"], "Class of 2024"),
        # A dash that stands between two parts, not two dates
        (["BSc Computer Science – State University – May 2024"], "May 2024"),
        (["May 2024 – State University, BSc Computer Science"], "May 2024"),
        (["May 2024 - BSc Computer Science", "State University"], "May 2024"),
        (["State University", "BSc Computer Science", "May 2024"], "May 2024"),
        ([f"{WHERE}, May 2024 | GPA 3.9"], "May 2024"),
        # The end of a range whose start the model left out
        ([f"{WHERE}, 2020 – 2024"], "2024"),
        # The date of another degree on the same line
        ([f"{WHERE} 2024, MSc Data Science 2026"], "2024"),
        # "from" and the school's name
        (["BSc Computer Science from State University 2024"], "2024"),
    ],
)
def test_one_date_on_a_degree_is_its_end(header: list[str], date: str) -> None:
    school = read(header, start=date)
    assert (school.start, school.end) == ("", date)


@pytest.mark.parametrize(
    ("header", "date"),
    [
        ([f"{WHERE}, 2025 – Present"], "2025"),
        ([f"{WHERE}, Sept 2025 - present"], "Sept 2025"),
        ([f"{WHERE}, 2025 to present"], "2025"),
        ([f"{WHERE}, 2025 (ongoing)"], "2025"),
        ([f"{WHERE}, 2025, in progress"], "2025"),
        ([f"{WHERE}, since 2025"], "2025"),
        ([f"{WHERE}, since 2025"], "since 2025"),
        ([f"{WHERE}, since September 2025"], "2025"),
        ([f"{WHERE}, from 2025"], "2025"),
        ([f"{WHERE}, started in Sept 2025"], "Sept 2025"),
        ([f"{WHERE}, start date: Sept 2025"], "Sept 2025"),
        ([f"{WHERE}, expected start May 2026"], "May 2026"),
        ([f"{WHERE}, 2025 –"], "2025"),
        ([f"{WHERE}, 2025 –"], "2025 –"),
        ([f"{WHERE}, 2025-"], "2025"),
        (["State University", "BSc Computer Science", "2025 –", "Present"], "2025"),
        (["State University", "BSc Computer Science", "2025", "– Present"], "2025"),
        # The start of a range whose end the model left out
        ([f"{WHERE}, 2020 – 2024"], "2020"),
        ([f"{WHERE}, 2020–24"], "2020"),
        ([f"{WHERE}, Sep 2023 – Expected May 2027"], "Sep 2023"),
        ([f"{WHERE}, 2020 2024"], "2020"),
        ([f"{WHERE}, sept. 2020 – 15 juin 2024"], "sept. 2020"),
        ([f"{WHERE}, 2023 – expected graduation May 2027"], "2023"),
        ([f"{WHERE}, 2020 – May '24"], "2020"),
        ([f"{WHERE}, 2025 – actualidad"], "2025"),
        # A model that puts the whole range in one field
        ([f"{WHERE}, 2020 – 2024"], "2020 – 2024"),
        # No year: not sure to be the degree's one date
        ([f"{WHERE}, May – Aug 2024"], "May"),
    ],
)
def test_an_open_date_or_a_range_keeps_its_start(header: list[str], date: str) -> None:
    school = read(header, start=date)
    assert (school.start, school.end) == (date, "")


def test_the_dates_a_model_gave_as_a_start_and_an_end_stay() -> None:
    school = read([f"{WHERE}, 2020 – 2024"], start="2020", end="2024")
    assert (school.start, school.end) == ("2020", "2024")
    school = read([f"{WHERE}, May 2024"], end="May 2024")
    assert (school.start, school.end) == ("", "May 2024")


def test_a_roles_line_named_as_a_header_too_says_nothing_of_the_degrees_date() -> None:
    header = ["Developer, Lumen Labs, 2024 – Present", f"{WHERE}, 2024"]
    school = read(header, start="2024")
    assert (school.start, school.end) == ("", "2024")


@pytest.mark.parametrize("case", CASES, ids=lambda c: c.key)
def test_every_case_reads_right_with_its_single_dates_given_as_starts(case: ParseCase) -> None:
    lines = file_lines(case)
    reading = right_reading(case, lines)
    for entry in reading["education"]:
        if entry.get("end") and not entry.get("start"):
            entry["start"], entry["end"] = entry["end"], ""
    education = build(ModelResume.model_validate(reading), lines)[0].education
    want = [(first(e.start), first(e.end)) for e in case.expect.education]
    assert [(e.start, e.end) for e in education] == want


def test_a_roles_single_date_stays_its_start() -> None:
    text = "Dana Reyes\nExperience\nDeveloper, Lumen Labs, May 2024\n- Built the course catalogue"
    role = {"title": "Developer", "company": "Lumen Labs", "start": "May 2024", "header": ["L3"]}
    generated = ModelResume.model_validate({"experience": [{**role, "bullets": [["L4"]]}]})
    [found] = build(generated, resume_sources(text))[0].experience
    assert (found.start, found.end) == ("May 2024", "")


# --- A word split at its hyphen ------------------------------------------------------------------


@pytest.mark.parametrize(
    ("above", "below", "whole"),
    [
        (
            "scheduling tool and co-",
            "developed its planner",
            "scheduling tool and co-developed its planner",
        ),
        ("an end-to-", "end test suite", "an end-to-end test suite"),
        ("an end-", "to-end test suite", "an end-to-end test suite"),
        ("a non\u2011", "blocking queue", "a non\u2011blocking queue"),
        ("built with Spring-", "Boot", "built with Spring-Boot"),
        ("a 24-", "hour rota", "a 24-hour rota"),
        # Only the space goes: nothing says the hyphen isn't the word's own
        ("a tool devel-", "oped in Go", "a tool devel-oped in Go"),
        # A hyphen that waits for the second word's end
        ("the front-", "and back-end", "the front- and back-end"),
        ("two-", "or three-week sprints", "two- or three-week sprints"),
        ("teams of 5-", "to 10-person", "teams of 5- to 10-person"),
        # Dashes and ranges
        ("Developer -", "platform team", "Developer - platform team"),
        ("Developer –", "platform team", "Developer – platform team"),
        ("a new tool --", "used daily", "a new tool -- used daily"),
        ("2019 -", "2021", "2019 - 2021"),
        ("2019-", "2021", "2019- 2021"),
        ("2019-", "present", "2019- present"),
        ("fast,", "small", "fast, small"),
    ],
)
def test_lines_joined(above: str, below: str, whole: str) -> None:
    assert join_lines([above, below]) == whole


SPLIT = """Dana Reyes
Experience
Developer, Lumen Labs, 2022 - 2024
- Led the design of the course catalogue for new students and co-
developed its study planner with two teachers
- Wrote the release notes"""
WHOLE = (
    "Led the design of the course catalogue for new students and co-developed its study planner "
    "with two teachers"
)


def test_a_wrapped_bullet_is_joined_at_its_hyphen() -> None:
    assert join_wrapped(resume_sources(SPLIT))[3].text == f"- {WHOLE}"


def test_tailoring_from_the_files_lines_joins_it_too() -> None:
    [source] = [s for s in line_view(SPLIT, TODAY).sources if s.id == "L4"]
    assert source.text == f"- {WHOLE}"


def test_an_item_the_model_made_of_two_lines_is_joined_at_its_hyphen() -> None:
    # Too short a line to be joined before the model reads it
    text = "Dana Reyes\nExperience\nDeveloper, Lumen Labs, 2022 - 2024\n- Co-\ndeveloped a planner"
    role = {"title": "Developer", "company": "Lumen Labs", "header": ["L3"]}
    generated = ModelResume.model_validate({"experience": [{**role, "bullets": [["L4", "L5"]]}]})
    [found] = build(generated, resume_sources(text))[0].experience
    assert [b.text for b in found.bullets] == ["Co-developed a planner"]


def test_a_skill_split_inside_its_bracket_is_joined_at_its_hyphen() -> None:
    text = "Dana Reyes\nSkills\nPython, Testing (unit, end-to-\nend, load)"
    skill = "Testing (unit, end-to-end, load)"
    generated = ModelResume.model_validate(
        {"skills": ["Python", skill], "skills_lines": ["L3", "L4"], "headings": ["L2"]}
    )
    resume, unplaced, dropped = build(generated, resume_sources(text))
    assert (resume.skills, unplaced, dropped) == (["Python", skill], ["Dana Reyes"], [])
