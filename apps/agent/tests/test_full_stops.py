"""A changed line ends as the resume's own lines do (#348), whatever the model wrote. Every resume
is made up."""

from collections.abc import Sequence
from typing import Any

import pytest

from codehired_agent.claims import MAX_LINE_CHARS
from codehired_agent.models import ResumeFact, ReviewedResume
from codehired_agent.strengthen import strengthen
from codehired_agent.tailor import (
    Suggestion,
    _ended_like,  # pyright: ignore[reportPrivateUsage]
    _has_full_stop,  # pyright: ignore[reportPrivateUsage]
    tailor,
)
from tests.test_strengthen import JOBS
from tests.test_tailor_verbs import JOB, Verifier

STOPS = [
    "Wrote Python scripts for 12 clinics.",
    "Moved the ticket system to PostgreSQL.",
    "Trained 6 new hires on Linux",
]
PLAIN = ["Kept stock records in Excel", "Shipped a Kotlin app to Google Play"]
KAFKA = ResumeFact(topic="skill:kafka", question="Kafka?", answer="Ran Kafka consumers for alerts")


def file_resume(first: Sequence[str] = STOPS, second: Sequence[str] = PLAIN) -> str:
    """The first role's bullets are L4 on; the second's follow its own line."""
    return "\n".join(
        [
            "Mara Quinn | mara.quinn@example.com",
            "Experience",
            "Support Technician | Osprey Clinics | Apr 2023 - Jan 2025",
            *(f"- {line}" for line in first),
            "Shop Assistant | Fernhill Books | Jan 2021 - Mar 2023",
            *(f"- {line}" for line in second),
            "Skills: Python, Kotlin, PostgreSQL",
        ]
    )


def reviewed(first: Sequence[str] = STOPS, second: Sequence[str] = PLAIN) -> ReviewedResume:
    def role(role_id: str, title: str, company: str, lines: Sequence[str]) -> dict[str, Any]:
        bullets = [{"id": f"b{role_id[1:]}{n}", "text": t} for n, t in enumerate(lines, 1)]
        return {
            "id": role_id,
            "title": title,
            "company": company,
            "location": "",
            "start": "2021",
            "end": "2023",
            "bullets": bullets,
        }

    return ReviewedResume.model_validate(
        {
            "uploadedAt": "x",
            "reviewedAt": "2026-12-14T10:00:00Z",
            "resume": {
                "name": "Mara Quinn",
                "headline": "",
                "summary": [{"id": "b9", "text": "Support technician who writes Python."}],
                "experience": [
                    role("r1", "Support Technician", "Osprey Clinics", first),
                    role("r2", "Shop Assistant", "Fernhill Books", second),
                ],
                "education": [],
                "skills": ["Python", "Kotlin", "PostgreSQL"],
                "sections": [],
            },
        }
    )


def change(source: str, text: str) -> dict[str, Any]:
    return {"kind": "replace", "sources": [source], "text": text, "why": "x"}


def new_line(after: str, text: str) -> dict[str, Any]:
    return {"kind": "add", "after": after, "sources": ["A1"], "text": text, "why": "x"}


async def changed(
    *suggestions: dict[str, Any],
    resume: str = "",
    review: ReviewedResume | None = None,
    strengthening: bool = False,
    wrong: dict[str, str] | None = None,
) -> list[Suggestion]:
    model = Verifier(wrong or {}, {"cover_letter": [], "suggestions": list(suggestions)})
    resume = resume or file_resume()
    # How a line ends, not whether it is better than the old one (#393)
    options: dict[str, Any] = {
        "reviewed": review,
        "token_budget": 100_000,
        "only_better": False,
    }
    if strengthening:
        done = await strengthen(model, JOBS, resume, [KAFKA], **options)
    else:
        done = await tailor(model, JOB, resume, [KAFKA], **options)
    assert done.removed == []
    return done.suggestions


@pytest.mark.parametrize("strengthening", [False, True])
@pytest.mark.parametrize("structured", [False, True])
async def test_a_changed_line_ends_as_the_resumes_lines_do(
    structured: bool, strengthening: bool
) -> None:
    first, third, other = ("b11", "b13", "b22") if structured else ("L4", "L6", "L9")
    found = await changed(
        change(first, "Wrote the Python scripts for 12 clinics"),
        change(third, "Trained 6 hires on Linux."),
        # Most bullets of the first role have one, though the line it goes after doesn't
        new_line(third, "Ran Kafka consumers"),
        new_line(other, "Ran the Kafka consumers."),
        review=reviewed() if structured else None,
        strengthening=strengthening,
    )
    assert [s.text for s in found] == [
        "Wrote the Python scripts for 12 clinics.",
        "Trained 6 hires on Linux",
        "Ran Kafka consumers.",
        "Ran the Kafka consumers",
    ]


@pytest.mark.parametrize(("after", "text"), [("b11", "Ran Kafka."), ("b12", "Ran Kafka")])
async def test_a_new_line_among_as_many_of_each_follows_the_one_before(
    after: str, text: str
) -> None:
    mixed = [STOPS[0], STOPS[2]]
    for written in ("Ran Kafka", "Ran Kafka."):
        found = await changed(new_line(after, written), review=reviewed(mixed))
        assert [s.text for s in found] == [text]


async def test_a_new_line_under_a_role_goes_after_its_last() -> None:
    mixed = [STOPS[2], STOPS[0]]
    found = await changed(new_line("r1", "Ran Kafka"), review=reviewed(mixed))
    assert [(s.after, s.text) for s in found] == [("r1", "Ran Kafka.")]


async def test_a_role_with_no_lines_leaves_a_new_one_as_written() -> None:
    found = await changed(
        new_line("r1", "Ran Kafka."), new_line("r1", "Ran the Kafka"), review=reviewed([])
    )
    assert [s.text for s in found] == ["Ran Kafka.", "Ran the Kafka"]


async def test_a_line_of_the_summary_follows_the_summary() -> None:
    found = await changed(
        change("b9", "Technician who writes Python"),
        new_line("b9", "Ran Kafka"),
        review=reviewed(second=PLAIN),
    )
    assert [s.text for s in found] == ["Technician who writes Python.", "Ran Kafka."]


@pytest.mark.parametrize("structured", [False, True])
async def test_only_a_full_stop_more_or_less_is_no_change(structured: bool) -> None:
    first, third = ("b11", "b13") if structured else ("L4", "L6")
    found = await changed(
        change(first, STOPS[0].rstrip(".")),
        change(third, f"{STOPS[2]}."),
        review=reviewed() if structured else None,
    )
    assert found == []


async def test_a_wrapped_bullet_ends_as_its_last_line_does() -> None:
    resume = file_resume(
        [
            "Wrote Python scripts that check the nightly backups of the ticket system for",
            "  12 clinics and email a report to each of the managers.",
            "Trained 6 new hires on Linux",
        ]
    ).replace("-   12", "  12")
    found = await changed(
        change("L4", "Wrote Python scripts that check the backups for 12 clinics"), resume=resume
    )
    assert [s.text for s in found] == [
        "Wrote Python scripts that check the backups for 12 clinics."
    ]


async def test_the_corrected_verb_keeps_the_ending() -> None:
    lines = ["Wrote Python scripts for 12 clinics in Ohio."]
    found = await changed(
        change("L4", "Built Python scripts for 12 clinics"),
        resume=file_resume(lines),
        wrong={"built": "built"},
    )
    assert [s.text for s in found] == ["Wrote Python scripts for 12 clinics."]


async def test_a_line_that_ends_in_an_abbreviation_follows_the_lines_beside_it() -> None:
    lines = [*STOPS[:2], "Kept Linux, Python, etc."]
    found = await changed(change("b13", "Kept Python and Linux"), review=reviewed(lines))
    assert [s.text for s in found] == ["Kept Python and Linux."]
    # And one that gains it needs no second full stop, nor loses the word's own
    lines = ["Kept Linux, Python, etc. up to date"]
    for ending in ("", "."):
        found = await changed(
            change("b11", "Kept up to date Python, Linux, etc."),
            review=reviewed([f"{lines[0]}{ending}"]),
        )
        assert [s.text for s in found] == ["Kept up to date Python, Linux, etc."]


async def test_a_skills_list_gets_no_full_stop() -> None:
    skills = {"kind": "skills", "sources": ["k1"], "text": "Skills: Kotlin, Python, PostgreSQL"}
    found = await changed(skills, review=reviewed(STOPS))
    assert [s.text for s in found] == ["Skills: Kotlin, Python, PostgreSQL"]
    # The file's: the list keeps its own ending, and one put among bullets is left as written
    found = await changed(
        change("L10", "Skills: Kotlin, Python, PostgreSQL."), new_line("L4", "Tools: Kafka")
    )
    assert [s.text for s in found] == ["Skills: Kotlin, Python, PostgreSQL", "Tools: Kafka"]


async def test_a_list_or_a_heading_beside_a_new_line_doesnt_count() -> None:
    lines = [STOPS[0], "Tools: Python, Linux", "Technologies: Excel, Jira"]
    found = await changed(new_line("b13", "Ran Kafka"), review=reviewed(lines))
    assert [s.text for s in found] == ["Ran Kafka."]


@pytest.mark.parametrize(
    ("line", "ends"),
    [
        ("Built APIs.", True),
        ("Built APIs in Node.js.", True),
        ('Won "Best App."', True),
        ("Built APIs", False),
        ("Built APIs in C++", False),
        ("Kept the tools (Jira, Excel, etc.)", False),
        ("Kept Jira, Excel, etc.", None),
        ("Built APIs for Initech Inc.", None),
        ("Built APIs for clinics in the U.S.", None),
        ("Shipped 3 apps!", None),
        ("What did it save?", None),
        ("Projects:", None),
        ("And more...", None),
        # Cut where the checks stop reading: its end isn't there
        ("a" * MAX_LINE_CHARS, None),
        ("", None),
    ],
)
def test_how_a_line_ends(line: str, ends: bool | None) -> None:
    assert _has_full_stop(line) is ends


@pytest.mark.parametrize(
    ("text", "with_stop", "without"),
    [
        ("Built APIs", "Built APIs.", "Built APIs"),
        ("Built APIs.", "Built APIs.", "Built APIs"),
        ("Built APIs in C++", "Built APIs in C++.", "Built APIs in C++"),
        ("Used it all (Jira, etc.)", "Used it all (Jira, etc.).", "Used it all (Jira, etc.)"),
        ("Used Jira, etc.", "Used Jira, etc.", "Used Jira, etc."),
        (
            "Built APIs for Initech Inc.",
            "Built APIs for Initech Inc.",
            "Built APIs for Initech Inc.",
        ),
        ("Shipped 3 apps!", "Shipped 3 apps!", "Shipped 3 apps!"),
        ("What did it save?", "What did it save?", "What did it save?"),
        ('Won "Best App."', 'Won "Best App."', 'Won "Best App."'),
    ],
)
def test_an_ending_is_put_right(text: str, with_stop: str, without: str) -> None:
    assert _ended_like(text, True) == with_stop
    assert _ended_like(text, False) == without
    assert _ended_like(text, None) == text
