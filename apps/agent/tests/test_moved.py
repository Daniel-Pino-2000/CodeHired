"""A tool or a number of one project or job told of another, in a sentence about several or in the
one after (#413). Each letter goes through the whole of `tailor`, with a scripted model whose
verifier confirms everything: what is removed here, code removed.
"""

import json
from datetime import date

import pytest

from codehired_agent.claims import Source
from codehired_agent.entries import Entries
from codehired_agent.letters import read_posting
from codehired_agent.models import JobDetail
from codehired_agent.moved import goes_on, sentence_parts, without_moved
from codehired_agent.providers.scripted import ScriptedProvider, answer
from codehired_agent.tailor import Tailoring, line_view, out_of_place, tailor
from tests.conftest import job_detail_json
from tests.test_letter_checks import confirm_all

TODAY = date(2027, 1, 1)
JOB = JobDetail.model_validate(
    job_detail_json(
        title="Backend Engineer",
        company="Fernway",
        technologies=["python", "react", "postgresql", "typescript", "llm", "redis", "django"],
        description="Fernway builds booking software for schools.\nYou will build APIs with "
        "TypeScript, Redis, Django and PostgreSQL and use LLMs.",
    )
)
RESUME = (
    "Mara Quinn\nProjects\nTripBoard | Python, FastAPI, TypeScript, SQLite\n"
    "- Built a tool-calling trip-planning agent with its own MCP server\n"
    "- Cut planning time by 40%\n"
    "LeafGuide | Kotlin, Ktor, PostgreSQL\n"
    "- Shipped a plant-care LLM assistant on Google Play that streams answers in six languages\n"
    "- Raised correct answers from 45% to 85% with embedding-based routing on a 57-question test "
    "set\n"
    "Experience\nSenior Developer | Osprey Clinics | Apr 2023 - Jan 2025\n"
    "- Built the intake form in React\n"
    "- Wrote the billing service in Django and Redis\n"
    "Developer | Osprey Clinics | Jan 2022 - Mar 2023\n"
    "- Moved the nightly exports to Celery\n"
    "Tutor | Birch Learning | Jan 2021 - Dec 2021\n- Taught Python to 30 students\n"
    "Education\nBSc Computer Science, Lakeview College, 2020\n"
)
VIEW = line_view(RESUME, TODAY)
ENTRIES = Entries(VIEW.entries, VIEW.sources)
NAMES = ["Backend Engineer", "Fernway"]


async def letter(*paragraphs: str, resume: str = RESUME) -> Tailoring:
    ids = [s.id for s in line_view(resume, TODAY).sources]
    written = {
        "cover_letter": [{"text": p, "sources": ids} for p in paragraphs],
        "suggestions": [],
    }
    model = ScriptedProvider([answer(json.dumps(written)), confirm_all])
    return await tailor(model, JOB, resume, token_budget=100_000, complete=False)


def text_of(result: Tailoring) -> str:
    return " ".join(p.text for p in result.cover_letter)


TRIP = "In my TripBoard project I built a trip-planning agent"
LEAF = "in my LeafGuide project I shipped an LLM assistant on Google Play"
BILLING = "at Osprey Clinics I wrote the billing service in Django and Redis"


def upper(text: str) -> str:
    return text[0].upper() + text[1:]


# --- One sentence about several ----------------------------------------------------------------


@pytest.mark.parametrize("link", [", and ", " and ", "; ", ", while ", ", but ", ". "])
@pytest.mark.parametrize(
    ("first", "second", "kept"),
    [
        (f"{TRIP} with a PostgreSQL-backed MCP server", f"{LEAF} that uses PostgreSQL", 2),
        (f"{TRIP} with Redis", BILLING, 2),
        (f"{TRIP} that answers in six languages", LEAF, 2),
        (f"{TRIP} that raised correct answers from 45% to 85%", LEAF, 2),
        (f"{TRIP} in Python", f"{LEAF} written in TypeScript", 1),
        (upper(BILLING), "at Birch Learning I taught Python and React to 30 students", 1),
        (upper(BILLING), "as a Tutor at Birch Learning, I taught React to 30 students", 1),
        ("At Osprey Clinics I built the intake form for 30 students", LEAF, 2),
    ],
)
async def test_only_the_part_with_anothers_fact_goes(
    link: str, first: str, second: str, kept: int
) -> None:
    joined = upper(second) if link == ". " else second
    result = await letter(f"{first}{link}{joined}.")

    assert text_of(result) == f"{first if kept == 1 else upper(second)}."
    gone = second if kept == 1 else first
    assert [r.text.rstrip(".").casefold() for r in result.removed] == [gone.casefold()]
    assert result.removed[0].reason.startswith("Your resume says this of other work, not of ")


TRUE = [
    f"{TRIP} using TypeScript, and {LEAF} that uses PostgreSQL.",
    f"{TRIP} in Python, and {BILLING}.",
    f"{upper(BILLING)}, and at Birch Learning I taught Python to 30 students.",
    f"{upper(BILLING)}, while as a Tutor at Birch Learning, I taught Python to 30 students.",
    # The names come last
    "I built a trip-planning agent in Python in TripBoard and an LLM assistant on Google Play in "
    "LeafGuide.",
    "I used SQLite in TripBoard and Kotlin and PostgreSQL in LeafGuide.",
    "I wrote the billing service in Django at Osprey Clinics, and taught Python at Birch Learning.",
    # What opens or closes it is about both
    "Using Python and PostgreSQL, I built an agent in TripBoard and an assistant in LeafGuide.",
    f"{TRIP}, and {LEAF}, using Python and Kotlin.",
    f"{TRIP}, and {LEAF}, which taught me TypeScript and Kotlin.",
    # Overviews
    "Across TripBoard and LeafGuide I have worked with Python, TypeScript, Kotlin and PostgreSQL.",
    "In TripBoard and in LeafGuide I worked with Python, TypeScript, Kotlin and PostgreSQL.",
    "I built TripBoard, an agent, and LeafGuide, an assistant, with Python, Kotlin and SQLite.",
    "In TripBoard, an agent, and in LeafGuide, an assistant, I used TypeScript and PostgreSQL.",
    "From TripBoard to LeafGuide, I have used Python, SQLite, Kotlin and PostgreSQL.",
    "At Osprey Clinics and at Birch Learning I worked with Python, React and Django.",
    # Two roles at one employer are one place
    "As a Developer at Osprey Clinics I moved the nightly exports to Celery, and as a Senior "
    "Developer at Osprey Clinics I wrote the billing service in Django.",
    f"{upper(BILLING)}, and I moved the nightly exports to Celery, and {LEAF}.",
]


@pytest.mark.parametrize("said", TRUE)
async def test_a_true_sentence_about_several_stays(said: str) -> None:
    result = await letter(said)

    assert result.removed == []
    assert text_of(result) == said
    assert out_of_place([said], VIEW, [], NAMES) == []


@pytest.mark.parametrize(
    "said",
    [
        # Nothing stands alone once "I built" is gone with its part
        "I built an agent on PostgreSQL in TripBoard and an LLM assistant on Google Play in "
        "LeafGuide.",
        f"{TRIP} on PostgreSQL and in LeafGuide an LLM assistant on Google Play.",
    ],
)
async def test_the_whole_goes_when_nothing_stands_without_the_part(said: str) -> None:
    result = await letter(said)

    assert text_of(result) == ""
    assert [r.text for r in result.removed] == [said]


async def test_the_part_after_a_name_goes_alone() -> None:
    built = "I built a trip-planning agent in TripBoard"
    result = await letter(f"{built} and an LLM assistant in TypeScript in LeafGuide.")

    assert text_of(result) == f"{built}."


async def test_the_middle_of_three_goes_with_what_leans_on_it() -> None:
    wrong = "at Birch Learning I taught React, and I wrote its lessons"
    result = await letter(f"{TRIP}, and {wrong}, and {LEAF}.")

    assert text_of(result) == f"{TRIP}, and {LEAF}."


async def test_what_the_user_answered_is_no_one_elses() -> None:
    said = f"{TRIP} on PostgreSQL, and {LEAF}."
    told = [Source("A1", "answer", "TripBoard runs on PostgreSQL")]

    assert without_moved(said, ENTRIES, told) == (said, [])
    assert without_moved(said, ENTRIES)[1]


def test_the_companys_own_work_is_no_part_of_the_candidates() -> None:
    said = f"{TRIP} like Fernway's PostgreSQL platform, and {LEAF}."

    assert without_moved(said, ENTRIES, of_job=["Fernway's PostgreSQL platform"]) == (said, [])


def test_a_sentence_about_one_has_one_part() -> None:
    for said in [f"{TRIP}, and I wrote it in Python.", "I built an agent."]:
        assert len(sentence_parts(said, ENTRIES)) == 1


@pytest.mark.parametrize(
    "said",
    [
        f"{TRIP} on PostgreSQL, and {LEAF}.",
        "I built an agent on PostgreSQL in TripBoard and an LLM assistant in LeafGuide.",
    ],
)
def test_the_recount_sees_a_moved_fact(said: str) -> None:
    assert out_of_place([said], VIEW, [], NAMES) == [said]


# --- The sentence after ------------------------------------------------------------------------


@pytest.mark.parametrize(
    "said",
    [
        "I also connected it to PostgreSQL.",
        "I connected it to PostgreSQL.",
        "It answers in six languages.",
        "It runs on PostgreSQL.",
        "This agent runs on PostgreSQL and Redis.",
        "This raised correct answers from 45% to 85%.",
        "I then moved the agent to PostgreSQL.",
        "The agent runs on PostgreSQL.",
        "In that project, I used PostgreSQL for the agent.",
        "I also gave the agent a cache in Redis.",
        "I built the trip-planning agent and its tool-calling MCP server on PostgreSQL.",
    ],
)
async def test_what_goes_on_about_the_work_before_takes_nothing_of_another(said: str) -> None:
    result = await letter(f"{TRIP}. {said}")

    assert text_of(result) == f"{TRIP}."
    assert [r.text for r in result.removed] == [said]
    assert "not of TripBoard" in result.removed[0].reason
    assert out_of_place([f"{TRIP}. {said}"], VIEW, [], NAMES) == [said]


@pytest.mark.parametrize(
    "said",
    [
        "I also wrote it with TypeScript and SQLite.",
        "It cut planning time by 40%.",
        "I have worked with Python, React, Django and PostgreSQL.",
        "I use PostgreSQL and Redis.",
        "My skills include React, Django and PostgreSQL.",
        "This experience and my React and Django background taught me to ship.",
        "These projects taught me Python, Kotlin and PostgreSQL.",
        "I used React, Kotlin, Django and PostgreSQL.",
        "This is why I want to work with Django and PostgreSQL every day.",
        "I learned React and Django on the job.",
        "I earned a BSc in Computer Science in 2020.",
        "I would welcome the chance to discuss my work with Django and PostgreSQL.",
    ],
)
async def test_a_true_sentence_with_no_name_stays_after_a_project(said: str) -> None:
    result = await letter(f"{TRIP}. {said}")

    assert said in text_of(result)
    assert [r for r in result.removed if "other work" in r.reason] == []


@pytest.mark.parametrize(
    ("said", "kept"),
    [
        (
            "I built the intake form in React.",
            "At Osprey Clinics, I built the intake form in React.",
        ),
        ("I also taught 30 students.", "At Birch Learning, I taught 30 students."),
        (
            "I also streamed answers in six languages.",
            "In my LeafGuide project, I streamed answers in six languages.",
        ),
    ],
)
async def test_other_work_is_named(said: str, kept: str) -> None:
    result = await letter(f"{TRIP}. {said}")

    assert text_of(result) == f"{TRIP}. {kept}"
    assert result.removed == []


async def test_a_line_retold_with_anothers_tool_goes() -> None:
    said = "I wrote the billing service in Django and Redis on PostgreSQL."
    result = await letter(f"{TRIP}. {said}")

    assert text_of(result) == f"{TRIP}."


def test_a_number_in_words_is_one_number() -> None:
    trip = [e for e in ENTRIES.all if e.name == "TripBoard"]

    # Six is LeafGuide's; "six hundred" says another number, which the other checks read
    assert goes_on("It answers in six languages.", trip, ENTRIES).facts
    assert goes_on("It plans six hundred trips.", trip, ENTRIES).facts == []


async def test_after_a_school_nothing_is_taken_for_its_work() -> None:
    school = "I studied Computer Science at Lakeview College."
    result = await letter(f"{school} I also used PostgreSQL.")

    assert "I also used PostgreSQL." in text_of(result)


@pytest.mark.parametrize("more", ["It uses PostgreSQL.", "The agent team uses PostgreSQL."])
async def test_what_goes_on_about_the_company_is_the_companys(more: str) -> None:
    company = "Fernway builds booking software for schools."
    result = await letter(f"{TRIP}. {company} {more}")
    posting = read_posting(JOB.title, JOB.company, "", JOB.description, JOB.technologies)

    assert [r for r in result.removed if "other work" in r.reason] == []
    said = [f"{TRIP}. {company} {more}"]
    assert out_of_place(said, VIEW, [], NAMES, posting=posting) == []
    assert out_of_place([f"{TRIP}. {more}"], VIEW, [], NAMES, posting=posting)


# --- What a list of projects does (#418) -------------------------------------------------------


@pytest.mark.parametrize(
    "said",
    [
        "My TripBoard and LeafGuide projects use TypeScript and PostgreSQL.",
        "My TripBoard and LeafGuide projects use TypeScript and PostgreSQL, and I run both.",
    ],
)
async def test_projects_that_share_a_verb_stay(said: str) -> None:
    assert said in text_of(await letter(said, f"{TRIP}."))


@pytest.mark.parametrize(
    "said",
    [
        "My TripBoard and LeafGuide projects use PostgreSQL.",
        "My TripBoard and LeafGuide projects both use PostgreSQL.",
        "My TripBoard and LeafGuide projects both use TypeScript and PostgreSQL.",
        "My TripBoard and LeafGuide projects use PostgreSQL and Kotlin.",
        "My TripBoard and LeafGuide projects run on PostgreSQL.",
        "My TripBoard and LeafGuide projects use PostgreSQL, and I built both.",
    ],
)
async def test_what_one_project_has_isnt_said_of_both(said: str) -> None:
    result = await letter(said, f"{TRIP}.")

    assert "PostgreSQL" not in text_of(result)
    assert "other work, not of TripBoard" in result.removed[0].reason
