"""Degrees against the education of the reviewed resume (#362), and the shared cases the API's port
is tested with too (apps/api/test/degrees.test.ts). Every resume here is fictional."""

import json
from datetime import date
from pathlib import Path
from typing import Any

import pytest

from codehired_agent.degrees import (
    Degree,
    Education,
    joined_text,
)
from codehired_agent.fitcheck import Finding, Requirement, findings_for
from codehired_agent.tools.fit import Candidate

VECTORS_PATH = Path(__file__).resolve().parents[3] / "packages" / "shared" / "degree-vectors.json"
VECTORS: dict[str, Any] = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))
TODAY = date.fromisoformat(VECTORS["today"])
CS = Education(status="reviewed", degrees=[Degree(degree="BS in Computer Science", end="2019")])


def ask(
    text: str, quote: str = "", *, years: int | None = None, required: bool = True, **extra: Any
) -> Requirement:
    values = {"category": "experience", "requirement": text, "quote": quote or text, **extra}
    return Requirement.model_validate({**values, "years": years, "required": required})


def check(*asked: Requirement, education: Education = CS, **candidate: Any) -> list[Finding]:
    return findings_for(
        asked, Candidate(skills=[], source="profile", **candidate), education, TODAY
    )


@pytest.mark.parametrize(
    ("degrees", "asked"),
    [
        pytest.param(case["degrees"], asked, id=f"{case['name']}: {asked['text']}")
        for case in VECTORS["cases"]
        for asked in case["asks"]
    ],
)
def test_degree_vector(degrees: list[dict[str, str]], asked: dict[str, Any]) -> None:
    education = Education.model_validate({"status": "reviewed", "degrees": degrees})
    (found,) = check(ask(asked["text"], asked.get("quote", "")), education=education)
    compared = found.compared.text if found.compared else None
    assert (found.candidate, compared) == (asked["fit"], asked["compared"])


POSTING = (
    "Education Qualifications: Bachelor’s Degree Computer Science Bachelor’s Degree Engineering "
    "Bachelor’s Degree Data Science Bachelor’s Degree Related Field"
)


@pytest.mark.parametrize(
    "texts",
    [
        [f"Bachelor’s Degree {f}" for f in ("Computer Science", "Engineering", "Data Science")]
        + ["Bachelor’s Degree Related Field"],
        ["Computer Science", "Engineering", "Data Science", "Related Field"],
    ],
)
@pytest.mark.parametrize("degree", ["BS in Computer Science", "BSc Software Engineering"])
def test_the_fields_of_one_degree_are_one_requirement(texts: list[str], degree: str) -> None:
    quotes = [t if "Degree" in t else f"Bachelor’s Degree {t}" for t in texts]
    education = Education(status="reviewed", degrees=[Degree(degree=degree, end="2019")])
    (found,) = check(*map(ask, texts, quotes), education=education)

    assert found.candidate == "meets"
    assert found.requirement.endswith(
        "Computer Science, Engineering, Data Science or Related Field"
    )
    assert found.quote in quotes
    assert found.deal_breaker


def test_none_of_the_fields_is_one_requirement_to_check() -> None:
    history = Education(status="reviewed", degrees=[Degree(degree="BA in History", end="2019")])
    (found,) = check(ask(POSTING), education=history)
    assert found.candidate == "unknown"
    (found,) = check(
        ask("Bachelor's in Computer Science"), ask("Bachelor's in Engineering"), education=history
    )
    assert found.candidate == "unknown"
    assert found.requirement == "Bachelor's in Computer Science or Engineering"


def test_a_required_and_a_preferred_degree_stay_apart() -> None:
    needed, wished = check(
        ask("Bachelor's degree in Computer Science"),
        ask("Master's degree", "Master's degree preferred.", required=False),
    )
    assert (needed.candidate, wished.candidate) == ("meets", "gap")
    assert not wished.deal_breaker


def test_a_posting_that_takes_a_lower_level_too_leaves_no_gap() -> None:
    # Two options, each with its own years: the Bachelor's one is enough
    line = (
        "Option 1: Bachelor's degree and 3 years' experience. Option 2: Master's degree and 1 year"
    )
    found = check(
        ask("Bachelor's degree and 3 years' experience", line, years=3),
        ask("Master's degree and 1 year of experience", line, years=1),
        years_of_experience=4,
    )
    assert [f.candidate for f in found] == ["meets"]
    # One of them without years
    found = check(
        ask("Master's degree"),
        ask("Bachelor's degree and 5+ years of experience", years=5),
        years_of_experience=6,
    )
    assert [f.candidate for f in found] == ["unknown", "meets"]


@pytest.mark.parametrize(
    ("text", "experience", "expected", "compared"),
    [
        ("Bachelor's degree and 5+ years of experience", 6, "meets", "resume"),
        ("Bachelor's degree and 5+ years of experience", 2, "gap", "profile"),
        ("Master's degree and 5+ years of experience", 6, "gap", "resume"),
        ("Master's degree or 5+ years of experience", 6, "meets", "profile"),
        ("5+ years of experience or a Master's degree", 6, "meets", "profile"),
        ("Bachelor's degree or 5+ years of experience", 2, "meets", "resume"),
        ("Bachelor's in CS or a related field, 5+ years of experience", 2, "gap", "profile"),
        ("5+ years of backend experience", 6, "meets", "profile"),
    ],
)
def test_years_beside_a_degree(
    text: str, experience: int, expected: str, compared: str | None
) -> None:
    (found,) = check(ask(text, years=5), years_of_experience=experience)
    assert found.candidate == expected
    assert (found.compared.source if found.compared else None) == compared


def test_years_and_a_degree_listed_apart_are_judged_apart() -> None:
    line = "5+ years of experience and a Bachelor's degree in Computer Science"
    years, degree = check(
        ask("5+ years of experience", line, years=5),
        ask("Bachelor's degree in Computer Science", line),
        years_of_experience=2,
    )
    assert (years.candidate, degree.candidate) == ("gap", "meets")


@pytest.mark.parametrize("category", ["required_skill", "other"])
def test_a_degree_filed_elsewhere_is_still_a_degree(category: str) -> None:
    (found,) = check(ask("Bachelor's degree in Computer Science", category=category))
    assert found.candidate == "meets"


@pytest.mark.parametrize(
    ("status", "needs"),
    [("not_reviewed", "resume_review"), ("no_resume", "resume_upload"), ("not_read", None)],
)
def test_without_a_reviewed_resume_the_degree_is_to_check(status: Any, needs: str | None) -> None:
    (found,) = check(ask("Bachelor's degree"), education=Education(status=status))
    assert (found.candidate, found.compared, found.needs) == ("unknown", None, needs)


EPIC = "Certification in at least one Epic module within the first year of employment"


@pytest.mark.parametrize(
    ("text", "quote", "later"),
    [
        (EPIC, "", True),
        ("Epic certification", EPIC, True),
        ("Foundry certification within first year", "Certified in Foundry within first year", True),
        ("CISSP", "Must obtain CISSP certification within 6 months of hire.", True),
        ("Security+", "Ability to obtain a Security+ certification within 90 days", True),
        # One to have now, beside one to earn
        ("Security+", "Security+ required and CISSP certification within 6 months of hire", False),
        ("CISSP", "Security+ required and CISSP certification within 6 months of hire", True),
        ("AWS certification", "An active AWS certification is required", False),
        ("CISSP", "CISSP certification earned within the last 3 years", False),
        # Not a certification
        ("Relocation", "Relocate to Tampa within 6 months of hire", False),
    ],
)
def test_a_certification_to_earn_once_hired(text: str, quote: str, later: bool) -> None:
    (found,) = check(ask(text, quote, category="other"))
    assert found.after_hire is later
    (found,) = check(ask(text, quote, category="experience"))
    assert (found.after_hire, found.deal_breaker) == (later, not later)


@pytest.mark.parametrize("case", VECTORS["afterHire"], ids=lambda c: f"{c['text']}: {c['quote']}")
def test_a_named_course_or_training_to_earn_once_hired(case: dict[str, Any]) -> None:
    (found,) = check(ask(case["text"], case["quote"], category="experience"))
    assert (found.after_hire, found.deal_breaker) == (case["later"], not case["later"])


def test_a_clearance_is_never_taken_for_a_certification() -> None:
    quote = "Certified Secret clearance within 6 months of hire"
    (found,) = check(ask("Secret clearance", quote, category="clearance"))
    assert not found.after_hire and found.deal_breaker


def test_the_joined_words() -> None:
    assert joined_text(["Bachelor's degree", "bachelor's degree"]) == "Bachelor's degree"
    assert (
        joined_text(["Bachelor's degree", "Bachelor's degree in CS"]) == "Bachelor's degree in CS"
    )
    assert joined_text(["BS in CS", "MS in Math"]) == "BS in CS or MS in Math"
