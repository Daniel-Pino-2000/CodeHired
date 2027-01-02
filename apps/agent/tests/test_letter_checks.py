"""The cover letter after the checks (#405): over many varied sentences, no step of ours leaves a
broken one, a true one isn't lost over a hyphen, and a result stays with what caused it.

Each letter goes through the whole of `tailor`, with a scripted model that writes it and confirms
every item. `reads_broken` is this file's own look at a sentence: it shares no code with the checks.
"""

import json
import re
from collections.abc import Sequence
from datetime import date
from itertools import product

import pytest

from codehired_agent.claims import Source, problems, right_measure, without_tail
from codehired_agent.entries import Entry, said_plainly
from codehired_agent.letters import in_project, read_posting, without_empty_words
from codehired_agent.models import JobDetail
from codehired_agent.providers.base import ChatResponse, Message
from codehired_agent.providers.scripted import ScriptedProvider, answer
from codehired_agent.results import wrong_cause
from codehired_agent.sentences import broken, has_clause, whole_sentence
from codehired_agent.tailor import (
    Removed,
    Tailoring,
    _skills_change,  # pyright: ignore[reportPrivateUsage]
    line_view,
    out_of_place,
    tailor,
)
from tests.conftest import job_detail_json

JOB = JobDetail.model_validate(
    job_detail_json(
        title="Backend Engineer",
        company="Fernway",
        technologies=["go", "python", "aws", "react", "postgresql", "redis"],
        description="Fernway builds booking software for schools.\nYou will build APIs in Go and "
        "Python on AWS.",
    )
)


def confirm_all(messages: list[Message]) -> ChatResponse:
    ids = re.findall(r"^Item (\w+):", messages[-1].content, re.M)
    items = [{"id": i, "supported": True, "unsupported": ""} for i in ids]
    return answer(json.dumps({"items": items}))


async def checked(line: str, said: str) -> Tailoring:
    """The letter that says `said`, of a resume with `line`, as the checks leave it."""
    resume = (
        f"Mara Quinn\nExperience\nDeveloper | Osprey Clinics | Apr 2023 - Jan 2025\n- {line}\n"
        "- Wrote the billing service in Django\n- Built internal dashboards in Vue\n"
        "Education\nBSc Computer Science, Lakeview College, 2022\n"
    )
    written = {"cover_letter": [{"text": said, "sources": ["L4"]}], "suggestions": []}
    model = ScriptedProvider([answer(json.dumps(written)), confirm_all])
    return await tailor(model, JOB, resume, token_budget=100_000, complete=False)


def text_of(result: Tailoring) -> str:
    return " ".join(p.text for p in result.cover_letter).replace("At Osprey Clinics, ", "")


# After a percentage: the end, a mark, or a word that starts a part of its own
_AFTER_PERCENT = re.compile(
    r"\d%(?!$|[.,;:)]|\s+(?:to|on|by|with|in|for|and|while|when|across|using|after|over|of|–|-)\s)"
)
_BAD = re.compile(
    r"\s[.,;:]|[,;:][.,;:]|\(\s*\)|\s\s|\b(\w+) \1\b"
    r"|\b(?:on|for|with|to|of|and|or|the|an?|by|in|from|using|was|when|helped|worked)[.,;]"
    r"|\band and\b|\b(?:on|for|with|by|from|using) (?:wrote|rewrote|cut|built|and|or)\b"
    r"|\b(?:fast|robust|scalable)(?:,| and) queue\b"
    # A part with no subject
    r"|[;–] (?:(?:then|also) )?(?:(?:co|re|pre|hand|cross)-\w+|rebuilt|spun|tuned|profiled)\b"
)


def reads_broken(text: str) -> str:
    for sentence in re.split(r"(?<=[.!?])\s+", text):
        found = _AFTER_PERCENT.search(sentence) or _BAD.search(sentence)
        if found or not re.match(r"[A-Z].*[.!?]$", sentence):
            return sentence
    return ""


def test_this_files_own_look_finds_what_the_live_letter_had() -> None:
    for sentence in [
        "I raised good answers from 52% to 91% data.",
        "I raised good answers from 52% to 91% test set.",
        "I built the page that lets depots plan; co-developed its photo tool.",
        "I moved exports to a robust, queue.",
        "Good answers rose from 52% to 91%, measured on.",
        "I helped.",
    ]:
        assert reads_broken(sentence)


# --- Many sentences ----------------------------------------------------------------------------

SETS = [
    ("held-out set", "held-out data"),
    ("held-out set", "the held-out questions"),
    ("held-out", "a separate held-out test set"),
    ("held-out photos", "a sample of held-out photos"),
    ("new clinics", "the new clinics"),
    ("night shift", "the night shift"),
    ("mobile", "mobile"),
    ("50-question test set", "a 50-question test set"),
    ("unseen depots", "unseen depots"),
]
ENDS = [
    ".",
    ", and wrote the report.",
    " by rewriting the prompts.",
    ", cutting manual checks.",
    " while I rewrote the prompts.",
    " and rewrote the prompts.",
]


@pytest.mark.parametrize(("name", "tie"), SETS)
@pytest.mark.parametrize("how", ["on", "for", "when tested on"])
async def test_no_result_is_left_with_half_of_what_it_was_measured_on(
    name: str, tie: str, how: str
) -> None:
    line = (
        f"Raised good answers from 52% to 91% ({name}: 38% to 84%) by rewriting the prompts, "
        "cutting manual checks; wrote the report"
    )
    for end in ENDS:
        result = await checked(line, f"I raised good answers from 52% to 91% {how} {tie}{end}")

        # Every fact but the wrong tie is still there
        assert text_of(result) == f"I raised good answers from 52% to 91%{end}"
        assert not reads_broken(text_of(result))


VERBS = [
    *("co-developed", "re-designed", "pre-computed", "co-wrote", "rebuilt", "re-ran"),
    *("cross-checked", "hand-wrote", "profiled", "spun up", "tuned", "outsourced"),
]
OBJECTS = [
    "its photo tool",
    "the nightly totals that 6 teams read",
    "3 import jobs, testing two parsers",
    "tests for the parser",
]


@pytest.mark.parametrize("verb", VERBS)
async def test_what_was_done_gets_who_did_it_whatever_the_verb(verb: str) -> None:
    for join, thing in product(["; ", ", ", " – ", "; then ", "; also "], OBJECTS):
        line = f"Built the repairs page in React; {verb} {thing}"
        result = await checked(line, f"I built the repairs page in React{join}{verb} {thing}.")

        text = text_of(result)
        adverb = join.strip(" ;,–")
        did = f"I {adverb} {verb}" if adverb else f"I {verb}"
        joined = f" and {verb} {thing}." if join == ", " else f". {did} {thing}."
        assert text == f"I built the repairs page in React{joined}"
        assert not reads_broken(text)


@pytest.mark.parametrize("verb", [*VERBS, "designed and built", "co-designed, wrote and re-ran"])
async def test_a_sentence_that_opens_with_the_work_gets_who_did_it(verb: str) -> None:
    for thing in OBJECTS:
        line = f"{verb.capitalize()} {thing}"
        for opens in ["", "In 2024, ", "By working with two clinics, "]:
            said = f"{opens}{verb} {thing}." if opens else f"{line}."
            result = await checked(f"{line}, working with two clinics in 2024", said)

            text = text_of(result)
            assert text.casefold() == f"{opens}I {verb} {thing}.".casefold()
            assert not reads_broken(text[:1].upper() + text[1:])


WORK = (
    "Moved the ticket export (CSV, PDF) to a queue; exports, once manual, now take 3 hours; wrote "
    "the on-call guide; worked on the parser with two co-op students; set up blue-green deploys; "
    "three depots share one map view"
)
TOLD = [
    "I moved the ticket export (CSV, PDF) to a queue",
    "I wrote the on-call guide",
    "I worked on the parser with two co-op students",
    "Exports, once manual, now take 3 hours",
    "I set up blue-green deploys",
    "Three depots share one map view",
]
UNTOLD = [
    " to improve day-to-day operations",
    ", ensuring smooth releases",
    ", thereby reducing risk",
    ", demonstrating strong skills",
    ", achieving seamless delivery",
    ", leading to happier customers",
    ", fostering a culture of quality",
]


@pytest.mark.parametrize("told", TOLD)
async def test_an_end_no_line_says_goes_and_the_rest_is_whole(told: str) -> None:
    for end in UNTOLD:
        result = await checked(WORK, f"{told}{end}.")

        assert text_of(result) == f"{told}."


EVAL = "Designed a 30-task eval: revised tool schemas raised first-tool choice from 60% to 88%"
ANSWERS = "Good answers rose from 52% to 91% (held-out set: 38% to 84%)"
QUEUE = "Moved exports to a queue (Celery, Redis); runs fell from 6 hours to 50 minutes"
FINDER = "Shipped a fare finder in Kotlin with 2,300 installs, offline maps and 210 unit tests"
CHECKS = "Added pre-commit checks, type hints and a style guide for 9 developers"
SEARCH = "Ran a benchmark of 4 search engines; moving to Typesense cut search time by 70%"
KEYS = "Made uploads safe for requests sharing one API key"


@pytest.mark.parametrize(
    ("line", "said", "kept"),
    [
        # The set before the result, as an adjective, in brackets, or with more after it
        (ANSWERS, "On held-out data, I raised good answers from 52% to 91%.", None),
        (
            ANSWERS,
            "I raised held-out accuracy from 52% to 91%.",
            "I raised accuracy from 52% to 91%.",
        ),
        (ANSWERS, "I raised good answers from 52% to 91% (on held-out data).", None),
        (
            ANSWERS,
            "Good answers rose from 52% to 91% using held-out data and blind grading.",
            "Good answers rose from 52% to 91% using blind grading.",
        ),
        (
            ANSWERS,
            "Good answers on held-out data rose from 52% to 91%.",
            "Good answers rose from 52% to 91%.",
        ),
        # The set's own result
        (
            ANSWERS,
            "I raised good answers from 38% to 84% on held-out data.",
            "I raised good answers from 38% to 84% on held-out data.",
        ),
        # Words that say nothing, two of them, or joined to one that stays
        (
            QUEUE,
            "I moved exports to a robust, scalable queue, and runs fell from 6 hours to 50 "
            "minutes.",
            "I moved exports to a queue, and runs fell from 6 hours to 50 minutes.",
        ),
        (
            QUEUE,
            "I moved exports to a fast and robust queue on Redis.",
            "I moved exports to a fast queue on Redis.",
        ),
        (
            QUEUE,
            "I made exports robust and moved them to a queue on Redis.",
            "I made exports robust and moved them to a queue on Redis.",
        ),
        # Nothing is left of these
        (QUEUE, "I helped to improve operational efficiency.", ""),
        (QUEUE, "My goal was to improve operational efficiency.", ""),
        (QUEUE, "I sped up exports by using Python.", ""),
        # Lists
        (
            FINDER,
            "I shipped a fare finder in Kotlin with 2,300 installs; offline maps, 210 unit tests.",
            "I shipped a fare finder in Kotlin with 2,300 installs.",
        ),
        (
            CHECKS,
            "I added pre-commit checks, type hints, a style guide for 9 developers.",
            "I added pre-commit checks, type hints and a style guide for 9 developers.",
        ),
        (
            "Re-designed the intake form, pre-loaded its lists and re-ran the import for 12 "
            "schools",
            "I re-designed the intake form, pre-loaded its lists, re-ran the import for 12 "
            "schools.",
            "I re-designed the intake form, pre-loaded its lists and re-ran the import for 12 "
            "schools.",
        ),
        (
            "Pre-loaded lists for the form that 12 schools use",
            "Pre-loaded lists for the form that 12 schools use.",
            "I pre-loaded lists for the form that 12 schools use.",
        ),
        # A hyphen is a space
        (KEYS, "I made uploads safe under concurrent API-key use.", "="),
        ("Set up blue-green deploys", "I set up Blue Green deploys.", "="),
        ("Set up blue green deploys", "I set up Blue-Green deploys.", "="),
        ("Built REST APIs in Go", "I built REST-APIs in Go.", "="),
        (KEYS, "I made uploads safe for requests with an Acme-Globex key.", ""),
        # What raised it, not what measured it
        (
            EVAL,
            "I added a 30-task eval that raised first-tool choice from 60% to 88%.",
            "I added a 30-task eval.",
        ),
        (
            EVAL,
            "I designed a 30-task eval, raising first-tool choice from 60% to 88%.",
            "I designed a 30-task eval.",
        ),
        (EVAL, "By designing a 30-task eval, I raised first-tool choice from 60% to 88%.", ""),
        (
            EVAL,
            "I designed a 30-task eval. It raised first-tool choice from 60% to 88%.",
            "I designed a 30-task eval.",
        ),
        (
            EVAL,
            "I revised tool schemas, raising first-tool choice from 60% to 88% on a 30-task eval.",
            "=",
        ),
        (
            SEARCH,
            "I ran a benchmark of 4 search engines that cut search time by 70%.",
            "I ran a benchmark of 4 search engines.",
        ),
        (SEARCH, "I moved search to Typesense, which cut search time by 70%.", "="),
    ],
)
async def test_the_letter_after_the_checks(line: str, said: str, kept: str | None) -> None:
    result = await checked(line, said)

    whole = "I raised good answers from 52% to 91%."
    expected = {None: whole, "=": said}
    assert text_of(result) == expected.get(kept, kept)
    assert not text_of(result) or not reads_broken(text_of(result))


# --- Each step ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ("I raised it from 52% to 91% on held-out data.", "I raised it from 52% to 91% data."),
        ("I raised answers on held-out data from 5 to 9.", "I raised answers data from 5 to 9."),
        ("I raised it to 91% with new data and prompts.", "I raised it to 91% and prompts."),
        ("I helped to cut costs.", "I helped."),
        ("I was able to cut costs.", "I was able."),
        ("I sped it up by using Go.", "I sped it up by."),
        ("I built an app, using Go.", "I built an app,."),
        ("I built it (in Go).", "I built it ()."),
        ("I raised it for schools and rewrote it.", "I raised it for rewrote it."),
    ],
)
def test_a_cut_that_breaks_a_sentence_is_seen(before: str, after: str) -> None:
    assert broken(before, after)


@pytest.mark.parametrize(
    ("before", "after"),
    [
        (
            "I raised it from 52% to 91% on new data, and cut costs.",
            "I raised it from 52% to 91%, and cut costs.",
        ),
        ("I built a robust API in Go.", "I built an API in Go."),
        ("Built a robust API in Go", "Built an API in Go"),
        ("I built and shipped the API.", "I shipped the API."),
        ("At Hooli, I am building APIs.", "At Hooli, I built APIs."),
        ("I moved it to AWS to improve speed.", "I moved it to AWS."),
        ("I wrote it.", "At Hooli, I wrote it."),
        ("I ran it for both teams, cutting cost and risk.", "I ran it for both teams."),
        ("While at Hooli, I built it, cutting cost.", "While at Hooli, I built it."),
    ],
)
def test_a_cut_that_leaves_a_whole_sentence_stands(before: str, after: str) -> None:
    assert broken(before, after) == ""


def test_a_part_with_no_subject_is_no_clause() -> None:
    assert not has_clause("co-developed its photo tool that reads labels")
    assert not has_clause("wrote tests that catch bugs")
    assert has_clause("revised tool schemas raised the score")
    assert has_clause("nightly jobs run in 3 hours")
    # What was done to it, by nobody named, is cut as before
    assert whole_sentence("I built it in Go; used by 40 clinics.").text == "I built it in Go."


def test_cuts_of_one_step() -> None:
    source = Source("L1", "resume", "Took recall from 40% to 70% (2023 data: 30% to 60%)")
    assert right_measure("Took recall from 40% to 70% on 2023 data", [source]) == (
        "Took recall from 40% to 70%"
    )
    assert without_empty_words("I built scalable and tested APIs.", []) == "I built tested APIs."
    assert without_empty_words("It was efficient for teams.", []) == "It was efficient for teams."
    assert without_tail("I cut costs, fostering trust.", [source]) == "I cut costs."


# --- What a result is credited to --------------------------------------------------------------

LINES = [
    EVAL,
    "Added Redis caching to the API",
    "Moved nightly reports to Celery workers, cutting runtime from 6 hours to 50 minutes",
    "Added 40 Cypress tests that cut bug reports by 30%",
    "Trained a model to sort photos: accuracy rose by 12 points after re-labeling 900 of them",
    "Raised right answers from 61% to 80% on a 50-question test set",
]


@pytest.mark.parametrize(
    "said",
    [
        "A 30-task eval raised first-tool choice from 60% to 88%.",
        "I built an eval to raise first-tool choice from 60% to 88%.",
        "I raised first-tool choice from 60% to 88% by adding a 30-task eval.",
        "My benchmark, which lifted first-tool choice from 60% to 88%, runs nightly.",
        "I added Redis caching, cutting report runtime from 6 hours to 50 minutes.",
        "I trained a model to sort photos, raising accuracy by 12 points.",
        "I wrote a test set that raised right answers from 61% to 80%.",
    ],
)
def test_a_result_given_to_something_else_is_found(said: str) -> None:
    assert wrong_cause(said, LINES)


def test_a_sentence_that_points_back_credits_the_one_before() -> None:
    for word in ["It", "That", "This"]:
        said = f"{word} cut runtime from 6 hours to 50 minutes."
        assert wrong_cause(said, LINES, "I added Redis caching to the API.")
        assert not wrong_cause(said, LINES, "I moved nightly reports to Celery.")


@pytest.mark.parametrize(
    "said",
    [
        "Revised tool schemas raised first-tool choice from 60% to 88%.",
        "I raised first-tool choice from 60% to 88% on a 30-task eval by revising tool schemas.",
        "I designed a 30-task eval and raised first-tool choice from 60% to 88%.",
        "Using a 30-task eval, I revised schemas and raised first-tool choice from 60% to 88%.",
        "I moved reports to Celery, which cut runtime from 6 hours to 50 minutes.",
        # The line itself says that the tests did it
        "I added 40 Cypress tests, cutting bug reports by 30%.",
        "I raised right answers from 61% to 80% on a 50-question test set.",
        "I re-labeled 900 photos, which raised accuracy by 12 points.",
    ],
)
def test_a_result_with_its_own_cause_stays(said: str) -> None:
    assert wrong_cause(said, LINES) == ""


async def test_a_resume_line_keeps_the_cause_of_its_result_too() -> None:
    change = {
        "kind": "replace",
        "sources": ["L4"],
        "text": "Added a 30-task eval that raised first-tool choice from 60% to 88%",
        "why": "x",
    }
    written = answer(json.dumps({"cover_letter": [], "suggestions": [change]}))
    resume = f"Mara Quinn\nExperience\nDeveloper, Osprey Clinics, 2023 - 2025\n- {EVAL}\n"
    result = await tailor(
        ScriptedProvider([written, confirm_all]), JOB, resume, token_budget=100_000
    )

    assert result.suggestions == []
    assert "brought the result" in result.removed[0].reason


CREDITS = [
    " that raised first-tool choice from 60% to 88%",
    ", which raised first-tool choice from 60% to 88%",
    ", raising first-tool choice from 60% to 88% on a local model",
    ", thereby raising first-tool choice from 60% to 88%",
    " to raise first-tool choice from 60% to 88%",
    "; it raised first-tool choice from 60% to 88%",
]
GUIDE = "wrote the on-call guide for 9 developers"


@pytest.mark.parametrize("credit", CREDITS)
async def test_only_the_wrong_credit_goes(credit: str) -> None:
    """What the candidate did stays, before the credit and after it (#409)."""
    line = f"{EVAL}; {GUIDE}"
    did = "I designed a 30-task eval"
    for said, kept in [
        (f"{did}{credit}.", f"{did}."),
        (f"I {GUIDE}, and {did}{credit}.", f"I {GUIDE}, and {did}."),
        (f"{did}{credit}, and I {GUIDE}.", f"{did}, and I {GUIDE}."),
    ]:
        result = await checked(line, said)

        assert text_of(result) == kept
        assert not reads_broken(text_of(result))
        cut = next(r for r in result.removed if "brought the result" in r.reason)
        assert cut.text.rstrip(".") == credit.strip(" ,;")


@pytest.mark.parametrize(
    ("said", "kept"),
    [
        (f"I {GUIDE}, and the eval raised first-tool choice from 60% to 88%.", f"I {GUIDE}."),
        (f"An eval raised first-tool choice from 60% to 88%, and I {GUIDE}.", f"I {GUIDE}."),
        (
            f"I {GUIDE}; by designing a 30-task eval, I raised first-tool choice from 60% to 88%.",
            f"I {GUIDE}.",
        ),
        # The result is the candidate's own: only what it is credited to goes
        (
            "I raised first-tool choice from 60% to 88% by adding a 30-task eval.",
            "I raised first-tool choice from 60% to 88%.",
        ),
        # What is left goes through every later check
        ("I designed a 30-task eval on Kubernetes that raised choice from 60% to 88%.", ""),
        (
            f"I {GUIDE}, built dashboards and the eval raised first-tool choice from 60% to 88%.",
            f"I {GUIDE} and built dashboards.",
        ),
        (
            "I designed a 30-task eval, a change which raised first-tool choice from 60% to 88%, "
            f"and I {GUIDE}.",
            f"I designed a 30-task eval, and I {GUIDE}.",
        ),
        # Nothing whole is left
        ("My eval raised first-tool choice from 60% to 88%.", ""),
    ],
)
async def test_what_is_left_without_a_wrong_credit_is_whole(said: str, kept: str) -> None:
    result = await checked(f"{EVAL}; {GUIDE}", said)

    assert text_of(result) == kept
    assert result.removed


@pytest.mark.parametrize(
    ("opens", "rest"),
    [
        ("While I designed", f", I {GUIDE}"),
        ("When I designed", f", I {GUIDE}"),
        ("After I designed", f", I {GUIDE}"),
        ("Because I designed", f", I {GUIDE}"),
        ("As the developer who designed", f", I {GUIDE}"),
        ("At Osprey Clinics, where I designed", f", I {GUIDE}"),
        ("Not only did I design", f", but I also {GUIDE}"),
        ("I both designed", f" and {GUIDE}"),
    ],
)
async def test_a_part_that_hangs_on_what_was_cut_goes_too(opens: str, rest: str) -> None:
    for link in [" that raised", ", which raised", ", raising"]:
        said = f"{opens} a 30-task eval{link} first-tool choice from 60% to 88%{rest}."
        result = await checked(f"{EVAL}; {GUIDE}", said)

        assert text_of(result) == ""
        assert said in [r.text for r in result.removed]


# --- A close that names the company's work -----------------------------------------------------

SCHOOLS = JobDetail.model_validate(
    job_detail_json(
        title="Backend Engineer",
        company="Fernway",
        technologies=["python", "react", "llm"],
        description="Fernway builds a booking platform for schools.\nYou write tests so you can "
        "prove that your AI-powered work is good.\nYou will build AI features with LLMs and React.",
    )
)


async def closes_with(close: str) -> bool:
    resume = (
        "Mara Quinn\nProjects\nTripBoard | FastAPI, React\n"
        "- Built a tool-calling trip-planning agent with a FastAPI API and 30 tests\n"
        "Experience\nDeveloper | Osprey Clinics | Apr 2023 - Jan 2025\n"
        "- Built an AI-powered intake form in Vue\n- Wrote the billing service in Django\n"
    )
    work = "In my TripBoard project, I built a tool-calling trip-planning agent with 30 tests."
    letter = [{"text": work, "sources": ["L4"]}, {"text": close, "sources": ["L4"]}]
    written = answer(json.dumps({"cover_letter": letter, "suggestions": []}))
    model = ScriptedProvider([written, confirm_all])
    result = await tailor(model, SCHOOLS, resume, token_budget=100_000, complete=False)
    graded = out_of_place(
        [p.text for p in result.cover_letter],
        line_view(resume, date(2027, 1, 1)),
        [],
        [SCHOOLS.title, SCHOOLS.company],
        posting=read_posting(
            SCHOOLS.title, SCHOOLS.company, "", SCHOOLS.description, SCHOOLS.technologies
        ),
    )
    # The evaluation's recount agrees with the checks
    assert graded == []
    return close in text_of(result)


OPENS = ["I would welcome the chance to discuss", "I look forward to talking about"]


@pytest.mark.parametrize("opens", OPENS)
async def test_a_close_may_name_the_companys_work_in_the_postings_words(opens: str) -> None:
    for theirs, mine in product(
        ["Fernway's AI-powered features", "Fernway's booking platform"],
        ["the tool-calling agent I built", "my work", "the agent I built"],
    ):
        assert await closes_with(f"{opens} {theirs} and {mine} in my TripBoard project.")
    # No line says it of the platform (#427)
    assert not await closes_with(f"{opens} Fernway's AI-powered booking platform and my work.")


@pytest.mark.parametrize("opens", OPENS)
@pytest.mark.parametrize(
    "said",
    [
        "Fernway's AI-powered features and the AI-powered agent I built in my TripBoard project",
        "Fernway's AI-powered features and the Vue agent I built in my TripBoard project",
        "Fernway's AI-powered features and my Django work on TripBoard",
        "the AI-powered agent I built in my TripBoard project",
        "my AI-powered TripBoard project",
    ],
)
async def test_a_close_gives_a_project_nothing_of_other_work(opens: str, said: str) -> None:
    assert not await closes_with(f"{opens} {said}.")


# --- The skills list ---------------------------------------------------------------------------

SKILLS = [
    "Python",
    "tool calling & MCP",
    "LLM evals (blind grading, held-out sets)",
    "PostgreSQL",
    "unit & integration testing",
]
BACKING = "Ran Kafka, MCP servers, evals, SQL reports, integration testing and blind grading"


def new_skills(text: str) -> tuple[list[str], list[str]]:
    removed: list[Removed] = []
    every: Sequence[Source] = [
        Source("k1", "resume", ", ".join(SKILLS)),
        Source("b1", "resume", BACKING),
    ]
    change = _skills_change(text, "x", SKILLS, [], every, removed)
    assert removed == []
    return (change.skills, change.added) if change else (SKILLS, [])


@pytest.mark.parametrize(
    "name",
    [
        *("MCP", "evals", "Evals", "LLM evals", "blind-grading", "integration testing"),
        *("Model Context Protocol (MCP)", "MCP and evals"),
    ],
)
def test_a_skill_the_list_covers_is_not_added(name: str) -> None:
    skills, added = new_skills(f"Skills: {name}, " + ", ".join(SKILLS))

    assert added == []
    assert sorted(skills) == sorted(SKILLS)


def test_a_new_backed_skill_is_still_added() -> None:
    skills, added = new_skills("Skills: Kafka, SQL, MCP, " + ", ".join(SKILLS))

    # SQL is no part of PostgreSQL's name
    assert added == ["Kafka", "SQL"]
    assert skills[:3] == ["Kafka", "SQL", "tool calling & MCP"]


@pytest.mark.parametrize(
    ("said", "new"),
    [
        ("I used Kafka-Streams.", ["Streams"]),
        ("I used Kafka Streams.", ["Streams"]),
        ("I built Azure-Functions.", ["Functions"]),
        ("I ran Kafka-based jobs with an LLM-as-judge.", []),
        ("I shipped React-Native apps.", []),
        ("I shipped React Native apps.", []),
    ],
)
def test_a_name_beside_a_technology_reads_the_same_with_a_hyphen(said: str, new: list[str]) -> None:
    lines = ["Built Kafka consumers with an LLM as judge", "Ran Azure jobs", "React Native apps"]
    assert [p.value for p in problems(said, lines)] == new


@pytest.mark.parametrize(
    ("said", "whole"),
    [
        ("Designed and built an API that cut load time.", "I designed and built an API that cut"),
        ("Co-designed, built and shipped the API.", "I co-designed, built and shipped the API."),
        ("I ran the tests; designed and built an API.", "I ran the tests. I designed and built"),
        ("At Hooli, built the API.", "At Hooli, I built the API."),
        ("In my PlotPal project, co-designed its menu.", "In my PlotPal project, I co-designed"),
        ("By adding a cache, cut load time by 40%.", "By adding a cache, I cut load time by 40%."),
        # These have their subject
        ("Revised and expanded schemas raised the score.", "Revised and expanded schemas raised"),
        ("At Hooli, automated tests cover the API.", "At Hooli, automated tests cover the API."),
        ("In 2023, trained volunteers taught 30 kids.", "In 2023, trained volunteers taught 30"),
    ],
)
def test_work_with_no_subject_gets_the_candidate(said: str, whole: str) -> None:
    assert whole_sentence(said).text.startswith(whole)


def test_a_resume_line_that_loses_a_verb_is_still_a_line() -> None:
    line = "Built and shipped a Kotlin app that plans trips"
    assert not broken(line, "Shipped a Kotlin app that plans trips")
    assert broken(line, "Built and shipped a that plans trips")


def test_a_result_is_compared_with_its_unit() -> None:
    lines = [
        "Moved nightly reports from cron to Celery, cutting runtime from 6 hours to 50 minutes",
        "Wrote PostgreSQL migrations and added indexes that halved p95 query latency",
        "Cut checkout errors by 18% with better validation",
        "Tuned the MySQL queries of the order service",
        "Cut cloud costs by 45% with no downtime",
        "Dropped idle servers",
    ]
    assert not wrong_cause("I added indexes that cut p95 query latency by 50%.", lines)
    assert not wrong_cause("I added better validation, cutting errors by 18 percent.", lines)
    assert not wrong_cause("I dropped idle servers, cutting costs by 45%.", lines)
    assert wrong_cause("I tuned the MySQL queries, cutting checkout errors by 18%.", lines)
    assert wrong_cause("I added indexes, cutting runtime from 6 hours to 50 minutes.", lines)


def test_what_a_thing_does_is_a_sentence_and_a_list_is_not() -> None:
    said = "The LeaseLens assistant retrieves lease clauses using pgvector on PostgreSQL."
    assert whole_sentence(said).text == said
    for notes in ["file sorts, search filters.", "data stores, load tests, CI."]:
        assert whole_sentence(f"I built the API; {notes}").text == "I built the API."


def test_a_project_is_not_a_place() -> None:
    for said in ["At the RecipeBox project I built it.", "At my RecipeBox project I built it."]:
        assert in_project(said) == "In my RecipeBox project I built it."


def test_a_project_is_not_a_place_after_a_semicolon_either() -> None:
    project = Entry("p1", "project", frozenset({"p1"}), "ShelfShare", is_project=True)
    for said in ["at ShelfShare I built it.", "at the ShelfShare project, I built it."]:
        text = f"The role involves APIs; {said}"
        assert said_plainly(text, [project]) == (
            "The role involves APIs; in my ShelfShare project, I built it."
        )
