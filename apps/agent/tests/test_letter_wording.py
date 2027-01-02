"""Three small flaws of letters the checks passed: a close that says of the company what the posting
doesn't (#427), "a LLM" (#428), and a project spoken of as an employer (#429).
"""

import json

import pytest

from codehired_agent.articles import article_for, right_articles
from codehired_agent.entries import Entry, said_plainly
from codehired_agent.letters import Posting, known_description, read_posting, without_empty_words
from codehired_agent.models import JobDetail
from codehired_agent.providers.scripted import ScriptedProvider, answer
from codehired_agent.tailor import Tailoring, line_view, tailor
from tests.conftest import job_detail_json
from tests.test_letter_checks import confirm_all
from tests.test_moved import RESUME, TODAY

DESCRIPTION = (
    "Fernway is a shopping and rewards platform. We use AI every day. Driven by the vision to make "
    "every day better, we save members money.\nYou will build APIs with Python and React.\n"
    "You will own billing reports for warehouses."
)
JOB = JobDetail.model_validate(
    job_detail_json(
        title="Backend Engineer",
        company="Fernway",
        technologies=["python", "react", "llm"],
        description=DESCRIPTION,
    )
)
POSTING: Posting = read_posting(
    "Backend Engineer", "Fernway", "Austin, TX", DESCRIPTION, ["python", "react", "llm"]
)
WISH = "I would welcome the chance to discuss"
MINE = "and the agent work I built."


async def letter(
    *paragraphs: str, suggestions: list[dict[str, object]] | None = None, complete: bool = False
) -> Tailoring:
    ids = [s.id for s in line_view(RESUME, TODAY).sources]
    written = {
        "cover_letter": [{"text": p, "sources": ids} for p in paragraphs],
        "suggestions": suggestions or [],
    }
    # A letter that code cut is asked for once more (#407): this model has no second one
    again = [answer(json.dumps({"cover_letter": []}))] if complete else []
    model = ScriptedProvider([answer(json.dumps(written)), *again, confirm_all])
    return await tailor(model, JOB, RESUME, token_budget=100_000, complete=complete)


def text_of(result: Tailoring) -> str:
    return " ".join(p.text for p in result.cover_letter)


# --- What a close says the company is (#427) ---------------------------------------------------


@pytest.mark.parametrize(
    ("said", "kept"),
    [
        ("Fernway's blockchain platform", "Fernway's platform"),
        ("Fernway’s healthcare platform", "Fernway’s platform"),
        # "AI" is in one line and "Driven" in another, and neither is about the platform
        ("Fernway's AI-driven shopping platform", "Fernway's shopping platform"),
        ("Fernway's LLM-driven shopping platform", "Fernway's shopping platform"),
        ("Fernway's AI platform", "Fernway's platform"),
        ("Fernway's blockchain and rewards platform", "Fernway's rewards platform"),
        ("Fernway's shopping platform for hospitals", "Fernway's shopping platform"),
        ("Fernway's blockchain needs", "Fernway's needs"),
        ("your blockchain platform", "your platform"),
        ("the blockchain platform at Fernway", "the platform at Fernway"),
        ("Fernway and its blockchain platform", "Fernway and its platform"),
    ],
)
def test_a_close_loses_what_the_posting_doesnt_say_of_the_company(said: str, kept: str) -> None:
    assert known_description(f"{WISH} {said} {MINE}", POSTING) == (f"{WISH} {kept} {MINE}", "")


@pytest.mark.parametrize(
    "said",
    [
        "Fernway's shopping platform",
        "Fernway's shopping and rewards platform",
        "Fernway's rewards platform and backend services",
        "Fernway's billing reports",
        "Fernway's Python services",
        "Fernway's AI systems",
        # Words the posting lacks that say nothing of the company
        "Fernway's app",
        "Fernway's mission",
        "Fernway's engineering challenges",
        "Fernway's Python projects",
        "Fernway's infrastructure needs",
        "Fernway's needs in more detail",
        "Fernway's Austin office",
        "the shopping platform Fernway is building",
        "the Backend Engineer role at Fernway",
        "your team",
        "your needs at your earliest convenience",
        # One word the posting lacks is a rewording, as before
        "Fernway's growth",
    ],
)
def test_a_true_close_stays(said: str) -> None:
    assert known_description(f"{WISH} {said} {MINE}", POSTING) == (f"{WISH} {said} {MINE}", "")


def test_what_cant_be_put_right_is_said() -> None:
    assert known_description(f"{WISH} Fernway's global expansion {MINE}", POSTING)[1]


@pytest.mark.parametrize(
    "thanks",
    [
        "Thank you for your time and consideration.",
        "I look forward to hearing your thoughts.",
        "Thank you for your time; I look forward to your reply.",
    ],
)
def test_thanks_stay(thanks: str) -> None:
    assert known_description(thanks, POSTING) == (thanks, "")


def test_the_candidates_own_platform_is_theirs() -> None:
    text = f"{WISH} Fernway's shopping platform and the booking platform I built."
    assert known_description(text, POSTING) == (text, "")


async def test_a_letter_with_a_made_up_close_still_ends_with_one() -> None:
    work = "In my TripBoard project I built a trip-planning agent in Python."
    result = await letter(work, f"{WISH} Fernway's blockchain platform {MINE}")
    assert f"{WISH} Fernway's platform {MINE}" in text_of(result)

    result = await letter(work, f"{WISH} Fernway's global expansion {MINE}", complete=True)
    assert "expansion" not in text_of(result)
    assert f"{WISH} the Backend Engineer role and my work on TripBoard." in text_of(result)


async def test_a_made_up_description_in_the_body_goes_as_before() -> None:
    work = "In my TripBoard project I built a trip-planning agent in Python."
    result = await letter(f"Fernway builds a blockchain platform. {work}")
    assert "blockchain" not in text_of(result)
    result = await letter(work, "Fernway's blockchain platform needs the agent work I built.")
    assert "blockchain" not in text_of(result)


# --- "a" or "an" (#428) ------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("article", "words"),
    [
        ("an", "LLM API MCP HTTP SDK SLA S3 EC2 R X-ray LLM-driven AI-driven iOS OAuth MLOps npm"),
        ("an", "hour honest update umbrella urgent unnamed e-commerce n-gram 8-week 11-person 80%"),
        ("a", "URL UI UX CI/CD CSV REST RAG PhD user useful one-time once-daily European union"),
        ("a", "React Flask Node.js Svelte PostgreSQL gRPC house 5-node 100 K8s C++"),
        # Said both ways, or not sure
        (
            "",
            "SQL SQLite MySQL FAQ historic Uber unary unimodal HIPAA nginx XGBoost 1,100 Sr.",
        ),
    ],
)
def test_the_article_goes_by_sound(article: str, words: str) -> None:
    wrong = {word: found for word in words.split() if (found := article_for(word)) != article}
    assert not wrong


@pytest.mark.parametrize(
    ("said", "right"),
    [
        ("I built a LLM assistant and an user page.", "I built an LLM assistant and a user page."),
        ("A LLM tool. A hour later.", "An LLM tool. An hour later."),
        ("I wrote an SQL parser and a SQL linter.", "I wrote an SQL parser and a SQL linter."),
        ('It answers "a AI" well.', 'It answers "a AI" well.'),
        ("I ran Build a App for teens.", "I ran Build a App for teens."),
        ("I compared option a and b, from a to z.", "I compared option a and b, from a to z."),
    ],
)
def test_only_a_wrong_article_changes(said: str, right: str) -> None:
    assert right_articles(said, ["Build a App"]) == right


def test_a_cut_word_leaves_the_right_article() -> None:
    assert without_empty_words("I built a robust LLM tool.", []) == "I built an LLM tool."
    assert without_empty_words("I built an efficient user page.", []) == "I built a user page."


async def test_a_letter_says_an_llm() -> None:
    result = await letter("In my LeafGuide project I shipped a LLM assistant on Google Play.")
    assert text_of(result) == "In my LeafGuide project I shipped an LLM assistant on Google Play."


async def test_an_article_alone_is_no_change_of_a_line() -> None:
    line = next(s for s in line_view(RESUME, TODAY).sources if "plant-care LLM assistant" in s.text)
    for text in (line.text, line.text.replace("a plant-care LLM", "an plant-care LLM")):
        change = {"kind": "replace", "text": text, "why": "", "sources": [line.id], "after": ""}
        result = await letter("I built an agent.", suggestions=[change])
        assert (result.suggestions, [r for r in result.removed if r.part == "suggestion"]) == (
            [],
            [],
        )


# --- Work on a project (#429) ------------------------------------------------------------------

PROJECT = Entry("p1", "project", frozenset({"p1"}), "TripBoard", is_project=True)


@pytest.mark.parametrize(
    ("said", "right"),
    [
        ("the agent work I built at TripBoard.", "the agent work I built on TripBoard."),
        ("the work I did at the TripBoard project.", "the work I did on the TripBoard project."),
        ("the work I did at TripBoard Labs.", "the work I did at TripBoard Labs."),
        ("the work I did at TripBoard's launch.", "the work I did at TripBoard's launch."),
        ("the work I did at HackOhio.", "the work I did at HackOhio."),
    ],
)
def test_work_is_on_a_project(said: str, right: str) -> None:
    assert said_plainly(f"{WISH} {said}", [PROJECT]) == f"{WISH} {right}"


def test_an_employer_keeps_at() -> None:
    said = f"{WISH} the agent work I built at TripBoard."
    employer = Entry("r1", "role", frozenset({"r1"}), "TripBoard", "Developer")
    assert said_plainly(said, [employer]) == said
    assert said_plainly(said, [PROJECT, employer]) == said


async def test_a_close_tells_projects_from_employers() -> None:
    close = f"{WISH} Fernway's shopping platform and the work I built at"
    work = "In my TripBoard project I built a trip-planning agent in Python."
    assert "I built on TripBoard." in text_of(await letter(work, f"{close} TripBoard."))
    assert "I built at Osprey Clinics." in text_of(await letter(work, f"{close} Osprey Clinics."))
