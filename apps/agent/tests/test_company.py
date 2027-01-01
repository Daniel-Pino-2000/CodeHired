"""Which line of a posting says what the company is or does (company.py, #410). Fictional
companies, in the forms live postings use."""

import pytest

from codehired_agent.company import says_what_it_does
from codehired_agent.letter_rewrite import Rewrite, posting_lines
from codehired_agent.letters import about_company, check_job, read_posting, what_it_does
from codehired_agent.tools.posting import work_and_requirements


@pytest.mark.parametrize(
    "line",
    [
        "Perkwell builds a shopping and rewards platform.",
        "The Perkwell Group is Northern Europe's leading shopping and rewards platform.",
        "Perkwell Systems is a payments company for schools.",
        "Perkwell, the rewards company, helps shops keep their customers.",
        "Perkwell (NYSE: PRK) is the leader in shopping rewards.",
        "Today Perkwell is the platform 40 shops run on.",
        "Founded in 2012, Perkwell runs a rewards platform for shops.",
        "At Perkwell, we build rewards software for shops.",
        "At Perkwell, we’re building the rewards layer of retail.",
        "Perkwell is on a mission to make every purchase pay back.",
        "Perkwell's mission is to create simple rewards for every shop.",
        # About its customers' people, not its own
        "Perkwell helps shop owners pay suppliers and keep their employees happy.",
    ],
)
def test_the_company_says_what_it_does(line: str) -> None:
    assert says_what_it_does(line, "Perkwell") == "name"


@pytest.mark.parametrize(
    "line",
    [
        "Perkwell offers a comprehensive benefits package.",
        "Perkwell provides paid sick leave.",
        "Perkwell is an equal opportunity employer.",
        "Perkwell is a great place to work.",
        "Perkwell is a fully remote company with people in 12 countries.",
        "Perkwell is a startup.",
        "Perkwell is hiring a backend engineer.",
        "Perkwell believes in people.",
        "Perkwell's interns own a project from day one.",
        "Perkwell engineers build for the long term.",
        "At Perkwell, we value honest feedback.",
        "We debate openly before deciding, then commit fully.",
        "We offer medical, dental, and life insurance.",
        "We are unable to sponsor employment visas.",
        "We are a small, friendly team.",
        "We operate in 12 countries.",
        "We provide these tools to everyone.",
        "We typically provide:",
        "You build a rewards platform.",
        "Tillbrook builds tills for shops.",
    ],
)
def test_how_it_is_to_work_there_isnt_what_it_does(line: str) -> None:
    assert says_what_it_does(line, "Perkwell") is None


@pytest.mark.parametrize(
    ("company", "line"),
    [
        ("Perkwell LLC", "Perkwell builds rewards software."),
        ("Perkwell, Inc.", "Perkwell builds rewards software."),
        ("Perkwell LTD", "Perkwell Ltd. builds rewards software."),
        ("Perkwell Insurance", "Perkwell makes home insurance simple."),
        ("Perkwell.ai", "Perkwell builds rewards software."),
    ],
)
def test_the_name_a_company_goes_by(company: str, line: str) -> None:
    assert says_what_it_does(line, company) == "name"


def test_no_company_no_line() -> None:
    assert says_what_it_does("We build rewards software.", "") is None


TEAM = "We debate openly before deciding, then commit fully.\nWe offer dental insurance."


def test_a_line_with_the_name_comes_before_the_teams_we() -> None:
    posting = read_posting(
        "Intern",
        "Perkwell",
        "",
        f"We build the login service.\nPerkwell runs a rewards platform.\n{TEAM}",
    )
    only_we = read_posting("Intern", "Perkwell", "", f"We build rewards software.\n{TEAM}")

    assert [line.text for line in about_company(posting)] == ["Perkwell runs a rewards platform."]
    assert [line.text for line in about_company(only_we)] == ["We build rewards software."]


GROUP = "The Perkwell Group is Northern Europe's leading shopping and rewards platform."


@pytest.mark.parametrize(
    ("said", "kept"),
    [
        ("Perkwell builds a shopping and rewards platform.", True),
        ("The Perkwell Group is a shopping and rewards platform.", True),
        ("Perkwell builds a banking platform.", False),
        ("Perkwell sells a shopping platform.", False),
    ],
)
def test_a_letter_can_say_it_and_nothing_else(said: str, kept: bool) -> None:
    posting = read_posting("Intern", "Perkwell", "", f"{GROUP}\n{TEAM}")

    assert (what_it_does(said, posting, []) is not None) == kept
    assert bool(check_job(said, posting, []).reason) != kept


def test_its_praise_of_itself_stays_out() -> None:
    posting = read_posting("Intern", "Perkwell", "", GROUP)
    check = check_job("Perkwell is Northern Europe's leading shopping platform.", posting, [])

    assert "leading" not in check.text


def _says(description: str) -> list[str]:
    posting = read_posting("Intern", "Perkwell", "", description)
    rewrite = Rewrite("", [], [], "", posting, [], [], 0)
    letter = ["I am applying for the Intern role at Perkwell."]
    return [f.said for f in rewrite.faults(letter, 0) if "what the company does" in f.said]


def test_a_letter_isnt_marked_down_for_what_the_posting_doesnt_say() -> None:
    assert _says(TEAM) == []
    assert len(_says(f"{TEAM}\n{GROUP}")) == 1


def test_the_second_letter_is_given_the_right_line_first() -> None:
    posting = read_posting("Intern", "Perkwell", "", f"{TEAM}\n{GROUP}")

    assert posting_lines(posting, [])[0] == GROUP


def test_a_shortened_posting_keeps_the_line() -> None:
    asks = "\n".join(f"- {n} years of experience with Python and Django" for n in range(2, 90))
    perks = "Perkwell offers a generous referral program to all."
    posting = f"About us\nPerkwell is a startup.\n{perks}\n{GROUP}\nRequirements:\n{asks}"

    kept = work_and_requirements(posting, 500, "Perkwell")

    assert GROUP in kept
    assert "startup" not in kept
