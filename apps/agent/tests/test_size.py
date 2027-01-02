"""The company's size, left out of a letter's sentence on what the company does (#414)."""

import json

import pytest

from codehired_agent.letter_quality import letter_quality
from codehired_agent.letters import Posting, check_job, read_posting, what_it_does
from codehired_agent.providers.scripted import ScriptedProvider, answer
from codehired_agent.size import without_size
from codehired_agent.tailor import Tailoring, tailor
from tests.test_letter_checks import JOB, confirm_all

NUMBER = "number of the posting's"


def _posting(description: str) -> Posting:
    return read_posting("Backend Engineer", "Fernway", "", description, ["react", "go"])


def _said(statement: str, description: str = "") -> str:
    """The statement as the letter may say it, "" when it has to go. The posting says the same,
    unless `description` is given."""
    check = check_job(statement, _posting(description or statement), ["react", "go"])
    return check.text if check.specific else ""


@pytest.mark.parametrize(
    ("said", "kept"),
    [
        # What is counted says something without its size
        ("booking software for thousands of schools.", "booking software for schools."),
        (
            "a rewards platform for millions of members across Asia-Pacific and other markets.",
            "a rewards platform for members across Asia-Pacific and other markets.",
        ),
        ("planning tools used by 5,000 teams.", "planning tools used by teams."),
        ("software trusted by 300 hospitals.", "software trusted by hospitals."),
        ("meal plans for tens of thousands of families a day.", "meal plans for families."),
        ("meal plans for nearly two hundred thousand families.", "meal plans for families."),
        ("meal plans for a million families.", "meal plans for families."),
        ("meal plans for 1.2M+ families.", "meal plans for families."),
        ("tools for 200 small and midsize shops.", "tools for small and midsize shops."),
        ("an app for 2 million users and 300 clinics.", "an app for users and clinics."),
        ("an app that helps 2 million people sleep.", "an app that helps people sleep."),
        ("software that integrates with 300 tools.", "software that integrates with tools."),
        ("permit software for 300 cities.", "permit software for cities."),
        # And here it doesn't: the part around it goes too
        ("a planning app for over 2 million users.", "a planning app."),
        ("a planning app used by 2M+ people.", "a planning app."),
        ("payroll software in more than 40 countries.", "payroll software."),
        ("payroll software in 40 countries around the world.", "payroll software."),
        ("payroll software in 40 countries to help banks.", "payroll software to help banks."),
        ("an app available in all 50 states.", "an app."),
        ("a health network in Ohio with 12 clinics.", "a health network in Ohio."),
    ],
)
def test_only_the_size_goes(said: str, kept: str) -> None:
    assert _said(f"Fernway builds {said}") == f"Fernway builds {kept}"


@pytest.mark.parametrize(
    ("said", "kept"),
    [
        ("connects 300 clinics.", "connects clinics."),
        ("connects shops to 2 million customers.", "connects shops to customers."),
        ("runs a network of 300 clinics and 12 labs.", "runs a network of clinics and labs."),
        ("runs 300 clinics and counting.", "runs clinics."),
        ("serves over 300 schools with software.", "serves schools with software."),
        ("serves 2 million customers in Ohio.", "serves customers in Ohio."),
        ("is used by 5,000 teams.", "is used by teams."),
        ("processes 10 million payments a day for banks.", "processes payments for banks."),
        (
            "is the country's leading booking platform for 300 schools.",
            "is a booking platform for schools.",
        ),
    ],
)
def test_whatever_the_company_does(said: str, kept: str) -> None:
    assert _said(f"Fernway {said}") == f"Fernway {kept}"


@pytest.mark.parametrize(
    "said",
    [
        # Nothing is left to say
        "Fernway serves over 2 million.",
        "Fernway serves 2 million customers.",
        "Fernway serves customers in 13 states.",
        "Fernway operates in 40 countries.",
        "Fernway runs a marketplace in 40 countries whose farms export.",
        "Fernway is used by 2 million people.",
        "Fernway processes 10 million requests a day.",
        "Fernway builds software that works in 40 countries.",
        # No size: a year, money, a share, a time, a measure, a name
        "Founded in 2012, Fernway builds booking software.",
        "Fernway builds booking software since 2012.",
        "Fernway builds booking software for 2012 schools.",
        "Fernway manages $2 billion for schools.",
        "Fernway manages 2 billion dollars for schools.",
        "Fernway manages 15 million square feet of shops.",
        "Fernway cuts costs by 40% for schools.",
        "Fernway builds software that answers in 5 minutes.",
        "Fernway builds software for Fortune 500 companies.",
        "Fernway builds software for Windows 11 users.",
        "Fernway builds a two-sided marketplace for farms.",
        # The number carries the claim
        "Fernway is one of 3 companies that build engines.",
        "Fernway builds software for the top 10 banks.",
        "Fernway builds software for 4 of the 5 largest banks.",
        "Fernway builds booking software for fewer than 40 schools.",
        "Fernway builds booking software only for 40 schools.",
        "Fernway builds booking software for children 3 to 12.",
        "Fernway builds software for a 5 million member network.",
        "Fernway is a team of 40 engineers.",
    ],
)
def test_the_sentence_goes_when_the_size_cant(said: str) -> None:
    check = check_job(said, _posting(said), [])

    assert not check.specific
    assert without_size(said, "Fernway") == (said, set())


@pytest.mark.parametrize(
    ("said", "kept"),
    [
        (
            "builds lesson software for 500 K-12 schools.",
            "builds lesson software for K-12 schools.",
        ),
        (
            "builds and sells tools for 500 K-12 schools.",
            "builds and sells tools for K-12 schools.",
        ),
        ("runs 300 5G networks.", "runs 5G networks."),
        ("connects thousands of 3D printers.", "connects 3D printers."),
        (
            "builds software for 500 K-8 schools and 40 K-12 districts.",
            "builds software for K-8 schools and K-12 districts.",
        ),
    ],
)
def test_a_name_with_a_number_is_no_size(said: str, kept: str) -> None:
    """#422"""
    assert _said(f"Fernway {said}") == f"Fernway {kept}"


@pytest.mark.parametrize(
    ("said", "posting"),
    [
        # The 12 of "K-12" is no size the posting gives, and the line has to have the name
        ("for 12 K-12 schools", "Fernway builds booking software for K-12 schools."),
        ("for 400 K-12 schools", "Fernway builds booking software for 500 K-12 schools."),
        ("for 500 K-12 schools", "Fernway builds booking software for 500 schools."),
        ("for 500 K-8 schools", "Fernway builds booking software for 500 K-12 schools."),
        ("for 500 K-12 schools in 2012", "Fernway builds booking software for 500 K-12 schools."),
        # A number the posting doesn't give, or gives in another line
        ("for 400 schools", "Fernway builds booking software for 300 schools."),
        ("for thousands of schools", "Fernway builds booking software for schools."),
        ("for 300 schools", "Fernway builds booking software for schools.\nWe have 300 desks."),
        ("for 300 schools", "You will build Fernway's booking software for 300 schools."),
        # What is left isn't what the line says
        ("for 300 hospitals", "Fernway builds booking software for 300 schools."),
    ],
)
def test_the_postings_line_has_to_give_both(said: str, posting: str) -> None:
    check = check_job(f"Fernway builds booking software {said}.", _posting(posting), [])

    assert NUMBER in check.reason


@pytest.mark.parametrize(
    "said",
    [
        "The role handles 10 million requests a day.",
        "The role supports 300 schools.",
        "The team builds booking software for 300 schools.",
        "Fernway's engineers support 300 schools.",
        "Fernway engineers support 300 schools.",
        "Fernway seeks 3 engineers for schools.",
        "Fernway builds booking software for 300 schools where interns write tests.",
    ],
)
def test_a_number_about_the_role_is_refused(said: str) -> None:
    check = check_job(said, _posting(said), [])

    assert NUMBER in check.reason
    assert not check.sizeless


LINES = (
    "Fernway builds booking software for 300 schools.\n"
    "You will handle 40 requests a day.\nYou will work on React."
)


def test_the_role_beside_it_is_still_checked_apart() -> None:
    company = "Fernway builds booking software for 300 schools"

    assert _said(f"{company}, and the role centers on React.", LINES) == (
        "Fernway builds booking software for schools, and the role centers on React."
    )
    assert _said(f"{company}, and the role handles 40 requests a day.", LINES) == (
        "Fernway builds booking software for schools."
    )


def test_a_name_with_a_number_keeps_it() -> None:
    line = "Studio 54 builds booking software for 300 schools."
    posting = read_posting("Engineer", "Studio 54", "", line)

    assert check_job(line, posting, []).text == "Studio 54 builds booking software for schools."


def test_trusted_by_is_no_praise() -> None:
    """Cut as "trusted software" is, it read "software by hospitals"."""
    said = "Fernway builds software trusted by hospitals."

    assert _said(said) == said
    assert _said("Fernway builds trusted software for hospitals.") == (
        "Fernway builds software for hospitals."
    )


# --- In the letter -----------------------------------------------------------------------------

SIZED = JOB.model_copy(
    update={
        "description": "Fernway builds booking software for thousands of schools.\n"
        "You will build APIs in Go and Python on AWS.",
        "description_html": "",
    }
)
RESUME = (
    "Mara Quinn\nExperience\nDeveloper | Osprey Clinics | Apr 2023 - Jan 2025\n"
    "- Wrote the billing service in Go\n- Built internal dashboards in React\n"
)
WORK = "At Osprey Clinics I wrote the billing service in Go"


async def _letter(text: str) -> Tailoring:
    written = {"cover_letter": [{"text": text, "sources": ["L4", "L5"]}], "suggestions": []}
    model = ScriptedProvider([answer(json.dumps(written)), confirm_all])
    return await tailor(model, SIZED, RESUME, token_budget=100_000, complete=False)


@pytest.mark.parametrize(
    ("text", "kept"),
    [
        (
            f"Fernway builds booking software for thousands of schools. {WORK}.",
            f"Fernway builds booking software for schools. {WORK}.",
        ),
        (
            "Fernway builds booking software for thousands of schools, and at Osprey Clinics I "
            "wrote the billing service in Go.",
            "Fernway builds booking software for schools, and at Osprey Clinics I wrote the "
            "billing service in Go.",
        ),
        (
            "I am applying for the Backend Engineer role at Fernway, which builds booking "
            "software for thousands of schools.",
            "I am applying for the Backend Engineer role at Fernway, which builds booking "
            "software for schools.",
        ),
    ],
)
async def test_the_letter_keeps_what_the_company_does(text: str, kept: str) -> None:
    result = await _letter(text)

    assert [p.text for p in result.cover_letter] == [kept]
    assert result.removed == []


@pytest.mark.parametrize(
    "text",
    [
        f"{WORK} for thousands of schools.",
        "At Osprey Clinics I built booking software for thousands of schools.",
        "I built dashboards in React that thousands of schools use.",
    ],
)
async def test_the_companys_size_is_never_the_candidates(text: str) -> None:
    result = await _letter(text)

    assert "schools" not in " ".join(p.text for p in result.cover_letter)
    assert result.removed


def test_the_recount_agrees_with_the_checks() -> None:
    posting = _posting("Fernway builds booking software for 300 schools.")
    given = "Fernway builds booking software for 300 schools."
    kept = check_job(given, posting, []).text

    assert kept == "Fernway builds booking software for schools."
    assert what_it_does(given, posting, []) is not None
    before, after = (letter_quality([text], posting, [], []) for text in (given, kept))
    assert (before.flaws, before.about_company) == ((given,), False)
    assert (after.flaws, after.invented, after.about_company) == ((), (), True)
