"""When a role was held (#318): an ended one is never written as current; a true sentence stays."""

import re
from datetime import date

import pytest

from codehired_agent.periods import has_ended, in_past, present_as_past

TODAY = date(2026, 12, 26)
EMPLOYER = re.compile(r"\bBayshore College\b")


@pytest.mark.parametrize(
    ("end", "ended"),
    [
        ("Oct 2026", True),
        ("October 2026", True),
        ("10/2026", True),
        ("2026-10", True),
        ("2025", True),
        ("Summer 2025", True),
        ("Present", False),
        ("current", False),
        ("Jan 2027", False),
        ("expected May 2027", False),
        # This month, and this year with no month: not sure, so not over
        ("Dec 2026", False),
        ("2026", False),
        ("", False),
        ("until the project ends", False),
    ],
)
def test_a_role_is_over_only_when_its_end_has_surely_passed(end: str, ended: bool) -> None:
    assert has_ended(end, TODAY) is ended


@pytest.mark.parametrize(
    ("text", "past"),
    [
        (
            "I have been a Programming Tutor at Bayshore College since November 2024.",
            "I was a Programming Tutor at Bayshore College from November 2024 to October 2026.",
        ),
        (
            "I am a Tutor at Bayshore College, where I have worked since Nov 2024.",
            "I was a Tutor at Bayshore College, where I worked from November 2024 to October 2026.",
        ),
        (
            "Since November 2024, at Bayshore College, I tutored 12 students.",
            "From November 2024 to October 2026, at Bayshore College, I tutored 12 students.",
        ),
        (
            "I have been a Tutor at Bayshore College from 2024 to 2026.",
            "I was a Tutor at Bayshore College from 2024 to 2026.",
        ),
        ("I currently tutor at Bayshore College.", "I tutored at Bayshore College."),
        (
            "In my current role at Bayshore College, I tutored 12 students.",
            "In my role at Bayshore College, I tutored 12 students.",
        ),
    ],
)
def test_a_sentence_that_says_an_ended_role_is_current_goes_in_the_past(
    text: str, past: str
) -> None:
    assert in_past(text, "Nov 2024", "Oct 2026", EMPLOYER) == past


@pytest.mark.parametrize(
    "text",
    [
        "From November 2024 to October 2026, I was a Tutor at Bayshore College.",
        # About the candidate or something else, not about the role
        "I am a Computer Science graduate who tutored at Bayshore College.",
        "I am a Frontend Developer.",
        "I have been programming since 2019 and tutored at Bayshore College.",
        "At Bayshore College, I built an API used since 2024 by 30 students.",
        "I am excited to apply, and at Bayshore College I tutored 12 students.",
        "I have been awarded a prize at Bayshore College.",
    ],
)
def test_a_true_sentence_stays_as_it_is(text: str) -> None:
    assert in_past(text, "Nov 2024", "Oct 2026", EMPLOYER) == text


def test_a_since_that_is_not_the_roles_start_cant_be_put_right() -> None:
    text = "I have been a Tutor at Bayshore College since August 2024."
    assert in_past(text, "Nov 2024", "Oct 2026", EMPLOYER) is None


def test_a_present_verb_takes_the_ended_roles_own_past() -> None:
    lines = "Tutored 12 students; debugged and wrote course notes. Design reviews"
    assert present_as_past("I tutor 12 students.", lines) == "I tutored 12 students."
    assert present_as_past("I also debug code.", lines) == "I also debugged code."
    assert present_as_past("I currently write notes.", lines) == "I wrote notes."
    # No line says it in the past
    assert present_as_past("I hold a BSc and design games.", lines) == (
        "I hold a BSc and design games."
    )
