"""The roles and projects of a resume (#318), read from a file's layout, and which of them a
sentence names."""

import json

import pytest

from codehired_agent.claims import Source, resume_sources
from codehired_agent.entries import (
    Entries,
    Entry,
    file_entries,
    is_placed,
    placed,
    said_plainly,
)
from codehired_agent.evals.parse_eval import DEFAULT_CASES
from codehired_agent.resume_parse import with_layout

LAYOUTS = {c["key"]: c["lines"] for c in json.loads(DEFAULT_CASES.read_bytes())["cases"]}


def entries_of(text: str) -> list[Entry]:
    return file_entries(with_layout(resume_sources(text)))


@pytest.mark.parametrize(
    ("layout", "roles"),
    [
        # Title, employer and dates each on a line
        (
            "stacked-role-lines",
            [
                ("Site Reliability Engineer", "Harbourline Bank", "April 2020", "Present"),
                ("Systems Administrator", "Copperfield Insurance", "September 2016", "March 2020"),
            ],
        ),
        # The employer's line first, and numeric dates
        (
            "company-first-grouped-skills",
            [
                ("Senior Data Engineer", "KESTREL ANALYTICS GMBH", "03/2021", "present"),
                ("Data Engineer", "ORBITAL RETAIL", "08/2018", "02/2021"),
            ],
        ),
        # Only the first of three roles names the employer
        (
            "promotion-same-company",
            [
                ("Engineering Manager", "Northwind Freight", "Jan 2023", "Present"),
                ("Senior Software Engineer", "Northwind Freight", "Mar 2020", "Dec 2022"),
                ("Software Engineer", "Northwind Freight", "Jul 2017", "Feb 2020"),
                ("Software Engineering Intern", "Lakeshore Analytics", "Jun 2016", "Aug 2016"),
            ],
        ),
    ],
)
def test_reads_the_roles_of_a_file(layout: str, roles: list[tuple[str, ...]]) -> None:
    found = [e for e in entries_of("\n".join(LAYOUTS[layout])) if e.kind == "role"]
    assert [(e.title, e.name, e.start, e.end) for e in found] == roles


def test_reads_projects_with_their_bullets() -> None:
    found = entries_of("\n".join(LAYOUTS["dense-projects-bracketed-skills"]))
    assert [(e.kind, e.name) for e in found] == [
        ("project", "StopFinder"),
        ("project", "PantryPal"),
        ("project", "ShoeboxSearch"),
        ("role", "Bayshore Community College"),
        ("role", "Fernhill Data"),
        ("education", "Gulf Coast State University"),
    ]


def test_a_list_of_years_in_brackets_is_no_phone_number() -> None:
    # "Data Engineer, Contoso Retail (2021-2025)" lost its dates to "[phone]"
    [role] = entries_of("Experience\nData Engineer, Contoso Retail (2021-2025)\n- Built Spark jobs")
    assert (role.name, role.start, role.end) == ("Contoso Retail", "2021", "2025")


def test_lines_after_a_named_project_in_a_file_without_bullets_belong_to_no_one() -> None:
    # They may be that project's: "In my Tidepool project, I..." with their facts must stand
    found = entries_of(
        "PROJECTS\nTidepool: a chart library in React\nPublished 14 releases on npm\n"
    )
    assert [(e.name, sorted(e.ids)) for e in found] == [("Tidepool", ["L2"])]


def role(source_id: str, title: str, name: str) -> Entry:
    return Entry(source_id, "role", frozenset([source_id]), name, title)


def test_a_sentence_names_the_role_its_title_gives() -> None:
    sources = [Source(f"r{n}", "resume", "x") for n in range(1, 4)]
    junior, senior, other = (
        role("r1", "Software Engineer", "Granite Bank"),
        role("r2", "Senior Software Engineer", "Granite Bank"),
        role("r3", "Programming Tutor", "Hooli"),
    )
    entries = Entries([junior, senior, other], sources)

    assert entries.named("I was a Software Engineer at Granite Bank.") == [junior]
    assert entries.named("I was a Senior Software Engineer at Granite Bank.") == [senior]
    assert entries.named("At Granite Bank, I built APIs.") == [junior, senior]
    assert entries.named("As a Programming Tutor, I taught Java.") == [other]
    # What the candidate is, not a role they held
    assert entries.named("I am a software engineer who builds LLM apps.") == []


def test_says_where_the_work_was_done() -> None:
    project = Entry("b1", "project", frozenset(["b1"]), "LeaseLens", is_project=True)
    loose = Entry("b2", "item", frozenset(["b2"]), is_project=True)
    assert placed("I also built an API.", role("r1", "Tutor", "Hooli")) == (
        "At Hooli, I built an API."
    )
    assert placed("I built an API.", role("r1", "AI Trainer (Contract)", "")) == (
        "As an AI Trainer, I built an API."
    )
    assert placed("I built an API.", project) == "In my LeaseLens project, I built an API."
    assert placed("I built an API.", loose) == "In a project, I built an API."
    assert placed("Built an API.", project) is None


def test_knows_the_words_it_puts_in_front() -> None:
    loose = Entry("b2", "item", frozenset(["b2"]), is_project=True)
    named = Entry("b1", "project", frozenset(["b1"]), "LeaseLens", is_project=True)
    trainer = role("r1", "AI Trainer (Contract)", "")
    assert is_placed("In a project, I built an API.", loose)
    assert is_placed("As an AI Trainer, I built an API.", trainer)
    # One with a name is called by it
    assert not is_placed("In a project, I built an API.", named)
    assert not is_placed("In a project, I built an API.", trainer)
    assert not is_placed("In one project, I built an API.", loose)
    assert not is_placed("I built an API.", loose)


def test_a_role_with_an_unknown_kind_of_title_answers_to_its_title_and_its_employer() -> None:
    text = "Experience\nSommelier May 2023 - Dec 2023\nFernhill Cellars | Remote\n- Ran 40 tastings"
    [found] = entries_of(text)
    assert (found.name, found.title, found.aliases) == ("", "", ("Sommelier", "Fernhill Cellars"))
    entries = Entries([found], resume_sources(text))
    assert entries.named("At Fernhill Cellars, I ran 40 tastings.") == [found]


def test_a_degree_line_with_its_year_belongs_to_the_school_under_it() -> None:
    text = (
        "Experience\nTutor Sep 2023 - Aug 2024\nHooli | Remote\n- Taught 9 students\n"
        "Education\nBachelor of Science in Computer Science Aug 2026\n"
        "Lakeview State University | GPA 3.8\n- Dean's List, 6 terms"
    )
    school = entries_of(text)[-1]
    assert (school.name, sorted(school.ids)) == ("Lakeview State University", ["L6", "L7", "L8"])


def test_a_schools_own_dates_are_never_another_entrys() -> None:
    lines = [Source("L1", "resume", "Hooli, Aug 2024"), Source("L2", "resume", "Lakeview College")]
    school = Entry("L2", "education", frozenset(["L2"]), "Lakeview College")
    entries = Entries([role("L1", "Tutor", "Hooli"), school], lines)
    text = "I graduated from Lakeview College in August 2024."
    assert entries.elsewhere(text, [school]) == []


def test_a_project_is_no_place() -> None:
    project = Entry("b1", "project", frozenset(["b1"]), "LeaseLens", is_project=True)
    said = said_plainly("At the LeaseLens project, I built an API.", [project])
    assert said == "In my LeaseLens project, I built an API."
    assert said_plainly("At LeaseLens, I built an API.", [project]) == said
    employer = role("r1", "Tutor", "LeaseLens")
    assert said_plainly("At LeaseLens, I taught.", [employer]) == "At LeaseLens, I taught."


def schools_of(text: str) -> list[tuple[str, str]]:
    return [(e.id, e.name) for e in entries_of(text) if e.kind == "education"]


def test_a_schools_line_with_no_bullets_or_dates_is_read_as_a_school() -> None:
    text = (
        "Education\nFull-Stack Web Development Bootcamp, CodeForge Academy, 2025\n"
        "BA History, Riverside College, 2021\nExperience\nBarista, Daily Grind Cafe, 2021 - 2024"
    )
    assert schools_of(text) == [("L2", "CodeForge Academy"), ("L3", "Riverside College")]
    assert schools_of("Skills: Go\nEducation: BSc, Harbor University, 2019") == [
        ("L2", "Harbor University")
    ]
    # A job there, and a course at no school
    assert schools_of("Education\nTeaching Assistant, Harbor University, 2019\nCS50, 2020") == []


@pytest.mark.parametrize(
    "worked",
    [
        "Experience\nLab Assistant, Harbor University, 2018 - 2019\n- Ran 3 labs",
        "Experience\nLab Assistant\nHarbor University\n2018 - 2019\n- Ran 3 labs",
        "Summary\nTeaching Assistant at Harbor University for 2 terms",
    ],
)
def test_a_school_the_candidate_worked_at_can_be_an_employer(worked: str) -> None:
    text = f"{worked}\nEducation\nBSc Computer Science, Harbor University, 2019"
    sources = resume_sources(text)
    entries = Entries(file_entries(with_layout(sources)), sources)
    assert entries.schools_not_jobs() == []


def test_an_answer_can_say_the_candidate_worked_at_the_school() -> None:
    sources = resume_sources("Education\nBSc Computer Science, Harbor University, 2019")
    entries = Entries(file_entries(with_layout(sources)), sources)
    assert [e.name for e in entries.schools_not_jobs()] == ["Harbor University"]
    answer = Source("A1", "answer", "I was a teaching assistant at Harbor University")
    assert entries.schools_not_jobs([answer]) == []
