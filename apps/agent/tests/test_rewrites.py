"""Whether a change is better than the user's own line, and whether a letter's sentence is a full
one (#393). Fictional resumes of several kinds: dense project lines, short lines, a career changer,
a senior, and work outside software."""

import json
from typing import Any

import pytest

from codehired_agent.claims import Source, without_tail, without_tool_twice
from codehired_agent.models import Job, JobDetail, ResumeFact, ReviewedResume
from codehired_agent.providers.scripted import ScriptedProvider, answer
from codehired_agent.rewrites import Goal, could_gain, left_out, unfinished, worse
from codehired_agent.sentences import claims_an_audience, has_clause, whole_sentence
from codehired_agent.strengthen import strengthen
from codehired_agent.tailor import Tailoring, tailor
from tests.conftest import job_detail_json, job_json
from tests.test_tailor_verbs import Verifier

GOAL = Goal(
    frozenset({"go", "python", "fastapi", "mysql", "aws", "react", "kubernetes", "postgresql"})
)

# --- The rows of the issue ---------------------------------------------------------------------

ISSUE = [
    # Loses the strong details
    (
        "Built the booking API in Go with token login, 18 tests and CI",
        "Built the booking API in Go",
        "token login, 18 tests and CI",
    ),
    # Loses what no check sees as a fact
    (
        "Used by 30 teachers; every write waits for the user's confirmation",
        "Used by 30 teachers",
        "every write waits for the user's confirmation",
    ),
    # A broken sentence
    (
        "Raised answer accuracy from 52% to 91% on a 40-question test set",
        "Raised answer accuracy from 52% to 91% data",
        "91% data",
    ),
    # Technologies piled up
    (
        "Developed a REST API with Python, FastAPI and MySQL",
        "Developed Python FastAPI with MySQL REST API",
        "Python FastAPI",
    ),
    # Only small words dropped
    ("Fixed a race condition in the sync", "Fixed race condition in sync", "a race"),
]


@pytest.mark.parametrize(("line", "text", "quoted"), ISSUE)
def test_the_rows_of_the_issue_keep_the_users_line(line: str, text: str, quoted: str) -> None:
    assert f'"{quoted}"' in worse(line, text, GOAL)


JOB = JobDetail.model_validate(
    job_detail_json(
        title="Backend Engineer",
        company="Fernway",
        technologies=sorted(GOAL.technologies),
        description="Fernway builds booking software for schools.\nYou will build APIs in Go and "
        "Python on AWS.\nExperience with Kubernetes is a plus.",
    )
)
TARGETS = [
    Job.model_validate(job_json(id=JOB.id, technologies=sorted(GOAL.technologies)))
    for _ in range(3)
]
KUBERNETES = ResumeFact(
    topic="kubernetes",
    question="Kubernetes?",
    answer="Yes, I moved the booking API to Kubernetes at Osprey Clinics",
)


def resume(*lines: str) -> str:
    bullets = "\n".join(f"- {line}" for line in lines)
    return (
        "Mara Quinn | mara.quinn@example.com\nExperience\n"
        f"Developer | Osprey Clinics | Apr 2023 - Jan 2025\n{bullets}\n"
        "Education\nBSc Computer Science, Lakeview College, 2022\n"
    )


def replaced(source: str, text: str) -> dict[str, Any]:
    return {"kind": "replace", "sources": [source], "text": text, "why": "x"}


async def changed(
    text: str, *suggestions: dict[str, Any], strengthening: bool, facts: list[ResumeFact]
) -> Any:
    model = Verifier({}, {"cover_letter": [], "suggestions": list(suggestions)})
    if strengthening:
        return await strengthen(model, TARGETS, text, facts, token_budget=100_000)
    return await tailor(model, JOB, text, facts, token_budget=100_000)


@pytest.mark.parametrize("strengthening", [False, True])
@pytest.mark.parametrize(("line", "text", "quoted"), ISSUE)
async def test_both_modes_keep_the_users_line_and_say_why(
    line: str, text: str, quoted: str, strengthening: bool
) -> None:
    result = await changed(
        resume(line, "Wrote the release notes"),
        replaced("L4", text),
        strengthening=strengthening,
        facts=[],
    )

    assert result.suggestions == []
    # What the user reads: the change, what it would have lost, and that nothing in it was untrue
    [removed] = result.removed
    assert removed.text == text
    assert removed.own_line_better and "Your own line stays." in removed.reason


# --- Better or not, on lines of many kinds -----------------------------------------------------

BETTER = [
    # What the job asks for, from the end of a long line to its start
    (
        "Built the internal reporting dashboard for the finance and sales teams in React",
        "Built the internal React reporting dashboard for the finance and sales teams",
    ),
    (
        "Automated the monthly close checks for 14 school accounts with scripts in Python",
        "Wrote Python scripts that automated the monthly close checks for 14 school accounts",
    ),
    # The result first
    (
        "Replaced the nightly export with a queue of small jobs, cutting report time from 5 hours "
        "to 20 minutes",
        "Cut report time from 5 hours to 20 minutes by replacing the nightly export with a queue "
        "of small jobs",
    ),
    (
        "Rewrote the triage guide and trained 12 nurses on it, which reduced repeat calls by 30%",
        "Reduced repeat calls by 30% by rewriting the triage guide and training 12 nurses on it",
    ),
    # What was done, not who was responsible
    (
        "Responsible for maintaining the ticket system used by 9 clinics",
        "Maintained the ticket system used by 9 clinics",
    ),
    (
        "Tasked with training 6 new hires on the till",
        "Trained 6 new hires on the till",
    ),
]


@pytest.mark.parametrize(("line", "text"), BETTER)
def test_a_better_line_is_not_blocked(line: str, text: str) -> None:
    assert worse(line, text, GOAL) == ""
    assert could_gain(line, GOAL)


@pytest.mark.parametrize(
    ("line", "text"),
    [
        # Other words for the same thing
        ("Wrote Python scripts for 12 clinics", "Developed Python scripts for 12 clinics"),
        (
            "Moved nightly reports to AWS, cutting runtime from 6 hours to 50 minutes",
            "Moved nightly reports to AWS, reducing runtime from 6 hours to 50 minutes",
        ),
        ("Built Go services for search", "Built services in Go for search"),
        ("Automated reports with Python and SQL", "Automated reports using Python and SQL"),
        # A dense project line loses its best parts
        (
            "Shipped a lease assistant: hybrid search, 120 graded questions, nightly evals; "
            "refuses to answer without a quote",
            "Shipped a lease assistant with hybrid search and 120 graded questions",
        ),
        (
            "Wrote the sync engine in Kotlin; works offline, merges edits by field, no data loss "
            "in 14 months",
            "Wrote the offline sync engine in Kotlin that merges edits by field",
        ),
        # A senior's scope
        (
            "Led 3 teams through the move from one Rails app to 9 services with no downtime",
            "Led 3 teams through the move from one Rails app to 9 services",
        ),
        (
            "Set the on-call rules for 40 engineers and halved pages per week",
            "Set the on-call rules for 40 engineers",
        ),
        # A career changer
        (
            "Taught algebra to 120 students a year and built the grade tracker the school still "
            "uses",
            "Taught algebra to 120 students a year and built a grade tracker",
        ),
        ("Balanced a till of $4,000 a day without a shortfall", "Balanced a till of $4,000 daily"),
        # Short lines, reordered for nothing or cut
        ("Built marketing sites in HTML and CSS", "Built CSS marketing sites in HTML"),
        ("Designed the schema for patient records", "Designed schema for patient records"),
        (
            "Wrote Terraform modules for 30 AWS accounts",
            "Wrote AWS Terraform modules for 30 accounts",
        ),
        # Ends in the air
        (
            "Raised test coverage of the billing code from 20% to 65%",
            "Raised test coverage of the billing code from 20% to 65% with",
        ),
        # No longer what was done
        ("Cut Postgres query time by 35%", "Postgres query time cut by 35%"),
        # "Only" and "every" are what the line is about
        ("Ships only after every test passes", "Ships after tests pass"),
        ("Helped design the audit log for 3 banks", "Design of the audit log for 3 banks"),
    ],
)
def test_a_line_no_better_than_the_users_own_goes(line: str, text: str) -> None:
    assert worse(line, text, GOAL)


def test_one_of_two_facts_about_the_same_tool_stays() -> None:
    text = "Added Redis caching to the tracking API, using Redis as the Celery broker"

    assert without_tool_twice(text) == "Added Redis caching to the tracking API"
    kept = "Added caching to the tracking API, using Redis"
    assert without_tool_twice(kept) == kept


def test_an_answer_can_make_a_line_better() -> None:
    line = "Built the booking API in Python"
    text = "Built the booking API in Python and moved it to Kubernetes"

    assert worse(line, text, GOAL, answers=[KUBERNETES.answer]) == ""
    # A technology these jobs don't ask for, with nothing else new, is no reason to change it
    assert worse(line, "Built the booking API in Python with Perl", GOAL)


@pytest.mark.parametrize(
    ("line", "text"),
    [
        ("Served 3 million requests a day", "Served 3 million requests daily"),
        ("Moved the database with no downtime", "Migrated the database with zero downtime"),
        ("Led the move to AWS with no downtime", "Led the migration to AWS without downtime"),
        ("Cut costs by 2M dollars", "Reduced costs by 2 million dollars"),
        ("Responsible for processing refunds", "Processed refunds"),
        ("Tuned PostgreSQL indexes", "Tuned Postgres indexes"),
        ("Built real-time alerts", "Built alerts in real time"),
    ],
)
def test_the_same_in_other_words_leaves_nothing_out(line: str, text: str) -> None:
    assert left_out(line, text) == ""


@pytest.mark.parametrize(
    "text",
    [
        "Raised coverage from 20% to 65% test coverage",
        "Kept uptime at 99.9% across 3 regions",
        "Built the API (Go, MySQL)",
        "Cut errors by 40%.",
        "Reached 65% coverage in two months",
        "Ran the backups every night, 100% automated",
    ],
)
def test_a_complete_line_is_seen_as_one(text: str) -> None:
    assert unfinished(text, ["Raised test coverage from 20% to 65%"]) == ""


@pytest.mark.parametrize(
    "text",
    ["Built the API with", "Built the API in Go,", "Built the API (Go, MySQL", "Cut errors by the"],
)
def test_an_unfinished_line_is_seen(text: str) -> None:
    assert unfinished(text) != ""


# --- In the resume, with the checks and the verifier around them ---------------------------------


@pytest.mark.parametrize("strengthening", [False, True])
async def test_a_better_line_and_an_answers_line_are_kept(strengthening: bool) -> None:
    line, text = BETTER[0]
    result = await changed(
        resume(line, "Wrote Python scripts for 12 clinics"),
        replaced("L4", text),
        {
            "kind": "add",
            "sources": ["A1"],
            "after": "L5",
            "text": "Moved the booking API to Kubernetes",
            "why": "x",
        },
        strengthening=strengthening,
        facts=[KUBERNETES],
    )

    assert [s.text for s in result.suggestions] == [text, "Moved the booking API to Kubernetes"]
    assert result.removed == []


@pytest.mark.parametrize("strengthening", [False, True])
async def test_a_change_takes_nothing_from_another_line_and_repeats_none(
    strengthening: bool,
) -> None:
    result = await changed(
        resume("Built the booking API in Go", "Moved the ticket system to AWS"),
        replaced("L4", "Built the booking API in Go on AWS"),
        {
            "kind": "add",
            "sources": ["L4", "L5"],
            "after": "L5",
            "text": "Built a Go API and moved a ticket system to AWS",
            "why": "x",
        },
        strengthening=strengthening,
        facts=[],
    )

    assert result.suggestions == []
    assert "from another line" in result.removed[0].reason
    assert all(r.own_line_better for r in result.removed)


async def test_a_change_with_a_claim_no_line_makes_is_not_called_a_worse_line() -> None:
    # The page says "your own lines are better" only when nothing untrue was in the changes
    result = await changed(
        resume("Built the booking API in Go"),
        replaced("L4", "Built the booking API in Go and Kubernetes for real users"),
        strengthening=False,
        facts=[],
    )

    assert result.suggestions == []
    assert [r.own_line_better for r in result.removed] == [False]


REVIEWED: dict[str, Any] = {
    "uploadedAt": "x",
    "reviewedAt": "2026-12-14T10:00:00Z",
    "resume": {
        "name": "Mara Quinn",
        "headline": "",
        "summary": [],
        "experience": [
            {
                "id": "r1",
                "title": "Developer",
                "company": "Osprey Clinics",
                "location": "",
                "start": "2023",
                "end": "2025",
                "bullets": [{"id": "b1", "text": "Built the booking API in Go"}],
            }
        ],
        "education": [],
        "skills": ["Excel", "Figma", "Go", "Python"],
        "sections": [],
    },
}


@pytest.mark.parametrize(
    ("skills", "kept"),
    [
        # What the job asks for first, and a skill the model dropped is back at the end
        ("Go, Python, Excel", ["Go", "Python", "Excel", "Figma"]),
        # Another order that puts none of them sooner
        ("Figma, Excel, Go, Python", None),
    ],
)
async def test_a_skills_list_changes_only_to_put_the_jobs_skills_first(
    skills: str, kept: list[str] | None
) -> None:
    model = Verifier(
        {},
        {
            "cover_letter": [],
            "suggestions": [{"kind": "skills", "sources": ["k1"], "text": f"Skills: {skills}"}],
        },
    )
    result = await tailor(
        model, JOB, "x", reviewed=ReviewedResume.model_validate(REVIEWED), token_budget=100_000
    )

    assert [s.skills for s in result.suggestions] == ([kept] if kept else [])
    assert [r.own_line_better for r in result.removed] == ([] if kept else [True])


# --- Full sentences ----------------------------------------------------------------------------


@pytest.mark.parametrize(
    "text",
    [
        "I built the booking API in Go.",
        "At Osprey Clinics, I moved the ticket system to PostgreSQL, cutting its load by 40%.",
        "Ticket exports were manual and took 2 days.",
        "The alerts cut chargebacks by 25%.",
        "Exports now take 3 hours.",
        "Fernway builds booking software for schools.",
        "The role centers on event-driven services in Go.",
        "In my PlotPal project, I built a Kotlin app, a map view and an offline cache.",
        "I built RecipeBox, a Node.js app for saving recipes.",
        "I work in Austin, Texas.",
        "Reports ran overnight; I replaced them with a queue.",
        "I wrote three tools: a parser, a linter and a formatter.",
        "My scripts run in 12 clinics.",
        "Thirty teachers use the tracker I built.",
        "Teachers plan their week in it.",
        "The nightly job failed twice a week until I rewrote it.",
        "I moved the order service to AWS (EC2, S3, RDS), which cut costs.",
        "Thank you for considering my application.",
        "I would welcome the chance to discuss Fernway's booking software.",
        "Using Python and SQL, I automated the monthly close.",
        "Every write waits for the user's confirmation.",
    ],
)
def test_a_full_sentence_stays_as_it_is(text: str) -> None:
    whole = whole_sentence(text)

    assert (whole.text, whole.cut, whole.reason) == (text, "", "")


@pytest.mark.parametrize(
    ("text", "kept"),
    [
        # Resume shorthand after a clause
        (
            "I built the booking API in Go; token login, 18 tests, CI.",
            "I built the booking API in Go.",
        ),
        (
            "At Osprey Clinics, I built the booking API in Go, token login, 18 tests, CI.",
            "At Osprey Clinics, I built the booking API in Go.",
        ),
        ("I built the booking API in Go - 18 tests, CI.", "I built the booking API in Go."),
        ("I shipped the tracker, 30 teachers.", "I shipped the tracker."),
        # A degree as the resume line has it
        ("I earned a BS Computer Science in 2019.", "I earned a BS in Computer Science in 2019."),
        # A list that belongs there keeps what it says
        ("My skills include Python, Flask, SQLite.", "My skills include Python, Flask and SQLite."),
        (
            "I completed courses: CS50, Python for Everybody.",
            "I completed courses: CS50 and Python for Everybody.",
        ),
        # No subject
        ("Built the booking API in Go.", "I built the booking API in Go."),
        (
            "Wrote the parser in Go; 18 tests, CI.",
            "I wrote the parser in Go.",
        ),
    ],
)
def test_notes_are_cut_and_a_missing_subject_is_added(text: str, kept: str) -> None:
    whole = whole_sentence(text)

    assert (whole.text, whole.reason) == (kept, "")


@pytest.mark.parametrize(
    "text",
    [
        "Token login, 18 tests, CI.",
        "Cutting the wait from 9 minutes to 3.",
        "Reports generated by a nightly job in Go.",
        "Used by 30 teachers.",
        "A booking API in Go with 18 tests.",
        "I raised the accuracy from 52% to.",
        "I built the parser in Go → 18 tests.",
    ],
)
def test_what_is_no_sentence_goes(text: str) -> None:
    assert "full sentence" in whole_sentence(text).reason


def test_a_word_after_a_percentage_that_no_line_has_breaks_a_sentence() -> None:
    line = "Raised answer accuracy from 52% to 91% on a 40-question test set"

    assert whole_sentence("I raised answer accuracy from 52% to 91% data.", [line]).reason
    assert not whole_sentence("I took it from 52% to 91% accuracy.", [line]).reason


def test_a_part_of_a_sentence_is_no_clause() -> None:
    assert not has_clause("token login, 18 tests, CI")
    assert has_clause("it now takes 3 hours")


# --- "Real users" ------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "kept", "claimed"),
    [
        (
            "I built the booking app, which serves real users.",
            "I built the booking app.",
            "",
        ),
        ("I built a booking app for real users.", "I built a booking app.", ""),
        ("Real users rely on my booking app.", "Real users rely on my booking app.", "Real users"),
        ("Built a booking app used by many customers", "Built a booking app", ""),
        ("I built the app 30 teachers use.", "I built the app 30 teachers use.", ""),
    ],
)
def test_who_uses_the_work_is_what_a_line_says(text: str, kept: str, claimed: str) -> None:
    assert claims_an_audience(text, ["Built a booking app used by 30 teachers"]) == (kept, claimed)


def test_a_lines_own_words_about_its_users_stay() -> None:
    text = "I built a booking app for real users and ran it in production."

    assert claims_an_audience(text, ["Ran the app in production for real users"]) == (text, "")


# --- The whole letter --------------------------------------------------------------------------

LETTER_RESUME = resume(
    "Built the booking API in Go; token login, 18 tests, CI",
    "Used by 30 teachers; every write waits for the user's confirmation",
    "Raised answer accuracy from 52% to 91% on a 40-question test set",
    "Moved the ticket system to AWS",
)


async def letter(*paragraphs: str) -> Tailoring:
    generated = {
        "cover_letter": [{"text": p, "sources": ["L4", "L5", "L6", "L7"]} for p in paragraphs],
        "suggestions": [],
    }
    return await tailor(Verifier({}, generated), JOB, LETTER_RESUME, token_budget=100_000)


def whole(result: Tailoring) -> str:
    """The letter's text, once it is seen to be a letter of full sentences."""
    text = "\n".join(p.text for p in result.cover_letter)
    assert text.startswith("I am applying for the Backend Engineer role at Fernway.")
    assert result.cover_letter[-1].text.endswith("Thank you for considering my application.")
    assert "At Osprey Clinics" in text or "at Osprey Clinics" in text
    for paragraph in result.cover_letter:
        for sentence in paragraph.text.replace(". ", ".\n").splitlines():
            assert whole_sentence(sentence).text == sentence
    assert ";" not in text and "CI" not in text and "real users" not in text
    return text


async def test_a_letter_of_shorthand_becomes_one_of_full_sentences() -> None:
    result = await letter(
        "I am applying for the Backend Engineer role at Fernway. At Osprey Clinics, I built the "
        "booking API in Go; token login, 18 tests, CI. The API serves real users.",
        "I raised answer accuracy from 52% to 91% data. I moved the ticket system to AWS.",
        "I would welcome the chance to discuss Fernway's booking software. Thank you for "
        "considering my application.",
    )

    text = whole(result)
    assert "I built the booking API in Go." in text
    assert "91% data" not in text
    # The user sees what was cut and what was removed, and why
    removed = {r.text: r.reason for r in result.removed}
    assert "notes from your resume" in removed["token login, 18 tests, CI."]
    assert "full sentence" in removed["I raised answer accuracy from 52% to 91% data."]


async def test_a_percentage_is_written_as_the_resume_writes_it() -> None:
    result = await letter(
        "I am applying for the Backend Engineer role at Fernway. At Osprey Clinics, I raised "
        "answer accuracy from 52\u202f% to 91 % on a 40-question test set."
    )

    assert "from 52% to 91% on a 40-question test set" in whole(result)


async def test_a_job_title_with_a_dash_is_never_cut() -> None:
    title = "Software Engineer II - Flows, New Grad, 2027"
    job = JOB.model_copy(update={"title": title})
    opening = f"I am applying for the {title} role at Fernway."
    generated = {
        "cover_letter": [
            {
                "text": f"{opening} At Osprey Clinics, I moved the ticket system to AWS.",
                "sources": ["L7"],
            }
        ],
        "suggestions": [],
    }
    result = await tailor(Verifier({}, generated), job, LETTER_RESUME, token_budget=100_000)

    assert result.cover_letter[0].text.startswith(f"{opening} At Osprey Clinics, I moved")
    assert result.removed == []


@pytest.mark.parametrize(
    ("said", "kept"),
    [
        # What the 8B model added, and its verifier confirmed
        ("I moved the ticket system to AWS, reducing manual effort.", "ticket system to AWS."),
        ("I moved the ticket system to AWS, saving 20 hours a week.", "ticket system to AWS."),
    ],
)
async def test_a_result_no_line_gives_leaves_the_sentence(said: str, kept: str) -> None:
    result = await letter(
        f"I am applying for the Backend Engineer role at Fernway. At Osprey Clinics, {said}"
    )

    assert f"I moved the {kept}" in whole(result)


def test_a_result_a_line_gives_stays() -> None:
    line = Source(
        "L4", "resume", "Rewrote the export, cutting report time from 5 hours to 20 minutes"
    )
    text = "I rewrote the export, reducing report time from 5 hours to 20 minutes."

    assert without_tail(text, [line]) == text


async def test_the_postings_voice_and_work_told_twice_leave_the_letter() -> None:
    result = await letter(
        "I am applying for the Backend Engineer role at Fernway. At Osprey Clinics, I moved the "
        "ticket system to AWS and raised answer accuracy from 52% to 91%.",
        "You will build APIs in Go and Python on AWS, and I built the booking API in Go. I "
        "increased answer accuracy to 91%.",
    )

    text = whole(result)
    assert "You will" not in text and "I built the booking API in Go" in text
    assert text.count("91%") == 1
    reasons = [r.reason for r in result.removed]
    assert any("as the posting does" in r for r in reasons)


async def test_a_letter_with_every_sentence_removed_is_still_a_letter() -> None:
    result = await letter("Token login, 18 tests, CI.", "Used by 30 teachers.")

    text = whole(result)
    # Code's own sentences from the resume's lines are full ones too
    assert "I built the booking API in Go." in text
    assert "I used by" not in text


# --- Nothing worth changing --------------------------------------------------------------------


@pytest.mark.parametrize("strengthening", [False, True])
async def test_no_change_is_a_good_result(strengthening: bool) -> None:
    result = await changed(
        resume("Built the booking API in Go"), strengthening=strengthening, facts=[]
    )

    assert (result.suggestions, result.removed) == ([], [])


async def test_a_change_that_goes_costs_no_check_by_the_verifier() -> None:
    provider = ScriptedProvider(
        [
            answer(
                json.dumps({"suggestions": [replaced("L4", "Developed the booking API in Go")]}),
            )
        ]
    )
    result = await strengthen(
        provider, TARGETS, resume("Built the booking API in Go"), token_budget=100_000
    )

    assert result.suggestions == []
    assert len(provider.requests) == 1
